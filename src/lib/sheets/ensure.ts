import { sheets_v4 } from "googleapis";
import { getSheetsClient } from "./auth";
import { TABS, LOG_HEADER_ROW, SUMMARY_HEADER_ROW, DEFAULT_MANAGER_PIN, DEFAULT_ADMIN_PIN } from "./schema";
import { FEATURE_DEFINITIONS, COUNTER_OPTION_DEFINITIONS } from "../features";

// Every client polls BATCH_SYNC every few seconds forever, and every call used to pay
// for a fresh spreadsheets.get() here — pure waste once a sheet's tabs are already set
// up, and a real contributor to exhausting Google's shared 60-req/min-per-service-account
// quota across all shops (they all share one service account). Tab structure essentially
// never changes after first setup, so skip the round-trip entirely within the TTL window.
const ENSURE_CACHE_TTL_MS = 10 * 60 * 1000;
const ensuredAt = new Map<string, number>();

export function _resetEnsureCacheForTests() {
  ensuredAt.clear();
}

// Idempotent: safe to call on every request, like gas-template.ts's ensureSheets().
// Only touches the spreadsheet when a tab is actually missing.
export async function ensureSheets(sheetId: string): Promise<Set<string>> {
  const lastEnsured = ensuredAt.get(sheetId);
  if (lastEnsured && Date.now() - lastEnsured < ENSURE_CACHE_TTL_MS) {
    return new Set([TABS.LOG, TABS.SUMMARY, TABS.SETTINGS]);
  }

  const sheets = await getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId });
  const sheetList = meta.data.sheets || [];
  const existingTitles = new Set(sheetList.map((s) => s.properties?.title || ""));

  // If migrating from GAS (NFC Bengali titles like পাসওয়ার্ড_ও_সেটিংস) to Direct API (NFD titles),
  // rename in place instead of creating duplicate tabs with default PINs.
  const renameRequests: sheets_v4.Schema$Request[] = [];
  for (const target of [TABS.LOG, TABS.SUMMARY, TABS.SETTINGS]) {
    if (existingTitles.has(target)) continue;
    const match = sheetList.find(
      (s) => s.properties?.title && s.properties.title.normalize("NFC") === target.normalize("NFC")
    );
    if (match?.properties?.sheetId !== undefined) {
      renameRequests.push({
        updateSheetProperties: {
          properties: { sheetId: match.properties.sheetId, title: target },
          fields: "title",
        },
      });
      existingTitles.add(target);
    }
  }
  if (renameRequests.length > 0) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: sheetId, requestBody: { requests: renameRequests } });
  }

  const requests: sheets_v4.Schema$Request[] = [];
  if (!existingTitles.has(TABS.LOG)) requests.push({ addSheet: { properties: { title: TABS.LOG, index: 0 } } });
  if (!existingTitles.has(TABS.SUMMARY)) requests.push({ addSheet: { properties: { title: TABS.SUMMARY, index: 0 } } });
  if (!existingTitles.has(TABS.SETTINGS)) requests.push({ addSheet: { properties: { title: TABS.SETTINGS } } });

  if (requests.length > 0) {
    await sheets.spreadsheets.batchUpdate({ spreadsheetId: sheetId, requestBody: { requests } });
  }

  const valueUpdates: { range: string; values: unknown[][] }[] = [];
  if (!existingTitles.has(TABS.LOG)) {
    valueUpdates.push({ range: `${TABS.LOG}!A1:J1`, values: [LOG_HEADER_ROW] });
  }
  if (!existingTitles.has(TABS.SUMMARY)) {
    valueUpdates.push({ range: `${TABS.SUMMARY}!A1:G1`, values: [SUMMARY_HEADER_ROW] });
  }
  if (!existingTitles.has(TABS.SETTINGS)) {
    const featureRows = [...FEATURE_DEFINITIONS, ...COUNTER_OPTION_DEFINITIONS].map((f) => [
      f.labelBn,
      f.defaultOn ? "ON" : "OFF",
      f.key,
      f.descBn,
    ]);
    valueUpdates.push({
      range: `${TABS.SETTINGS}!A1:D${6 + featureRows.length}`,
      values: [
        ["🔐 DSP ePOS - ম্যানেজার ও অ্যাডমিন পাসওয়ার্ড নিয়ন্ত্রণ", "", "", ""],
        ["রোল / পদবি", "পাসওয়ার্ড / পিন", "", ""],
        ["ম্যানেজার পাসওয়ার্ড (Manager)", DEFAULT_MANAGER_PIN, "", ""],
        ["অ্যাডমিন পাসওয়ার্ড (Admin)", DEFAULT_ADMIN_PIN, "", ""],
        ["", "", "", ""],
        ["🎛️ মেনু / মডিউল কন্ট্রোল (সুপার অ্যাডমিন)", "স্ট্যাটাস (ON / OFF)", "ফিচার কোড (বদলাবেন না)", "নির্দেশিকা"],
        ...featureRows,
      ],
    });
  }

  for (const vu of valueUpdates) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: vu.range,
      valueInputOption: "RAW",
      requestBody: { values: vu.values },
    });
  }

  existingTitles.add(TABS.LOG);
  existingTitles.add(TABS.SUMMARY);
  existingTitles.add(TABS.SETTINGS);
  ensuredAt.set(sheetId, Date.now());
  return existingTitles;
}
