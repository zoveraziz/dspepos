import { dueNameFromNote, normalizePaymentAt } from "./due-ledger";

// "দৈনিক খরচ" (Daily Expense) helpers shared by the browser DB layer, the Sheets sync and the UI.
// An expense is its own record; it never touches sales, purchases or stock — it only reduces
// the day's cash ("আজকের ক্যাশ").

export const MAX_EXPENSE_DESC_LENGTH = 120;
export const MAX_STOCK_ITEM_DESC_LENGTH = 260;

export function cleanExpenseText(text: unknown, maxLen: number = MAX_EXPENSE_DESC_LENGTH): string {
  return String(text ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

// One table / one Sheet tab holds four kinds of rows, told apart by the id prefix:
//   EXP-  খরচ (expense: counted in "আজকের মোট খরচ")
//   OUT-  ড্রয়ারের বাইরে (cash left the drawer — e.g. sent to the owner by bKash: NOT an expense)
//   RET-  ড্রয়ারে ফেরত (that cash came back)
//   OPN-  শুরুর ক্যাশ (the day's opening cash)
// STOCK = the "শুরুর স্টক MRP" (opening stock) — kept here so it lives in the Google Sheet like everything else
// RECV / RECV_PAY = "শুরুর পাওনা": money other people owe the shop at the start (e.g. 50,000 from Masud
// Saheb) and what they paid back — part of the business's opening cash but not cash in hand yet.
export type CashEntryKind = "EXPENSE" | "OUT" | "RETURN" | "OPENING" | "STOCK" | "STOCK_ITEM" | "RECV" | "RECV_PAY";
export const KIND_PREFIX: Record<CashEntryKind, string> = { EXPENSE: "EXP-", OUT: "OUT-", RETURN: "RET-", OPENING: "OPN-", STOCK: "STK-", STOCK_ITEM: "STI-", RECV: "RCV-", RECV_PAY: "RCP-" };
export const KIND_LABEL: Record<CashEntryKind, string> = {
  EXPENSE: "খরচ",
  OUT: "ড্রয়ারের বাইরে",
  RETURN: "ড্রয়ারে ফেরত",
  OPENING: "শুরুর ক্যাশ",
  STOCK: "শুরুর স্টক",
  STOCK_ITEM: "শুরুর স্টক পণ্য",
  RECV: "শুরুর পাওনা",
  RECV_PAY: "পাওনা আদায়",
};
export function entryKind(id: unknown): CashEntryKind | null {
  const s = String(id ?? "");
  for (const k of Object.keys(KIND_PREFIX) as CashEntryKind[]) if (s.startsWith(KIND_PREFIX[k])) return k;
  return null;
}
export const isExpenseId = (id: unknown) => entryKind(id) !== null;

// ক্যাশ সামারী (its own page + Sheet tab): opening cash, opening receivables and their payments, cash
// taken out of the drawer and what came back. These are permanent: "নতুন করে শুরু" never deletes them.
export const CASH_SUMMARY_KINDS: CashEntryKind[] = ["OPENING", "RECV", "RECV_PAY", "OUT", "RETURN"];
export const isCashSummaryId = (id: unknown) => {
  const k = entryKind(id);
  return k !== null && CASH_SUMMARY_KINDS.includes(k);
};
const CASH_SUMMARY_LIKE = CASH_SUMMARY_KINDS.map((k) => KIND_PREFIX[k]);
/** SQL fragment: true for rows that a fresh start must keep (id / record_id column name given). */
export const keepCashSummarySql = (col: string) => CASH_SUMMARY_LIKE.map((p) => `${col} LIKE '${p}%'`).join(" OR ");

const round2 = (n: number) => {
  const r = Math.round((n + Number.EPSILON) * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
};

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
}): {
  handCash: number;
  openingCash: number; // the cash that was physically in hand at the start (নগদ)
  openingId: string | null;
  sinceDate: string;
  receivableTotal: number; // Σ শুরুর পাওনা as first written (e.g. Masud Saheb 50,000)
  receivableRemaining: number; // what is still not paid back
  receivablePaid: number; // what has been paid back so far
  totalOpening: number; // শুরুর ক্যাশ (মোট) = নগদ + পাওনা
} {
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
      ? i.dues.reduce(
          (a, d) =>
            a +
            d.payments
              .filter((p) => {
                const pd = normalizePaymentAt(p.at).slice(0, 10);
                return pd ? inRange(pd) : false;
              })
              .reduce((x, p) => x + p.amount, 0),
          0
        )
      : 0,
    expenses: sumOf("EXPENSE"),
    out: sumOf("OUT"),
    // money coming back (cash samari) and opening receivables paid back both land in hand
    returned: sumOf("RETURN") + sumOf("RECV_PAY"),
  });
  const recv = buildReceivables(i.entries as unknown as CashRowLike[]);
  const receivableTotal = round2(recv.reduce((a, r) => a + r.amount, 0));
  const openingCash = opening ? opening.amount : 0;
  return {
    handCash,
    openingCash,
    openingId: opening ? opening.id : null,
    sinceDate: since,
    receivableTotal,
    receivableRemaining: round2(recv.reduce((a, r) => a + r.remaining, 0)),
    receivablePaid: round2(recv.reduce((a, r) => a + r.paid, 0)),
    totalOpening: round2(openingCash + receivableTotal),
  };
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

