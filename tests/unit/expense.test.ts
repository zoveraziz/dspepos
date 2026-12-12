import { describe, it, expect, beforeEach, vi } from "vitest";
import { createFakeSheetsClient } from "../helpers/fake-sheets-client";

const fake = createFakeSheetsClient();
vi.mock("@/lib/sheets/auth", () => ({ getSheetsClient: async () => fake.client, isPermissionError: () => false }));

import { ensureSheets, _resetEnsureCacheForTests } from "@/lib/sheets/ensure";
import { syncExpenses, _resetExpenseEnsureCacheForTests, isExpenseMutation } from "@/lib/sheets/expense-sync";
import { clearAllData } from "@/lib/sheets/sync";
import { TABS } from "@/lib/sheets/schema";
import { dbManager } from "@/lib/db/db-client";
import { computeTodayCash, computeDrawerCash, cleanExpenseText, entryKind } from "@/lib/expense";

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
  it("opening cash is part of today's cash", () => {
    expect(computeTodayCash({ openingCash: 2000, salesTotal: 100000, expenseTotal: 20000 })).toBe(82000);
    expect(computeTodayCash({ openingCash: 500, salesTotal: 10000, dueSalesToday: 2000, collectedToday: 500, expenseTotal: 300 })).toBe(8700);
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
    expect(rows()[0][2]).toBe("বিবরণ");
    expect(rows()[1].slice(0, 8)).toEqual(["2026-12-12", "10:30:00", "ভাড়া", 5000, "ম্যানেজার", expect.any(String), "EXP-1", "খরচ"]);
  });

  it("total uses a whole-column formula; INSERT is idempotent; DELETE removes the row", async () => {
    const m = exp("EXP-1", "ভাড়া", 5000);
    await syncExpenses(SHEET, [m, exp("EXP-2", "চা", 100)], false);
    await syncExpenses(SHEET, [m], false); // retried push
    expect(rows().length).toBe(3);
    expect(rows()[0].slice(9, 15)).toEqual([
      "মোট খরচ", '=SUMIF(H:H,"খরচ",D:D)', "ড্রয়ারের বাইরে", '=SUMIF(H:H,"ড্রয়ারের বাইরে",D:D)', "ড্রয়ারে ফেরত", '=SUMIF(H:H,"ড্রয়ারে ফেরত",D:D)',
    ]);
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

describe("drawer cash", () => {
  it("cash (incl. opening) − out today + returned today (earlier-day outflows are not subtracted again)", () => {
    expect(computeDrawerCash({ todayCash: 80000, outToday: 10000, returnedToday: 0 })).toBe(70000);
    expect(computeDrawerCash({ todayCash: 85000, outToday: 10000, returnedToday: 4000 })).toBe(79000);
  });
  it("kinds come from the id prefix", () => {
    expect(entryKind("EXP-1")).toBe("EXPENSE");
    expect(entryKind("OUT-1")).toBe("OUT");
    expect(entryKind("RET-1")).toBe("RETURN");
    expect(entryKind("OPN-1")).toBe("OPENING");
    expect(entryKind("DUE-1")).toBeNull();
  });
});

describe("cash-out / return / opening entries", () => {
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearAllData();
  });
  it("are stored with the right prefix and never look like expenses", async () => {
    const out = await dbManager.addCashEntry("OUT", "মালিককে বিকাশ", 10000);
    const ret = await dbManager.addCashEntry("RETURN", "ফেরত", 4000);
    expect(out!.id.startsWith("OUT-")).toBe(true);
    expect(ret!.id.startsWith("RET-")).toBe(true);
    expect((await dbManager.getExpenseEntries()).filter((x) => entryKind(x.id) === "EXPENSE").length).toBe(0);
  });
  it("setOpeningCash keeps exactly one opening entry per day", async () => {
    await dbManager.setOpeningCash(1000);
    await dbManager.setOpeningCash(2500);
    const opn = (await dbManager.getExpenseEntries()).filter((x) => x.id.startsWith("OPN-"));
    expect(opn.map((x) => x.amount)).toEqual([2500]);
    expect(await dbManager.setOpeningCash(0)).toBeNull();
  });
});

