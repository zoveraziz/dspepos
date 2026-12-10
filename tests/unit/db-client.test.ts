import { describe, it, expect, beforeEach } from "vitest";
import { dbManager } from "@/lib/db/db-client";

// happy-dom has no OPFS/crossOriginIsolated support, so dbManager falls back to the
// IndexedDB engine automatically -- that's the code path every real mobile browser
// and most desktop browsers actually use too, so it's the right thing to exercise here.

describe("DatabaseManager (IndexedDB fallback engine)", () => {
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearAllData();
  });

  it("records a sale with serial_no 1 for the first sale of the day", async () => {
    const record = await dbManager.addSale(100, "ম্যানেজার");
    expect(record.amount).toBe(100);
    expect(record.serial_no).toBe(1);
    expect(record.type).toBe("SALE");
  });

  it("increments serial_no for each subsequent sale, in order", async () => {
    const a = await dbManager.addSale(50);
    const b = await dbManager.addSale(75);
    const c = await dbManager.addSale(25);
    expect([a.serial_no, b.serial_no, c.serial_no]).toEqual([1, 2, 3]);
  });

  it("lists today's sales sorted by serial number", async () => {
    await dbManager.addSale(10);
    await dbManager.addSale(20);
    const sales = await dbManager.getTodaySales();
    expect(sales.map((s) => s.amount)).toEqual([10, 20]);
  });

  it("records a purchase and excludes it from the sales list", async () => {
    await dbManager.addPurchase(500, "Stock restock");
    const sales = await dbManager.getTodaySales();
    const purchases = await dbManager.getTodayPurchases();
    expect(sales.length).toBe(0);
    expect(purchases.length).toBe(1);
    expect(purchases[0].amount).toBe(500);
  });

  it("soft-deletes a transaction so it no longer appears in queries", async () => {
    const record = await dbManager.addSale(100);
    await dbManager.deleteTransaction(record.id);
    const sales = await dbManager.getTodaySales();
    expect(sales.find((s) => s.id === record.id)).toBeUndefined();
  });

  it("every mutation queues exactly one pending sync_outbox entry", async () => {
    await dbManager.addSale(100);
    await dbManager.addPurchase(50);
    const pending = await dbManager.getPendingMutations(50);
    expect(pending.length).toBe(2);
  });

  it("marking mutations synced clears them from the outbox", async () => {
    await dbManager.addSale(100);
    const pending = await dbManager.getPendingMutations(50);
    await dbManager.markMutationsSynced(pending.map((m) => m.mutation_id));
    const remaining = await dbManager.getPendingMutations(50);
    expect(remaining.length).toBe(0);
  });
});

describe("DatabaseManager.getDailySummaries (stock/ledger arithmetic)", () => {
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearAllData();
  });

  it("carries the opening stock forward: total_stock = opening + purchases, remaining = total_stock - sales", async () => {
    await dbManager.addPurchase(300);
    await dbManager.addSale(120);
    const today = dbManager.getTodayDateString();
    const summaries = await dbManager.getDailySummaries(1000);
    const todayRow = summaries.find((r) => r.date === today)!;
    expect(todayRow.opening_stock).toBe(1000);
    expect(todayRow.total_purchase).toBe(300);
    expect(todayRow.total_stock).toBe(1300);
    expect(todayRow.total_sale).toBe(120);
    expect(todayRow.remaining_stock).toBe(1180);
  });

  it("counts sales_count only for SALE rows, never PURCHASE rows", async () => {
    await dbManager.addSale(10);
    await dbManager.addSale(20);
    await dbManager.addPurchase(999);
    const today = dbManager.getTodayDateString();
    const summaries = await dbManager.getDailySummaries(0);
    const todayRow = summaries.find((r) => r.date === today)!;
    expect(todayRow.sales_count).toBe(2);
  });

  it("allows remaining_stock to go negative when sales exceed available stock (and does not clamp it)", async () => {
    await dbManager.addSale(500);
    const today = dbManager.getTodayDateString();
    const summaries = await dbManager.getDailySummaries(0);
    const todayRow = summaries.find((r) => r.date === today)!;
    expect(todayRow.remaining_stock).toBe(-500);
  });

  it("always includes today's row even with zero transactions, carrying the opening stock through", async () => {
    const today = dbManager.getTodayDateString();
    const summaries = await dbManager.getDailySummaries(250);
    const todayRow = summaries.find((r) => r.date === today)!;
    expect(todayRow).toBeDefined();
    expect(todayRow.opening_stock).toBe(250);
    expect(todayRow.remaining_stock).toBe(250);
  });
});

