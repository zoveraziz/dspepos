// "বাকি খাতা" (Due Ledger) helpers, shared by the browser DB layer and the Sheets sync.
//
// A due sale is stored as a perfectly normal SALE row (so it counts in today's sales,
// stock and daily summary exactly like any other sale). The only marker is its note:
//   "বাকি: <customer name>"
// Each time the customer pays part (or all) of it, one payment token is appended:
//   "বাকি: <name> ‖ পরিশোধ: 200@2026-12-11 14:30:00 ‖ পরিশোধ: 300@2026-12-12 10:00:00"
// Receiving a payment is NOT a new sale (the sale was already counted when the due was
// recorded), so it only changes this note — sales totals are untouched.
// (Legacy token "‖ পরিশোধ: <datetime>" without "<amount>@" means "paid in full".)

export const DUE_NOTE_PREFIX = "বাকি: ";
export const MAX_DUE_NAME_LENGTH = 60;
export const DUE_PAID_SEPARATOR = " ‖ পরিশোধ: ";

export interface DuePayment {
  amount: number;
  at: string; // "YYYY-MM-DD HH:MM:SS"
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function cleanDueName(name: unknown): string {
  return String(name ?? "")
    .replace(/‖/g, " ")
    .replace(/@/g, "＠") // keeps the "amount@time" token unambiguous even if a name had one
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DUE_NAME_LENGTH);
}

export function makeDueNote(name: unknown): string {
  return `${DUE_NOTE_PREFIX}${cleanDueName(name)}`;
}

export function isDueNote(notes: unknown): boolean {
  return typeof notes === "string" && notes.startsWith(DUE_NOTE_PREFIX);
}

function splitNote(notes: string): { name: string; tokens: string[] } {
  const parts = notes.slice(DUE_NOTE_PREFIX.length).split(DUE_PAID_SEPARATOR);
  return { name: (parts[0] || "").trim(), tokens: parts.slice(1).map((t) => t.trim()).filter(Boolean) };
}

export function dueNameFromNote(notes: unknown): string {
  return isDueNote(notes) ? splitNote(String(notes)).name : "";
}

// Parsed payments, oldest first. `total` is the due's full amount (needed only to
// resolve legacy "paid in full" tokens that carry no amount).
export function duePaymentsFromNote(notes: unknown, total: number): DuePayment[] {
  if (!isDueNote(notes)) return [];
  const { tokens } = splitNote(String(notes));
  const out: DuePayment[] = [];
  let paidSoFar = 0;
  for (const tok of tokens) {
    const at = tok.indexOf("@");
    if (at > 0 && Number.isFinite(Number(tok.slice(0, at)))) {
      const amount = round2(Number(tok.slice(0, at)));
      if (amount > 0) {
        out.push({ amount, at: tok.slice(at + 1).trim() });
        paidSoFar += amount;
      }
    } else {
      const amount = round2(Math.max(0, total - paidSoFar)); // legacy full-payment token
      if (amount > 0) {
        out.push({ amount, at: tok });
        paidSoFar += amount;
      }
    }
  }
  return out;
}

export function duePaidTotal(notes: unknown, total: number): number {
  return round2(duePaymentsFromNote(notes, total).reduce((s, p) => s + p.amount, 0));
}

export function dueRemaining(notes: unknown, total: number): number {
  return Math.max(0, round2(total - duePaidTotal(notes, total)));
}

export function isDueFullyPaid(notes: unknown, total: number): boolean {
  return dueRemaining(notes, total) <= 0;
}

// Appends one payment. Returns null if the amount is invalid or exceeds what is still owed.
export function addDuePaymentToNote(notes: string, amount: number, at: string, total: number): string | null {
  if (!isDueNote(notes)) return null;
  const amt = round2(Number(amount));
  if (!(amt > 0) || amt > dueRemaining(notes, total)) return null;
  return `${notes}${DUE_PAID_SEPARATOR}${amt}@${at}`;
}

// Used by the server when two devices each recorded a payment against the same due:
// keeps the union of both devices' payments (deduplicated), so none is lost.
export function mergeDueNotes(existingNotes: string, incomingNotes: string, total: number): string {
  if (!isDueNote(existingNotes) || !isDueNote(incomingNotes)) return incomingNotes;
  const a = splitNote(existingNotes);
  const b = splitNote(incomingNotes);
  if (a.name !== b.name) return incomingNotes;
  const norm = (n: string, notes: string) =>
    duePaymentsFromNote(notes, total).map((p) => `${p.amount}@${p.at}`);
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const tok of [...norm(a.name, existingNotes), ...norm(b.name, incomingNotes)]) {
    if (!seen.has(tok)) {
      seen.add(tok);
      merged.push(tok);
    }
  }
  merged.sort((x, y) => x.slice(x.indexOf("@") + 1).localeCompare(y.slice(y.indexOf("@") + 1)));
  // Never let merging over-collect: drop trailing payments beyond the due's total.
  let running = 0;
  const kept: string[] = [];
  for (const tok of merged) {
    const amt = Number(tok.slice(0, tok.indexOf("@")));
    if (running + amt > total + 0.001) continue;
    running = round2(running + amt);
    kept.push(tok);
  }
  return `${DUE_NOTE_PREFIX}${a.name}${kept.map((t) => `${DUE_PAID_SEPARATOR}${t}`).join("")}`;
}
