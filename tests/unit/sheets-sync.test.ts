import { describe, it, expect, beforeEach, vi } from "vitest";
import { createFakeSheetsClient } from "../helpers/fake-sheets-client";

const fake = createFakeSheetsClient();

vi.mock("@/lib/sheets/auth", () => ({
  getSheetsClient: async () => fake.client,
  isPermissionError: () => false,
}));

import { ensureSheets, _resetEnsureCacheForTests } from "@/lib/sheets/ensure";
import { readAuthConfig, writeAuthConfig, readFeatureFlags, readAuthAndFeatureFlags } from "@/lib/sheets/settings";
import { batchSync, clearAllData } from "@/lib/sheets/sync";
import { TABS } from "@/lib/sheets/schema";

const SHEET_ID = "fake-sheet-id";

function resetFakeSheets() {
  fake._sheets.clear();
  _resetEnsureCacheForTests();
}

describe("ensureSheets", () => {
  beforeEach(resetFakeSheets);

  it("creates all required tabs with headers on a blank spreadsheet", async () => {
    await ensureSheets(SHEET_ID);
    expect(fake._sheets.has(TABS.LOG)).toBe(true);
    expect(fake._sheets.has(TABS.SUMMARY)).toBe(true);
    expect(fake._sheets.has(TABS.SETTINGS)).toBe(true);
    expect(fake._sheets.get(TABS.LOG)!.rows[0][0]).toBe("আইডি");
  });

  it("is idempotent — running it twice does not duplicate tabs or wipe existing data", async () => {
    await ensureSheets(SHEET_ID);
    fake._sheets.get(TABS.LOG)!.rows.push(["x1", "2026-01-01", "10:00:00", "বিক্রি", 50, 1, "n", "op", "t", 0]);
    await ensureSheets(SHEET_ID);
    expect(fake._sheets.get(TABS.LOG)!.rows.length).toBe(2); // header + the one row we added
  });

  it("skips the spreadsheet metadata check on a repeat call within the cache TTL (quota-saving fast path)", async () => {
    const getSpy = vi.spyOn(fake.client.spreadsheets, "get");
    await ensureSheets(SHEET_ID);
    expect(getSpy).toHaveBeenCalledTimes(1);
    await ensureSheets(SHEET_ID);
    // still 1: the second call hit the in-memory cache and never touched the API
    expect(getSpy).toHaveBeenCalledTimes(1);
    getSpy.mockRestore();
  });

  it("re-checks the spreadsheet after the test cache reset (simulating a different sheet / cold cache)", async () => {
    await ensureSheets(SHEET_ID);
    _resetEnsureCacheForTests();
    const getSpy = vi.spyOn(fake.client.spreadsheets, "get");
    await ensureSheets(SHEET_ID);
    expect(getSpy).toHaveBeenCalledTimes(1);
    getSpy.mockRestore();
  });
});

describe("Settings: readAuthConfig / writeAuthConfig", () => {
  beforeEach(async () => {
    resetFakeSheets();
    await ensureSheets(SHEET_ID);
  });

  it("returns default pins (1122/7788) on a freshly created settings tab", async () => {
    const auth = await readAuthConfig(SHEET_ID);
    expect(auth).toEqual({ managerPin: "1122", adminPin: "7788" });
  });

  it("rejects a password change with the wrong current admin pin, and writes nothing", async () => {
    const result = await writeAuthConfig(SHEET_ID, { adminPin: "9999" }, "0000");
    expect(result.ok).toBe(false);
    const auth = await readAuthConfig(SHEET_ID);
    expect(auth.adminPin).toBe("7788"); // unchanged
  });

  it("accepts a password change with the correct current admin pin", async () => {
    const result = await writeAuthConfig(SHEET_ID, { adminPin: "4321" }, "7788");
    expect(result.ok).toBe(true);
    const auth = await readAuthConfig(SHEET_ID);
    expect(auth.adminPin).toBe("4321");
  });

  it("readAuthAndFeatureFlags returns the same data as the two separate reads, in a single batchGet call", async () => {
    const batchGetSpy = vi.spyOn(fake.client.spreadsheets.values, "batchGet");
    const combined = await readAuthAndFeatureFlags(SHEET_ID);
    expect(batchGetSpy).toHaveBeenCalledTimes(1);
    const separateAuth = await readAuthConfig(SHEET_ID);
    const separateFlags = await readFeatureFlags(SHEET_ID);
    expect(combined.authConfig).toEqual(separateAuth);
    expect(combined.featureFlags).toEqual(separateFlags);
    batchGetSpy.mockRestore();
  });
});

