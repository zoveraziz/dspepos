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
const cashTab = () => fake._sheets.get("ক্যাশ_সামারী")?.rows.slice(1).filter((r) => r[6]) ?? [];

beforeEach(async () => {
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  fake._sheets.clear();
  _resetEnsureCacheForTests();
  _resetDueEnsureCacheForTests();
  _resetExpenseEnsureCacheForTests();
  _resetRateLimitForTests();
  await dbManager.init();
  await dbManager.clearEverything();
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
    await dbManager.clearEverything(); // simulate a fresh phone: empty local DB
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

describe("ক্যাশ সামারী: cash-out + repayments through the engine, the Sheet and a second device", () => {
  it("name/details, partial repayments, over-payment refused, Sheet rows, cascade delete, fresh phone sees it all", async () => {
    const out = await dbManager.addLoanOut("মালিক", "বিকাশে নিলেন", 10000);
    expect(out).not.toBeNull();
    expect(await dbManager.addLoanOut("", "নামহীন", 50)).toBeNull(); // who took it is required
    expect(await dbManager.addRepayment(out!.id, 4000)).not.toBeNull();
    expect(await dbManager.addRepayment(out!.id, 7000)).toBeNull(); // only 6000 still owed
    expect(await dbManager.addRepayment(out!.id, 6000)).not.toBeNull(); // settles it
    expect(await dbManager.addRepayment(out!.id, 1)).toBeNull(); // nothing left
    expect(await dbManager.addRepayment("OUT-nope", 10)).toBeNull();

    expect(await syncEngine.triggerSync()).toBe(true);
    expect(tab().length).toBe(0); // none of these are expenses: they live in the ক্যাশ_সামারী tab
    const rows = cashTab();
    expect(rows.length).toBe(3);
    const kinds = rows.map((r) => r[7]).sort();
    expect(kinds).toEqual(["ড্রয়ারে ফেরত", "ড্রয়ারে ফেরত", "ড্রয়ারের বাইরে"]);
    expect(rows.find((r) => r[7] === "ড্রয়ারের বাইরে")![2]).toBe("মালিক [#1001] ‖ বিকাশে নিলেন");

    // a brand-new phone rebuilds the same ledger from the Sheet
    await dbManager.clearEverything();
    (syncEngine as any).lastExpensePullAt = 0;
    await syncEngine.triggerSync();
    const { buildLoans } = await import("@/lib/expense");
    const { loans } = buildLoans(await dbManager.getExpenseEntries());
    expect(loans.length).toBe(1);
    expect([loans[0].name, loans[0].detail, loans[0].amount, loans[0].paid, loans[0].remaining]).toEqual(["মালিক", "বিকাশে নিলেন", 10000, 10000, 0]);
    expect(loans[0].payments.length).toBe(2);

    // deleting the cash-out entry removes its repayments too (locally and in the Sheet)
    await dbManager.deleteExpense(loans[0].id);
    expect((await dbManager.getExpenseEntries()).length).toBe(0);
    await syncEngine.triggerSync();
    expect(cashTab().length).toBe(0);
  });

  it("শুরুর ক্যাশ + পাওনা (মাসুদ সাহেব): synced to ক্যাশ_সামারী, partial payments with dates, survives a fresh start, a new phone reads it", async () => {
    await dbManager.setOpeningCash(100000);
    const masud = await dbManager.addReceivable("মাসুদ সাহেব", 50000);
    expect(masud).not.toBeNull();
    expect(await dbManager.addReceivable("", 10)).toBeNull(); // a name is required
    expect(await dbManager.addReceivablePayment(masud!.id, 20000)).not.toBeNull();
    expect(await dbManager.addReceivablePayment(masud!.id, 40000)).toBeNull(); // only 30000 left
    expect(await dbManager.addReceivablePayment(masud!.id, 30000)).not.toBeNull();
    expect(await dbManager.addReceivablePayment(masud!.id, 1)).toBeNull(); // settled
    expect(await syncEngine.triggerSync()).toBe(true);
    const rows = cashTab();
    expect(rows.map((r) => r[7]).sort()).toEqual(["পাওনা আদায়", "পাওনা আদায়", "শুরুর পাওনা", "শুরুর ক্যাশ"].sort());
    expect(rows.find((r) => r[7] === "শুরুর পাওনা")![2]).toBe("মাসুদ সাহেব [#1001]");
    expect(tab().length).toBe(0);

    // "সব ডাটা মুছে নতুন করে শুরু": sales / expenses go, the cash summary stays (app AND Sheet)
    await dbManager.addExpense("ভাড়া", 100);
    await syncEngine.triggerSync();
    expect(tab().length).toBe(1);
    expect(await syncEngine.clearRemoteAndLocalData("7788")).toBe(true);
    expect(tab().length).toBe(0);
    expect(cashTab().length).toBe(4);
    expect((await dbManager.getExpenseEntries()).filter((x) => x.id.startsWith("OPN-") || x.id.startsWith("RCV-") || x.id.startsWith("RCP-")).length).toBe(4);

    await dbManager.clearEverything(); // a brand-new phone
    (syncEngine as any).lastExpensePullAt = 0;
    await syncEngine.triggerSync();
    const { handCashFromData, buildReceivables } = await import("@/lib/expense");
    const all = await dbManager.getExpenseEntries();
    const r = handCashFromData({ entries: all, salesByDate: [], dues: [], dueOn: false });
    expect([r.openingCash, r.receivableTotal, r.receivableRemaining, r.totalOpening]).toEqual([100000, 50000, 0, 150000]);
    expect(r.handCash).toBe(150000); // 100000 in hand + 50000 Masud paid back
    expect(buildReceivables(all)[0].payments.length).toBe(2);
  });
});

describe("শুরুর স্টক MRP lives in the Sheet (same on every phone)", () => {
  it("is written to খরচ_খাতা, replaced (not duplicated) when changed, and a fresh phone reads it back", async () => {
    await dbManager.setOpeningStock(5000);
    await dbManager.setOpeningStock(7500); // changed → replaces
    expect(await syncEngine.triggerSync()).toBe(true);
    const rows = tab();
    expect(rows.length).toBe(1);
    expect([rows[0][3], rows[0][7]]).toEqual([7500, "শুরুর স্টক"]);

    await dbManager.clearEverything(); // a fresh phone
    (syncEngine as any).lastExpensePullAt = 0;
    await syncEngine.triggerSync();
    const stk = (await dbManager.getExpenseEntries()).filter((x) => x.id.startsWith("STK-"));
    expect(stk.map((x) => x.amount)).toEqual([7500]);

    await dbManager.setOpeningStock(0); // 0 clears it
    await syncEngine.triggerSync();
    expect(tab().length).toBe(0);
  });
});

describe("দৈনিক_ক্রয়_বিক্রয়_স্টক: খরচ (৳) column", () => {
  const summary = () => fake._sheets.get("দৈনিক_ক্রয়_বিক্রয়_স্টক")!.rows;
  it("each day shows that day's expenses (not cash-outs); follows adds / deletes; sales columns unchanged; total row", async () => {
    await dbManager.addSale(1000);
    await dbManager.addPurchase(300, "mal");
    const e1 = await dbManager.addExpense("ভাড়া", 150);
    await dbManager.addExpense("চা", 50);
    await dbManager.addLoanOut("মালিক", "", 999); // a cash-out is NOT an expense
    await dbManager.setOpeningCash(5000); // neither is opening cash
    expect(await syncEngine.triggerSync()).toBe(true);
    let rows = summary();
    expect(rows[0][6]).toBe("খরচ (৳)");
    const today = dbManager.getTodayDateString();
    const day = rows.find((r) => r[0] === today)!;
    expect([day[1], day[2], day[3], day[4], day[6]]).toEqual([300, 1000, -700, 1, 200]); // purchase, sale, stock, customers, expense
    expect(rows[rows.length - 1][0]).toBe("মোট সর্বমোট হিসাব");
    expect(rows[rows.length - 1][6]).toBe(200);

    await dbManager.deleteExpense(e1!.id); // deleting an expense updates the column even with no new sale
    expect(await syncEngine.triggerSync()).toBe(true);
    rows = summary();
    expect(rows.find((r) => r[0] === today)![6]).toBe(50);
    expect(rows[rows.length - 1][6]).toBe(50);
  });

  it("an old 6-column summary tab gets the new header; shops without the expense tab just show 0", async () => {
    await dbManager.addSale(500);
    expect(await syncEngine.triggerSync()).toBe(true);
    const rows = summary();
    expect(rows[0].length).toBe(7);
    expect(rows.find((r) => r[0] === dbManager.getTodayDateString())![6]).toBe(0);
  });
});

describe("two windows of the app on one device", () => {
  it("a window that still holds the OLD Sheet link adopts the new one before syncing, and starts from a fresh checkpoint", async () => {
    const OTHER = "f".repeat(44);
    const seen: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push(JSON.parse(String(init.body)).sheetId);
      return real(url, init);
    }) as unknown as typeof fetch;
    await dbManager.addExpense("চা", 100);
    expect(await syncEngine.triggerSync()).toBe(true);
    expect(seen.at(-1)).toBe(SHEET_ID);
    expect(localStorage.getItem("madhuban_last_sync_time")).toBeTruthy();

    // the OTHER window changes the Sheet link (it only writes localStorage; this window's memory is stale)
    localStorage.setItem("madhuban_gas_url", OTHER);
    expect(await syncEngine.triggerSync()).toBe(true);
    expect(seen.at(-1)).toBe(OTHER); // this window followed
    expect(syncEngine.getEndpointUrl()).toBe(OTHER);
    expect(syncEngine.getDebugLog().some((l) => l.includes("sheet link changed"))).toBe(true);
    globalThis.fetch = real;
  });

  it("only one window syncs at a time (Web Locks): the second one skips instead of racing", async () => {
    let held = false;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: async (_name: string, _opts: unknown, cb: (l: unknown) => Promise<boolean>) => {
          if (held) return cb(null); // another window already holds the lock
          held = true;
          try { return await cb({}); } finally { held = false; }
        },
      },
    });
    try {
      // the first call holds the lock while it runs; a second call made meanwhile must skip
      const first = syncEngine.triggerSync();
      const second = await syncEngine.triggerSync();
      expect(second).toBe(false);
      await first;
      expect(syncEngine.getDebugLog().some((l) => l.includes("another window/tab"))).toBe(true);
    } finally {
      delete (navigator as any).locks;
    }
  });
});

