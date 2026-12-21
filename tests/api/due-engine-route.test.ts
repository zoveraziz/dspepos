// The REAL sync engine talking to the REAL /api/sheets-sync route (fetch is wired straight
// to the route handler) against a fake Google Sheet — the whole client→server→Sheet loop.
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
import { _resetRateLimitForTests } from "@/lib/sheets/rate-limit";

const SHEET_ID = "b".repeat(44);
const originalFetch = globalThis.fetch;
const dueTab = () => fake._sheets.get("বাকি_খাতা")?.rows.slice(1).filter((r) => r[10]) ?? [];

beforeEach(async () => {
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  fake._sheets.clear();
  _resetEnsureCacheForTests();
  _resetDueEnsureCacheForTests();
  _resetRateLimitForTests();
  await dbManager.init();
  await dbManager.clearAllData();
  await dbManager.clearDueEntries();
  localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_due_ledger: true }));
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

describe("sync engine ⇄ route ⇄ Sheet: বাকি খাতা", () => {
  it("a due reaches the Sheet, a payment updates it, a Sheet-side delete removes it from the app", async () => {
    const sale = await dbManager.addSale(500, "ম্যানেজার", "করিম সাহেব");
    expect(await syncEngine.triggerSync()).toBe(true);
    expect(dueTab().map((r) => [r[2], r[3], r[6]])).toEqual([["করিম সাহেব", 500, 500]]);
    expect(fake._sheets.get("লেনদেন_বিস্তারিত")!.rows.length).toBe(2); // sale is in the log, once

    await dbManager.addDuePayment(`DUE-${sale.id}`, 200);
    expect(await syncEngine.triggerSync()).toBe(true);
    expect(dueTab().map((r) => [r[5], r[6]])).toEqual([[200, 300]]);

    // admin deletes the row in the Sheet → next sync (after the 20s pull window) drops it in the app
    const t = fake._sheets.get("বাকি_খাতা")!;
    t.rows.splice(1, 1);
    (syncEngine as any).lastDuePullAt = 0;
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_due_ledger: true }));
    expect(await syncEngine.triggerSync()).toBe(true);
    expect((await dbManager.getDueEntries()).length).toBe(0);

    // full reset wipes dues locally AND in the Sheet
    await dbManager.addDue("রনি", 400, "ম্যানেজার", "");
    expect(await syncEngine.triggerSync()).toBe(true);
    expect(dueTab().length).toBe(1);
    expect(await syncEngine.clearRemoteAndLocalData("7788")).toBe(true);
    expect((await dbManager.getDueEntries()).length).toBe(0);
    expect(dueTab().length).toBe(0);
  });

  it("on the Apps-Script (GAS) backend dues are never sent (they would be recorded as sales)", async () => {
    syncEngine.setEndpointUrl("https://script.google.com/macros/s/fake/exec");
    const sent: any[] = [];
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return { ok: true, json: async () => ({ success: true, serverChanges: [], serverTime: new Date().toISOString() }) } as Response;
    }) as unknown as typeof fetch;
    await dbManager.addSale(500, "ম্যানেজার", "করিম");
    await syncEngine.triggerSync();
    const muts = sent.flatMap((b) => b.payload?.mutations ?? []);
    expect(muts.length).toBe(1);
    expect(muts[0].payload.kind).toBeUndefined();
  });
});