describe("batchSync", () => {
  beforeEach(async () => {
    resetFakeSheets();
    await ensureSheets(SHEET_ID);
  });

  it("appends a new sale as a new row", async () => {
    const res = await batchSync(
      SHEET_ID,
      [{ mutation_id: "m1", record_id: "DSP-260101-S001", action: "INSERT", payload: { type: "SALE", amount: 100, date: "2026-01-01", time: "10:00:00" } }],
      ""
    );
    expect(res.serverChanges).toHaveLength(1);
    expect(res.serverChanges[0].amount).toBe(100);
    expect(fake._sheets.get(TABS.LOG)!.rows.length).toBe(2); // header + 1
  });

  it("updates the SAME row in place for a repeated record_id, never appending a duplicate", async () => {
    await batchSync(SHEET_ID, [{ mutation_id: "m1", record_id: "ID1", action: "INSERT", payload: { type: "SALE", amount: 100, date: "2026-01-01", time: "10:00:00" } }], "");
    await batchSync(SHEET_ID, [{ mutation_id: "m2", record_id: "ID1", action: "UPDATE", payload: { type: "SALE", amount: 150, date: "2026-01-01", time: "10:00:00" } }], "");
    expect(fake._sheets.get(TABS.LOG)!.rows.length).toBe(2); // still header + 1, not 2 data rows
    const res = await batchSync(SHEET_ID, [], "");
    expect(res.serverChanges.find((r) => r.id === "ID1")!.amount).toBe(150);
  });

  it("soft-deletes by flagging is_deleted, without removing the row", async () => {
    await batchSync(SHEET_ID, [{ mutation_id: "m1", record_id: "ID1", action: "INSERT", payload: { type: "SALE", amount: 100, date: "2026-01-01", time: "10:00:00" } }], "");
    await batchSync(SHEET_ID, [{ mutation_id: "m2", record_id: "ID1", action: "DELETE", payload: {} }], "");
    expect(fake._sheets.get(TABS.LOG)!.rows.length).toBe(2); // row still physically present
    const res = await batchSync(SHEET_ID, [], "");
    expect(res.serverChanges.find((r) => r.id === "ID1")).toBeUndefined(); // filtered out as deleted
  });

  it("drops mutations with zero or negative amount instead of writing them", async () => {
    const res = await batchSync(
      SHEET_ID,
      [{ mutation_id: "m1", record_id: "ID1", action: "INSERT", payload: { type: "SALE", amount: 0, date: "2026-01-01", time: "10:00:00" } }],
      ""
    );
    expect(res.serverChanges).toHaveLength(0);
    expect(fake._sheets.get(TABS.LOG)!.rows.length).toBe(1); // header only
  });

  it("re-sequences customer serial numbers in chronological order within the same day, across separate sync calls", async () => {
    // Simulates two different devices/cashiers syncing independently through the day.
    await batchSync(SHEET_ID, [{ mutation_id: "m1", record_id: "A", action: "INSERT", payload: { type: "SALE", amount: 10, date: "2026-01-01", time: "09:00:00" } }], "");
    await batchSync(SHEET_ID, [{ mutation_id: "m2", record_id: "B", action: "INSERT", payload: { type: "SALE", amount: 20, date: "2026-01-01", time: "11:00:00" } }], "");
    // A third sale lands BETWEEN A and B chronologically — must shift B's serial from 2 to 3.
    await batchSync(SHEET_ID, [{ mutation_id: "m3", record_id: "C", action: "INSERT", payload: { type: "SALE", amount: 15, date: "2026-01-01", time: "10:00:00" } }], "");

    const res = await batchSync(SHEET_ID, [], "");
    const byId = Object.fromEntries(res.serverChanges.map((r) => [r.id, r.serial_no]));
    expect(byId.A).toBe(1);
    expect(byId.C).toBe(2);
    expect(byId.B).toBe(3);
  });

  it("never mixes up serial numbers across two different dates", async () => {
    await batchSync(SHEET_ID, [{ mutation_id: "m1", record_id: "A", action: "INSERT", payload: { type: "SALE", amount: 10, date: "2026-01-01", time: "09:00:00" } }], "");
    await batchSync(SHEET_ID, [{ mutation_id: "m2", record_id: "B", action: "INSERT", payload: { type: "SALE", amount: 20, date: "2026-01-02", time: "09:00:00" } }], "");
    const res = await batchSync(SHEET_ID, [], "");
    const byId = Object.fromEntries(res.serverChanges.map((r) => [r.id, r.serial_no]));
    expect(byId.A).toBe(1);
    expect(byId.B).toBe(1); // first sale of ITS OWN day, not #2
  });

  it("returns only records changed after lastSyncTime (real delta sync, unlike the old full-snapshot GAS behavior)", async () => {
    await batchSync(SHEET_ID, [{ mutation_id: "m1", record_id: "OLD", action: "INSERT", payload: { type: "SALE", amount: 10, date: "2026-01-01", time: "09:00:00" } }], "");
    const checkpoint = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    await batchSync(SHEET_ID, [{ mutation_id: "m2", record_id: "NEW", action: "INSERT", payload: { type: "SALE", amount: 20, date: "2026-01-01", time: "09:30:00" } }], "");

    const delta = await batchSync(SHEET_ID, [], checkpoint);
    const ids = delta.serverChanges.map((r) => r.id);
    expect(ids).toContain("NEW");
    expect(ids).not.toContain("OLD");

    const full = await batchSync(SHEET_ID, [], "");
    expect(full.serverChanges.map((r) => r.id)).toEqual(expect.arrayContaining(["OLD", "NEW"]));
  });

  it("a delta reply includes a recently-deleted record with is_deleted:1 (so another device's client can tell it was removed, not just unchanged)", async () => {
    await batchSync(SHEET_ID, [{ mutation_id: "m1", record_id: "ID1", action: "INSERT", payload: { type: "SALE", amount: 10, date: "2026-01-01", time: "09:00:00" } }], "");
    const checkpoint = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    await batchSync(SHEET_ID, [{ mutation_id: "m2", record_id: "ID1", action: "DELETE", payload: {} }], "");

    const delta = await batchSync(SHEET_ID, [], checkpoint);
    const deleted = delta.serverChanges.find((r) => r.id === "ID1");
    expect(deleted).toBeDefined();
    expect(deleted!.is_deleted).toBe(1);
  });

  describe("two devices on one shop, one of them offline for a while (real-world low-internet scenario)", () => {
    it("an offline device's queued sale merges correctly when it reconnects, alongside an online device's own sale made in the meantime", async () => {
      // Device B has internet the whole time and syncs its own sale right away.
      await batchSync(
        SHEET_ID,
        [{ mutation_id: "b1", record_id: "DEVICE-B-SALE", action: "INSERT", payload: { type: "SALE", amount: 200, date: "2026-01-01", time: "10:00:00" } }],
        ""
      );

      // Device A went offline BEFORE that (lastSyncTime stuck at an earlier checkpoint) and
      // queued its own sale locally while it had no signal. It only reaches the server now,
      // catching up: pushing its own queued mutation AND asking for everything since its
      // old checkpoint, in the same call -- exactly what the real SyncEngine does on
      // reconnect (the pending outbox mutations ride along with the regular sync request).
      const deviceAStaleCheckpoint = ""; // Device A never successfully synced before going offline
      const bCheckpointBeforeAReconnected = new Date().toISOString();
      await new Promise((r) => setTimeout(r, 5));
      const reconnectResult = await batchSync(
        SHEET_ID,
        [{ mutation_id: "a1", record_id: "DEVICE-A-SALE", action: "INSERT", payload: { type: "SALE", amount: 150, date: "2026-01-01", time: "09:30:00" } }],
        deviceAStaleCheckpoint
      );

      // Device A's own reply must show BOTH sales -- its own push, and whatever Device B
      // already did -- not just an echo of its own mutation.
      const idsSeenByA = reconnectResult.serverChanges.map((r) => r.id);
      expect(idsSeenByA).toEqual(expect.arrayContaining(["DEVICE-A-SALE", "DEVICE-B-SALE"]));

      // Ground truth: nothing lost, nothing duplicated, correct combined total (হিসাব ঠিক).
      const final = await batchSync(SHEET_ID, [], "");
      expect(final.serverChanges).toHaveLength(2);
      const totalAmount = final.serverChanges.reduce((sum, r) => sum + r.amount, 0);
      expect(totalAmount).toBe(350);

      // Serial numbers must reflect chronological order (A's 9:30 sale before B's 10:00 sale),
      // not insertion order, and must not collide.
      const byId = Object.fromEntries(final.serverChanges.map((r) => [r.id, r.serial_no]));
      expect(byId["DEVICE-A-SALE"]).toBe(1);
      expect(byId["DEVICE-B-SALE"]).toBe(2);

      // Device B polls again after Device A reconnected -- it must see Device A's sale too,
      // not stay stuck believing it's the only device working today.
      const bNextPoll = await batchSync(SHEET_ID, [], bCheckpointBeforeAReconnected);
      // The resequencing pass touches Device B's own row too (serial_no shifts 1 -> 2),
      // so its updated_at moves forward and it legitimately reappears in this delta as well --
      // the one invariant that actually matters here is that A's sale is now visible to B.
      expect(bNextPoll.serverChanges.map((r) => r.id)).toContain("DEVICE-A-SALE");
    });

    it("both devices offline at once, each queuing its own sale locally, still merge correctly regardless of which one reconnects first", async () => {
      // Neither device has synced before (both start from an empty checkpoint) -- this is
      // the hardest ordering: nobody has a "clean" delta to lean on, both are catching up
      // from scratch at nearly the same time.
      const first = await batchSync(
        SHEET_ID,
        [{ mutation_id: "x1", record_id: "DEVICE-X-SALE", action: "INSERT", payload: { type: "SALE", amount: 500, date: "2026-01-01", time: "08:00:00" } }],
        ""
      );
      const second = await batchSync(
        SHEET_ID,
        [{ mutation_id: "y1", record_id: "DEVICE-Y-SALE", action: "INSERT", payload: { type: "SALE", amount: 700, date: "2026-01-01", time: "08:15:00" } }],
        ""
      );

      expect(first.serverChanges.map((r) => r.id)).toContain("DEVICE-X-SALE");
      // The second device's own call must see its own write succeed too, and nothing from
      // the first device's write should have been clobbered by this independent request.
      expect(second.serverChanges.map((r) => r.id)).toEqual(expect.arrayContaining(["DEVICE-X-SALE", "DEVICE-Y-SALE"]));

      const final = await batchSync(SHEET_ID, [], "");
      expect(final.serverChanges).toHaveLength(2);
      expect(final.serverChanges.reduce((sum, r) => sum + r.amount, 0)).toBe(1200);
    });
  });
});