describe("Google Sheets read quota", () => {
  it("a quiet sync cycle uses few reads, a pull cycle only a few more; background polling is throttled across windows", async () => {
    await dbManager.addExpense("চা", 100);
    expect(await syncEngine.triggerSync()).toBe(true); // warm-up: creates tabs, pushes the entry
    let reads = 0;
    const v = fake.client.spreadsheets.values as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const origGet = v.get, origBatch = v.batchGet;
    v.get = async (...a) => { reads++; return origGet(...a); };
    v.batchGet = async (...a) => { reads++; return origBatch(...a); };
    try {
      // quiet cycle: nothing pending, no pull
      reads = 0;
      expect(await syncEngine.triggerSync()).toBe(true);
      const quiet = reads;
      // pull cycle (cash / expense snapshot too)
      (syncEngine as any).lastExpensePullAt = 0;
      reads = 0;
      expect(await syncEngine.triggerSync()).toBe(true);
      const pull = reads;
      expect(quiet).toBeLessThanOrEqual(3);
      expect(pull).toBeLessThanOrEqual(5);

      // polling: another window synced a moment ago → this window's background poll is skipped (no reads at all)
      localStorage.setItem("dsp_last_sync_ts", String(Date.now()));
      reads = 0;
      expect(await syncEngine.triggerSync({ poll: true })).toBe(false);
      expect(reads).toBe(0);
      // an explicit sync (after saving something) is never throttled
      expect(await syncEngine.triggerSync()).toBe(true);
    } finally {
      v.get = origGet; v.batchGet = origBatch;
    }
  });
});