function buildLinked(
  rows: CashRowLike[],
  outKind: CashEntryKind,
  retKind: CashEntryKind,
  linkOf: (id: string) => string | null,
  parse: (desc: string) => { name: string; detail: string }
): { loans: LoanRow[]; legacyReturns: CashRowLike[] } {
  const loans = new Map<string, LoanRow>();
  for (const r of rows) {
    if (entryKind(r.id) !== outKind) continue;
    const { name, detail } = parse(r.description);
    loans.set(r.id, { id: r.id, date: r.date, time: r.time, name, detail, amount: r.amount, payments: [], paid: 0, remaining: r.amount });
  }
  const legacyReturns: CashRowLike[] = [];
  for (const r of rows) {
    if (entryKind(r.id) !== retKind) continue;
    const loan = loans.get(linkOf(r.id) ?? "");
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

export function buildLoans(rows: CashRowLike[]): { loans: LoanRow[]; legacyReturns: CashRowLike[] } {
  return buildLinked(rows, "OUT", "RETURN", retLoanId, parseOutText);
}

/** "RCP-<rcvUuid>.<uuid>" → "RCV-<rcvUuid>" (null when it is not a payment against a পাওনা). */
export function recvIdOfPayment(id: unknown): string | null {
  const s = String(id ?? "");
  if (!s.startsWith(KIND_PREFIX.RECV_PAY)) return null;
  const dot = s.indexOf(".");
  if (dot < 0) return null;
  return KIND_PREFIX.RECV + s.slice(KIND_PREFIX.RECV_PAY.length, dot);
}
export const recvPaymentId = (rcvId: string, uuid: string) => `${KIND_PREFIX.RECV_PAY}${rcvId.slice(KIND_PREFIX.RECV.length)}.${uuid}`;

/** The opening receivables ("শুরুর পাওনা"): who owes how much, what was paid back, what is left. */
export function buildReceivables(rows: CashRowLike[]): LoanRow[] {
  return buildLinked(rows, "RECV", "RECV_PAY", recvIdOfPayment, (d) => ({ name: String(d ?? "").trim(), detail: "" })).loans;
}

/** Calendar day before `todayIso` ("YYYY-MM-DD") computed strictly in UTC so Asia/Dhaka midnight never drifts. */
export function previousDateString(todayIso: string): string {
  const m = String(todayIso || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return "";
  const prev = new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10) - 1));
  return prev.toISOString().slice(0, 10);
}

/** Single-day Cash & Hand Cash breakdown (permanent opening cash + receivable collections carry forward). */
export function dayCashSummary(opts: {
  date: string;
  entries: HandCashEntry[];
  salesByDate: { date: string; total: number }[];
  dues: HandCashDue[];
  dueOn: boolean;
}): {
  date: string;
  cash: number;
  handCash: number;
  salesPart: number;
  openingCash: number;
  receivableCollected: number;
  expenses: number;
  out: number;
  returned: number;
  creditSales: number;
  collected: number;
} {
  const d = opts.date;
  const sales = d ? opts.salesByDate.filter((x) => x.date === d).reduce((s, x) => s + x.total, 0) : 0;
  const creditSales = d && opts.dueOn ? opts.dues.filter((x) => x.date === d).reduce((s, x) => s + x.amount, 0) : 0;
  const collected = d && opts.dueOn
    ? opts.dues.reduce((s, x) => s + x.payments.filter((p) => normalizePaymentAt(p.at).startsWith(d)).reduce((a, p) => a + p.amount, 0), 0)
    : 0;
  const sumKind = (kind: CashEntryKind) =>
    d ? opts.entries.filter((x) => entryKind(x.id) === kind && x.date === d).reduce((s, x) => s + x.amount, 0) : 0;
  const expenses = sumKind("EXPENSE");
  const out = sumKind("OUT");
  const returned = sumKind("RETURN");

  // Permanent opening cash (OPN-) + cumulative receivable repayments (RCP-) up to date `d`
  const openingEntry = opts.entries
    .filter((x) => entryKind(x.id) === "OPENING")
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  const baseOpening = d && openingEntry && openingEntry.date <= d ? openingEntry.amount : 0;
  const receivables = buildReceivables(opts.entries as unknown as CashRowLike[]);
  const receivablePaidUpTo = d
    ? round2(
        receivables.reduce(
          (s, r) => s + r.payments.filter((p) => p.date <= d).reduce((a, p) => a + p.amount, 0),
          0
        )
      )
    : 0;
  const receivableCollected = d
    ? round2(
        receivables.reduce(
          (s, r) => s + r.payments.filter((p) => p.date === d).reduce((a, p) => a + p.amount, 0),
          0
        )
      )
    : 0;
  const openingCash = round2(baseOpening + receivablePaidUpTo);

  // আজকের ক্যাশ = ওপেনিং নগদ ক্যাশ (পাওনা উত্তোলনসহ) + আজকের বিক্রি − আজকের খরচ
  // আজকের হ্যান্ড ক্যাশ = আজকের ক্যাশ − বাকি বিক্রি + বাকি উত্তোলন − আজ বের হওয়া + আজ ফেরত এসেছে
  const cash = computeHandCash({ openingCash, sales, creditSales: 0, collected: 0, expenses, out: 0, returned: 0 });
  const handCash = computeHandCash({ openingCash: 0, sales: cash, creditSales, collected, expenses: 0, out, returned });
  const salesPart = round2(sales);
  return { date: d, cash, handCash, salesPart, openingCash, receivableCollected, expenses, out, returned, creditSales, collected };
}