describe("খরচ_খাতা: kinds and old-tab upgrade", () => {
  beforeEach(async () => {
    fake._sheets.clear();
    _resetEnsureCacheForTests();
    _resetExpenseEnsureCacheForTests();
    await ensureSheets(SHEET);
  });
  it("writes the kind label so each total adds up only its own kind", async () => {
    await syncExpenses(SHEET, [exp("EXP-1", "ভাড়া", 100), exp("OUT-1", "বিকাশ", 500), exp("RET-1", "ফেরত", 200), exp("OPN-1", "শুরুর ক্যাশ", 1000)], false);
    const kinds = Object.fromEntries(rows().slice(1).map((r) => [r[6], r[7]]));
    expect(kinds).toEqual({ "EXP-1": "খরচ", "OUT-1": "ড্রয়ারের বাইরে", "RET-1": "ড্রয়ারে ফেরত", "OPN-1": "শুরুর ক্যাশ" });
  });
  it("a tab made by the first version (7 columns, old totals) is upgraded in place", async () => {
    await syncExpenses(SHEET, [exp("EXP-1", "ভাড়া", 100)], false);
    const t = fake._sheets.get(TABS.EXPENSE)!;
    t.rows[0] = t.rows[0].slice(0, 7); // drop the ধরন header
    t.rows[0][8] = "মোট খরচ"; t.rows[0][9] = "=SUM(D:D)";
    t.rows[1] = t.rows[1].slice(0, 7); // and the label of the existing row
    _resetExpenseEnsureCacheForTests();
    await syncExpenses(SHEET, [], true);
    expect(rows()[0][7]).toBe("ধরন");
    expect(rows()[1][7]).toBe("খরচ");
    expect(rows()[0][10]).toBe('=SUMIF(H:H,"খরচ",D:D)');
    expect(rows()[0][8]).toBeFalsy(); // the old, now-wrong "মোট খরচ" =SUM(D:D) is gone
    expect(rows()[0][9]).toBeTruthy(); // J1 = new first label
  });
});

import { makeOutText, parseOutText, retLoanId, repaymentId, buildLoans } from "@/lib/expense";
describe("ক্যাশ সামারী helpers", () => {
  it("name ‖ details round-trips; separator characters are stripped; long text is capped", () => {
    expect(makeOutText("মালিক", "বিকাশে")).toBe("মালিক ‖ বিকাশে");
    expect(parseOutText("মালিক ‖ বিকাশে")).toEqual({ name: "মালিক", detail: "বিকাশে" });
    expect(parseOutText("পুরোনো লেখা")).toEqual({ name: "", detail: "পুরোনো লেখা" });
    expect(makeOutText("ক ‖ খ", "গ‖ঘ")).not.toMatch(/‖.*‖/);
    expect(makeOutText("মালিক", "")).toBe("মালিক");
    expect(makeOutText("x".repeat(100), "y".repeat(200)).length).toBeLessThanOrEqual(30 + 3 + 80);
  });
  it("repayment ids point at their cash-out entry; standalone returns do not", () => {
    const id = repaymentId("OUT-abc", "uuid1");
    expect(id).toBe("RET-abc.uuid1");
    expect(retLoanId(id)).toBe("OUT-abc");
    expect(retLoanId("RET-legacy-uuid")).toBeNull();
    expect(retLoanId("EXP-1.2")).toBeNull();
  });
  it("buildLoans: paid / remaining per entry, payments oldest first, legacy returns kept apart", () => {
    const r = (id: string, description: string, amount: number, date: string, time = "10:00:00") => ({ id, description, amount, date, time });
    const { loans, legacyReturns } = buildLoans([
      r("RET-a.2", "ক", 300, "2026-12-12"),
      r("RET-a.1", "ক", 200, "2026-12-11"),
      r("OUT-a", "ক ‖ নগদ", 1000, "2026-12-10"),
      r("OUT-b", "খ ‖ বিকাশ", 50, "2026-12-12"),
      r("RET-old-1", "পুরোনো", 70, "2026-12-09"),
    ]);
    expect(loans.length).toBe(2);
    const a = loans.find((l) => l.id === "OUT-a")!;
    expect([a.paid, a.remaining, a.payments.map((p) => p.amount)]).toEqual([500, 500, [200, 300]]);
    expect(loans.find((l) => l.id === "OUT-b")!.remaining).toBe(50);
    expect(legacyReturns.map((x) => x.id)).toEqual(["RET-old-1"]);
  });
});
