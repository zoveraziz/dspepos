import { describe, it, expect, beforeEach, vi } from "vitest";
import { createFakeSheetsClient } from "../helpers/fake-sheets-client";

const fake = createFakeSheetsClient();
vi.mock("@/lib/sheets/auth", () => ({ getSheetsClient: async () => fake.client, isPermissionError: () => false }));

import { ensureSheets, _resetEnsureCacheForTests } from "@/lib/sheets/ensure";
import { syncExpenses, _resetExpenseEnsureCacheForTests, isExpenseMutation } from "@/lib/sheets/expense-sync";
import { clearAllData } from "@/lib/sheets/sync";
import { TABS } from "@/lib/sheets/schema";
import { dbManager } from "@/lib/db/db-client";
import { computeTodayCash, cleanExpenseText } from "@/lib/expense";

const SHEET = "fake-sheet-id";
const exp = (id: string, description: string, amount: number) => ({
  mutation_id: `m-${id}-${Math.random()}`,
  record_id: id,
  action: "INSERT" as const,
  payload: { kind: "EXPENSE", id, description, amount, date: "2026-12-12", time: "10:30:00", operator: "ম্যানেজার" },
});
const rows = () => fake._sheets.get(TABS.EXPENSE)!.rows;

describe("computeTodayCash", () => {
  it("without baki: sales − expense", () => {
    expect(computeTodayCash({ salesTotal: 10000, expenseTotal: 1300 })).toBe(8700);
  });
  it("with baki: cash sales + collected − expense (credit sales are not cash)", () => {
    expect(computeTodayCash({ salesTotal: 10000, dueSalesToday: 2000, collectedToday: 500, expenseTotal: 300 })).toBe(8200);
  });
  it("a baki given and fully paid the same day nets to the full sale", () => {
    expect(computeTodayCash({ salesTotal: 2000, dueSalesToday: 2000, collectedToday: 2000, expenseTotal: 0 })).toBe(2000);
  });
  it("can go negative (expense > cash) and rounds to 2 decimals", () => {
    expect(computeTodayCash({ salesTotal: 100, expenseTotal: 150.256 })).toBe(-50.26);
  });
});

describe("expense in the local database", () => {
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearAllData();
  });

  it("adds, lists (newest first) and deletes", async () => {
    const a = await dbManager.addExpense("দোকান ভাড়া", 5000, "অ্যাডমিন");
    const b = await dbManager.addExpense("চা-নাস্তা", 120);
    expect(a!.id.startsWith("EXP-")).toBe(true);
    const list = await dbManager.getExpenseEntries();
    expect(list.map((x) => x.description).sort()).toEqual(["চা-নাস্তা", "দোকান ভাড়া"]);
    expect(list.find((x) => x.description === "দোকান ভাড়া")!.operator).toBe("অ্যাডমিন");
    await dbManager.deleteExpense(b!.id);
    expect((await dbManager.getExpenseEntries()).map((x) => x.description)).toEqual(["দোকান ভাড়া"]);
  });

  it("rejects empty description / zero / negative / NaN amounts", async () => {
    expect(await dbManager.addExpense("   ", 100)).toBeNull();
    expect(await dbManager.addExpense("x", 0)).toBeNull();
    expect(await dbManager.addExpense("x", -5)).toBeNull();
    expect(await dbManager.addExpense("x", NaN)).toBeNull();
    expect((await dbManager.getExpenseEntries()).length).toBe(0);
  });

  it("does NOT touch sales, purchases or stock", async () => {
    await dbManager.addSale(1000);
    await dbManager.addPurchase(400, "mal");
    const before = await dbManager.getDailySummaries(0);
    await dbManager.addExpense("ভাড়া", 700);
    const after = await dbManager.getDailySummaries(0);
    expect(after).toEqual(before);
    expect((await dbManager.getTodaySales()).length).toBe(1);
    expect((await dbManager.getTodayPurchases()).length).toBe(1);
  });

  it("creates a sync mutation of kind EXPENSE (INSERT then DELETE)", async () => {
    const a = await dbManager.addExpense("ভাড়া", 700);
    await dbManager.deleteExpense(a!.id);
    const muts = (await dbManager.getPendingMutations(50)).filter((m) => m.record_id === a!.id);
    expect(muts.map((m) => m.action)).toEqual(["INSERT", "DELETE"]);
    const first = typeof muts[0].payload === "string" ? JSON.parse(muts[0].payload) : muts[0].payload;
    expect(first.kind).toBe("EXPENSE");
    expect(first.description).toBe("ভাড়া");
  });

  it("'clear all data' also clears expenses (they are part of the day's accounts)", async () => {
    await dbManager.addExpense("ভাড়া", 700);
    await dbManager.clearAllData();
    expect((await dbManager.getExpenseEntries()).length).toBe(0);
  });

  it("reconcile: Sheet snapshot wins, except ids with an unsynced local change", async () => {
    const keep = await dbManager.addExpense("local-pending", 10);
    const gone = await dbManager.addExpense("will-vanish", 20);
    const now = new Date().toISOString();
    await dbManager.reconcileExpenseSnapshot(
      [{ id: "EXP-sheet", description: "from sheet", amount: 55, date: "2026-12-12", time: "09:00:00", operator: "x", created_at: now, updated_at: now }],
      new Set([keep!.id])
    );
    const ids = (await dbManager.getExpenseEntries()).map((x) => x.id).sort();
    expect(ids).toEqual([keep!.id, "EXP-sheet"].sort());
    expect(ids).not.toContain(gone!.id);
  });
});

