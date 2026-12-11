// Tab names and column layout for the direct-Sheets-API backend.
// These match gas-template.ts's ensureSheets() exactly (same Bengali tab/column names)
// so a spreadsheet already populated via the Apps Script path stays fully compatible —
// this is a backend swap, not a data migration.

export const TABS = {
  SUMMARY: "দৈনিক_ক্রয়_বিক্রয়_স্টক",
  LOG: "লেনদেন_বিস্তারিত",
  RULES: "রোল_ও_নিয়মাবলী",
  SETTINGS: "পাসওয়ার্ড_ও_সেটিংস",
  // Created lazily, only once a shop with the Due Ledger add-on records its first বাকি.
  DUE: "বাকি_খাতা",
} as const;

// লেনদেন_বিস্তারিত (log) columns, 1-indexed to match Sheets ranges.
export const LOG_COLUMNS = {
  ID: 1,
  DATE: 2,
  TIME: 3,
  TYPE: 4,
  AMOUNT: 5,
  SERIAL_NO: 6,
  NOTES: 7,
  OPERATOR: 8,
  UPDATED_AT: 9,
  IS_DELETED: 10, // New column — GAS never had this because it never soft-deleted rows
  // (it just omitted them on full rewrite). Append-only requires an explicit flag.
} as const;

export const LOG_HEADER_ROW = [
  "আইডি", "তারিখ", "সময়", "ধরন", "টাকার পরিমাণ", "কাস্টমার নং", "বিবরণ / নোট", "অপারেটর", "আপডেট সময়", "মুছে ফেলা হয়েছে",
];

export const DUE_HEADER_ROW = ["তারিখ", "সময়", "কাস্টমারের নাম", "টাকার পরিমাণ (৳)", "অপারেটর", "রেকর্ড আইডি", "বিক্রির এন্ট্রি", "পরিশোধিত (৳)", "অবশিষ্ট বাকি (৳)", "পরিশোধের বিবরণ"];

export const SUMMARY_HEADER_ROW = [
  "তারিখ", "মাল ক্রয় (৳)", "মাল বিক্রি (৳)", "অবশিষ্ট স্টক (৳)", "কাস্টমার সংখ্যা", "সর্বশেষ আপডেট",
];

// পাসওয়ার্ড_ও_সেটিংস fixed cell locations (match gas-template.ts's readAuthConfig/B3/B4).
export const SETTINGS_CELLS = {
  MANAGER_PIN: "B3",
  ADMIN_PIN: "B4",
};

export const DEFAULT_MANAGER_PIN = "1122";
export const DEFAULT_ADMIN_PIN = "7788";

export const TYPE_LABEL = {
  SALE: "বিক্রি",
  PURCHASE: "মাল ক্রয়",
} as const;
