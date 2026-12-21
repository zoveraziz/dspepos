// Server side of the Daily Expense add-on (দৈনিক খরচ). The "খরচ_খাতা" tab is the source of
// truth: the app pushes INSERT / DELETE mutations here, and (when asked) gets the tab's full
// snapshot back, so a row an admin edits or deletes in the Sheet shows up in every app.
import { sheets_v4 } from "googleapis";
import { getSheetsClient } from "./auth";
import { TABS, EXPENSE_COLUMNS as C, EXPENSE_HEADER_ROW, CASH_HEADER_ROW } from "./schema";
import { normalizeDate, normalizeTime, parseAmount } from "../sync/normalize";
import { cleanExpenseText, MAX_EXPENSE_DESC_LENGTH, MAX_STOCK_ITEM_DESC_LENGTH, entryKind, KIND_LABEL, isCashSummaryId, type CashEntryKind } from "../expense";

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

// Two tabs share this code and the column layout:
//   খরচ_খাতা     — expenses (EXP-) and the opening stock (STK-); "নতুন করে শুরু" empties it
//   ক্যাশ_সামারী — opening cash, opening পাওনা + payments, cash taken out / back; permanent
interface TabSpec {
  title: string;
  range: string;
  header: string[];
  totals: [label: string, kind: CashEntryKind][]; // label in row 1 of J.., formula right under it
}
const EXPENSE_SPEC: TabSpec = {
  title: TABS.EXPENSE,
  range: `${TABS.EXPENSE}!A2:H`,
  header: EXPENSE_HEADER_ROW,
  totals: [["মোট খরচ", "EXPENSE"]],
};
const CASH_SPEC: TabSpec = {
  title: TABS.CASH,
  range: `${TABS.CASH}!A2:H`,
  header: CASH_HEADER_ROW,
  totals: [
    ["ড্রয়ারের বাইরে", "OUT"],
    ["ড্রয়ারে ফেরত", "RETURN"],
    ["শুরুর পাওনা", "RECV"],
    ["পাওনা আদায়", "RECV_PAY"],
  ],
};
const specFor = (id: string): TabSpec => (isCashSummaryId(id) ? CASH_SPEC : EXPENSE_SPEC);

const kindLabelOf = (id: string) => KIND_LABEL[entryKind(id) || "EXPENSE"];
const ensured = new Map<string, number>();
const ENSURE_TTL_MS = 10 * 60 * 1000;

const migratedLegacy = new Map<string, number>();

export function _resetExpenseEnsureCacheForTests() {
  ensured.clear();
  migratedLegacy.clear();
}

// Before the ক্যাশ_সামারী tab existed, opening cash / cash taken out / back / পাওনা rows were written into
// খরচ_খাতা. Move any such row over (append to ক্যাশ_সামারী, then remove from খরচ_খাতা) so the Sheet's
// "ড্রয়ারের বাইরে" etc. totals count them. Idempotent; checked at most every 10 minutes per Sheet.
async function migrateLegacyCashRows(sheetId: string): Promise<void> {
  const last = migratedLegacy.get(sheetId);
  if (last && Date.now() - last < ENSURE_TTL_MS) return;
  const sheets = await getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  const expTab = (meta.data.sheets || []).find((x) => x.properties?.title === EXPENSE_SPEC.title);
  if (!expTab) {
    migratedLegacy.set(sheetId, Date.now());
    return;
  }
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: EXPENSE_SPEC.range });
  const raw = res.data.values || [];
  const legacy: { rowNumber: number; row: unknown[]; id: string }[] = [];
  raw.forEach((r, idx) => {
    const id = String(r?.[C.ID - 1] ?? "").trim();
    if (id && isCashSummaryId(id)) legacy.push({ rowNumber: idx + 2, row: r, id });
  });
  if (legacy.length === 0) {
    migratedLegacy.set(sheetId, Date.now());
    return;
  }
  await ensureTab(sheetId, CASH_SPEC);
  const inCash = new Set((await readRows(sheetId, CASH_SPEC)).map((x) => x.record.id));
  const appends = legacy
    .filter((l) => !inCash.has(l.id))
    .map((l) => {
      const v = [...l.row];
      while (v.length < 8) v.push("");
      v[C.KIND - 1] = kindLabelOf(l.id);
      return v.slice(0, 8);
    });
  if (appends.length > 0) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: sheetId,
      range: CASH_SPEC.range,
      valueInputOption: "RAW",
      requestBody: { values: appends },
    });
  }
  const requests: sheets_v4.Schema$Request[] = legacy
    .map((l) => l.rowNumber)
    .sort((a, b) => b - a) // bottom-up, so earlier row numbers stay valid
    .map((row) => ({
      deleteRange: {
        range: { sheetId: expTab.properties!.sheetId as number, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: 0, endColumnIndex: 8 },
        shiftDimension: "ROWS",
      },
    }));
  await sheets.spreadsheets.batchUpdate({ spreadsheetId: sheetId, requestBody: { requests } });
  migratedLegacy.set(sheetId, Date.now());
}

