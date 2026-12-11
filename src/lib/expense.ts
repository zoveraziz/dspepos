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

export const isExpenseId = (id: unknown) => String(id ?? "").startsWith("EXP-");

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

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
