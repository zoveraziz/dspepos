// "দৈনিক খরচ" (Daily Expense) helpers shared by the browser DB layer, the Sheets sync and the UI.
// An expense is its own record; it never touches sales, purchases or stock — it only reduces
// the day's cash ("আজকের ক্যাশ").

export const MAX_EXPENSE_DESC_LENGTH = 120;

export function cleanExpenseText(text: unknown): string {
  return String(text ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_EXPENSE_DESC_LENGTH);
}

// One table / one Sheet tab holds four kinds of rows, told apart by the id prefix:
//   EXP-  খরচ (expense: counted in "আজকের মোট খরচ")
//   OUT-  ড্রয়ারের বাইরে (cash left the drawer — e.g. sent to the owner by bKash: NOT an expense)
//   RET-  ড্রয়ারে ফেরত (that cash came back)
//   OPN-  শুরুর ক্যাশ (the day's opening cash)
// STOCK = the "শুরুর স্টক MRP" (opening stock) — kept here so it lives in the Google Sheet like everything else
export type CashEntryKind = "EXPENSE" | "OUT" | "RETURN" | "OPENING" | "STOCK";
export const KIND_PREFIX: Record<CashEntryKind, string> = { EXPENSE: "EXP-", OUT: "OUT-", RETURN: "RET-", OPENING: "OPN-", STOCK: "STK-" };
export const KIND_LABEL: Record<CashEntryKind, string> = {
  EXPENSE: "খরচ",
  OUT: "ড্রয়ারের বাইরে",
  RETURN: "ড্রয়ারে ফেরত",
  OPENING: "শুরুর ক্যাশ",
  STOCK: "শুরুর স্টক",
};
export function entryKind(id: unknown): CashEntryKind | null {
  const s = String(id ?? "");
  for (const k of Object.keys(KIND_PREFIX) as CashEntryKind[]) if (s.startsWith(KIND_PREFIX[k])) return k;
  return null;
}
export const isExpenseId = (id: unknown) => entryKind(id) !== null;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// হ্যান্ড ক্যাশ — the cash that should be in hand RIGHT NOW. It is a running balance that is
// never reset at the end of a day: it starts from the one "শুরুর ক্যাশ" entry and, from that
// entry's date on, adds every sale and every baki payment received, and subtracts every expense
// and every cash-out; money coming back (টাকা পাইছি) is added again on the day it comes back.
//   - credit (baki) sales are not cash yet, so they are taken off the sales
//   - purchases (মাল ক্রয়) are deliberately NOT part of this: they only concern stock
// Deleting the opening entry (admin) starts the balance over from the next opening cash.
export function computeHandCash(opts: {
  openingCash: number;
  sales: number;
  creditSales?: number;
  collected?: number;
  expenses: number;
  out: number;
  returned: number;
}): number {
  return round2(opts.openingCash + opts.sales - (opts.creditSales || 0) + (opts.collected || 0) - opts.expenses - opts.out + opts.returned);
}

interface HandCashEntry { id: string; amount: number; date: string; created_at: string }
interface HandCashDue { amount: number; date: string; payments: { amount: number; at: string }[] }

/** Everything the homepage box / expense tab / WhatsApp summary need, from the raw lists. */
export function handCashFromData(i: {
  entries: HandCashEntry[]; // expense_entries rows (any kind, all days)
  salesByDate: { date: string; total: number }[]; // total sales per day
  dues: HandCashDue[];
  dueOn: boolean;
}): { handCash: number; openingCash: number; openingId: string | null; sinceDate: string } {
  const opening = i.entries
    .filter((x) => entryKind(x.id) === "OPENING")
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  const since = opening ? opening.date : "";
  const inRange = (d: string) => !since || d >= since;
  const sumOf = (kind: CashEntryKind) =>
    i.entries.filter((x) => entryKind(x.id) === kind && inRange(x.date)).reduce((a, x) => a + x.amount, 0);
  const handCash = computeHandCash({
    openingCash: opening ? opening.amount : 0,
    sales: i.salesByDate.filter((x) => inRange(x.date)).reduce((a, x) => a + x.total, 0),
    creditSales: i.dueOn ? i.dues.filter((d) => inRange(d.date)).reduce((a, d) => a + d.amount, 0) : 0,
    collected: i.dueOn
      ? i.dues.reduce((a, d) => a + d.payments.filter((p) => inRange(String(p.at).slice(0, 10))).reduce((x, p) => x + p.amount, 0), 0)
      : 0,
    expenses: sumOf("EXPENSE"),
    out: sumOf("OUT"),
    returned: sumOf("RETURN"),
  });
  return { handCash, openingCash: opening ? opening.amount : 0, openingId: opening ? opening.id : null, sinceDate: since };
}

