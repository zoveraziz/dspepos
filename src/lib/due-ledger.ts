import { normalizeDate, parseAmount } from "./sync/normalize";

// "বাকি খাতা" (Due Ledger) shared helpers — browser DB layer, Sheets sync and UI.
//
// A due is its OWN record (see DueRecord in db/types.ts), independent of the sale it came
// from: deleting the sale, or resetting all sales data, never touches it. Its payments
// are a list of { amount, at }. The Google Sheet tab "বাকি_খাতা" is the source of truth.
//
// The sale created alongside a due only carries the display note "বাকি: <name>".

export const DUE_NOTE_PREFIX = "বাকি: ";
export const MAX_DUE_NAME_LENGTH = 60;
export const MAX_DUE_PHONE_LENGTH = 20;
// Legacy (v1) format only: payments used to be appended to the sale's note as
//   "বাকি: <name> ‖ পরিশোধ: 200@2026-12-11 14:30:00"   (or "‖ পরিশোধ: <time>" = paid in full)
export const LEGACY_PAID_SEPARATOR = " ‖ পরিশোধ: ";

export interface DuePayment {
  amount: number;
  at: string; // "YYYY-MM-DD HH:MM:SS"
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function cleanDueName(name: unknown): string {
  return String(name ?? "")
    .normalize("NFC")
    .replace(/‖/g, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DUE_NAME_LENGTH);
}

const BN_DIGIT_OFFSET = "০".charCodeAt(0) - 48;
function bnToEnDigits(s: string): string {
  return s.replace(/[০-৯]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - BN_DIGIT_OFFSET));
}

export function normalizePaymentAt(rawAt: unknown): string {
  const s = bnToEnDigits(String(rawAt ?? "")).trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2}(?::\d{2})?)?$/.test(s)) return s;
  const match = s.match(/^(\S+)(?:\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?))?$/i);
  if (match) {
    const dNorm = normalizeDate(match[1]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dNorm)) {
      return match[2] ? `${dNorm} ${match[2]}` : dNorm;
    }
  }
  const dFallback = normalizeDate(s);
  return /^\d{4}-\d{2}-\d{2}$/.test(dFallback) ? dFallback : s;
}

export function cleanDuePhone(phone: unknown): string {
  return bnToEnDigits(String(phone ?? ""))
    .replace(/[^0-9+\-\s]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DUE_PHONE_LENGTH);
}

export function cleanDueCode(code: unknown): string {
  const digits = bnToEnDigits(String(code ?? "")).replace(/\D/g, "");
  return /^\d{4}$/.test(digits) ? digits : "";
}

export function nextDueCode(existingCodes: (string | undefined)[]): string {
  const used = new Set<number>();
  let max = 1000;
  for (const raw of existingCodes) {
    const clean = cleanDueCode(raw);
    if (!clean) continue;
    const n = Number(clean);
    if (n >= 1000 && n <= 9999) {
      used.add(n);
      if (n > max) max = n;
    }
  }
  if (used.size === 0) return "1001";
  if (max < 9999) return String(max + 1);
  for (let n = 1001; n <= 9999; n++) {
    if (!used.has(n)) return String(n);
  }
  return String(1000 + (existingCodes.length % 9000));
}

export function displayDueCode(
  d: { id: string; code?: string },
  codeByEntryId?: Map<string, string>
): string {
  const mapped = codeByEntryId?.get(d.id);
  if (mapped) return mapped;
  const explicit = cleanDueCode(d.code);
  if (explicit) return explicit;
  let hash = 0;
  const s = String(d.id || "");
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) % 9000;
  }
  return String(1000 + ((hash + 9000) % 9000));
}

export function normalizePhoneKey(phone: unknown): string {
  const digits = bnToEnDigits(String(phone ?? "")).replace(/\D/g, "");
  if (digits.length < 8) return "";
  return digits.slice(-10);
}

export interface DueEntryLike {
  id: string;
  code?: string;
  name: string;
  phone?: string;
  amount: number;
  date: string;
  time: string;
  payments: DuePayment[];
  created_at?: string;
}

export interface DueTimelineItem {
  kind: "DUE" | "PAYMENT";
  dueId: string;
  date: string;
  time: string;
  at: string;
  amount: number;
}

export interface DueCustomerSummary<T extends DueEntryLike = DueEntryLike> {
  key: string;
  code: string;
  name: string;
  phone: string;
  entryCount: number;
  totalDue: number;
  totalPaid: number;
  remaining: number;
  lastActivity: string;
  entries: T[];
  timeline: DueTimelineItem[];
}

