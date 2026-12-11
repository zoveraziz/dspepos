// REAL sync engine ⇄ REAL /api/sheets-sync route ⇄ fake Google Sheet, for দৈনিক খরচ.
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

const SHEET_ID = "c".repeat(44);
const originalFetch = globalThis.fetch;
const tab = () => fake._sheets.get("খরচ_খাতা")?.rows.slice(1).filter((r) => r[6]) ?? [];

beforeEach(async () => {
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  fake._sheets.clear();
  _resetEnsureCacheForTests();
  _resetDueEnsureCacheForTests();
  _resetExpenseEnsureCacheForTests();
  _resetRateLimitForTests();
  await dbManager.init();
  await dbManager.clearAllData();
  localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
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

describe("sync engine ⇄ route ⇄ Sheet: দৈনিক খরচ", () => {
  it("expense reaches the Sheet (and not the sales log); delete removes it; a Sheet-side delete reaches the app", async () => {
    const a = await dbManager.addExpense("দোকান ভাড়া", 5000, "অ্যাডমিন");
    await dbManager.addExpense("চা-নাস্তা", 120);
    expect(await syncEngine.triggerSync()).toBe(true);
    expect(tab().map((r) => [r[2], r[3]]).sort()).toEqual([["চা-নাস্তা", 120], ["দোকান ভাড়া", 5000]]);
    expect(fake._sheets.get("লেনদেন_বিস্তারিত")!.rows.length).toBe(1); // header only: not a sale/purchase

    await dbManager.deleteExpense(a!.id);
    expect(await syncEngine.triggerSync()).toBe(true);
    expect(tab().map((r) => r[2])).toEqual(["চা-নাস্তা"]);

    // admin deletes the remaining row straight in the Sheet → the app drops it on a later pull
    fake._sheets.get("খরচ_খাতা")!.rows.splice(1, 1);
    (syncEngine as any).lastExpensePullAt = 0;
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    expect(await syncEngine.triggerSync()).toBe(true);
    expect((await dbManager.getExpenseEntries()).length).toBe(0);
  });

  it("a second device gets the expenses from the Sheet", async () => {
    await dbManager.addExpense("ভাড়া", 700);
    await syncEngine.triggerSync();
    await dbManager.clearAllData(); // simulate a fresh phone: empty local DB
    expect((await dbManager.getExpenseEntries()).length).toBe(0);
    (syncEngine as any).lastExpensePullAt = 0;
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    await syncEngine.triggerSync();
    expect((await dbManager.getExpenseEntries()).map((x) => [x.description, x.amount])).toEqual([["ভাড়া", 700]]);
  });

  it("on the Apps-Script (GAS) backend expenses are never sent (they would be recorded as sales)", async () => {
    syncEngine.setEndpointUrl("https://script.google.com/macros/s/fake/exec");
    const sent: any[] = [];
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return { ok: true, json: async () => ({ success: true, serverChanges: [], serverTime: new Date().toISOString() }) } as Response;
    }) as unknown as typeof fetch;
    await dbManager.addExpense("ভাড়া", 700);
    await dbManager.addSale(500);
    await syncEngine.triggerSync();
    const muts = sent.flatMap((b) => b.payload?.mutations ?? []);
    expect(muts.length).toBe(1);
    expect(muts[0].payload.kind).toBeUndefined();
  });
});