describe("খরচ_খাতা server sync", () => {
  beforeEach(async () => {
    fake._sheets.clear();
    _resetEnsureCacheForTests();
    _resetExpenseEnsureCacheForTests();
    await ensureSheets(SHEET);
  });

  it("recognises expense mutations; tab is created lazily (other shops never get it)", async () => {
    expect(isExpenseMutation({ payload: { kind: "EXPENSE" } })).toBe(true);
    expect(isExpenseMutation({ payload: { kind: "DUE" } })).toBe(false);
    await syncExpenses(SHEET, [], false);
    expect(fake._sheets.has(TABS.EXPENSE)).toBe(false);
    await syncExpenses(SHEET, [exp("EXP-1", "ভাড়া", 5000)], false);
    expect(rows()[0][2]).toBe("খরচের বিবরণ");
    expect(rows()[1].slice(0, 7)).toEqual(["2026-12-12", "10:30:00", "ভাড়া", 5000, "ম্যানেজার", expect.any(String), "EXP-1"]);
  });

  it("total uses a whole-column formula; INSERT is idempotent; DELETE removes the row", async () => {
    const m = exp("EXP-1", "ভাড়া", 5000);
    await syncExpenses(SHEET, [m, exp("EXP-2", "চা", 100)], false);
    await syncExpenses(SHEET, [m], false); // retried push
    expect(rows().length).toBe(3);
    expect(rows()[0].slice(8, 10)).toEqual(["মোট খরচ", "=SUM(D:D)"]);
    await syncExpenses(SHEET, [{ ...exp("EXP-1", "", 0), action: "DELETE" as const, payload: { kind: "EXPENSE", id: "EXP-1" } }], false);
    expect(rows().map((r) => r[6])).toEqual(["আইডি", "EXP-2"]);
  });

  it("returns the full snapshot (admin edits/deletes in the Sheet reach the apps)", async () => {
    await syncExpenses(SHEET, [exp("EXP-1", "ভাড়া", 5000), exp("EXP-2", "চা", 100)], false);
    rows().splice(1, 1); // admin deletes the first data row
    const snap = await syncExpenses(SHEET, [], true);
    expect(snap!.length).toBe(1);
    expect(snap![0].id).toBe(rows()[1][6]); // exactly the row still in the Sheet
  });

  it("ignores junk (no description / non-positive amount)", async () => {
    await syncExpenses(SHEET, [exp("EXP-1", "", 50), exp("EXP-2", "x", 0), exp("EXP-3", "x", -3)], false);
    expect(rows().length).toBe(1); // header only
  });

  it("'clear all data' empties the expense rows but keeps the tab", async () => {
    await syncExpenses(SHEET, [exp("EXP-1", "ভাড়া", 5000)], false);
    const auth = (await import("@/lib/sheets/settings")).readAuthConfig;
    const res = await clearAllData(SHEET, (await auth(SHEET)).adminPin);
    expect(res.ok).toBe(true);
    expect(rows().length).toBe(1);
    expect(fake._sheets.has(TABS.EXPENSE)).toBe(true);
  });

  it("clear-all on a shop with no expense tab does not create or break anything", async () => {
    const auth = (await import("@/lib/sheets/settings")).readAuthConfig;
    const res = await clearAllData(SHEET, (await auth(SHEET)).adminPin);
    expect(res.ok).toBe(true);
    expect(fake._sheets.has(TABS.EXPENSE)).toBe(false);
  });

  it("text cleaning", () => {
    expect(cleanExpenseText("  a \n\t b  ")).toBe("a b");
    expect(cleanExpenseText("x".repeat(500)).length).toBe(120);
  });
});
