// Server side of the Due Ledger (বাকি খাতা). The "বাকি_খাতা" tab is the source of truth:
//  - the app pushes due INSERT / UPDATE(payments) / DELETE mutations here,
//  - every sync (when asked) gets the tab's full snapshot back, so a row an admin deletes or
//    edits directly in the Sheet is reflected in every app.
import { sheets_v4 } from "googleapis";
import { getSheetsClient } from "./auth";
import { TABS, DUE_COLUMNS as C, DUE_HEADER_ROW, DUE_EXTRA_HEADER_ROW } from "./schema";
import { normalizeDate, normalizeTime, parseAmount } from "../sync/normalize";
import { cleanDueName, cleanDueCode, cleanDuePhone, formatPayments, mergePayments, parsePayments, paidTotal, remainingOf, DuePayment } from "../due-ledger";

export interface DueServerRecord {
  id: string;
  code?: string;
  name: string;
  phone?: string;
  amount: number;
  date: string;
  time: string;
  operator: string;
  sale_id: string;
  payments: DuePayment[];
  created_at: string;
  updated_at: string;
}

export interface DueMutationInput {
  mutation_id: string;
  record_id: string;
  action: "INSERT" | "UPDATE" | "DELETE";
  payload: Record<string, unknown>;
}

export const isDueMutation = (m: { payload?: unknown }) =>
  Boolean(m && m.payload && typeof m.payload === "object" && (m.payload as { kind?: unknown }).kind === "DUE");

const RANGE = `${TABS.DUE}!A2:T`;
const rowRange = (n: number) => `${TABS.DUE}!A${n}:T${n}`;
const ensuredDue = new Map<string, number>();
const ENSURE_TTL_MS = 10 * 60 * 1000;

export function _resetDueEnsureCacheForTests() {
  ensuredDue.clear();
}

// Creates the tab on first use (shops without the add-on never get it). A tab with the
// same name but the OLD layout (v1, derived from sales) is renamed, never deleted.
export async function ensureDueTab(sheetId: string): Promise<number> {
  const sheets = await getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  const existing = (meta.data.sheets || []).find((s) => s.properties?.title === TABS.DUE);

  if (existing) {
    const head = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: `${TABS.DUE}!A1:K1` });
    const row = (head.data.values && head.data.values[0]) || [];
    if (String(row[C.ID - 1] || "") === DUE_HEADER_ROW[C.ID - 1]) {
      await ensureTotals(sheetId, false);
      ensuredDue.set(sheetId, Date.now());
      return existing.properties!.sheetId as number;
    }
    // old layout (or someone's own tab): keep its data under a new name
    const stamp = new Date().toISOString().slice(0, 10);
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: {
        requests: [
          {
            updateSheetProperties: {
              properties: { sheetId: existing.properties!.sheetId, title: `${TABS.DUE}_পুরাতন_${stamp}` },
              fields: "title",
            },
          },
        ],
      },
    });
  }

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: sheetId,
    requestBody: { requests: [{ addSheet: { properties: { title: TABS.DUE } } }] },
  });
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${TABS.DUE}!A1:K1`,
    valueInputOption: "RAW",
    requestBody: { values: [DUE_HEADER_ROW] },
  });
  await ensureTotals(sheetId, true);
  const meta2 = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  ensuredDue.set(sheetId, Date.now());
  return (meta2.data.sheets || []).find((s) => s.properties?.title === TABS.DUE)!.properties!.sheetId as number;
}

// Totals (formulas, so they follow manual edits too). All in ROW 1, which is never deleted.
// They use WHOLE-COLUMN references on purpose: a range like D2:D gets pushed down by Sheets
// every time a row is inserted at row 2 (our appends), silently turning into D10:D … and
// the totals read 0. Text (the header) is ignored by SUM, so D:D is safe.
const TOTALS_ROW = ["মোট বাকি (সব)", "=SUM(D:D)", "মোট পরিশোধিত", "=SUM(F:F)", "এখনো বাকি", "=SUM(G:G)"];

async function ensureTotals(sheetId: string, force: boolean): Promise<void> {
  const sheets = await getSheetsClient();
  let needTotals = force;
  if (!force) {
    const cur = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetId,
      range: `${TABS.DUE}!M1:T1`,
      valueRenderOption: "FORMULA",
    });
    const row = (cur.data.values && cur.data.values[0]) || [];
    const totalsOk = row[1] === TOTALS_ROW[1] && row[3] === TOTALS_ROW[3] && row[5] === TOTALS_ROW[5];
    const extrasOk = row[6] === DUE_EXTRA_HEADER_ROW[0] && row[7] === DUE_EXTRA_HEADER_ROW[1];
    if (totalsOk && extrasOk) return;
    needTotals = !totalsOk;
    if (totalsOk && !extrasOk) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: sheetId,
        range: `${TABS.DUE}!S1:T1`,
        valueInputOption: "RAW",
        requestBody: { values: [DUE_EXTRA_HEADER_ROW] },
      });
      return;
    }
  }
  if (needTotals) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `${TABS.DUE}!M1:R1`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: [TOTALS_ROW] },
    });
  }
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${TABS.DUE}!S1:T1`,
    valueInputOption: "RAW",
    requestBody: { values: [DUE_EXTRA_HEADER_ROW] },
  });
}

