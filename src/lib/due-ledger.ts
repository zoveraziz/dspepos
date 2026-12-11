// "বাকি খাতা" (Due Ledger) helpers, shared by the browser DB layer and the Sheets sync.
//
// A due sale is stored as a perfectly normal SALE row (so it counts in today's sales,
// stock and daily summary exactly like any other sale). The only marker is its note:
//   "বাকি: <customer name>"
// The Sheets backend derives the separate "বাকি_খাতা" tab from those rows.

export const DUE_NOTE_PREFIX = "বাকি: ";
export const MAX_DUE_NAME_LENGTH = 60;

export function cleanDueName(name: unknown): string {
  return String(name ?? "")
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
  return isDueNote(notes) ? String(notes).slice(DUE_NOTE_PREFIX.length).trim() : "";
}
