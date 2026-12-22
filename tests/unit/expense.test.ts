import { describe, it, expect, beforeEach, vi } from "vitest";
import { createFakeSheetsClient } from "../helpers/fake-sheets-client";

const fake = createFakeSheetsClient();
vi.mock("@/lib/sheets/auth", () => ({ getSheetsClient: async () => fake.client, isPermissionError: () => false }));

import { ensureSheets, _resetEnsureCacheForTests } from "@/lib/sheets/ensure";
import { syncExpenses, _resetExpenseEnsureCacheForTests, isExpenseMutation } from "@/lib/sheets/expense-sync";
import { clearAllData } from "@/lib/sheets/sync";
import { TABS } from "@/lib/sheets/schema";
import { dbManager } from "@/lib/db/db-client";
import { computeHandCash, handCashFromData, cleanExpenseText, entryKind } from "@/lib/expense";

const SHEET = "fake-sheet-id";
const exp = (id: string, description: string, amount: number) => ({
  mutation_id: `m-${id}-${Math.random()}`,
  record_id: id,
  action: "INSERT" as const,
  payload: { kind: "EXPENSE", id, description, amount, date: "2026-12-12", time: "10:30:00", operator: "ম্যানেজার" },
});
const rows = () => fake._sheets.get(TABS.EXPENSE)!.rows;

describe("computeHandCash (running balance)", () => {
  it("opening + sales − expense − out + returned", () => {
    expect(computeHandCash({ openingCash: 2000, sales: 100000, expenses: 20000, out: 10000, returned: 0 })).toBe(72000);
    expect(computeHandCash({ openingCash: 2000, sales: 100000, expenses: 20000, out: 10000, returned: 4000 })).toBe(76000);
  });
  it("baki: credit sales are not cash, collections are", () => {
    expect(computeHandCash({ openingCash: 500, sales: 10000, creditSales: 2000, collected: 500, expenses: 300, out: 0, returned: 0 })).toBe(8700);
  });
  it("can go negative and rounds to 2 decimals", () => {
    expect(computeHandCash({ openingCash: 0, sales: 100, expenses: 150.256, out: 0, returned: 0 })).toBe(-50.26);
  });
});

describe("handCashFromData: carries over day after day, starts at the opening cash's date", () => {
  const e = (id: string, amount: number, date: string, at = "2026-12-10T01:00:00.000Z") => ({ id, amount, date, created_at: at });
  it("nothing resets at the end of a day", () => {
    const r = handCashFromData({
      entries: [e("OPN-1", 1000, "2026-12-10"), e("EXP-1", 200, "2026-12-10"), e("EXP-2", 100, "2026-12-11")],
      salesByDate: [{ date: "2026-12-10", total: 5000 }, { date: "2026-12-11", total: 3000 }, { date: "2026-12-12", total: 0 }],
      dues: [], dueOn: false,
    });
    expect(r.handCash).toBe(8700); // 1000 + 8000 − 300 (yesterday's cash is still in hand today)
    expect(r.openingCash).toBe(1000);
    expect(r.sinceDate).toBe("2026-12-10");
  });
  it("cash out reduces it (even from an earlier day); money coming back adds it again on any later day", () => {
    const base = [e("OPN-1", 1000, "2026-12-10"), e("OUT-a", 400, "2026-12-10")];
    const sales = [{ date: "2026-12-10", total: 0 }];
    expect(handCashFromData({ entries: base, salesByDate: sales, dues: [], dueOn: false }).handCash).toBe(600);
    expect(handCashFromData({ entries: [...base, e("RET-a.1", 150, "2026-12-12")], salesByDate: sales, dues: [], dueOn: false }).handCash).toBe(750);
  });
  it("sales before the opening cash date are not counted; no opening cash = everything counts", () => {
    const sales = [{ date: "2026-12-09", total: 9999 }, { date: "2026-12-10", total: 100 }];
    expect(handCashFromData({ entries: [e("OPN-1", 50, "2026-12-10")], salesByDate: sales, dues: [], dueOn: false }).handCash).toBe(150);
    expect(handCashFromData({ entries: [], salesByDate: sales, dues: [], dueOn: false }).handCash).toBe(10099);
  });
  it("baki: credit sales from the start date are taken off, collections (any due) added", () => {
    const r = handCashFromData({
      entries: [e("OPN-1", 500, "2026-12-10")],
      salesByDate: [{ date: "2026-12-10", total: 10000 }],
      dues: [
        { amount: 2000, date: "2026-12-10", payments: [] },
        { amount: 700, date: "2026-12-01", payments: [{ amount: 300, at: "2026-12-11 09:00:00" }, { amount: 100, at: "2026-12-05 09:00:00" }] },
      ],
      dueOn: true,
    });
    expect(r.handCash).toBe(8800); // 500 + (10000 − 2000) + 300 (the 100 paid before the opening date is not counted)
  });
  it("the newest opening entry wins", () => {
    const r = handCashFromData({ entries: [e("OPN-1", 100, "2026-12-10", "2026-12-10T01:00:00Z"), e("OPN-2", 900, "2026-12-10", "2026-12-10T02:00:00Z")], salesByDate: [], dues: [], dueOn: false });
    expect(r.openingCash).toBe(900);
  });
});