interface DueRow {
  rowNumber: number;
  record: DueServerRecord;
}

async function readDueRows(sheetId: string): Promise<DueRow[]> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: RANGE });
  const out: DueRow[] = [];
  (res.data.values || []).forEach((r, idx) => {
    const id = String(r[C.ID - 1] || "").trim();
    if (!id) return;
    const amount = parseAmount(r[C.AMOUNT - 1]);
    if (!(amount > 0)) return;
    out.push({
      rowNumber: idx + 2,
      record: {
        id,
        code: cleanDueCode(r[C.CODE - 1]),
        name: cleanDueName(r[C.NAME - 1]),
        phone: cleanDuePhone(r[C.PHONE - 1]),
        amount,
        date: normalizeDate(r[C.DATE - 1], id),
        time: normalizeTime(r[C.TIME - 1]),
        operator: String(r[C.OPERATOR - 1] || ""),
        sale_id: String(r[C.SALE_ID - 1] || ""),
        payments: parsePayments(r[C.PAYMENTS - 1]),
        created_at: String(r[C.UPDATED_AT - 1] || ""),
        updated_at: String(r[C.UPDATED_AT - 1] || ""),
      },
    });
  });
  return out;
}

function toRowValues(d: DueServerRecord): unknown[] {
  const paid = paidTotal(d.payments);
  return [
    d.date,
    d.time,
    d.name,
    d.amount,
    d.operator,
    paid,
    remainingOf(d.amount, d.payments),
    formatPayments(d.payments),
    d.sale_id,
    d.updated_at,
    d.id,
    "", // L
    "", // M (totals header in row 1)
    "", // N
    "", // O
    "", // P
    "", // Q
    "", // R
    cleanDueCode(d.code),
    cleanDuePhone(d.phone),
  ];
}