interface InternalGroup<T extends DueEntryLike> {
  explicitCode: string;
  phoneKeys: Set<string>;
  nameKeys: Set<string>;
  name: string;
  phone: string;
  entries: T[];
}

export function buildDueCustomers<T extends DueEntryLike>(
  entries: T[]
): { customers: DueCustomerSummary<T>[]; codeByEntryId: Map<string, string> } {
  // Sort oldest-first by transaction date/time so serial assignment & customer naming
  // stay deterministic even when Google Sheets sync replaces created_at with updated_at.
  const ordered = [...entries].sort((a, b) => {
    const dtA = `${a.date || ""} ${a.time || ""}`.trim();
    const dtB = `${b.date || ""} ${b.time || ""}`.trim();
    const cmp = dtA.localeCompare(dtB);
    if (cmp !== 0) return cmp;
    const cCmp = (a.created_at || "").localeCompare(b.created_at || "");
    return cCmp !== 0 ? cCmp : String(a.id).localeCompare(String(b.id));
  });

  const groups: InternalGroup<T>[] = [];
  const byCode = new Map<string, InternalGroup<T>>();
  const byPhone = new Map<string, InternalGroup<T>>();
  const byName = new Map<string, InternalGroup<T>>();

  for (const e of ordered) {
    const eCode = cleanDueCode(e.code);
    const ePhone = cleanDuePhone(e.phone);
    const phoneKey = normalizePhoneKey(ePhone);
    const eName = cleanDueName(e.name);
    const nameKey = eName.toLowerCase();

    let group: InternalGroup<T> | undefined;
    if (eCode) group = byCode.get(eCode);
    if (!group && phoneKey) {
      const candidate = byPhone.get(phoneKey);
      if (candidate && (!eCode || !candidate.explicitCode || candidate.explicitCode === eCode)) {
        group = candidate;
      }
    }
    if (!group && nameKey) {
      const candidate = byName.get(nameKey);
      if (candidate) {
        const codeConflict = Boolean(eCode && candidate.explicitCode && candidate.explicitCode !== eCode);
        const candPhoneKey = normalizePhoneKey(candidate.phone);
        const phoneConflict = Boolean(phoneKey && candPhoneKey && phoneKey !== candPhoneKey);
        if (!codeConflict && !phoneConflict) {
          group = candidate;
        }
      }
    }

    if (!group) {
      group = {
        explicitCode: eCode,
        phoneKeys: new Set<string>(),
        nameKeys: new Set<string>(),
        name: eName || e.name || "",
        phone: ePhone,
        entries: [],
      };
      groups.push(group);
    }

    group.entries.push(e);
    if (eName) group.name = eName;
    if (ePhone) group.phone = ePhone;
    if (eCode && !group.explicitCode) group.explicitCode = eCode;
    if (group.explicitCode) byCode.set(group.explicitCode, group);
    if (phoneKey) {
      group.phoneKeys.add(phoneKey);
      byPhone.set(phoneKey, group);
    }
    if (nameKey) {
      group.nameKeys.add(nameKey);
      byName.set(nameKey, group);
    }
  }

  // Assign strict sequential 4-digit IDs starting from 1001 to any group missing an explicit code.
  const usedCodes = new Set<number>();
  for (const g of groups) {
    if (g.explicitCode) usedCodes.add(Number(g.explicitCode));
  }
  let nextSeq = 1001;
  const takeNextSeqCode = (): string => {
    while (usedCodes.has(nextSeq) && nextSeq <= 9999) nextSeq++;
    if (nextSeq > 9999) {
      for (let n = 1001; n <= 9999; n++) {
        if (!usedCodes.has(n)) {
          usedCodes.add(n);
          return String(n);
        }
      }
      return "9999";
    }
    usedCodes.add(nextSeq);
    return String(nextSeq++);
  };

  const codeByEntryId = new Map<string, string>();
  const customers: DueCustomerSummary<T>[] = groups.map((g) => {
    const code = g.explicitCode || takeNextSeqCode();
    let totalDue = 0;
    let totalPaid = 0;
    let lastActivity = "";
    const timeline: DueTimelineItem[] = [];

    for (const e of g.entries) {
      codeByEntryId.set(e.id, code);
      totalDue = round2(totalDue + (Number(e.amount) || 0));
      const pSum = paidTotal(e.payments || []);
      totalPaid = round2(totalPaid + pSum);
      const dueStamp = `${e.date} ${e.time}`;
      if (dueStamp > lastActivity) lastActivity = dueStamp;
      timeline.push({
        kind: "DUE",
        dueId: e.id,
        date: e.date,
        time: e.time,
        at: dueStamp,
        amount: Number(e.amount) || 0,
      });
      for (const p of e.payments || []) {
        const payAt = String(p.at || "");
        if (payAt > lastActivity) lastActivity = payAt;
        timeline.push({
          kind: "PAYMENT",
          dueId: e.id,
          date: payAt.slice(0, 10),
          time: payAt.slice(11, 19),
          at: payAt,
          amount: Number(p.amount) || 0,
        });
      }
    }

    timeline.sort((a, b) => a.at.localeCompare(b.at));
    const entriesNewest = [...g.entries].sort((a, b) =>
      (b.created_at || `${b.date} ${b.time}`).localeCompare(a.created_at || `${a.date} ${a.time}`)
    );

    return {
      key: code,
      code,
      name: g.name,
      phone: g.phone,
      entryCount: g.entries.length,
      totalDue,
      totalPaid,
      remaining: Math.max(0, round2(totalDue - totalPaid)),
      lastActivity,
      entries: entriesNewest,
      timeline,
    };
  });

  // Keep customers sorted strictly by sequential ID ascending (1001, 1002, 1003...).
  customers.sort((a, b) => Number(a.code) - Number(b.code));
  return { customers, codeByEntryId };
}