describe("DatabaseManager.reconcileServerSnapshot (sync conflict resolution)", () => {
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearAllData();
  });

  it("does not resurrect a record that has a pending local DELETE mutation", async () => {
    const record = await dbManager.addSale(100);
    await dbManager.deleteTransaction(record.id);

    // Simulate a stale server snapshot that still thinks the record is active --
    // this happens if another device's sync read the sheet before this delete landed.
    await dbManager.reconcileServerSnapshot(
      [{ ...record, is_deleted: 0 }],
      new Set(),
      new Set([record.id]),
      true
    );

    const sales = await dbManager.getTodaySales();
    expect(sales.find((s) => s.id === record.id)).toBeUndefined();
  });

  it("does not delete a brand-new local insert that the server snapshot hasn't seen yet", async () => {
    const localOnly = await dbManager.addSale(42);

    // Server snapshot reflects an empty sheet (this device hasn't synced the insert yet).
    await dbManager.reconcileServerSnapshot([], new Set([localOnly.id]), new Set(), true);

    const sales = await dbManager.getTodaySales();
    expect(sales.find((s) => s.id === localOnly.id)).toBeDefined();
  });

  it("deletes a local record that disappeared from a FULL server snapshot and was not a protected pending insert", async () => {
    const record = await dbManager.addSale(42);
    // Mark it as already synced (not a protected pending insert) before reconciling.
    const pending = await dbManager.getPendingMutations(50);
    await dbManager.markMutationsSynced(pending.map((m) => m.mutation_id));

    await dbManager.reconcileServerSnapshot([], new Set(), new Set(), true);

    const sales = await dbManager.getTodaySales();
    expect(sales.find((s) => s.id === record.id)).toBeUndefined();
  });

  it("regression: a DELTA sync (isFullSnapshot=false) with no changes must NOT wipe out previously-synced records absent from this reply", async () => {
    // This is the exact bug the Sheets-API quota optimization introduced: every poll
    // after the first sent only recently-changed rows, and the old absence-based cleanup
    // treated every record missing from that short list as deleted -- wiping a shop's
    // entire sales history within one 15s poll cycle, even though nothing was ever
    // actually removed on the server.
    const record = await dbManager.addSale(42);
    const pending = await dbManager.getPendingMutations(50);
    await dbManager.markMutationsSynced(pending.map((m) => m.mutation_id));

    // A delta reply with nothing new/changed -- NOT a signal that this record was deleted.
    await dbManager.reconcileServerSnapshot([], new Set(), new Set(), false);

    const sales = await dbManager.getTodaySales();
    expect(sales.find((s) => s.id === record.id)).toBeDefined();
  });

  it("a delta sync still applies an explicit is_deleted:1 record (real cross-device deletion)", async () => {
    const record = await dbManager.addSale(42);
    const pending = await dbManager.getPendingMutations(50);
    await dbManager.markMutationsSynced(pending.map((m) => m.mutation_id));

    // Another device deleted it; the delta explicitly carries the deletion, not an absence.
    await dbManager.reconcileServerSnapshot(
      [{ ...record, is_deleted: 1 }],
      new Set(),
      new Set(),
      false
    );

    const sales = await dbManager.getTodaySales();
    expect(sales.find((s) => s.id === record.id)).toBeUndefined();
  });
});

describe("DatabaseManager.hasAnyLocalRecords (self-heal checkpoint for lost local storage)", () => {
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearAllData();
  });

  it("is false right after clearAllData (nothing synced yet)", async () => {
    expect(await dbManager.hasAnyLocalRecords()).toBe(false);
  });

  it("is true once a sale exists locally", async () => {
    await dbManager.addSale(100);
    expect(await dbManager.hasAnyLocalRecords()).toBe(true);
  });

  it("is false again if the only local record is soft-deleted", async () => {
    const record = await dbManager.addSale(100);
    await dbManager.deleteTransaction(record.id);
    expect(await dbManager.hasAnyLocalRecords()).toBe(false);
  });
});
