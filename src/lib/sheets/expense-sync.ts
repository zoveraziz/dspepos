// Server side of the Daily Expense add-on (দৈনিক খরচ). The "খরচ_খাতা" tab is the source of
// truth: the app pushes INSERT / DELETE mutations here, and (when asked) gets the tab's full
// snapshot back, so a row an admin edits or deletes in the Sheet shows up in every app.
import { sheets_v4 } from "googleapis";
import { getSheetsClient } from "./auth";
import { TABS, EXPENSE_COLUMNS as C, EXPENSE_HEADER_ROW } from "./schema";
import { normalizeDate, normalizeTime, parseAmount } from "../sync/normalize";
import { cleanExpenseText, entryKind, KIND_LABEL } from "../expense";

export interface ExpenseServerRecord {
  id: string;
  description: string;
  amount: number;
  date: string;
  time: string;
  operator: string;
  created_at: string;
  updated_at: string;
}

export interface ExpenseMutationInput {
  mutation_id: string;
  record_id: string;
  action: "INSERT" | "UPDATE" | "DELETE";
  payload: Record<string, unknown>;
}

export const isExpenseMutation = (m: { payload?: unknown }) =>
  Boolean(m && m.payload && typeof m.payload === "object" && (m.payload as { kind?: unknown }).kind === "EXPENSE");

const RANGE = `${TABS.EXPENSE}!A2:H`;
const kindLabelOf = (id: string) => KIND_LABEL[entryKind(id) || "EXPENSE"];
const ensured = new Map<string, number>();
const ENSURE_TTL_MS = 10 * 60 * 1000;

export function _resetExpenseEnsureCacheForTests() {
  ensured.clear();
}

// Totals sit in J:L with the label in row 1 and the amount right UNDER it (row 2), using
// whole-column refs (a range like D2:D drifts when rows are inserted). Each total only adds up
// its own kind (column H), so cash taken out of the drawer is never mixed into "মোট খরচ".
// Rows are only ever appended / deleted inside columns A:H (see syncExpenses), so J:L never move.
const TOTALS_LABELS = ["মোট খরচ", "ড্রয়ারের বাইরে", "ড্রয়ারে ফেরত"];
const TOTALS_FORMULAS = [
  `=SUMIF(H:H,"${KIND_LABEL.EXPENSE}",D:D)`,
  `=SUMIF(H:H,"${KIND_LABEL.OUT}",D:D)`,
  `=SUMIF(H:H,"${KIND_LABEL.RETURN}",D:D)`,
];

async function ensureTotals(sheetId: string, force: boolean): Promise<void> {
  const sheets = await getSheetsClient();
  if (!force) {
    const cur = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId,
      range: `${TABS.EXPENSE}!J1:O2`,
      valueRenderOption: "FORMULA",
    });
    const [r1 = [], r2 = []] = cur.data.values || [];
    const same =
      TOTALS_LABELS.every((l, i) => r1[i] === l) &&
      TOTALS_FORMULAS.every((f, i) => r2[i] === f) &&
      [3, 4, 5].every((i) => !String(r1[i] ?? "").trim() && !String(r2[i] ?? "").trim());
    if (same) return;
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${TABS.EXPENSE}!J1:O2`,
    valueInputOption: "USER_ENTERED",
    // (M:O held the first layout's side-by-side totals: blanked)
    requestBody: { values: [[...TOTALS_LABELS, "", "", ""], [...TOTALS_FORMULAS, "", "", ""]] },
  });
}

// Creates the tab on first use (shops without the add-on never get it). Returns its numeric id.
export async function ensureExpenseTab(sheetId: string): Promise<number> {
  const sheets = await getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  const existing = (meta.data.sheets || []).find((s) => s.properties?.title === TABS.EXPENSE);
  if (existing) {
    await ensureKindColumn(sheetId);
    await ensureTotals(sheetId, false);
    ensured.set(sheetId, Date.now());
    return existing.properties!.sheetId as number;
  }
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: sheetId,
    requestBody: { requests: [{ addSheet: { properties: { title: TABS.EXPENSE } } }] },
  });
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${TABS.EXPENSE}!A1:H1`,
    valueInputOption: "RAW",
    requestBody: { values: [EXPENSE_HEADER_ROW] },
  });
  await ensureTotals(sheetId, true);
  const meta2 = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  ensured.set(sheetId, Date.now());
  return (meta2.data.sheets || []).find((s) => s.properties?.title === TABS.EXPENSE)!.properties!.sheetId as number;
}

// Tabs created by the first version had no "ধরন" column: add its header and label the
// existing rows (they are all plain expenses) so the per-kind totals add them up.
async function ensureKindColumn(sheetId: string): Promise<void> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: `${TABS.EXPENSE}!A1:H` });
  const all = res.data.values || [];
  const data: { range: string; values: unknown[][] }[] = [];
  if (String((all[0] || [])[C.KIND - 1] || "") !== EXPENSE_HEADER_ROW[C.KIND - 1]) {
    data.push({ range: `${TABS.EXPENSE}!H1`, values: [[EXPENSE_HEADER_ROW[C.KIND - 1]]] });
  }
  all.slice(1).forEach((r, idx) => {
    const id = String(r[C.ID - 1] || "").trim();
    if (id && !String(r[C.KIND - 1] || "").trim()) {
      data.push({ range: `${TABS.EXPENSE}!H${idx + 2}`, values: [[kindLabelOf(id)]] });
    }
  });
  if (data.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: { valueInputOption: "RAW", data },
    });
  }
  // the first version put a single "মোট খরচ" =SUM(D:D) in I1:J1; it would now also add up cash
  // taken out of the drawer, so remove it (the per-kind totals live in J1:O1 from now on)
  const oldTotal = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: `${TABS.EXPENSE}!I1:J1` });
  const o = (oldTotal.data.values && oldTotal.data.values[0]) || [];
  if (o[0] === "মোট খরচ") {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `${TABS.EXPENSE}!I1:J1`,
      valueInputOption: "RAW",
      requestBody: { values: [["", ""]] },
    });
  }
}