export function resolveCustomerCode(
  existingEntries: DueEntryLike[],
  name: string,
  phone: string,
  explicitCode?: string
): { code: string; phone: string } {
  const { customers } = buildDueCustomers(existingEntries);
  const cleanPhone = cleanDuePhone(phone);
  const phoneKey = normalizePhoneKey(cleanPhone);
  const nameKey = cleanDueName(name).toLowerCase();
  const codeKey = cleanDueCode(explicitCode);

  let matched: DueCustomerSummary | undefined;
  if (codeKey) matched = customers.find((c) => c.code === codeKey);
  if (!matched && phoneKey) matched = customers.find((c) => normalizePhoneKey(c.phone) === phoneKey);
  if (!matched && nameKey) {
    matched = customers.find((c) => {
      if (cleanDueName(c.name).toLowerCase() !== nameKey) return false;
      const cPhoneKey = normalizePhoneKey(c.phone);
      if (phoneKey && cPhoneKey && phoneKey !== cPhoneKey) return false;
      return true;
    });
  }

  if (matched) {
    return {
      code: matched.code,
      phone: cleanPhone || matched.phone,
    };
  }
  return {
    code: nextDueCode(customers.map((c) => c.code)),
    phone: cleanPhone,
  };
}

export function formatCustomerStatementText(
  customer: DueCustomerSummary,
  shop: { shopName: string; subtitle?: string; phone?: string },
  lang: "bn" | "en" = "bn"
): string {
  const fmtMoney = (n: number) => `৳${Number.isInteger(n) ? n : n.toFixed(2)}`;
  const lines: string[] = [
    `🏪 *${shop.shopName}*${shop.subtitle ? ` (${shop.subtitle})` : ""}`,
    shop.phone ? `📞 ${shop.phone}` : "",
    lang === "en" ? `📋 *Customer Due Statement*` : `📋 *বাকি হিসাবের বিবরণী*`,
    `━━━━━━━━━━━━━━━━━━━━`,
    lang === "en"
      ? `👤 Customer: ${customer.name} (ID: #${customer.code})`
      : `👤 ক্রেতা: ${customer.name} (আইডি: #${customer.code})`,
    customer.phone ? `📱 ${customer.phone}` : "",
    `━━━━━━━━━━━━━━━━━━━━`,
  ];

  for (const item of customer.timeline) {
    if (item.kind === "DUE") {
      lines.push(
        lang === "en"
          ? `• ${item.date} — Due: ${fmtMoney(item.amount)}`
          : `• ${item.date} — বাকি: ${fmtMoney(item.amount)}`
      );
    } else {
      lines.push(
        lang === "en"
          ? `• ${item.date} — Paid: ${fmtMoney(item.amount)}`
          : `• ${item.date} — জমা: ${fmtMoney(item.amount)}`
      );
    }
  }

  if (customer.timeline.length > 0) {
    lines.push(`━━━━━━━━━━━━━━━━━━━━`);
  }
  lines.push(
    lang === "en"
      ? `💳 Total Due: ${fmtMoney(customer.totalDue)}`
      : `💳 মোট বাকি: ${fmtMoney(customer.totalDue)}`,
    lang === "en"
      ? `✅ Total Paid: ${fmtMoney(customer.totalPaid)}`
      : `✅ মোট পরিশোধ: ${fmtMoney(customer.totalPaid)}`,
    customer.remaining > 0
      ? lang === "en"
        ? `⏳ *Current Balance Due: ${fmtMoney(customer.remaining)}*`
        : `⏳ *বর্তমান অবশিষ্ট পাওনা: ${fmtMoney(customer.remaining)}*`
      : lang === "en"
      ? `🎉 *All Dues Cleared*`
      : `🎉 *সম্পূর্ণ বাকি পরিশোধিত*`,
    `━━━━━━━━━━━━━━━━━━━━`,
    lang === "en" ? `Thank you!` : `ধন্যবাদ! আবার আসবেন।`
  );

  return lines.filter(Boolean).join("\n");
}