describe("clearAllData", () => {
  beforeEach(async () => {
    resetFakeSheets();
    await ensureSheets(SHEET_ID);
    await batchSync(SHEET_ID, [{ mutation_id: "m1", record_id: "A", action: "INSERT", payload: { type: "SALE", amount: 10, date: "2026-01-01", time: "09:00:00" } }], "");
  });

  it("refuses to clear data with the wrong admin pin, leaving data intact", async () => {
    const result = await clearAllData(SHEET_ID, "0000");
    expect(result.ok).toBe(false);
    expect(fake._sheets.get(TABS.LOG)!.rows.length).toBeGreaterThan(1);
  });

  it("clears log and summary rows with the correct admin pin, but leaves settings untouched", async () => {
    const result = await clearAllData(SHEET_ID, "7788");
    expect(result.ok).toBe(true);
    expect(fake._sheets.get(TABS.LOG)!.rows.length).toBe(1); // header only
    const auth = await readAuthConfig(SHEET_ID);
    expect(auth.adminPin).toBe("7788"); // settings tab untouched
  });
});

describe("Feature flags round-trip through the Settings tab", () => {
  beforeEach(async () => {
    resetFakeSheets();
    await ensureSheets(SHEET_ID);
  });

  it("reads back the same core defaults that ensureSheets seeded", async () => {
    const flags = await readFeatureFlags(SHEET_ID);
    expect(flags.purchase_tab).toBe(true);
    expect(flags.monthly_tab).toBe(true);
    expect(flags.addon_due_ledger).toBe(false);
  });
});

