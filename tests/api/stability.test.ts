// Numbers on screen must not change by themselves when the app keeps syncing with the Sheet.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { createFakeSheetsClient } from "../helpers/fake-sheets-client";

const fake = createFakeSheetsClient();
vi.mock("@/lib/sheets/auth", () => ({ getSheetsClient: async () => fake.client, isPermissionError: () => false }));

import { POST } from "@/app/api/sheets-sync/route";
import { syncEngine } from "@/lib/sync/sync-engine";
import { dbManager } from "@/lib/db/db-client";
import { _resetEnsureCacheForTests } from "@/lib/sheets/ensure";
import { _resetDueEnsureCacheForTests } from "@/lib/sheets/due-sync";
import { _resetExpenseEnsureCacheForTests } from "@/lib/sheets/expense-sync";
import { _resetRateLimitForTests } from "@/lib/sheets/rate-limit";
import { handCashFromData } from "@/lib/expense";

const SHEET_ID = "d".repeat(44);
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  fake._sheets.clear();
  _resetEnsureCacheForTests();
  _resetDueEnsureCacheForTests();
  _resetExpenseEnsureCacheForTests();
  _resetRateLimitForTests();
  await dbManager.init();
  await dbManager.clearEverything();
  await dbManager.clearDueEntries();
  localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true, addon_due_ledger: true }));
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
afterEach(() => {
  syncEngine.setEndpointUrl("");
  globalThis.fetch = originalFetch;
});

async function snapshot() {
  const entries = (await dbManager.getExpenseEntries()).map((e) => `${e.id}|${e.description}|${e.amount}|${e.date}`).sort();
  const sales = (await dbManager.getTodaySales()).map((s) => `${s.id}|${s.amount}|${s.date}|${s.notes}`).sort();
  const dues = (await dbManager.getDueEntries()).map((d) => `${d.id}|${d.name}|${d.amount}|${d.date}|${JSON.stringify(d.payments)}`).sort();
  return JSON.stringify({ entries, sales, dues });
}

describe("nothing changes by itself while syncing", () => {
  it("20 sync + full-pull cycles in a row leave every number exactly the same", async () => {
    await dbManager.addSale(1500);
    await dbManager.addPurchase(300, "mal");
    await dbManager.setOpeningCash(500000);
    await dbManager.setOpeningStock(9000);
    const masud = await dbManager.addReceivable("মাসুদ সাহেব", 100000);
    await dbManager.addReceivablePayment(masud!.id, 50000);
    await dbManager.addExpense("চা", 100);
    const out = await dbManager.addLoanOut("মালিক", "", 100);
    await dbManager.addRepayment(out!.id, 30);
    const sale = await dbManager.addSale(400, "ম্যানেজার", "করিম সাহেব");
    await dbManager.addDuePayment(`DUE-${sale.id}`, 150);

    const before = await snapshot();
    expect(await syncEngine.triggerSync()).toBe(true);
    const first = await snapshot();
    // the very first round trip through the Sheet must not rewrite anything either (dates, times, payments)
    expect(first).toBe(before);
    const seen = new Set<string>([first]);
    for (let i = 0; i < 20; i++) {
      (syncEngine as any).lastExpensePullAt = 0;
      (syncEngine as any).lastDuePullAt = 0;
      await syncEngine.triggerSync();
      seen.add(await snapshot());
    }
    expect(seen.size).toBe(1);
    const entries = await dbManager.getExpenseEntries();
    const r = handCashFromData({ entries, salesByDate: [], dues: [], dueOn: false });
    expect([r.openingCash, r.receivablePaid]).toEqual([500000, 50000]);
  });
});
