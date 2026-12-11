// "বাকি খাতা" (Due Ledger) helpers, shared by the browser DB layer and the Sheets sync.
//
// A due sale is stored as a perfectly normal SALE row (so it counts in today's sales,
// stock and daily summary exactly like any other sale). The only marker is its note:
//   "বাকি: <customer name>"
// The Sheets backend derives the separate "বাকি_খাতা" tab from those rows.

export const DUE_NOTE_PREFIX = "বাকি: ";
export const MAX_DUE_NAME_LENGTH = 60;

// Once the customer pays, the SAME row's note gets this suffix appended:
//   "বাকি: <name> ‖ পরিশোধ: 2026-12-11 14:30:00"
// Receiving payment is NOT a new sale (the sale was already counted when the due was
// recorded), so it only changes this note — sales totals are untouched.
export const DUE_PAID_SEPARATOR = " ‖ পরিশোধ: ";

export function cleanDueName(name: unknown): string {
  return String(name ?? "")
    .replace(/‖/g, " ")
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

export function dueNameFromNote(notes: unknown): string {
  if (!isDueNote(notes)) return "";
  const rest = String(notes).slice(DUE_NOTE_PREFIX.length);
  const idx = rest.indexOf(DUE_PAID_SEPARATOR);
  return (idx >= 0 ? rest.slice(0, idx) : rest).trim();
}

// "YYYY-MM-DD HH:MM:SS" when the due has been paid, "" while it is still unpaid.
export function duePaidAtFromNote(notes: unknown): string {
  if (!isDueNote(notes)) return "";
  const s = String(notes);
  const idx = s.indexOf(DUE_PAID_SEPARATOR);
  return idx >= 0 ? s.slice(idx + DUE_PAID_SEPARATOR.length).trim() : "";
}

export function markDueNotePaid(notes: string, paidAt: string): string {
  if (!isDueNote(notes) || duePaidAtFromNote(notes)) return notes;
  return `${notes}${DUE_PAID_SEPARATOR}${paidAt}`;
}
