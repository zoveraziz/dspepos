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
  // Created lazily, only once a shop with the Daily Expense add-on records its first খরচ.
  EXPENSE: "খরচ_খাতা",
  // Permanent cash records: opening cash, opening receivables (পাওনা) + payments, cash taken out / back.
  // A fresh start ("সব ডাটা মুছে") never empties it.
  CASH: "ক্যাশ_সামারী",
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

// বাকি_খাতা tab: the SOURCE OF TRUTH for dues. A..J are what people read; K (hidden-ish,
// last) is the record id the app uses to match rows. Paid / remaining are recomputed by
// the server from the payments cell on every write. Totals live in M:N (formulas).
export const DUE_COLUMNS = {
  DATE: 1, TIME: 2, NAME: 3, AMOUNT: 4, OPERATOR: 5, PAID: 6, REMAINING: 7, PAYMENTS: 8, SALE_ID: 9, UPDATED_AT: 10, ID: 11,
  CODE: 19, PHONE: 20,
} as const;
export const DUE_HEADER_ROW = [
  "তারিখ", "সময়", "কাস্টমারের নাম", "মোট বাকি (৳)", "অপারেটর", "পরিশোধিত (৳)", "অবশিষ্ট বাকি (৳)",
  "পরিশোধের বিবরণ", "বিক্রির আইডি", "আপডেট সময়", "আইডি",
];
export const DUE_EXTRA_HEADER_ROW = ["আইডি নং", "মোবাইল নাম্বার"];

// খরচ_খাতা tab: source of truth for expenses. G (last) is the record id the app matches on.
// H ("ধরন") is for people to read: খরচ / ড্রয়ারের বাইরে / ড্রয়ারে ফেরত / শুরুর ক্যাশ. The app itself goes by the id prefix.
export const EXPENSE_COLUMNS = { DATE: 1, TIME: 2, DESC: 3, AMOUNT: 4, OPERATOR: 5, UPDATED_AT: 6, ID: 7, KIND: 8 } as const;
export const EXPENSE_HEADER_ROW = ["তারিখ", "সময়", "বিবরণ", "টাকা (৳)", "অপারেটর", "আপডেট সময়", "আইডি", "ধরন"];

// ক্যাশ_সামারী uses the same columns; C holds a person's name for পাওনা / cash-out rows.
export const CASH_HEADER_ROW = ["তারিখ", "সময়", "নাম / বিবরণ", "টাকা (৳)", "অপারেটর", "আপডেট সময়", "আইডি", "ধরন"];

export const SUMMARY_HEADER_ROW = [
  "তারিখ", "মাল ক্রয় (৳)", "মাল বিক্রি (৳)", "অবশিষ্ট স্টক (৳)", "কাস্টমার সংখ্যা", "সর্বশেষ আপডেট", "খরচ (৳)",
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
