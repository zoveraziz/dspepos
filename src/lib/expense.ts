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
//   opening cash + today's cash (see below) − cash taken out today + cash returned today.
// Money that left on an EARLIER day is not subtracted again (it is already outside the
// opening cash); it simply stays in the list. When it comes back, only the return day shows it.
export function computeDrawerCash(opts: { opening: number; todayCash: number; outToday: number; returnedToday: number }): number {
  return round2(opts.opening + opts.todayCash - opts.outToday + opts.returnedToday);
}

// Today's cash in the drawer.
//  - without the Due Ledger:  sales − expenses
//  - with the Due Ledger:     (sales − credit sales) + baki collected today − expenses
//    (credit sales are not cash yet; money collected against ANY baki today is cash today)
// Purchases (মাল ক্রয়) are deliberately NOT part of this: they only concern stock.
export function computeTodayCash(opts: {
  salesTotal: number;
  expenseTotal: number;
  dueSalesToday?: number; // only when the Due Ledger add-on is ON
  collectedToday?: number;
}): number {
  const credit = opts.dueSalesToday || 0;
  const collected = opts.collectedToday || 0;
  return round2(opts.salesTotal - credit + collected - opts.expenseTotal);
}
