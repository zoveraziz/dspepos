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

export function displayDueCode(d: { id: string; code?: string }): string {
  const explicit = cleanDueCode(d.code);
  if (explicit) return explicit;
  let hash = 0;
  const s = String(d.id || "");
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) % 9000;
  }
  return String(1000 + ((hash + 9000) % 9000));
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
    const amount = round2(Number(tok.slice(0, i)));
    if (Number.isFinite(amount) && amount > 0) out.push({ amount, at: tok.slice(i + 1).trim() });
  }
  return out;
}