describe("expense in the local database", () => {
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearEverything();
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
    await dbManager.clearEverything();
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
    // label in row 1, the amount (formula) right UNDER it in row 2 (খরচ_খাতা totals only the expenses)
    expect(rows()[0].slice(9, 15)).toEqual(["মোট খরচ", "", "", "", "", ""]);
    const formulas = ['=SUMIF(H:H,"খরচ",D:D)'];
    expect(rows()[1].slice(9, 10)).toEqual(formulas);
    await syncExpenses(SHEET, [{ ...exp("EXP-1", "", 0), action: "DELETE" as const, payload: { kind: "EXPENSE", id: "EXP-1" } }], false);
    expect(rows().map((r) => r[6])).toEqual(["আইডি", "EXP-2"]);
    // deleting the FIRST data row must not take the totals with it (rows are deleted inside A:H only)
    expect(rows()[0].slice(9, 10)).toEqual(["মোট খরচ"]);
    expect(rows()[1].slice(9, 10)).toEqual(formulas);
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
    expect(rows().slice(1).filter((r) => r[6]).length).toBe(0); // no data rows
  });

  it("'clear all data' empties the expense rows but keeps the tab", async () => {
    await syncExpenses(SHEET, [exp("EXP-1", "ভাড়া", 5000)], false);
    const auth = (await import("@/lib/sheets/settings")).readAuthConfig;
    const res = await clearAllData(SHEET, (await auth(SHEET)).adminPin);
    expect(res.ok).toBe(true);
    expect(rows().slice(1).filter((r) => r[6]).length).toBe(0);
    expect(rows()[1][9]).toBe('=SUMIF(H:H,"খরচ",D:D)'); // the total under its label survives
    expect(fake._sheets.has(TABS.EXPENSE)).toBe(true);
  });

  it("'clear all data' empties both খরচ_খাতা and ক্যাশ_সামারী while keeping headers & formulas", async () => {
    await syncExpenses(SHEET, [exp("EXP-1", "ভাড়া", 5000), exp("OPN-1", "শুরুর ক্যাশ", 100000), exp("RCV-1", "মাসুদ সাহেব", 50000), exp("OUT-1", "মালিক", 300)], false);
    const auth = (await import("@/lib/sheets/settings")).readAuthConfig;
    expect((await clearAllData(SHEET, (await auth(SHEET)).adminPin)).ok).toBe(true);
    expect(rows().slice(1).filter((r) => r[6]).length).toBe(0);
    const cash = fake._sheets.get(TABS.CASH)!.rows;
    expect(cash.slice(1).filter((r) => r[6]).length).toBe(0);
    expect(cash[1][9]).toBe('=SUMIF(H:H,"ড্রয়ারের বাইরে",D:D)'); // row 2 formulas survive
    const snap = await syncExpenses(SHEET, [], true);
    expect(snap!.length).toBe(0);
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

describe("entry kinds", () => {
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
    await dbManager.clearEverything();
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
    // expenses stay in খরচ_খাতা; opening cash / cash taken out / back go to their own tab ক্যাশ_সামারী
    const kinds = Object.fromEntries(rows().slice(1).filter((r) => r[6]).map((r) => [r[6], r[7]]));
    expect(kinds).toEqual({ "EXP-1": "খরচ" });
    const cash = fake._sheets.get(TABS.CASH)!.rows;
    expect(Object.fromEntries(cash.slice(1).filter((r) => r[6]).map((r) => [r[6], r[7]]))).toEqual({
      "OUT-1": "ড্রয়ারের বাইরে", "RET-1": "ড্রয়ারে ফেরত", "OPN-1": "শুরুর ক্যাশ",
    });
    expect(cash[0].slice(0, 8)).toEqual(["তারিখ", "সময়", "নাম / বিবরণ", "টাকা (৳)", "অপারেটর", "আপডেট সময়", "আইডি", "ধরন"]);
    // totals under their labels in ক্যাশ_সামারী
    expect(cash[0].slice(9, 13)).toEqual(["ড্রয়ারের বাইরে", "ড্রয়ারে ফেরত", "শুরুর পাওনা", "পাওনা আদায়"]);
    expect(cash[1].slice(9, 13)).toEqual(['=SUMIF(H:H,"ড্রয়ারের বাইরে",D:D)', '=SUMIF(H:H,"ড্রয়ারে ফেরত",D:D)', '=SUMIF(H:H,"শুরুর পাওনা",D:D)', '=SUMIF(H:H,"পাওনা আদায়",D:D)']);
  });
  it("a tab with the side-by-side totals (previous layout) is moved to label-over-amount; M:O blanked", async () => {
    await syncExpenses(SHEET, [exp("EXP-1", "ভাড়া", 100)], false);
    const t = fake._sheets.get(TABS.EXPENSE)!;
    t.rows[0][9] = "মোট খরচ"; t.rows[0][10] = '=SUMIF(H:H,"খরচ",D:D)'; t.rows[0][11] = "ড্রয়ারের বাইরে";
    t.rows[0][12] = '=SUMIF(H:H,"ড্রয়ারের বাইরে",D:D)'; t.rows[0][13] = "ড্রয়ারে ফেরত"; t.rows[0][14] = '=SUMIF(H:H,"ড্রয়ারে ফেরত",D:D)';
    t.rows[1][9] = undefined; t.rows[1][10] = undefined; t.rows[1][11] = undefined;
    _resetExpenseEnsureCacheForTests();
    await syncExpenses(SHEET, [], true);
    expect(rows()[0].slice(9, 15)).toEqual(["মোট খরচ", "", "", "", "", ""]); // (old M:O and the other labels are blanked)
    expect(rows()[1].slice(9, 10)).toEqual(['=SUMIF(H:H,"খরচ",D:D)']);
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
    expect(rows()[0][8]).toBeFalsy(); // the old, now-wrong "মোট খরচ" =SUM(D:D) is gone
    expect(rows()[0].slice(9, 10)).toEqual(["মোট খরচ"]); // label in row 1
    expect(rows()[1][9]).toBe('=SUMIF(H:H,"খরচ",D:D)'); // amount under the label
  });
});

