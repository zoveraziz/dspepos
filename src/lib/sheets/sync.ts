import { getSheetsClient } from "./auth";
import { readAuthConfig, safePinEqual } from "./settings";
import { clearExpenseRows } from "./expense-sync";
import { clearDueRows } from "./due-sync";
import { TABS, LOG_COLUMNS, TYPE_LABEL, SUMMARY_HEADER_ROW } from "./schema";
import { KIND_LABEL } from "../expense";
import { normalizeDate, normalizeTime, parseAmount } from "../sync/normalize";

export interface SyncMutationInput {
  mutation_id: string;
  record_id: string;
  action: "INSERT" | "UPDATE" | "DELETE";
  payload: Record<string, unknown>;
}

export interface ServerRecord {
  id: string;
  date: string;
  time: string;
  type: "SALE" | "PURCHASE";
  amount: number;
  serial_no: number;
  notes: string;
  operator: string;
  created_at: string;
  updated_at: string;
  is_deleted: number;
}

interface InMemoryRow {
  rowNumber: number; // 1-indexed sheet row, including header
  record: ServerRecord;
}

const LOG_RANGE = `${TABS.LOG}!A2:J`;
const LOG_FULL_ROW_RANGE = (row: number) => `${TABS.LOG}!A${row}:J${row}`;

async function readAllLogRows(sheetId: string): Promise<InMemoryRow[]> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: LOG_RANGE });
  const rows = res.data.values || [];
  const out: InMemoryRow[] = [];
  rows.forEach((row, idx) => {
    const id = String(row[LOG_COLUMNS.ID - 1] || "").trim();
    if (!id) return; // skip blank trailing rows
    const isPurchase = String(row[LOG_COLUMNS.TYPE - 1] || "").trim().normalize("NFC") === TYPE_LABEL.PURCHASE.normalize("NFC");
    out.push({
      rowNumber: idx + 2, // +2: 1-indexed, plus header row
      record: {
        id,
        date: normalizeDate(row[LOG_COLUMNS.DATE - 1], id),
        time: normalizeTime(row[LOG_COLUMNS.TIME - 1]),
        type: isPurchase ? "PURCHASE" : "SALE",
        amount: parseAmount(row[LOG_COLUMNS.AMOUNT - 1]),
        serial_no: Number(row[LOG_COLUMNS.SERIAL_NO - 1]) || 0,
        notes: String(row[LOG_COLUMNS.NOTES - 1] || ""),
        operator: String(row[LOG_COLUMNS.OPERATOR - 1] || (isPurchase ? "অ্যাডমিন" : "ম্যানেজার")),
        created_at: String(row[LOG_COLUMNS.UPDATED_AT - 1] || ""),
        updated_at: String(row[LOG_COLUMNS.UPDATED_AT - 1] || ""),
        is_deleted: Number(row[LOG_COLUMNS.IS_DELETED - 1]) || 0,
      },
    });
  });
  return out;
}

function recordToRowValues(r: ServerRecord): unknown[] {
  return [
    r.id,
    r.date,
    r.time,
    r.type === "PURCHASE" ? TYPE_LABEL.PURCHASE : TYPE_LABEL.SALE,
    r.amount,
    r.serial_no,
    r.notes,
    r.operator,
    r.updated_at,
    r.is_deleted,
  ];
}

export interface BatchSyncResult {
  serverTime: string;
  serverChanges: ServerRecord[];
}

