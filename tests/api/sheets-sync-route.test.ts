import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { createFakeSheetsClient } from "../helpers/fake-sheets-client";

const fake = createFakeSheetsClient();

vi.mock("@/lib/sheets/auth", () => ({
  getSheetsClient: async () => fake.client,
  isPermissionError: () => false,
}));

import { POST } from "@/app/api/sheets-sync/route";
import { _resetEnsureCacheForTests } from "@/lib/sheets/ensure";
import { _resetRateLimitForTests } from "@/lib/sheets/rate-limit";

const SHEET_ID = "a".repeat(44); // realistic-length fake Sheet ID

function postTo(body: unknown, extraHeaders: Record<string, string> = {}) {
  const payload = JSON.stringify(body);
  const req = new Request("http://localhost/api/sheets-sync", {
    method: "POST",
    headers: { "Content-Type": "application/json", "content-length": String(Buffer.byteLength(payload)), ...extraHeaders },
    body: payload,
  });
  return POST(req as unknown as NextRequest);
}

describe("POST /api/sheets-sync", () => {
  beforeEach(() => {
    fake._sheets.clear();
    _resetEnsureCacheForTests();
    _resetRateLimitForTests();
  });

  it("rejects a missing sheetId", async () => {
    const res = await postTo({ payload: { action: "BATCH_SYNC" } });
    expect(res.status).toBe(400);
  });

  it("rejects a sheetId that doesn't look like a real Sheet ID", async () => {
    const res = await postTo({ sheetId: "not a sheet id!", payload: { action: "BATCH_SYNC" } });
    expect(res.status).toBe(400);
  });

  it("rejects an oversized request body before even parsing it", async () => {
    // "content-length" is a forbidden header name on a constructed Request/fetch call (the
    // Fetch spec strips it) — duck-type a minimal request instead, as sync-route.test.ts does.
    const fakeReq = {
      headers: { get: (k: string) => (k === "content-length" ? String(3 * 1024 * 1024) : null) },
      json: async () => ({ sheetId: SHEET_ID, payload: { action: "BATCH_SYNC" } }),
    };
    const res = await POST(fakeReq as unknown as NextRequest);
    expect(res.status).toBe(413);
  });

  it("rejects an unknown action", async () => {
    const res = await postTo({ sheetId: SHEET_ID, payload: { action: "DROP_TABLES" } });
    expect(res.status).toBe(400);
  });

  it("BATCH_SYNC: inserts a sale and returns it in serverChanges", async () => {
    const res = await postTo({
      sheetId: SHEET_ID,
      payload: { action: "BATCH_SYNC", mutations: [{ mutation_id: "m1", record_id: "ID1", action: "INSERT", payload: { type: "SALE", amount: 100, date: "2026-01-01", time: "10:00:00" } }] },
    });
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.serverChanges.find((r: { id: string }) => r.id === "ID1").amount).toBe(100);
  });

  it("CLEAR_ALL_DATA: rejects without the correct admin pin", async () => {
    const res = await postTo({ sheetId: SHEET_ID, payload: { action: "CLEAR_ALL_DATA", adminPin: "wrong" } });
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.success).toBe(false);
  });

  it("CLEAR_ALL_DATA: succeeds with the correct (default) admin pin", async () => {
    const res = await postTo({ sheetId: SHEET_ID, payload: { action: "CLEAR_ALL_DATA", adminPin: "7788" } });
    const json = await res.json();
    expect(json.success).toBe(true);
  });

  it("UPDATE_PASSWORDS: rejects without the correct current admin pin", async () => {
    const res = await postTo({ sheetId: SHEET_ID, payload: { action: "UPDATE_PASSWORDS", currentAdminPin: "wrong", adminPin: "9999" } });
    expect(res.status).toBe(403);
  });

  it("UPDATE_PASSWORDS: succeeds with the correct current admin pin", async () => {
    const res = await postTo({ sheetId: SHEET_ID, payload: { action: "UPDATE_PASSWORDS", currentAdminPin: "7788", adminPin: "9999" } });
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.authConfig.adminPin).toBe("9999");
  });

  it("locks out further PIN attempts after 5 wrong guesses (brute-force guard), independently per action", async () => {
    for (let i = 0; i < 5; i++) {
      const res = await postTo({ sheetId: SHEET_ID, payload: { action: "CLEAR_ALL_DATA", adminPin: "0000" } });
      expect(res.status).toBe(403);
    }
    const lockedRes = await postTo({ sheetId: SHEET_ID, payload: { action: "CLEAR_ALL_DATA", adminPin: "7788" } }); // even the RIGHT pin
    expect(lockedRes.status).toBe(429);

    // A different action against the same sheet is not affected by CLEAR_ALL_DATA's lockout.
    const otherActionRes = await postTo({ sheetId: SHEET_ID, payload: { action: "UPDATE_PASSWORDS", currentAdminPin: "7788", adminPin: "9999" } });
    expect(otherActionRes.status).toBe(200);
  });

  it("resets the failed-attempt counter after a correct PIN", async () => {
    for (let i = 0; i < 4; i++) {
      await postTo({ sheetId: SHEET_ID, payload: { action: "CLEAR_ALL_DATA", adminPin: "0000" } });
    }
    const successRes = await postTo({ sheetId: SHEET_ID, payload: { action: "CLEAR_ALL_DATA", adminPin: "7788" } });
    expect(successRes.status).toBe(200);

    // Fresh window: 4 more wrong guesses should NOT trip the 5-attempt lockout yet.
    for (let i = 0; i < 4; i++) {
      const res = await postTo({ sheetId: SHEET_ID, payload: { action: "CLEAR_ALL_DATA", adminPin: "0000" } });
      expect(res.status).toBe(403);
    }
  });
});

describe("POST /api/sheets-sync — বাকি খাতা through the real route", () => {
  beforeEach(() => {
    fake._sheets.clear();
    _resetEnsureCacheForTests();
    _resetRateLimitForTests();
  });

  it("a DUE mutation lands in the বাকি_খাতা tab and comes back in dueEntries", async () => {
    const res = await postTo({
      sheetId: SHEET_ID,
      payload: {
        action: "BATCH_SYNC",
        lastSyncTime: "",
        wantDue: true,
        mutations: [
          { mutation_id: "m1", record_id: "DSP-261211-SAAA", action: "INSERT", payload: { id: "DSP-261211-SAAA", date: "2026-12-11", time: "10:00:00", type: "SALE", amount: 500, serial_no: 1, notes: "বাকি: করিম" } },
          { mutation_id: "m2", record_id: "DUE-DSP-261211-SAAA", action: "INSERT", payload: { kind: "DUE", id: "DUE-DSP-261211-SAAA", name: "করিম", amount: 500, date: "2026-12-11", time: "10:00:00", operator: "ম্যানেজার", sale_id: "DSP-261211-SAAA", payments: [], created_at: "x", updated_at: "x" } },
        ],
      },
    });
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.dueEntries.map((d: any) => d.name)).toEqual(["করিম"]);
    expect(fake._sheets.get("বাকি_খাতা")!.rows[1][2]).toBe("করিম");
    // the sale itself still went to the normal log, and the due did NOT leak in as a sale
    const log = fake._sheets.get("লেনদেন_বিস্তারিত")!.rows.slice(1);
    expect(log.length).toBe(1);
    expect(log[0][0]).toBe("DSP-261211-SAAA");
  });
});