// ---- the display note kept on the SALE row -------------------------------------------
export function makeDueNote(name: unknown): string {
  return `${DUE_NOTE_PREFIX}${cleanDueName(name)}`;
}
export function isDueNote(notes: unknown): boolean {
  return typeof notes === "string" && notes.startsWith(DUE_NOTE_PREFIX);
}
export function dueNameFromNote(notes: unknown): string {
  if (!isDueNote(notes)) return "";
  const rest = String(notes).slice(DUE_NOTE_PREFIX.length);
  const idx = rest.indexOf(LEGACY_PAID_SEPARATOR);
  return (idx >= 0 ? rest.slice(0, idx) : rest).trim();
}

// ---- legacy v1 notes → payments (one-time migration only) -----------------------------
export function legacyPaymentsFromNote(notes: unknown, total: number): DuePayment[] {
  if (!isDueNote(notes)) return [];
  const tokens = String(notes).slice(DUE_NOTE_PREFIX.length).split(LEGACY_PAID_SEPARATOR).slice(1);
  const out: DuePayment[] = [];
  let paid = 0;
  for (const raw of tokens) {
    const tok = raw.trim();
    const at = tok.indexOf("@");
    let amount: number;
    let when: string;
    if (at > 0 && Number.isFinite(Number(tok.slice(0, at)))) {
      amount = round2(Number(tok.slice(0, at)));
      when = tok.slice(at + 1).trim();
    } else {
      amount = round2(Math.max(0, total - paid));
      when = tok;
    }
    if (amount > 0) {
      out.push({ amount, at: when });
      paid = round2(paid + amount);
    }
  }
  return out;
}

// ---- payments arithmetic ---------------------------------------------------------------
export function paidTotal(payments: DuePayment[]): number {
  return round2(payments.reduce((s, p) => s + p.amount, 0));
}
export function remainingOf(amount: number, payments: DuePayment[]): number {
  return Math.max(0, round2(amount - paidTotal(payments)));
}
export function isFullyPaid(amount: number, payments: DuePayment[]): boolean {
  return remainingOf(amount, payments) <= 0;
}

// Returns the new payment list, or null if the amount is not positive or exceeds what is owed.
export function withPayment(amount: number, payments: DuePayment[], pay: number, at: string): DuePayment[] | null {
  const p = round2(Number(pay));
  if (!(p > 0) || p > remainingOf(amount, payments)) return null;
  return [...payments, { amount: p, at }];
}

// Two devices (or a device and an admin's sheet edit) each recorded payments for the same
// due: keep the union (deduplicated), oldest first, never collecting more than the due.
export function mergePayments(amount: number, a: DuePayment[], b: DuePayment[]): DuePayment[] {
  const seen = new Set<string>();
  const all: DuePayment[] = [];
  for (const p of [...a, ...b]) {
    const key = `${p.amount}@${p.at}`;
    if (!seen.has(key)) {
      seen.add(key);
      all.push(p);
    }
  }
  all.sort((x, y) => x.at.localeCompare(y.at));
  const kept: DuePayment[] = [];
  let running = 0;
  for (const p of all) {
    if (running + p.amount > amount + 0.001) continue;
    running = round2(running + p.amount);
    kept.push(p);
  }
  return kept;
}

// ---- how payments are written in the Sheet's "পরিশোধের বিবরণ" cell ----------------------
//   "200@2026-12-11 14:30:00 | 300@2026-12-12 10:00:00"
export function formatPayments(payments: DuePayment[]): string {
  return payments.map((p) => `${p.amount}@${p.at}`).join(" | ");
}
export function parsePayments(text: unknown): DuePayment[] {
  const out: DuePayment[] = [];
  for (const part of String(text ?? "").split("|")) {
    const tok = part.trim();
    const i = tok.indexOf("@");
    if (i <= 0) continue;
    const amtRaw = tok.slice(0, i).trim();
    if (amtRaw.startsWith("-")) continue;
    const amount = round2(parseAmount(amtRaw));
    if (Number.isFinite(amount) && amount > 0) {
      out.push({ amount, at: normalizePaymentAt(tok.slice(i + 1)) });
    }
  }
  return out;
}