// Append-only core: new records are appended (Sheets API serializes concurrent
// appends server-side — no read-modify-write race like the old full-rewrite model).
// Edits/deletes target the mutated record's own row by index and never touch or
// reorder any other row, so a row's position is stable for the sheet's lifetime.
export async function batchSync(
  sheetId: string,
  mutations: SyncMutationInput[],
  lastSyncTime: string
): Promise<BatchSyncResult> {
  // Caller (the API route) is responsible for calling ensureSheets() first —
  // centralized there so every action (not just BATCH_SYNC) gets it exactly once.
  const sheets = await getSheetsClient();
  const now = new Date().toISOString();

  // (a pull with nothing to write needs no up-front read: the one read at the end is enough — every
  // Sheets read counts against one shared per-minute quota)
  const existingRows = mutations.length > 0 ? await readAllLogRows(sheetId) : [];
  const byId = new Map(existingRows.map((r) => [r.record.id, r]));

  const rowUpdates: { range: string; values: unknown[][] }[] = [];
  const newRows: unknown[][] = [];
  const newRowIndex = new Map<string, number>(); // id → position in newRows (rows not in the Sheet yet)
  const touchedDates = new Set<string>();

  for (const m of mutations) {
    const recId = String(m.record_id || "").trim();
    if (!recId) continue;

    if (m.action === "DELETE") {
      const existing = byId.get(recId);
      if (existing) {
        existing.record.is_deleted = 1;
        existing.record.updated_at = now;
        if (existing.rowNumber >= 1) {
          rowUpdates.push({ range: LOG_FULL_ROW_RANGE(existing.rowNumber), values: [recordToRowValues(existing.record)] });
        } else if (newRowIndex.has(recId)) {
          // added earlier in this same batch: it has no row yet, so change the row about to be appended
          newRows[newRowIndex.get(recId)!] = recordToRowValues(existing.record);
        }
        touchedDates.add(existing.record.date);
      }
      continue;
    }

    const payload = m.payload || {};
    const amount = parseAmount(payload.amount);
    if (amount <= 0) continue; // same "never allow 0/negative" rule as the GAS/proxy path

    const isPurchase = payload.type === "PURCHASE";
    const date = normalizeDate(payload.date as string, recId) || normalizeDate(new Date());
    const record: ServerRecord = {
      id: recId,
      date,
      time: normalizeTime(payload.time as string),
      type: isPurchase ? "PURCHASE" : "SALE",
      amount,
      serial_no: Number(payload.serial_no) || 0,
      notes: String(payload.notes || ""),
      // An UPDATE payload built from the local DB has no operator column — keep the one
      // already in the sheet instead of resetting it to the default.
      operator: String(
        payload.operator || byId.get(recId)?.record.operator || (isPurchase ? "অ্যাডমিন" : "ম্যানেজার")
      ),
      created_at: String(payload.created_at || now),
      updated_at: now,
      is_deleted: 0,
    };
    touchedDates.add(date);

    const existing = byId.get(recId);
    if (existing && existing.record.is_deleted && m.action === "UPDATE") {
      // Never resurrect a row already deleted on another device on a stale UPDATE
      continue;
    }
    if (existing) {
      if (existing.rowNumber >= 1) {
        rowUpdates.push({ range: LOG_FULL_ROW_RANGE(existing.rowNumber), values: [recordToRowValues(record)] });
      } else if (newRowIndex.has(recId)) {
        newRows[newRowIndex.get(recId)!] = recordToRowValues(record); // same batch: update the pending row, never "row -1"
      }
      existing.record = record;
    } else {
      newRowIndex.set(recId, newRows.length);
      newRows.push(recordToRowValues(record));
      // Placeholder row number; resolved to a real one after the append call below,
      // only needed if a later resequencing pass must address it directly (it won't,
      // since new rows are already correct-by-construction for their own content —
      // only their serial_no might shift below).
      byId.set(recId, { rowNumber: -1, record });
    }
  }

  if (newRows.length > 0) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: sheetId,
      range: LOG_RANGE,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: newRows },
    });
  }

  if (rowUpdates.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: { valueInputOption: "RAW", data: rowUpdates },
    });
    rowUpdates.length = 0;
  }

  // Re-sequence customer serial numbers, but ONLY for dates touched by this batch —
  // not the whole sheet's history — bounding the cost of this operation to roughly
  // "today, plus any backdated offline entries," instead of years of data.
  if (touchedDates.size > 0) {
    // Must re-read post-append & post-update to learn real row numbers and active status.
    const freshRows = await readAllLogRows(sheetId);
    const byDate = new Map<string, InMemoryRow[]>();
    for (const row of freshRows) {
      if (row.record.is_deleted) continue;
      if (row.record.type !== "SALE") continue;
      if (!touchedDates.has(row.record.date)) continue;
      if (!byDate.has(row.record.date)) byDate.set(row.record.date, []);
      byDate.get(row.record.date)!.push(row);
    }
    for (const rows of byDate.values()) {
      rows.sort((a, b) => a.record.time.localeCompare(b.record.time) || a.rowNumber - b.rowNumber);
      rows.forEach((row, idx) => {
        const seq = idx + 1;
        if (row.record.serial_no !== seq) {
          row.record.serial_no = seq;
          row.record.updated_at = now;
          const noteTrimmed = row.record.notes.trim();
          if (!noteTrimmed) {
            row.record.notes = `কাস্টমার #${seq}`;
          } else if (/^কাস্টমার\s*#\d+/.test(noteTrimmed) || noteTrimmed === "কাস্টমার") {
            row.record.notes = noteTrimmed.replace(/^কাস্টমার(?:\s*#\d+)?/, `কাস্টমার #${seq}`);
          }
          rowUpdates.push({ range: LOG_FULL_ROW_RANGE(row.rowNumber), values: [recordToRowValues(row.record)] });
        }
      });
    }
  }

  if (rowUpdates.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: { valueInputOption: "RAW", data: rowUpdates },
    });
  }

  if (touchedDates.size > 0) {
    await rewriteSummaryForDates(sheetId);
  }

  const allRows = await readAllLogRows(sheetId);
  const activeRows = allRows.filter((r) => !r.record.is_deleted);
  // A delta reply must include recently-deleted rows too (is_deleted:1 and all), not just
  // active ones -- the client's reconcile only trusts an explicit is_deleted flag to delete
  // a record on a delta sync (see reconcileServerSnapshot's isFullSnapshot gate); filtering
  // from activeRows here would silently drop every deletion from every delta response,
  // so another device would never learn a record was removed.
  const serverChanges = lastSyncTime
    ? allRows.filter((r) => r.record.updated_at > lastSyncTime).map((r) => r.record)
    : activeRows.map((r) => r.record);

  return { serverTime: now, serverChanges };
}