import { makeOutText, parseOutText, retLoanId, repaymentId, buildLoans, buildReceivables, extractCashPerson, formatCashPersonLabel, buildCashPeople, resolveCashPersonCode } from "@/lib/expense";
describe("ক্যাশ সামারী helpers", () => {
  it("name ‖ details round-trips; separator characters are stripped; long text is capped", () => {
    expect(makeOutText("মালিক", "বিকাশে")).toBe("মালিক ‖ বিকাশে");
    expect(parseOutText("মালিক ‖ বিকাশে")).toEqual({ name: "মালিক", detail: "বিকাশে", code: "" });
    expect(parseOutText("পুরোনো লেখা")).toEqual({ name: "", detail: "পুরোনো লেখা", code: "" });
    expect(makeOutText("মালিক", "বিকাশে", "1001")).toBe("মালিক [#1001] ‖ বিকাশে");
    expect(parseOutText("মালিক [#1001] ‖ বিকাশে")).toEqual({ name: "মালিক", detail: "বিকাশে", code: "1001" });
    expect(parseOutText("মালিক [#1001]")).toEqual({ name: "", detail: "মালিক", code: "1001" });
    expect(extractCashPerson("মোহাম্মদ আলী বাদশা [#১০০২]")).toEqual({ name: "মোহাম্মদ আলী বাদশা", code: "1002" });
    expect(formatCashPersonLabel("মোহাম্মদ আলী বাদশা [#1001]", "1001")).toBe("মোহাম্মদ আলী বাদশা [#1001]");
    expect(makeOutText("ক ‖ খ", "গ‖ঘ")).not.toMatch(/‖.*‖/);
    expect(makeOutText("মালিক", "")).toBe("মালিক");
    const longText = makeOutText("x".repeat(100), "y".repeat(200), "1009");
    expect(longText.length).toBeLessThanOrEqual(120);
    expect(longText).toContain("[#1009]");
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

  it("buildCashPeople groups repeat entries across days with sequential 4-digit IDs and separate OUT/RCV namespaces", () => {
    const r = (id: string, description: string, amount: number, date: string, time = "10:00:00") => ({ id, description, amount, date, time });
    const outRows = [
      r("OUT-1", "মোহাম্মদ আলী বাদশা", 5000, "2026-12-10", "09:00:00"),
      r("OUT-2", "মোহাম্মদ আলী বাদশা", 5000, "2026-12-10", "16:00:00"),
      r("OUT-3", "মোহাম্মদ আলী বাদশা", 5000, "2026-12-11", "11:00:00"),
      r("OUT-4", "মোহাম্মদ আলী বাদশা", 10000, "2026-12-12", "12:00:00"),
      r("OUT-5", "করিম উদ্দিন", 2000, "2026-12-11", "15:00:00"),
      r("RET-1.p1", "মোহাম্মদ আলী বাদশা", 4000, "2026-12-12", "18:00:00"),
    ];
    const rcvRows = [
      r("RCV-1", "মাসুদ সাহেব", 15000, "2026-12-10", "10:00:00"),
    ];
    const { loans } = buildLoans(outRows);
    const outLedger = buildCashPeople(loans, "out");
    expect(outLedger.people.length).toBe(2);
    const badsha = outLedger.people.find((p) => p.name === "মোহাম্মদ আলী বাদশা")!;
    const karim = outLedger.people.find((p) => p.name === "করিম উদ্দিন")!;
    expect(badsha.code).toBe("1001");
    expect(badsha.entryCount).toBe(4);
    expect(badsha.totalTaken).toBe(25000);
    expect(badsha.totalPaid).toBe(4000);
    expect(badsha.remaining).toBe(21000);
    expect(badsha.timeline.length).toBe(5);
    expect(badsha.timeline[0].kind).toBe("PAYMENT");
    expect(karim.code).toBe("1002");
    expect(resolveCashPersonCode(loans, "মোহাম্মদ আলী বাদশা")).toBe("1001");
    expect(resolveCashPersonCode(loans, "নতুন ব্যক্তি")).toBe("1003");

    const recvLedger = buildCashPeople(buildReceivables(rcvRows), "receivable");
    expect(recvLedger.people[0].code).toBe("1001");
    expect(recvLedger.people[0].name).toBe("মাসুদ সাহেব");
  });
});

describe("old cash rows in খরচ_খাতা move to ক্যাশ_সামারী (so the Sheet's totals count them)", () => {
  beforeEach(async () => {
    fake._sheets.clear();
    _resetEnsureCacheForTests();
    _resetExpenseEnsureCacheForTests();
    await ensureSheets(SHEET);
  });
  it("a cash-out / opening cash written into খরচ_খাতা by an older version is moved; expenses stay; idempotent; nothing lost", async () => {
    // an older version wrote everything into খরচ_খাতা
    await syncExpenses(SHEET, [exp("EXP-1", "চা", 100)], false);
    const t = fake._sheets.get(TABS.EXPENSE)!;
    t.rows.push(["2026-12-13", "03:37:28", "monai", 100, "অ্যাডমিন", "2026-12-12T21:37:29.824Z", "OUT-old", "ড্রয়ারের বাইরে"]);
    t.rows.push(["2026-12-13", "04:44:50", "শুরুর ক্যাশ", 500000, "অ্যাডমিন", "2026-12-12T22:44:50.849Z", "OPN-old", "শুরুর ক্যাশ"]);
    _resetExpenseEnsureCacheForTests();

    const snap = await syncExpenses(SHEET, [], true);
    expect(snap!.map((x) => x.id).sort()).toEqual(["EXP-1", "OPN-old", "OUT-old"]); // the app still sees all three
    const expRows = fake._sheets.get(TABS.EXPENSE)!.rows.slice(1).filter((r) => r[6]);
    expect(expRows.map((r) => r[6])).toEqual(["EXP-1"]);
    const cash = fake._sheets.get(TABS.CASH)!.rows;
    expect(cash.slice(1).filter((r) => r[6]).map((r) => [r[6], r[3], r[7]]).sort()).toEqual([
      ["OPN-old", 500000, "শুরুর ক্যাশ"],
      ["OUT-old", 100, "ড্রয়ারের বাইরে"],
    ]);
    // the totals in ক্যাশ_সামারী now cover them (formulas sit under their labels)
    expect(cash[0].slice(9, 13)).toEqual(["ড্রয়ারের বাইরে", "ড্রয়ারে ফেরত", "শুরুর পাওনা", "পাওনা আদায়"]);
    expect(cash[1][9]).toBe('=SUMIF(H:H,"ড্রয়ারের বাইরে",D:D)');

    // running it again changes nothing (no duplicates)
    _resetExpenseEnsureCacheForTests();
    const snap2 = await syncExpenses(SHEET, [], true);
    expect(snap2!.map((x) => x.id).sort()).toEqual(["EXP-1", "OPN-old", "OUT-old"]);
    expect(fake._sheets.get(TABS.CASH)!.rows.slice(1).filter((r) => r[6]).length).toBe(2);
  });
});

describe("deleting the opening cash removes every copy of it", () => {
  it("an old duplicate does not 'come back' as the opening cash", async () => {
    await dbManager.init();
    await dbManager.clearEverything();
    const a = await dbManager.addCashEntry("OPENING", "শুরুর ক্যাশ", 500000);
    const b = await dbManager.addCashEntry("OPENING", "শুরুর ক্যাশ", 500000); // a duplicate, e.g. from a second window
    expect((await dbManager.getExpenseEntries()).filter((x) => x.id.startsWith("OPN-")).length).toBe(2);
    await dbManager.deleteExpense(b!.id);
    expect((await dbManager.getExpenseEntries()).filter((x) => x.id.startsWith("OPN-")).length).toBe(0);
    void a;
  });
});

import { previousDateString, dayCashSummary } from "@/lib/expense";
describe("previousDateString and dayCashSummary (ক্লোজিং ক্যাশ / ওপেনিং ক্যাশ)", () => {
  it("previousDateString steps back one calendar day across month, leap-year, and year boundaries", () => {
    expect(previousDateString("2026-12-13")).toBe("2026-12-12");
    expect(previousDateString("2026-03-01")).toBe("2026-02-28");
    expect(previousDateString("2024-03-01")).toBe("2024-02-29");
    expect(previousDateString("2026-01-01")).toBe("2025-12-31");
    expect(previousDateString("")).toBe("");
  });

  it("dayCashSummary carries forward Cash & Hand Cash cumulatively from OPN date; keeps single-day fields separate", () => {
    const res = dayCashSummary({
      date: "2026-12-12",
      entries: [
        { id: "EXP-1", amount: 100, date: "2026-12-12", created_at: "2026-12-12T10:00:00Z" },
        { id: "OUT-1", amount: 200, date: "2026-12-12", created_at: "2026-12-12T11:00:00Z" },
        { id: "RET-1", amount: 50, date: "2026-12-12", created_at: "2026-12-12T12:00:00Z" },
        { id: "OPN-1", amount: 50000, date: "2026-12-12", created_at: "2026-12-12T08:00:00Z" },
        { id: "RCV-1", amount: 10000, date: "2026-12-12", created_at: "2026-12-12T08:30:00Z" },
        { id: "RCP-1.1", amount: 9000, date: "2026-12-12", created_at: "2026-12-12T09:00:00Z" },
        // Before OPN-1 date (2026-12-12) -> excluded once Opening Cash is set so no double counting
        { id: "EXP-prev", amount: 400, date: "2026-12-11", created_at: "2026-12-11T10:00:00Z" },
        // Future date (2026-12-13) -> excluded from 2026-12-12
        { id: "EXP-today", amount: 300, date: "2026-12-13", created_at: "2026-12-13T10:00:00Z" },
      ],
      salesByDate: [
        { date: "2026-12-11", total: 9999 },
        { date: "2026-12-12", total: 1500 },
        { date: "2026-12-13", total: 888 },
      ],
      dues: [
        { amount: 200, date: "2026-12-12", payments: [{ amount: 50, at: "2026-12-12 14:00:00" }, { amount: 100, at: "2026-12-13 10:00:00" }] },
      ],
      dueOn: true,
    });
    // openingCash = 50000 + 9000 = 59000; receivableRemaining = 10000 - 9000 = 1000
    // cash = 59000 + 1000 + 1500 - 100 = 61400
    // handCash = 61400 - 1000 (unpaid recv) - 200 (due) + 50 (collected) - 200 (out) + 50 (ret) = 60100
    expect(res.openingCash).toBe(59000);
    expect(res.receivableCollected).toBe(9000);
    expect(res.receivableRemaining).toBe(1000);
    expect(res.cash).toBe(61400);
    expect(res.handCash).toBe(60100);
    expect(res.creditSales).toBe(200);
    expect(res.collected).toBe(50);
    expect(res.date).toBe("2026-12-12");

    // dueOn = false: ignores dues completely -> cash = 1500 - 100 = 1400; handCash = 1400 - 200 + 50 = 1250
    const resNoDue = dayCashSummary({
      date: "2026-12-12",
      entries: [
        { id: "EXP-1", amount: 100, date: "2026-12-12", created_at: "2026-12-12T10:00:00Z" },
        { id: "OUT-1", amount: 200, date: "2026-12-12", created_at: "2026-12-12T11:00:00Z" },
        { id: "RET-1", amount: 50, date: "2026-12-12", created_at: "2026-12-12T12:00:00Z" },
      ],
      salesByDate: [{ date: "2026-12-12", total: 1500 }],
      dues: [{ amount: 200, date: "2026-12-12", payments: [] }],
      dueOn: false,
    });
    expect(resNoDue.cash).toBe(1400);
    expect(resNoDue.handCash).toBe(1250);
  });

  it("owner example: 22nd closing cash 58000 / handCash 54000 carries straight into 23rd at 12:01 AM; repaying prior due & out brings handCash up to 58000", () => {
    const entriesDay22 = [
      { id: "OPN-1", description: "শুরুর ক্যাশ", amount: 50000, date: "2026-12-22", time: "09:00:00", created_at: "2026-12-22T09:00:00Z" },
      { id: "EXP-1", description: "খরচ", amount: 2000, date: "2026-12-22", time: "12:00:00", created_at: "2026-12-22T12:00:00Z" },
      { id: "OUT-1", description: "মালিক", amount: 1000, date: "2026-12-22", time: "15:00:00", created_at: "2026-12-22T15:00:00Z" },
    ];
    const salesDay22 = [{ date: "2026-12-22", total: 10000 }];
    const duesDay22 = [{ amount: 3000, date: "2026-12-22", payments: [] as { amount: number; at: string }[] }];

    const d22 = dayCashSummary({ date: "2026-12-22", entries: entriesDay22, salesByDate: salesDay22, dues: duesDay22, dueOn: true });
    expect(d22.cash).toBe(58000);
    expect(d22.handCash).toBe(54000);

    // 12:01 AM on 23rd (zero new entries): Cash & Hand Cash start at 58000 & 54000; single-day metrics reset to 0
    const d23Start = dayCashSummary({ date: "2026-12-23", entries: entriesDay22, salesByDate: salesDay22, dues: duesDay22, dueOn: true });
    expect(d23Start.cash).toBe(58000);
    expect(d23Start.handCash).toBe(54000);
    expect(d23Start.salesPart).toBe(0);
    expect(d23Start.expenses).toBe(0);
    expect(d23Start.creditSales).toBe(0);
    expect(d23Start.out).toBe(0);

    // On 23rd, customer pays back 3000 due and owner returns 1000 cash-out -> handCash climbs to 58000 matching cash!
    const d23Settled = dayCashSummary({
      date: "2026-12-23",
      entries: [...entriesDay22, { id: "RET-1.1", description: "মালিক", amount: 1000, date: "2026-12-23", time: "10:00:00", created_at: "2026-12-23T10:00:00Z" }],
      salesByDate: salesDay22,
      dues: [{ amount: 3000, date: "2026-12-22", payments: [{ amount: 3000, at: "2026-12-23 11:00:00" }] }],
      dueOn: true,
    });
    expect(d23Settled.cash).toBe(58000);
    expect(d23Settled.handCash).toBe(58000);
    expect(d23Settled.collected).toBe(3000);
    expect(d23Settled.returned).toBe(1000);
  });

  it("owner example: opening 50000, sale 1000, receivable paid 1000, out 1000, expense 500 -> cash 51500, handCash 50500; carries forward to next day", () => {
    const entries = [
      { id: "OPN-1", description: "শুরুর ক্যাশ", amount: 50000, date: "2026-12-21", time: "09:00:00", created_at: "2026-12-21T09:00:00Z" },
      { id: "RCV-k", description: "করিম উদ্দিন", amount: 1000, date: "2026-12-21", time: "09:10:00", created_at: "2026-12-21T09:10:00Z" },
      { id: "RCP-k.1", description: "করিম উদ্দিন", amount: 1000, date: "2026-12-21", time: "11:00:00", created_at: "2026-12-21T11:00:00Z" },
      { id: "OUT-1", description: "মালিক", amount: 1000, date: "2026-12-21", time: "12:00:00", created_at: "2026-12-21T12:00:00Z" },
      { id: "EXP-1", description: "খরচ", amount: 500, date: "2026-12-21", time: "13:00:00", created_at: "2026-12-21T13:00:00Z" },
    ];
    const d1 = dayCashSummary({
      date: "2026-12-21",
      entries,
      salesByDate: [{ date: "2026-12-21", total: 1000 }],
      dues: [],
      dueOn: false,
    });
    expect(d1.openingCash).toBe(51000);
    expect(d1.receivableCollected).toBe(1000);
    expect(d1.cash).toBe(51500);
    expect(d1.handCash).toBe(50500);

    // Next day (+2000 sale): cash = 51500 + 2000 = 53500; handCash = 50500 + 2000 = 52500
    const d2 = dayCashSummary({
      date: "2026-12-22",
      entries,
      salesByDate: [{ date: "2026-12-21", total: 1000 }, { date: "2026-12-22", total: 2000 }],
      dues: [],
      dueOn: false,
    });
    expect(d2.openingCash).toBe(51000);
    expect(d2.receivableCollected).toBe(0);
    expect(d2.salesPart).toBe(2000);
    expect(d2.cash).toBe(53500);
    expect(d2.handCash).toBe(52500);
  });

  it("owner example: sales 100, expense 20, credit sales 10 -> cash 80, handCash 70; +50 collected -> cash 80, handCash 120", () => {
    const r1 = dayCashSummary({
      date: "2026-12-15",
      entries: [{ id: "EXP-1", amount: 20, date: "2026-12-15", created_at: "2026-12-15T10:00:00Z" }],
      salesByDate: [{ date: "2026-12-15", total: 100 }],
      dues: [{ amount: 10, date: "2026-12-15", payments: [] }],
      dueOn: true,
    });
    expect(r1.cash).toBe(80);
    expect(r1.handCash).toBe(70);
    expect(r1.creditSales).toBe(10);

    const r2 = dayCashSummary({
      date: "2026-12-15",
      entries: [{ id: "EXP-1", amount: 20, date: "2026-12-15", created_at: "2026-12-15T10:00:00Z" }],
      salesByDate: [{ date: "2026-12-15", total: 100 }],
      dues: [{ amount: 10, date: "2026-12-15", payments: [{ amount: 50, at: "2026-12-15 11:00:00" }] }],
      dueOn: true,
    });
    expect(r2.cash).toBe(80);
    expect(r2.handCash).toBe(120);
  });

  it("owner example: opening 250000 + receivable 100000 + sale 10000 -> cash 360000, handCash 260000; partial/full collection keeps cash 360000 and grows handCash", () => {
    const base = [
      { id: "OPN-1", description: "শুরুর ক্যাশ", amount: 250000, date: "2026-12-22", time: "09:00:00", created_at: "2026-12-22T09:00:00Z" },
      { id: "RCV-1", description: "করিম [#1001]", amount: 100000, date: "2026-12-22", time: "09:05:00", created_at: "2026-12-22T09:05:00Z" },
    ];
    const s1 = dayCashSummary({ date: "2026-12-22", entries: base, salesByDate: [{ date: "2026-12-22", total: 10000 }], dues: [], dueOn: false });
    expect([s1.openingCash, s1.receivableRemaining, s1.cash, s1.handCash]).toEqual([250000, 100000, 360000, 260000]);

    // 40000 paid from receivable -> cash stays 360000, handCash becomes 300000, openingCash becomes 290000
    const s2 = dayCashSummary({
      date: "2026-12-22",
      entries: [...base, { id: "RCP-1.1", description: "করিম", amount: 40000, date: "2026-12-22", time: "12:00:00", created_at: "2026-12-22T12:00:00Z" }],
      salesByDate: [{ date: "2026-12-22", total: 10000 }],
      dues: [],
      dueOn: false,
    });
    expect([s2.openingCash, s2.receivableRemaining, s2.cash, s2.handCash]).toEqual([290000, 60000, 360000, 300000]);

    // Remaining 60000 paid -> cash stays 360000, handCash becomes 360000, openingCash becomes 350000
    const s3 = dayCashSummary({
      date: "2026-12-22",
      entries: [
        ...base,
        { id: "RCP-1.1", description: "করিম", amount: 40000, date: "2026-12-22", time: "12:00:00", created_at: "2026-12-22T12:00:00Z" },
        { id: "RCP-1.2", description: "করিম", amount: 60000, date: "2026-12-22", time: "15:00:00", created_at: "2026-12-22T15:00:00Z" },
      ],
      salesByDate: [{ date: "2026-12-22", total: 10000 }],
      dues: [],
      dueOn: false,
    });
    expect([s3.openingCash, s3.receivableRemaining, s3.cash, s3.handCash]).toEqual([350000, 0, 360000, 360000]);
  });
});
