import { NextRequest, NextResponse } from "next/server";
import { batchSync, clearAllData, rewriteSummaryForDates } from "@/lib/sheets/sync";
import { syncDues, isDueMutation } from "@/lib/sheets/due-sync";
import { syncExpenses, isExpenseMutation } from "@/lib/sheets/expense-sync";
import {
  readAuthConfig,
  writeAuthConfig,
  readFeatureFlags,
  writeFeatureFlags,
  readAuthAndFeatureFlags,
  safePinEqual,
} from "@/lib/sheets/settings";
import { isPermissionError } from "@/lib/sheets/auth";
import { ensureSheets } from "@/lib/sheets/ensure";
import { checkRateLimit, recordFailedAttempt, recordSuccess } from "@/lib/sheets/rate-limit";

const RATE_LIMITED_ACTIONS = new Set(["UPDATE_PASSWORDS", "CLEAR_ALL_DATA", "UPDATE_FEATURES"]);

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const ALLOWED_ACTIONS = new Set(["BATCH_SYNC", "CLEAR_ALL_DATA", "UPDATE_PASSWORDS", "UPDATE_FEATURES"]);
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2MB

// A Google Sheet ID is a fixed-charset token in the sheet's URL
// (docs.google.com/spreadsheets/d/<THIS PART>/edit) — never a full URL, unlike the
// legacy GAS path's endpointUrl. Rejecting anything else here is real validation,
// not just blast-radius limiting: there is no external fetch at all in this path,
// so there's no open-relay concern to begin with.
const SHEET_ID_PATTERN = /^[a-zA-Z0-9_-]{20,80}$/;

export async function POST(req: NextRequest) {
  try {
    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return NextResponse.json({ success: false, error: "Request payload too large." }, { status: 413 });
    }

    const body = await req.json();
    const sheetId = typeof body.sheetId === "string" ? body.sheetId.trim() : "";
    if (!sheetId || !SHEET_ID_PATTERN.test(sheetId)) {
      return NextResponse.json({ success: false, error: "গুগল শিট আইডি সংযুক্ত করা হয়নি।" }, { status: 400 });
    }

    const payload = body.payload || body;
    if (!payload || typeof payload.action !== "string" || !ALLOWED_ACTIONS.has(payload.action)) {
      return NextResponse.json({ success: false, error: "Unknown or missing action." }, { status: 400 });
    }

    // Idempotent and cheap (a no-op once tabs exist) — matches gas-template.ts calling
    // ensureSheets() unconditionally at the top of every doPost, so a brand-new sheet
    // works on its very first request regardless of which action that happens to be.
    await ensureSheets(sheetId);

    // A 4-digit PIN is only 10,000 combinations — without this, these actions are
    // brute-forceable in well under a minute. Checked before the real PIN comparison
    // so a locked-out attacker never even reaches it.
    if (RATE_LIMITED_ACTIONS.has(payload.action)) {
      const rl = checkRateLimit(sheetId, payload.action);
      if (!rl.allowed) {
        return NextResponse.json(
          { success: false, error: "অনেকবার ভুল পাসওয়ার্ড দেওয়া হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন।" },
          { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
        );
      }
    }

    if (payload.action === "UPDATE_PASSWORDS") {
      const currentAdminPin = String(payload.currentAdminPin || payload.adminPin || "");
      const result = await writeAuthConfig(
        sheetId,
        { managerPin: payload.managerPin, adminPin: payload.adminPin },
        currentAdminPin
      );
      if (!result.ok) {
        recordFailedAttempt(sheetId, payload.action);
        return NextResponse.json({ success: false, error: result.error }, { status: 403 });
      }
      recordSuccess(sheetId, payload.action);
      return NextResponse.json({
        success: true,
        serverTime: new Date().toISOString(),
        authConfig: result.authConfig,
        featureFlags: await readFeatureFlags(sheetId),
      });
    }

    if (payload.action === "CLEAR_ALL_DATA") {
      const result = await clearAllData(sheetId, String(payload.adminPin || ""));
      if (!result.ok) {
        recordFailedAttempt(sheetId, payload.action);
        return NextResponse.json({ success: false, error: result.error }, { status: 403 });
      }
      recordSuccess(sheetId, payload.action);
      return NextResponse.json({
        success: true,
        serverTime: new Date().toISOString(),
        serverChanges: [],
        ...(await readAuthAndFeatureFlags(sheetId)),
      });
    }

    if (payload.action === "UPDATE_FEATURES") {
      // Minimal improvement over the GAS path's current (undefended) behavior: require
      // the regular admin pin. Full Super-Admin-token verification is tracked as a
      // follow-up, same as the GAS path — not attempted tonight (see report).
      const auth = await readAuthConfig(sheetId);
      const providedAdminPin = String(payload.adminPin || "").trim();
      if (!safePinEqual(providedAdminPin, auth.adminPin)) {
        recordFailedAttempt(sheetId, payload.action);
        return NextResponse.json({ success: false, error: "ভুল অ্যাডমিন পাসওয়ার্ড!" }, { status: 403 });
      }
      recordSuccess(sheetId, payload.action);
      const featureFlags = await writeFeatureFlags(sheetId, payload.featureFlags || {});
      return NextResponse.json({
        success: true,
        serverTime: new Date().toISOString(),
        authConfig: auth,
        featureFlags,
      });
    }

    // BATCH_SYNC
    const mutations = Array.isArray(payload.mutations) ? payload.mutations : [];
    const lastSyncTime = typeof payload.lastSyncTime === "string" ? payload.lastSyncTime : "";
    // বাকি খাতা mutations (payload.kind === "DUE") are handled separately from sales.
    // দৈনিক খরচ mutations (payload.kind === "EXPENSE") likewise.
    const dueMutations = mutations.filter(isDueMutation);
    const expenseMutations = mutations.filter(isExpenseMutation);
    const saleMutations = mutations.filter((m: { payload?: unknown }) => !isDueMutation(m) && !isExpenseMutation(m));
    const result = await batchSync(sheetId, saleMutations, lastSyncTime);
    const dueEntries = await syncDues(sheetId, dueMutations, payload.wantDue === true);
    const expenseEntries = await syncExpenses(sheetId, expenseMutations, payload.wantExpense === true);
    // an expense was added / deleted → the daily summary's খরচ column must follow (best effort: never fails the sync)
    if (expenseMutations.some((m: { record_id?: string }) => String(m.record_id || "").startsWith("EXP-"))) {
      try {
        await rewriteSummaryForDates(sheetId);
      } catch (e) {
        console.error("[Sheets Sync] summary refresh after expense failed:", e);
      }
    }
    return NextResponse.json({
      success: true,
      serverTime: result.serverTime,
      serverChanges: result.serverChanges,
      ...(dueEntries ? { dueEntries } : {}),
      ...(expenseEntries ? { expenseEntries } : {}),
      ...(await readAuthAndFeatureFlags(sheetId)),
    });
  } catch (error: unknown) {
    const err = error as { message?: string };
    if (isPermissionError(error)) {
      console.error("[Sheets Sync Permission Error]:", err.message);
      return NextResponse.json(
        {
          success: false,
          error:
            "গুগল শিট অ্যাক্সেস করা যায়নি। Sheet টি Service Account এর সাথে Editor হিসেবে শেয়ার করা আছে কিনা চেক করুন।",
        },
        { status: 502 }
      );
    }
    console.error("[Sheets Sync Error]:", err.message || error);
    return NextResponse.json(
      { success: false, error: err.message || "Failed to communicate with Google Sheets." },
      { status: 500 }
    );
  }
}
