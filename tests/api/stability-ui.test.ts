// The REAL screen (ক্যাশ সামারী page) while the REAL sync engine keeps syncing with a fake Google Sheet:
// the two boxes must not move by themselves.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import type { NextRequest } from "next/server";
import { createFakeSheetsClient } from "../helpers/fake-sheets-client";

const fake = createFakeSheetsClient();
vi.mock("@/lib/sheets/auth", () => ({ getSheetsClient: async () => fake.client, isPermissionError: () => false }));

import { POST } from "@/app/api/sheets-sync/route";
import ShowroomApp from "@/app/ShowroomApp";
import { syncEngine } from "@/lib/sync/sync-engine";
import { dbManager } from "@/lib/db/db-client";
import { formatCurrency } from "@/lib/i18n";
import { _resetEnsureCacheForTests } from "@/lib/sheets/ensure";
import { _resetDueEnsureCacheForTests } from "@/lib/sheets/due-sync";
import { _resetExpenseEnsureCacheForTests } from "@/lib/sheets/expense-sync";
import { _resetRateLimitForTests } from "@/lib/sheets/rate-limit";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const SHEET_ID = "e".repeat(44);
const originalFetch = globalThis.fetch;
const wait = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const q = <T extends Element>(sel: string) => document.querySelector(sel) as T | null;
const money = (n: number) => formatCurrency(n, "bn");

beforeEach(async () => {
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  (window as any).matchMedia ||= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
  fake._sheets.clear();
  _resetEnsureCacheForTests(); _resetDueEnsureCacheForTests(); _resetExpenseEnsureCacheForTests(); _resetRateLimitForTests();
  await dbManager.init();
  await dbManager.clearEverything();
  await dbManager.clearDueEntries();
  localStorage.removeItem("madhuban_last_sync_time");
  syncEngine.setEndpointUrl(SHEET_ID);
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const body = String(init.body);
    const req = new Request("http://localhost" + url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "content-length": String(Buffer.byteLength(body)) },
      body,
    });
    return POST(req as unknown as NextRequest);
  }) as unknown as typeof fetch;
});
afterEach(() => { syncEngine.setEndpointUrl(""); globalThis.fetch = originalFetch; });

for (const baki of [false, true]) {
  describe(`screen stays steady while syncing (baki ${baki ? "ON" : "OFF"})`, () => {
    it("আজকের ক্যাশ 1400 / আজকের হ্যান্ড ক্যাশ 1300 never move over 15 sync cycles", async () => {
      localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true, addon_due_ledger: baki }));
      sessionStorage.setItem("dsp_session_role", "manager");
      await dbManager.addSale(1500);
      await dbManager.addExpense("চা", 100);
      await dbManager.addLoanOut("মালিক", "", 100);
      if (baki) {
        // a baki sale of 400 (not cash) and 150 of it paid back the same minute (both are pushed in ONE sync)
        const dueSale = await dbManager.addSale(400, "ম্যানেজার", "করিম সাহেব");
        await dbManager.addDuePayment(`DUE-${dueSale.id}`, 150);
      }
      if (baki) {
        // feature flags come from the Sheet's settings tab: switch বাকি খাতা ON there as an admin would
        await syncEngine.triggerSync();
        const settings = fake._sheets.get("পাসওয়ার্ড_ও_সেটিংস")!;
        for (const row of settings.rows) if (row[2] === "addon_due_ledger") row[1] = "ON";
      }
      document.body.innerHTML = "";
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      await act(async () => { root.render(React.createElement(ShowroomApp)); });
      await wait(300);
      const tabs = Array.from(document.querySelectorAll("button.tab-btn"));
      await act(async () => { (tabs.find((b) => (b.textContent || "").includes("ক্যাশ সামারী")) as HTMLElement).click(); });
      await wait(100);
      const read = () => [q('[data-testid="today-cash-value"]')!.textContent, q('[data-testid="today-hand-cash-value"]')!.textContent].join(" | ");
      const first = read();
      const seen: string[] = [first];
      for (let i = 0; i < 15; i++) {
        (syncEngine as any).lastExpensePullAt = 0;
        (syncEngine as any).lastDuePullAt = 0;
        await act(async () => { await syncEngine.triggerSync(); });
        await wait(80);
        seen.push(read());
      }
      expect(new Set(seen).size).toBe(1);
      // no baki: 1500 − 100 = 1400, minus 100 taken out = 1300
      // baki (Option ক): cash = 1900 − 100 = 1800, handCash = 1800 − 400 (due) + 150 (collected) − 100 (out) = 1450
      expect(seen[0]).toContain(baki ? money(1800) : money(1400));
      expect(seen[0]).toContain(baki ? money(1450) : money(1300));
      await act(async () => { root.unmount(); });
    });
  });
}