// Totals sit in J.. with the label in row 1 and the amount (formula) right UNDER it (row 2), using
// whole-column refs (a range like D2:D drifts when rows are inserted). Each total only adds up
// its own kind (column H). Rows are only ever appended / deleted inside columns A:H (see
// syncExpenses), so the totals never move. Columns after the last total (up to O) are blanked.
async function ensureTotals(sheetId: string, spec: TabSpec, force: boolean): Promise<void> {
  const sheets = await getSheetsClient();
  const labels = spec.totals.map(([l]) => l);
  const formulas = spec.totals.map(([, k]) => `=SUMIF(H:H,"${KIND_LABEL[k]}",D:D)`);
  const pad = Array.from({ length: 6 - labels.length }, () => "");
  if (!force) {
    const cur = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId,
      range: `${spec.title}!J1:O2`,
      valueRenderOption: "FORMULA",
    });
    const [r1 = [], r2 = []] = cur.data.values || [];
    const same =
      labels.every((l, i) => r1[i] === l) &&
      formulas.every((f, i) => r2[i] === f) &&
      pad.every((_, i) => !String(r1[labels.length + i] ?? "").trim() && !String(r2[labels.length + i] ?? "").trim());
    if (same) return;
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${spec.title}!J1:O2`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [[...labels, ...pad], [...formulas, ...pad]] },
  });
}

// Creates the tab on first use. Returns its numeric id.
async function ensureTab(sheetId: string, spec: TabSpec): Promise<number> {
  const sheets = await getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  const existing = (meta.data.sheets || []).find((s) => s.properties?.title === spec.title);
  if (existing) {
    if (spec === EXPENSE_SPEC) await ensureKindColumn(sheetId);
    await ensureTotals(sheetId, spec, false);
    ensured.set(`${sheetId}|${spec.title}`, Date.now());
    return existing.properties!.sheetId as number;
  }
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: sheetId,
    requestBody: { requests: [{ addSheet: { properties: { title: spec.title } } }] },
  });
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${spec.title}!A1:H1`,
    valueInputOption: "RAW",
    requestBody: { values: [spec.header] },
  });
  await ensureTotals(sheetId, spec, true);
  const meta2 = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  ensured.set(`${sheetId}|${spec.title}`, Date.now());
  return (meta2.data.sheets || []).find((s) => s.properties?.title === spec.title)!.properties!.sheetId as number;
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

