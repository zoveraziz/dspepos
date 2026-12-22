import crypto from "crypto";
import { getSheetsClient } from "./auth";
import { TABS, SETTINGS_CELLS, DEFAULT_MANAGER_PIN, DEFAULT_ADMIN_PIN } from "./schema";
import {
  FeatureFlags,
  normalizeFeatureFlags,
  FEATURE_DEFINITIONS,
  COUNTER_OPTION_DEFINITIONS,
} from "../features";

export function safePinEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(String(a ?? "").trim()).digest();
  const hashB = crypto.createHash("sha256").update(String(b ?? "").trim()).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export interface AuthConfig {
  managerPin: string;
  adminPin: string;
}

export async function readAuthConfig(sheetId: string): Promise<AuthConfig> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: sheetId,
    ranges: [`${TABS.SETTINGS}!${SETTINGS_CELLS.MANAGER_PIN}`, `${TABS.SETTINGS}!${SETTINGS_CELLS.ADMIN_PIN}`],
  });
  const [mRange, aRange] = res.data.valueRanges || [];
  const rawM = String(mRange?.values?.[0]?.[0] ?? "").trim();
  const rawA = String(aRange?.values?.[0]?.[0] ?? "").trim();
  return {
    managerPin: rawM.length >= 4 ? rawM : DEFAULT_MANAGER_PIN,
    adminPin: rawA.length >= 4 ? rawA : DEFAULT_ADMIN_PIN,
  };
}

// Mirrors the gas-template.ts UPDATE_PASSWORDS security fix: the caller must already
// know the CURRENT admin pin. Returns false (and writes nothing) if it doesn't match.
export async function writeAuthConfig(
  sheetId: string,
  update: { managerPin?: string; adminPin?: string },
  currentAdminPin: string
): Promise<{ ok: boolean; error?: string; authConfig: AuthConfig }> {
  const current = await readAuthConfig(sheetId);
  if (!safePinEqual(currentAdminPin, current.adminPin)) {
    return { ok: false, error: "ভুল অ্যাডমিন পাসওয়ার্ড! পাসওয়ার্ড পরিবর্তন করা যায়নি।", authConfig: current };
  }

  const sheets = await getSheetsClient();
  const data: { range: string; values: unknown[][] }[] = [];
  const newM = String(update.managerPin || "").trim();
  const newA = String(update.adminPin || "").trim();
  if (newM.length >= 4) {
    data.push({ range: `${TABS.SETTINGS}!${SETTINGS_CELLS.MANAGER_PIN}`, values: [[newM]] });
  }
  if (newA.length >= 4) {
    data.push({ range: `${TABS.SETTINGS}!${SETTINGS_CELLS.ADMIN_PIN}`, values: [[newA]] });
  }
  if (data.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: { valueInputOption: "RAW", data },
    });
  }
  return { ok: true, authConfig: await readAuthConfig(sheetId) };
}

// Combines what readAuthConfig() and readFeatureFlags() would otherwise fetch as two
// separate Google API calls into one batchGet. Callers that need both together (the
// BATCH_SYNC hot path, polled every few seconds by every shop against one shared
// service-account quota) should use this instead of calling both functions.
export async function readAuthAndFeatureFlags(
  sheetId: string
): Promise<{ authConfig: AuthConfig; featureFlags: FeatureFlags }> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: sheetId,
    ranges: [
      `${TABS.SETTINGS}!${SETTINGS_CELLS.MANAGER_PIN}`,
      `${TABS.SETTINGS}!${SETTINGS_CELLS.ADMIN_PIN}`,
      `${TABS.SETTINGS}!A7:C30`,
    ],
  });
  const [mRange, aRange, fRange] = res.data.valueRanges || [];
  const rawM = String(mRange?.values?.[0]?.[0] ?? "").trim();
  const rawA = String(aRange?.values?.[0]?.[0] ?? "").trim();
  const authConfig: AuthConfig = {
    managerPin: rawM.length >= 4 ? rawM : DEFAULT_MANAGER_PIN,
    adminPin: rawA.length >= 4 ? rawA : DEFAULT_ADMIN_PIN,
  };

  const raw: Record<string, string> = {};
  for (const row of fRange?.values || []) {
    const status = String(row?.[1] ?? "").trim();
    const code = String(row?.[2] ?? "").trim();
    if (code) raw[code] = status;
  }
  const featureFlags = normalizeFeatureFlags(raw);

  return { authConfig, featureFlags };
}

export async function readFeatureFlags(sheetId: string): Promise<FeatureFlags> {
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: `${TABS.SETTINGS}!A7:C30`,
  });
  const raw: Record<string, string> = {};
  for (const row of res.data.values || []) {
    const status = String(row?.[1] ?? "").trim();
    const code = String(row?.[2] ?? "").trim();
    if (code) raw[code] = status;
  }
  return normalizeFeatureFlags(raw);
}

// Mirrors the "menu/module remote control" section: unauthenticated writes here
// only toggle which tabs are visible (not financial data), but we still require
// proof of Super Admin access at the API-route layer (see /api/sheets-sync) rather
// than trusting this module alone — this function assumes that check already passed.
export async function writeFeatureFlags(sheetId: string, flags: FeatureFlags): Promise<FeatureFlags> {
  const normalized = normalizeFeatureFlags(flags as unknown as Record<string, unknown>);
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: `${TABS.SETTINGS}!A7:C30`,
  });
  const rows = res.data.values || [];
  const data: { range: string; values: unknown[][] }[] = [];
  const foundCodes = new Set<string>();
  rows.forEach((row, idx) => {
    const code = String(row?.[2] ?? "").trim();
    if (code && code in normalized) {
      foundCodes.add(code);
      const rowNum = 7 + idx;
      data.push({ range: `${TABS.SETTINGS}!B${rowNum}`, values: [[normalized[code] ? "ON" : "OFF"]] });
    }
  });
  if (data.length > 0) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: { valueInputOption: "RAW", data },
    });
  }
  const allDefs = [...FEATURE_DEFINITIONS, ...COUNTER_OPTION_DEFINITIONS];
  const rowsToAppend: unknown[][] = [];
  for (const [code, isOn] of Object.entries(normalized)) {
    if (!foundCodes.has(code)) {
      const def = allDefs.find((d) => String(d.key) === code);
      rowsToAppend.push([
        def?.labelBn || code,
        isOn ? "ON" : "OFF",
        code,
        def?.descBn || "অ্যাপ সেটিংস থেকে সংযুক্ত",
      ]);
    }
  }
  if (rowsToAppend.length > 0) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: sheetId,
      range: `${TABS.SETTINGS}!A7:D`,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: rowsToAppend },
    });
  }
  return readFeatureFlags(sheetId);
}