// ---- ক্যাশ সামারী: cash that left the drawer (OUT) and the repayments against it -------------
// No schema change: the name rides inside the description ("নাম ‖ বিবরণ"), and a repayment's id
// carries the OUT entry it belongs to ("RET-<outUuid>.<uuid>"). Older standalone RET entries
// (no "." in the id) are kept as "legacy returns".
export const OUT_SEP = " ‖ ";
export const MAX_OUT_NAME = 30;
export const MAX_OUT_DETAIL = 80;

export function makeOutText(name: unknown, detail: unknown): string {
  const clean = (v: unknown, max: number) => cleanExpenseText(v).replace(/‖/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
  const n = clean(name, MAX_OUT_NAME);
  const d = clean(detail, MAX_OUT_DETAIL);
  if (!n) return d;
  return d ? `${n}${OUT_SEP}${d}` : n;
}

export function parseOutText(desc: unknown): { name: string; detail: string } {
  const s = String(desc ?? "");
  const i = s.indexOf("‖");
  if (i < 0) return { name: "", detail: s.trim() };
  return { name: s.slice(0, i).trim(), detail: s.slice(i + 1).trim() };
}

/** "RET-<outUuid>.<uuid>" → "OUT-<outUuid>"; null for a standalone / legacy return. */
export function retLoanId(id: unknown): string | null {
  const s = String(id ?? "");
  if (!s.startsWith(KIND_PREFIX.RETURN)) return null;
  const dot = s.indexOf(".");
  if (dot < 0) return null;
  return KIND_PREFIX.OUT + s.slice(KIND_PREFIX.RETURN.length, dot);
}

export const repaymentId = (outId: string, uuid: string) => `${KIND_PREFIX.RETURN}${outId.slice(KIND_PREFIX.OUT.length)}.${uuid}`;

interface CashRowLike { id: string; description: string; amount: number; date: string; time: string }
export interface LoanPayment { id: string; amount: number; date: string; time: string }
export interface LoanRow {
  id: string; date: string; time: string; name: string; detail: string; amount: number;
  payments: LoanPayment[]; paid: number; remaining: number;
}

export function buildLoans(rows: CashRowLike[]): { loans: LoanRow[]; legacyReturns: CashRowLike[] } {
  const loans = new Map<string, LoanRow>();
  for (const r of rows) {
    if (entryKind(r.id) !== "OUT") continue;
    const { name, detail } = parseOutText(r.description);
    loans.set(r.id, { id: r.id, date: r.date, time: r.time, name, detail, amount: r.amount, payments: [], paid: 0, remaining: r.amount });
  }
  const legacyReturns: CashRowLike[] = [];
  for (const r of rows) {
    if (entryKind(r.id) !== "RETURN") continue;
    const loan = loans.get(retLoanId(r.id) ?? "");
    if (!loan) { legacyReturns.push(r); continue; }
    loan.payments.push({ id: r.id, amount: r.amount, date: r.date, time: r.time });
  }
  for (const l of loans.values()) {
    l.payments.sort((a, b) => (a.date + " " + a.time).localeCompare(b.date + " " + b.time));
    l.paid = round2(l.payments.reduce((x, p) => x + p.amount, 0));
    l.remaining = Math.max(0, round2(l.amount - l.paid));
  }
  return { loans: [...loans.values()], legacyReturns };
}
