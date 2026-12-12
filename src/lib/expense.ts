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
export type CashEntryKind = "EXPENSE" | "OUT" | "RETURN" | "OPENING";
export const KIND_PREFIX: Record<CashEntryKind, string> = { EXPENSE: "EXP-", OUT: "OUT-", RETURN: "RET-", OPENING: "OPN-" };
export const KIND_LABEL: Record<CashEntryKind, string> = {
  EXPENSE: "খরচ",
  OUT: "ড্রয়ারের বাইরে",
  RETURN: "ড্রয়ারে ফেরত",
  OPENING: "শুরুর ক্যাশ",
};
export function entryKind(id: unknown): CashEntryKind | null {
  const s = String(id ?? "");
  for (const k of Object.keys(KIND_PREFIX) as CashEntryKind[]) if (s.startsWith(KIND_PREFIX[k])) return k;
  return null;
}
export const isExpenseId = (id: unknown) => entryKind(id) !== null;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// Cash that should physically be in the drawer right now (today only):
//   today's cash (which already includes the opening cash) − cash taken out today + cash returned today.
// Money that left on an EARLIER day is not subtracted again (it is already outside the
// opening cash); it simply stays in the list. When it comes back, only the return day shows it.
export function computeDrawerCash(opts: { todayCash: number; outToday: number; returnedToday: number }): number {
  return round2(opts.todayCash - opts.outToday + opts.returnedToday);
}

// "আজকের ক্যাশ":
//  - without the Due Ledger:  opening cash + sales − expenses
//  - with the Due Ledger:     opening cash + (sales − credit sales) + baki collected today − expenses
//    (credit sales are not cash yet; money collected against ANY baki today is cash today)
// Purchases (মাল ক্রয়) are deliberately NOT part of this: they only concern stock.
export function computeTodayCash(opts: {
  salesTotal: number;
  expenseTotal: number;
  openingCash?: number; // the day's "শুরুর ক্যাশ" (0 when not set)
  dueSalesToday?: number; // only when the Due Ledger add-on is ON
  collectedToday?: number;
}): number {
  const credit = opts.dueSalesToday || 0;
  const collected = opts.collectedToday || 0;
  return round2((opts.openingCash || 0) + opts.salesTotal - credit + collected - opts.expenseTotal);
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