function parseRows(values: unknown[][] | null | undefined): ExpenseRow[] {
  const out: ExpenseRow[] = [];
  (values || []).forEach((r, idx) => {
    const id = String(r[C.ID - 1] || "").trim();
    if (!id) return;
    const amount = parseAmount(r[C.AMOUNT - 1]);
    if (!(amount > 0)) return;
    out.push({
      rowNumber: idx + 2,
      record: {
        id,
        description: cleanExpenseText(r[C.DESC - 1], entryKind(id) === "STOCK_ITEM" ? MAX_STOCK_ITEM_DESC_LENGTH : MAX_EXPENSE_DESC_LENGTH),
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

async function readRows(sheetId: string, spec: TabSpec): Promise<ExpenseRow[]> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: spec.range });
  return parseRows(res.data.values);
}

// Both tabs in ONE request (a pull used to cost one read per tab)
async function readRowsBoth(sheetId: string): Promise<{ expense: ExpenseRow[]; cash: ExpenseRow[] }> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.batchGet({ spreadsheetId: sheetId, ranges: [EXPENSE_SPEC.range, CASH_SPEC.range] });
  const [e, c] = res.data.valueRanges || [];
  return { expense: parseRows(e?.values), cash: parseRows(c?.values) };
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

  await migrateLegacyCashRows(sheetId);

  const idOf = (m: ExpenseMutationInput) => String(m.record_id || (m.payload as { id?: unknown }).id || "").trim();
  const groups = new Map<TabSpec, ExpenseMutationInput[]>([
    [EXPENSE_SPEC, mutations.filter((m) => specFor(idOf(m)) === EXPENSE_SPEC)],
    [CASH_SPEC, mutations.filter((m) => specFor(idOf(m)) === CASH_SPEC)],
  ]);

  const snapshot: ExpenseServerRecord[] = [];
  for (const [spec, muts] of groups) {
    // a tab is only touched when it has changes to apply or a snapshot is wanted
    if (muts.length === 0 && !wantSnapshot) continue;
    const last = ensured.get(`${sheetId}|${spec.title}`);
    let sheetNumericId: number | null = null;
    if (!last || Date.now() - last > ENSURE_TTL_MS || muts.length > 0) {
      sheetNumericId = await ensureTab(sheetId, spec);
    }
    if (muts.length > 0) {
      if (sheetNumericId === null) sheetNumericId = await ensureTab(sheetId, spec);
      await applyMutations(sheetId, spec, sheetNumericId, muts, idOf);
    }
  }
  if (wantSnapshot) {
    const both = await readRowsBoth(sheetId);
    snapshot.push(...both.expense.map((r) => r.record), ...both.cash.map((r) => r.record));
  }
  return wantSnapshot ? snapshot : null;
}

async function applyMutations(
  sheetId: string,
  spec: TabSpec,
  sheetNumericId: number,
  mutations: ExpenseMutationInput[],
  idOf: (m: ExpenseMutationInput) => string
): Promise<void> {
  const sheets = await getSheetsClient();
  const now = new Date().toISOString();
  const rows = await readRows(sheetId, spec);
  const byId = new Map(rows.map((r) => [r.record.id, r]));
  const appends: unknown[][] = [];
  const deletions = new Set<number>();
  // An id deleted anywhere in this batch is never (re)inserted by it, whatever the order.
  const deletedInBatch = new Set(mutations.filter((m) => m.action === "DELETE").map(idOf));

  for (const m of mutations) {
    const id = idOf(m);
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
    const description = cleanExpenseText(p.description, entryKind(id) === "STOCK_ITEM" ? MAX_STOCK_ITEM_DESC_LENGTH : MAX_EXPENSE_DESC_LENGTH);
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
        // delete the row's cells in A:H only and pull the rows below up; the totals in J.. stay put
        deleteRange: {
          range: { sheetId: sheetNumericId, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: 0, endColumnIndex: 8 },
          shiftDimension: "ROWS",
        },
      }));
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: sheetId, requestBody: { requests } });
  }
  if (appends.length > 0) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: sheetId,
      range: spec.range,
      valueInputOption: "RAW",
      // (not INSERT_ROWS: inserting whole rows would push the totals in J.. down)
      requestBody: { values: appends },
    });
  }
}

// "Clear all data" empties BOTH খরচ_খাতা (expenses, opening stock) AND ক্যাশ_সামারী
// (opening cash, receivables, cash out/return) while preserving headers & J1:O2 totals formulas.
export async function clearExpenseRows(sheetId: string): Promise<void> {
  const sheets = await getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  const titles = new Set((meta.data.sheets || []).map((s) => s.properties?.title || ""));
  if (titles.has(TABS.EXPENSE)) {
    await sheets.spreadsheets.values.clear({ spreadsheetId: sheetId, range: EXPENSE_SPEC.range });
  }
  if (titles.has(TABS.CASH)) {
    await sheets.spreadsheets.values.clear({ spreadsheetId: sheetId, range: CASH_SPEC.range });
  }
}