interface ExpenseRow {
  rowNumber: number;
  record: ExpenseServerRecord;
}

async function readRows(sheetId: string): Promise<ExpenseRow[]> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: RANGE });
  const out: ExpenseRow[] = [];
  (res.data.values || []).forEach((r, idx) => {
    const id = String(r[C.ID - 1] || "").trim();
    if (!id) return;
    const amount = parseAmount(r[C.AMOUNT - 1]);
    if (!(amount > 0)) return;
    out.push({
      rowNumber: idx + 2,
      record: {
        id,
        description: cleanExpenseText(r[C.DESC - 1]),
        amount,
        date: normalizeDate(r[C.DATE - 1], id),
        time: normalizeTime(r[C.TIME - 1]),
        operator: String(r[C.OPERATOR - 1] || ""),
        created_at: String(r[C.UPDATED_AT - 1] || ""),
        updated_at: String(r[C.UPDATED_AT - 1] || ""),
      },
    });
  });
  return out;
}

const toRowValues = (e: ExpenseServerRecord): unknown[] => [
  e.date, e.time, e.description, e.amount, e.operator, e.updated_at, e.id, kindLabelOf(e.id),
];

export async function syncExpenses(
  sheetId: string,
  mutations: ExpenseMutationInput[],
  wantSnapshot: boolean
): Promise<ExpenseServerRecord[] | null> {
  if (mutations.length === 0 && !wantSnapshot) return null;

  const last = ensured.get(sheetId);
  let sheetNumericId: number | null = null;
  if (!last || Date.now() - last > ENSURE_TTL_MS || mutations.length > 0) {
    sheetNumericId = await ensureExpenseTab(sheetId);
  }

  const sheets = await getSheetsClient();
  const now = new Date().toISOString();

  if (mutations.length > 0) {
    const rows = await readRows(sheetId);
    const byId = new Map(rows.map((r) => [r.record.id, r]));
    const appends: unknown[][] = [];
    const deletions = new Set<number>();
    // An id deleted anywhere in this batch is never (re)inserted by it, whatever the order.
    const deletedInBatch = new Set(
      mutations.filter((m) => m.action === "DELETE").map((m) => String(m.record_id || (m.payload as { id?: unknown }).id || "").trim())
    );

    for (const m of mutations) {
      const id = String(m.record_id || (m.payload as { id?: unknown }).id || "").trim();
      if (!id) continue;
      const existing = byId.get(id);

      if (m.action === "DELETE") {
        if (existing) deletions.add(existing.rowNumber);
        byId.delete(id);
        continue;
      }
      // INSERT (idempotent: a row that already exists — even if an admin edited it — is kept as is)
      if (existing || m.action !== "INSERT" || deletedInBatch.has(id)) continue;
      const p = m.payload as Record<string, unknown>;
      const amount = parseAmount(p.amount);
      const description = cleanExpenseText(p.description);
      if (!(amount > 0) || !description) continue;
      const rec: ExpenseServerRecord = {
        id,
        description,
        amount,
        date: normalizeDate(p.date as string, "") || normalizeDate(new Date()),
        time: normalizeTime(p.time as string),
        operator: String(p.operator || "ম্যানেজার"),
        created_at: now,
        updated_at: now,
      };
      appends.push(toRowValues(rec));
      byId.set(id, { rowNumber: -1, record: rec });
    }

    if (deletions.size > 0) {
      const requests: sheets_v4.Schema$Request[] = [...deletions]
        .sort((a, b) => b - a)
        .map((row) => ({
          // delete the row's cells in A:H only and pull the rows below up; J:L (the totals) stay put
          deleteRange: {
            range: { sheetId: sheetNumericId as number, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: 0, endColumnIndex: 8 },
            shiftDimension: "ROWS",
          },
        }));
      await sheets.spreadsheets.batchUpdate({ spreadsheetId: sheetId, requestBody: { requests } });
    }
    if (appends.length > 0) {
      await sheets.spreadsheets.values.append({
        spreadsheetId: sheetId,
        range: RANGE,
        valueInputOption: "RAW",
        // (not INSERT_ROWS: inserting whole rows would push the totals in J:L down)
        requestBody: { values: appends },
      });
    }
  }

  if (!wantSnapshot) return null;
  return (await readRows(sheetId)).map((r) => r.record);
}

// "Clear all data" empties the expense rows too (they are part of the day-to-day accounts).
// A shop that never used the add-on has no tab: nothing to do.
export async function clearExpenseRows(sheetId: string): Promise<void> {
  const sheets = await getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  if (!(meta.data.sheets || []).some((s) => s.properties?.title === TABS.EXPENSE)) return;
  await sheets.spreadsheets.values.clear({ spreadsheetId: sheetId, range: RANGE });
}
