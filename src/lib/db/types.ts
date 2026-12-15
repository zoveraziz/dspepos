export interface TransactionRecord {
  id: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:MM:SS or display time
  type: "SALE" | "PURCHASE";
  amount: number;
  serial_no: number; // Customer serial for the day (e.g. 1, 2, 3...)
  notes?: string;
  created_at: string;
  updated_at: string;
  is_deleted?: number;
  operator?: string;
}

export interface DailySummaryRow {
  date: string;
  opening_stock: number;
  total_purchase: number;
  total_stock: number;
  total_sale: number;
  remaining_stock: number;
  sales_count: number;
  total_expense?: number; // that day's expenses (দৈনিক খরচ), added by the app when it shows the ledger
  total_profit?: number; // sum of (sale - cost) for entries that have a cost price (shown to Admin only)
  profit_entries_count?: number;
  opening_stock_mrp?: number;
  opening_stock_cost?: number;
  total_purchase_mrp?: number;
  total_stock_mrp?: number;
  total_stock_cost?: number;
  total_sale_cost?: number;
  remaining_stock_mrp?: number;
  remaining_stock_cost?: number;
}

export interface SyncMutation {
  mutation_id: string;
  record_id: string;
  action: "INSERT" | "UPDATE" | "DELETE";
  payload: string;
  status: "PENDING" | "SYNCING" | "FAILED";
  retry_count: number;
  created_at: string;
}

export interface DbTransactionStatement {
  sql: string;
  params?: any[];
}

// A daily expense (দৈনিক খরচ). Independent of sales/purchases/stock: it only reduces the
// day's cash. The Google Sheet tab "খরচ_খাতা" is its source of truth.
export interface ExpenseRecord {
  id: string; // "EXP-<uuid>"
  description: string;
  amount: number;
  date: string;
  time: string;
  operator: string;
  created_at: string;
  updated_at: string;
}

// A customer's বাকি (credit). Separate from the sale it came from, so deleting the sale or
// resetting sales data never removes it. The Google Sheet tab "বাকি_খাতা" is its source of truth.
export interface DueRecord {
  id: string; // "DUE-<sale id>" or "DUE-<due id>"
  code?: string; // 4-digit auto-generated customer/due ID (e.g. "1001")
  name: string;
  phone?: string;
  amount: number; // original total due
  date: string;
  time: string;
  operator: string;
  sale_id: string;
  payments: { amount: number; at: string }[];
  created_at: string;
  updated_at: string;
}