// Applies the app's due mutations, then (if asked) returns the tab's full snapshot.
export async function syncDues(
  sheetId: string,
  mutations: DueMutationInput[],
  wantSnapshot: boolean
): Promise<DueServerRecord[] | null> {
  if (mutations.length === 0 && !wantSnapshot) return null;

  const last = ensuredDue.get(sheetId);
  let sheetNumericId: number | null = null;
  if (!last || Date.now() - last > ENSURE_TTL_MS || mutations.length > 0) {
    sheetNumericId = await ensureDueTab(sheetId);
  }

  const sheets = await getSheetsClient();
  const now = new Date().toISOString();

  if (mutations.length > 0) {
    const rows = await readDueRows(sheetId);
    const byId = new Map(rows.map((r) => [r.record.id, r]));
    const updates: { range: string; values: unknown[][] }[] = [];
    const appends: unknown[][] = [];
    const appendIndex = new Map<string, number>(); // id → position in `appends` (rows not in the Sheet yet)
    const deletions = new Set<number>();

    for (const m of mutations) {
      const id = String(m.record_id || (m.payload as { id?: unknown }).id || "").trim();
      if (!id) continue;
      const existing = byId.get(id);

      if (m.action === "DELETE") {
        if (existing && existing.rowNumber >= 1) deletions.add(existing.rowNumber);
        else if (appendIndex.has(id)) appends[appendIndex.get(id)!] = [];
        byId.delete(id);
        continue;
      }

      const p = m.payload as Record<string, unknown>;
      const incomingPayments = Array.isArray(p.payments)
        ? (p.payments as { amount?: unknown; at?: unknown }[])
            .map((x) => ({ amount: parseAmount(x.amount), at: String(x.at || "") }))
            .filter((x) => x.amount > 0)
        : [];

      if (existing) {
        // The Sheet wins for name / amount / date (an admin may have corrected them); only
        // payments are merged, so a payment taken on another device is never lost.
        const rec = existing.record;
        if (!rec.code) rec.code = cleanDueCode(p.code);
        if ("phone" in p && p.phone !== undefined) rec.phone = cleanDuePhone(p.phone);
        rec.payments = mergePayments(rec.amount, rec.payments, incomingPayments);
        rec.updated_at = now;
        const pendingAt = appendIndex.get(id);
        if (existing.rowNumber < 1 && pendingAt !== undefined) {
          // inserted earlier in this same batch (e.g. a baki and its first payment pushed together):
          // it has no row yet, so update the row that is about to be appended — never a "row -1"
          appends[pendingAt] = toRowValues(rec);
        } else if (existing.rowNumber >= 1) {
          updates.push({ range: rowRange(existing.rowNumber), values: [toRowValues(rec)] });
        }
      } else if (m.action === "INSERT") {
        // (an UPDATE for a row that no longer exists means an admin deleted it: never resurrect)
        const amount = parseAmount(p.amount);
        const name = cleanDueName(p.name);
        if (!(amount > 0) || !name) continue;
        const rec: DueServerRecord = {
          id,
          code: cleanDueCode(p.code),
          name,
          phone: cleanDuePhone(p.phone),
          amount,
          date: normalizeDate(p.date as string, "") || normalizeDate(new Date()),
          time: normalizeTime(p.time as string),
          operator: String(p.operator || "ম্যানেজার"),
          sale_id: String(p.sale_id || ""),
          payments: mergePayments(amount, [], incomingPayments),
          created_at: now,
          updated_at: now,
        };
        appendIndex.set(id, appends.length);
        appends.push(toRowValues(rec));
        byId.set(id, { rowNumber: -1, record: rec });
      }
    }

    if (updates.length > 0) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetId,
        requestBody: { valueInputOption: "RAW", data: updates },
      });
    }
    if (deletions.size > 0) {
      const requests: sheets_v4.Schema$Request[] = [...deletions]
        .sort((a, b) => b - a) // bottom-up, so earlier row numbers stay valid
        .map((row) => ({
          deleteDimension: {
            range: { sheetId: sheetNumericId as number, dimension: "ROWS", startIndex: row - 1, endIndex: row },
          },
        }));
      await sheets.spreadsheets.batchUpdate({ spreadsheetId: sheetId, requestBody: { requests } });
    }
    const toAppend = appends.filter((r) => r.length > 0);
    if (toAppend.length > 0) {
      await sheets.spreadsheets.values.append({
        spreadsheetId: sheetId,
        range: RANGE,
        valueInputOption: "RAW",
        insertDataOption: "INSERT_ROWS",
        requestBody: { values: toAppend },
      });
    }
  }

  if (!wantSnapshot) return null;
  return (await readDueRows(sheetId)).map((r) => r.record);
}

// "Clear all data" empties all বাকি_খাতা data rows (A2:T) while preserving Row 1 headers & totals formulas.
export async function clearDueRows(sheetId: string): Promise<void> {
  const sheets = await getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  if (!(meta.data.sheets || []).some((s) => s.properties?.title === TABS.DUE)) return;
  await sheets.spreadsheets.values.clear({ spreadsheetId: sheetId, range: RANGE });
}
