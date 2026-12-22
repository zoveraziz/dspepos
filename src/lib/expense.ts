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
export const MAX_OUT_NAME = 40;
export const MAX_OUT_DETAIL = 65;

const bnToEnDigits = (s: string) => s.replace(/[০-৯]/g, (d) => String("০১২৩৪৫৬৭৮৯".indexOf(d)));

export function cleanCashPersonCode(code: unknown): string {
  const digits = bnToEnDigits(String(code ?? "")).replace(/\D/g, "");
  return /^\d{4,}$/.test(digits) ? digits : "";
}

export function extractCashPerson(raw: unknown): { name: string; code: string } {
  const s = String(raw ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  const m = s.match(/^(.*?)\s*\[#([0-9০-৯]{4,})\]\s*$/);
  if (!m) return { name: s, code: "" };
  return { name: m[1].trim(), code: cleanCashPersonCode(m[2]) };
}

export function formatCashPersonLabel(name: string, code?: string): string {
  const base = extractCashPerson(name).name.replace(/‖/g, " ").replace(/\s+/g, " ").trim();
  if (!base) return "";
  const c = cleanCashPersonCode(code);
  return c ? `${base} [#${c}]` : base;
}

export function nextCashPersonCode(codes: Iterable<string>): string {
  let max = 1000;
  for (const raw of codes) {
    const c = cleanCashPersonCode(raw);
    if (!c) continue;
    const n = parseInt(c, 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return String(max + 1);
}

export function makeOutText(name: unknown, detail: unknown, code?: string): string {
  const cleanDetail = (v: unknown, max: number) =>
    cleanExpenseText(v).replace(/‖/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
  const baseName = extractCashPerson(name).name.replace(/‖/g, " ").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_OUT_NAME).trim();
  const c = cleanCashPersonCode(code);
  const n = baseName ? (c ? `${baseName} [#${c}]` : baseName) : "";
  const d = cleanDetail(detail, MAX_OUT_DETAIL);
  if (!n) return d;
  return d ? `${n}${OUT_SEP}${d}` : n;
}

export function parseOutText(desc: unknown): { name: string; detail: string; code: string } {
  const s = String(desc ?? "");
  const i = s.indexOf("‖");
  if (i < 0) {
    const p = extractCashPerson(s.trim());
    return { name: "", detail: p.name, code: p.code };
  }
  const p = extractCashPerson(s.slice(0, i).trim());
  return { name: p.name, detail: s.slice(i + 1).trim(), code: p.code };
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
  id: string; date: string; time: string; name: string; detail: string; code: string; amount: number;
  payments: LoanPayment[]; paid: number; remaining: number;
}

function buildLinked(
  rows: CashRowLike[],
  outKind: CashEntryKind,
  retKind: CashEntryKind,
  linkOf: (id: string) => string | null,
  parse: (desc: string) => { name: string; detail: string; code: string }
): { loans: LoanRow[]; legacyReturns: CashRowLike[] } {
  const loans = new Map<string, LoanRow>();
  for (const r of rows) {
    if (entryKind(r.id) !== outKind) continue;
    const { name, detail, code } = parse(r.description);
    loans.set(r.id, { id: r.id, date: r.date, time: r.time, name, detail, code, amount: r.amount, payments: [], paid: 0, remaining: r.amount });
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
  return buildLinked(rows, "RECV", "RECV_PAY", recvIdOfPayment, (d) => {
    const p = extractCashPerson(d);
    return { name: p.name, detail: "", code: p.code };
  }).loans;
}

export interface CashPersonTimelineItem {
  kind: "TAKEN" | "PAYMENT";
  entryId: string;
  paymentId?: string;
  date: string;
  time: string;
  amount: number;
  detail?: string;
}

export interface CashPersonSummary {
  kind: "out" | "receivable";
  code: string;
  name: string;
  totalTaken: number;
  totalPaid: number;
  remaining: number;
  entryCount: number;
  lastDate: string;
  entries: LoanRow[];
  timeline: CashPersonTimelineItem[];
}

export function buildCashPeople(
  loans: LoanRow[],
  kind: "out" | "receivable"
): { people: CashPersonSummary[]; codeByEntryId: Map<string, string> } {
  const sorted = [...loans].sort(
    (a, b) => (a.date + " " + a.time).localeCompare(b.date + " " + b.time) || a.id.localeCompare(b.id)
  );
  const groups = new Map<
    string,
    {
      code: string;
      name: string;
      totalTaken: number;
      totalPaid: number;
      lastDate: string;
      entries: LoanRow[];
      timeline: CashPersonTimelineItem[];
    }
  >();
  const nameToCode = new Map<string, string>();
  const usedCodes = new Set<string>();
  const codeByEntryId = new Map<string, string>();

  for (const l of sorted) {
    const personName = (l.name || l.detail || "—").normalize("NFC").trim();
    const nameKey = personName.toLowerCase();
    const explicit = cleanCashPersonCode(l.code);
    let code: string;
    if (explicit) {
      code = explicit;
    } else if (nameToCode.has(nameKey)) {
      code = nameToCode.get(nameKey)!;
    } else {
      code = nextCashPersonCode(usedCodes);
    }
    usedCodes.add(code);
    codeByEntryId.set(l.id, code);
    if (!nameToCode.has(nameKey)) {
      nameToCode.set(nameKey, code);
    }

    let g = groups.get(code);
    if (!g) {
      g = {
        code,
        name: personName,
        totalTaken: 0,
        totalPaid: 0,
        lastDate: l.date || "",
        entries: [],
        timeline: [],
      };
      groups.set(code, g);
    }
    if (personName && personName !== "—" && (g.name === "—" || !g.name)) {
      g.name = personName;
    }
    g.entries.push(l);
    g.totalTaken = round2(g.totalTaken + l.amount);
    g.totalPaid = round2(g.totalPaid + l.paid);
    if (l.date && l.date > g.lastDate) g.lastDate = l.date;

    g.timeline.push({
      kind: "TAKEN",
      entryId: l.id,
      date: l.date,
      time: l.time,
      amount: l.amount,
      detail: l.name && l.detail ? l.detail : undefined,
    });
    for (const p of l.payments) {
      if (p.date && p.date > g.lastDate) g.lastDate = p.date;
      g.timeline.push({
        kind: "PAYMENT",
        entryId: l.id,
        paymentId: p.id,
        date: p.date,
        time: p.time,
        amount: p.amount,
      });
    }
  }

  const people: CashPersonSummary[] = [...groups.values()].map((g) => {
    const remaining = Math.max(0, round2(g.totalTaken - g.totalPaid));
    g.timeline.sort((a, b) => {
      const cmp = (b.date + " " + b.time).localeCompare(a.date + " " + a.time);
      if (cmp !== 0) return cmp;
      if (a.kind !== b.kind) return a.kind === "PAYMENT" ? -1 : 1;
      return (b.paymentId || b.entryId).localeCompare(a.paymentId || a.entryId);
    });
    return {
      kind,
      code: g.code,
      name: g.name,
      totalTaken: g.totalTaken,
      totalPaid: g.totalPaid,
      remaining,
      entryCount: g.entries.length,
      lastDate: g.lastDate,
      entries: g.entries,
      timeline: g.timeline,
    };
  });

  people.sort((a, b) => {
    const aOpen = a.remaining > 0 ? 1 : 0;
    const bOpen = b.remaining > 0 ? 1 : 0;
    if (aOpen !== bOpen) return bOpen - aOpen;
    if (aOpen && a.remaining !== b.remaining) return b.remaining - a.remaining;
    const dCmp = b.lastDate.localeCompare(a.lastDate);
    if (dCmp !== 0) return dCmp;
    return a.code.localeCompare(b.code);
  });

  return { people, codeByEntryId };
}

export function resolveCashPersonCode(
  existingLoans: LoanRow[],
  name: string,
  explicitCode?: string
): string {
  const c = cleanCashPersonCode(explicitCode);
  if (c) return c;
  const { people } = buildCashPeople(existingLoans, "out");
  const key = String(name ?? "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
  if (key) {
    const match = people.find((p) => p.name.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase() === key);
    if (match) return match.code;
  }
  return nextCashPersonCode(people.map((p) => p.code));
}

/** Calendar day before `todayIso` ("YYYY-MM-DD") computed strictly in UTC so Asia/Dhaka midnight never drifts. */
export function previousDateString(todayIso: string): string {
  const m = String(todayIso || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return "";
  const prev = new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10) - 1));
  return prev.toISOString().slice(0, 10);
}

/**
 * Cumulative Cash & Hand Cash summary as of date `d`:
 * - Single-day fields (`salesPart`, `expenses`, `out`, `returned`, `creditSales`, `collected`,
 *   `receivableCollected`) stay strictly for date `d` so daily overview cards & meta strip reset at midnight.
 * - `cash` (আজকের ক্যাশ) and `handCash` (আজকের হ্যান্ড ক্যাশ) carry forward cumulatively day-over-day
 *   from the permanent `OPENING` (`OPN-`) date onward (or across all dates up to `d` if no opening cash is set),
 *   so at 12:01 AM yesterday's closing Cash & Hand Cash seamlessly become today's opening values.
 */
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
  receivableRemaining: number;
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
  const hasOpening = Boolean(d && openingEntry && (!openingEntry.date || openingEntry.date <= d));
  const startDate = hasOpening && openingEntry!.date ? openingEntry!.date : "";
  const inRange = (xDate: string) => Boolean(d && xDate && xDate <= d && (!startDate || xDate >= startDate));

  const baseOpening = hasOpening ? openingEntry!.amount : 0;
  const receivables = buildReceivables(opts.entries as unknown as CashRowLike[]);
  const receivablesUpTo = d ? receivables.filter((r) => !r.date || r.date <= d) : [];
  const receivableTotalUpTo = d ? round2(receivablesUpTo.reduce((s, r) => s + r.amount, 0)) : 0;
  const receivablePaidUpTo = d
    ? round2(
        receivablesUpTo.reduce(
          (s, r) => s + r.payments.filter((p) => p.date <= d).reduce((a, p) => a + p.amount, 0),
          0
        )
      )
    : 0;
  const receivableRemaining = Math.max(0, round2(receivableTotalUpTo - receivablePaidUpTo));
  const receivableCollected = d
    ? round2(
        receivables.reduce(
          (s, r) => s + r.payments.filter((p) => p.date === d).reduce((a, p) => a + p.amount, 0),
          0
        )
      )
    : 0;
  const openingCash = round2(baseOpening + receivablePaidUpTo);

  // Cumulative figures up to date `d` (starting from OPN- date when set, so pre-opening rows never double-count)
  const cumSales = round2(opts.salesByDate.filter((x) => inRange(x.date)).reduce((s, x) => s + x.total, 0));
  const sumKindCum = (kind: CashEntryKind) =>
    round2(opts.entries.filter((x) => entryKind(x.id) === kind && inRange(x.date)).reduce((s, x) => s + x.amount, 0));
  const cumExpenses = sumKindCum("EXPENSE");
  const cumOut = sumKindCum("OUT");
  const cumReturned = sumKindCum("RETURN");
  const cumCreditSales = opts.dueOn
    ? round2(opts.dues.filter((x) => inRange(x.date)).reduce((s, x) => s + x.amount, 0))
    : 0;
  const cumCollected = opts.dueOn
    ? round2(
        opts.dues.reduce(
          (s, x) =>
            s +
            x.payments
              .filter((p) => inRange(normalizePaymentAt(p.at).slice(0, 10)))
              .reduce((a, p) => a + p.amount, 0),
          0
        )
      )
    : 0;

  // চলমান ক্যাশ = ওপেনিং নগদ ক্যাশ + অবশিষ্ট পাওনা ক্যাশ + মোট বিক্রি − মোট খরচ
  // চলমান হ্যান্ড ক্যাশ = চলমান ক্যাশ − অবশিষ্ট পাওনা ক্যাশ − মোট বাকি বিক্রি + মোট বাকি উত্তোলন − মোট বের হওয়া + মোট ফেরত এসেছে
  const cash = computeHandCash({
    openingCash: round2(openingCash + receivableRemaining),
    sales: cumSales,
    creditSales: 0,
    collected: 0,
    expenses: cumExpenses,
    out: 0,
    returned: 0,
  });
  const handCash = computeHandCash({
    openingCash: 0,
    sales: cash,
    creditSales: round2(cumCreditSales + receivableRemaining),
    collected: cumCollected,
    expenses: 0,
    out: cumOut,
    returned: cumReturned,
  });
  const salesPart = round2(sales);
  return { date: d, cash, handCash, salesPart, openingCash, receivableCollected, receivableRemaining, expenses, out, returned, creditSales, collected };
}