describe("one sync batch that adds a record and then changes it (never 'row -1')", () => {
  it("a sale added and deleted in the same batch is written once, flagged deleted; no range error", async () => {
    const { batchSync } = await import("@/lib/sheets/sync");
    await ensureSheets(SHEET_ID);
    const t0 = "2026-12-13";
    const res = await batchSync(
      SHEET_ID,
      [
        { mutation_id: "m1", record_id: "SALE-1", action: "INSERT", payload: { type: "SALE", amount: 500, date: t0, time: "10:00:00", notes: "x" } },
        { mutation_id: "m2", record_id: "SALE-1", action: "UPDATE", payload: { type: "SALE", amount: 700, date: t0, time: "10:00:00", notes: "x" } },
        { mutation_id: "m3", record_id: "SALE-2", action: "INSERT", payload: { type: "SALE", amount: 300, date: t0, time: "10:05:00", notes: "y" } },
        { mutation_id: "m4", record_id: "SALE-2", action: "DELETE", payload: {} },
      ],
      ""
    );
    const rows = fake._sheets.get(TABS.LOG)!.rows.slice(1).filter((r) => r[0]);
    const byId = Object.fromEntries(rows.map((r) => [r[0], r]));
    expect(rows.length).toBe(2);
    expect(byId["SALE-1"][4]).toBe(700); // the later change won, still ONE row
    expect(byId["SALE-2"][9]).toBe(1); // flagged deleted
    expect(res.serverChanges.length).toBeGreaterThan(0);
  });

  it("resequences sales cleanly after DELETE, keeps | পিস/ক্রয় metadata intact, blocks stale UPDATE resurrection, and reads NFC মাল ক্রয়", async () => {
    const { batchSync } = await import("@/lib/sheets/sync");
    await ensureSheets(SHEET_ID);
    const d = "2026-12-15";
    await batchSync(
      SHEET_ID,
      [
        { mutation_id: "i1", record_id: "S1", action: "INSERT", payload: { type: "SALE", amount: 100, date: d, time: "10:00:00", serial_no: 1, notes: "কাস্টমার #1" } },
        { mutation_id: "i2", record_id: "S2", action: "INSERT", payload: { type: "SALE", amount: 500, date: d, time: "10:05:00", serial_no: 2, notes: "কাস্টমার #2 | পিস: 3 | ক্রয়: 350" } },
        { mutation_id: "i3", record_id: "P1", action: "INSERT", payload: { type: "PURCHASE", amount: 250, date: d, time: "09:00:00", notes: "কোম্পানি: প্রাণ" } },
      ],
      ""
    );
    // Delete S1 and flip P1 to NFC "মাল ক্রয়" as GAS sheets do
    const logRows = fake._sheets.get(TABS.LOG)!.rows;
    const pRow = logRows.find((r) => r[0] === "P1")!;
    pRow[3] = "মাল ক্রয়"; // NFC য়

    const afterDel = await batchSync(
      SHEET_ID,
      [{ mutation_id: "d1", record_id: "S1", action: "DELETE", payload: {} }],
      ""
    );
    const s2Row = fake._sheets.get(TABS.LOG)!.rows.find((r) => r[0] === "S2")!;
    expect(s2Row[5]).toBe(1);
    expect(s2Row[6]).toBe("কাস্টমার #1 | পিস: 3 | ক্রয়: 350");

    // Stale UPDATE on deleted S1 must not resurrect S1
    await batchSync(
      SHEET_ID,
      [{ mutation_id: "u1", record_id: "S1", action: "UPDATE", payload: { type: "SALE", amount: 999, date: d, time: "10:00:00", notes: "পণ্য: চিপস" } }],
      ""
    );
    const s1Row = fake._sheets.get(TABS.LOG)!.rows.find((r) => r[0] === "S1")!;
    expect(s1Row[9]).toBe(1);
    expect(afterDel.serverChanges.find((r) => r.id === "P1")!.type).toBe("PURCHASE");
  });
});