// Daily summary is recomputed from the full (already-in-memory) active row set and
// rewritten in one call — this tab stays small (one row per calendar day of
// operation, not per transaction), so a full rewrite of it is cheap indefinitely,
// unlike the log tab.
// Each day's খরচ (৳) = the "খরচ" rows of the খরচ_খাতা tab for that date (cash-outs / opening cash /
// stock rows are not expenses). Missing tab or any read problem = no expenses; sales never depend on it.
async function readExpenseTotalsByDate(sheetId: string): Promise<Map<string, number>> {
  const totals = new Map<string, number>();
  try {
    const sheets = await getSheetsClient();
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: `${TABS.EXPENSE}!A2:H` });
    for (const r of res.data.values || []) {
      const date = normalizeDate(r?.[0]);
      const kind = String(r?.[7] ?? "").trim();
      const amount = parseAmount(r?.[3]);
      if (!date || !String(r?.[6] ?? "").trim() || !(amount > 0)) continue; // junk row / no id
      if (kind && kind !== KIND_LABEL.EXPENSE) continue;
      totals.set(date, (totals.get(date) || 0) + amount);
    }
  } catch {
    /* no খরচ_খাতা tab (add-on never used) → no expense column values */
  }
  return totals;
}

export async function rewriteSummaryForDates(sheetId: string): Promise<void> {
  const sheets = await getSheetsClient();
  const rows = (await readAllLogRows(sheetId)).filter((r) => !r.record.is_deleted);

  const expenseByDate = await readExpenseTotalsByDate(sheetId);
  const dateMap = new Map<string, { purchase: number; sale: number; count: number }>();
  for (const date of expenseByDate.keys()) dateMap.set(date, { purchase: 0, sale: 0, count: 0 });
  for (const { record } of rows) {
    if (!dateMap.has(record.date)) dateMap.set(record.date, { purchase: 0, sale: 0, count: 0 });
    const d = dateMap.get(record.date)!;
    if (record.type === "PURCHASE") d.purchase += record.amount;
    else {
      d.sale += record.amount;
      d.count += 1;
    }
  }

  const sortedDates = Array.from(dateMap.keys()).sort();
  let running = 0;
  let totalPurchase = 0;
  let totalSale = 0;
  let totalCustomers = 0;
  let totalExpense = 0;
  const summaryRows: unknown[][] = [];
  for (const date of sortedDates) {
    const d = dateMap.get(date)!;
    running += d.purchase - d.sale;
    totalPurchase += d.purchase;
    totalSale += d.sale;
    totalCustomers += d.count;
    const expense = Math.round(((expenseByDate.get(date) || 0) + Number.EPSILON) * 100) / 100;
    totalExpense += expense;
    summaryRows.push([date, d.purchase, d.sale, running, d.count, new Date().toISOString(), expense]);
  }
  if (summaryRows.length > 0) {
    summaryRows.push(["মোট সর্বমোট হিসাব", totalPurchase, totalSale, running, totalCustomers, "সার্বিক ব্যালেন্স", Math.round((totalExpense + Number.EPSILON) * 100) / 100]);
  }

  const sheetsMeta = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  const summarySheetId = sheetsMeta.data.sheets?.find((s) => s.properties?.title === TABS.SUMMARY)?.properties
    ?.sheetId;
  if (summarySheetId !== undefined && summarySheetId !== null) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: {
        requests: [
          { updateCells: { range: { sheetId: summarySheetId, startRowIndex: 1 }, fields: "userEnteredValue" } },
        ],
      },
    });
  }
  if (summaryRows.length > 0) {
    // header too (G1 "খরচ (৳)" for tabs created before the column existed)
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `${TABS.SUMMARY}!A1`,
      valueInputOption: "RAW",
      requestBody: { values: [SUMMARY_HEADER_ROW, ...summaryRows] },
    });
  }
}

// Gated the same way as gas-template.ts's CLEAR_ALL_DATA fix: caller must supply the
// current admin pin. Clears row content but leaves the Settings tab (PINs, feature
// flags) untouched, matching existing behavior.
export async function clearAllData(
  sheetId: string,
  suppliedAdminPin: string
): Promise<{ ok: boolean; error?: string }> {
  const auth = await readAuthConfig(sheetId);
  if (!safePinEqual(suppliedAdminPin, auth.adminPin)) {
    return { ok: false, error: "ভুল অ্যাডমিন পাসওয়ার্ড! ডাটা মোছা বাতিল করা হয়েছে।" };
  }
  const sheets = await getSheetsClient();
  await sheets.spreadsheets.values.clear({ spreadsheetId: sheetId, range: `${TABS.LOG}!A2:J` });
  await sheets.spreadsheets.values.clear({ spreadsheetId: sheetId, range: `${TABS.SUMMARY}!A2:G` });
  await clearDueRows(sheetId);
  await clearExpenseRows(sheetId);
  return { ok: true };
}
