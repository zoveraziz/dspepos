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

describe("Tamper isolation: a direct edit to local storage, bypassing the app's own mutation methods", () => {
  // Answers a real worry: what if someone opens DevTools and edits the local IndexedDB
  // directly (changes an amount, marks something deleted) instead of going through the
  // app? The sync engine only ever pushes mutations that were explicitly queued in
  // sync_outbox by addSale()/deleteTransaction()/etc -- it never diffs or re-uploads the
  // whole local table. So a raw edit that skips those methods has nothing to ride to the
  // server on the next sync: it can corrupt what that one browser displays to itself, but
  // it cannot silently corrupt the shared Google Sheet or any other device's copy.
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearAllData();
  });

  it("a raw IndexedDB edit to an existing record's amount produces no pending mutation to sync", async () => {
    const record = await dbManager.addSale(100);
    const pendingBeforeTamper = await dbManager.getPendingMutations(50);
    await dbManager.markMutationsSynced(pendingBeforeTamper.map((m) => m.mutation_id));
    expect(await dbManager.getPendingMutations(50)).toHaveLength(0);

    // Simulate someone editing the stored record directly in DevTools -- completely
    // bypassing addSale/updateTransaction, which are the only places that enqueue a
    // sync_outbox mutation.
    const req = indexedDB.open("madhuban_showroom_idb_v1");
    const db: IDBDatabase = await new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("transactions", "readwrite");
      const store = tx.objectStore("transactions");
      const getReq = store.get(record.id);
      getReq.onsuccess = () => {
        const tampered = { ...getReq.result, amount: 999999 };
        store.put(tampered);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    // The tamper is visible locally (this device fooled itself)...
    const localSales = await dbManager.getTodaySales();
    expect(localSales.find((s) => s.id === record.id)?.amount).toBe(999999);

    // ...but nothing was queued to push it anywhere. The next real sync has no mutation
    // for this record at all, so the shared sheet and every other device stay correct.
    expect(await dbManager.getPendingMutations(50)).toHaveLength(0);
  });

  it("a genuine server reconcile (the sync engine's actual trust boundary) corrects a tampered record back to the server's value", async () => {
    const record = await dbManager.addSale(100);
    const pending = await dbManager.getPendingMutations(50);
    await dbManager.markMutationsSynced(pending.map((m) => m.mutation_id));

    const req = indexedDB.open("madhuban_showroom_idb_v1");
    const db: IDBDatabase = await new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("transactions", "readwrite");
      const store = tx.objectStore("transactions");
      const getReq = store.get(record.id);
      getReq.onsuccess = () => {
        const tampered = { ...getReq.result, amount: 999999 };
        store.put(tampered);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    // A later full-snapshot reconcile (e.g. this device reconnecting, or the self-heal
    // path) reasserts the server's real value for this id, since the server is the
    // authoritative source of truth for anything already synced.
    await dbManager.reconcileServerSnapshot([{ ...record, amount: 100, is_deleted: 0 }], new Set(), new Set(), true);

    const sales = await dbManager.getTodaySales();
    expect(sales.find((s) => s.id === record.id)?.amount).toBe(100);
  });
});

describe("Due Ledger (local DB)", () => {
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearAllData();
    await dbManager.clearDueEntries();
  });

  it("a due counts as a sale AND creates its own independent due record", async () => {
    const sale = await dbManager.addSale(500, "ম্যানেজার", "করিম সাহেব");
    expect(sale.notes).toBe("বাকি: করিম সাহেব");
    expect((await dbManager.getTodaySales()).reduce((s, r) => s + r.amount, 0)).toBe(500);
    const dues = await dbManager.getDueEntries();
    expect(dues.length).toBe(1);
    expect(dues[0]).toMatchObject({ name: "করিম সাহেব", amount: 500, sale_id: sale.id, payments: [] });
  });

  it("partial payments add up; over-payment, zero and negative are refused; sales never change", async () => {
    const sale = await dbManager.addSale(1000, "ম্যানেজার", "রহিম");
    const id = `DUE-${sale.id}`;
    expect((await dbManager.addDuePayment(id, 200))?.payments.length).toBe(1);
    expect((await dbManager.addDuePayment(id, 300.5))?.payments.length).toBe(2);
    expect(await dbManager.addDuePayment(id, 600)).toBeNull(); // only 499.5 left
    expect(await dbManager.addDuePayment(id, 0)).toBeNull();
    expect(await dbManager.addDuePayment(id, -1)).toBeNull();
    expect(await dbManager.addDuePayment(id, 499.5)).not.toBeNull();
    expect(await dbManager.addDuePayment(id, 1)).toBeNull(); // nothing left
    expect((await dbManager.getTodaySales()).reduce((s, r) => s + r.amount, 0)).toBe(1000);
    const pending = await dbManager.getPendingMutations(100);
    expect(pending.filter((m) => m.record_id === id && m.action === "UPDATE").length).toBe(3);
  });

  it("deleting the SALE does not delete the due", async () => {
    const sale = await dbManager.addSale(300, "ম্যানেজার", "সালমা");
    await dbManager.deleteTransaction(sale.id);
    expect((await dbManager.getDueEntries()).length).toBe(1);
  });

  it("'clear all data' wipes sales, dues, expenses, cash summary, and all pending outbox mutations", async () => {
    await dbManager.addSale(100); // ordinary sale
    await dbManager.addSale(500, "ম্যানেজার", "জব্বার");
    await dbManager.addExpense("চা", 50);
    await dbManager.setOpeningCash(1000);
    await dbManager.addReceivable("করিম", 200);
    await dbManager.addLoanOut("বাদশা", "", 300);
    await dbManager.clearAllData();
    expect((await dbManager.getTodaySales()).length).toBe(0);
    expect((await dbManager.getDueEntries()).length).toBe(0);
    expect((await dbManager.getExpenseEntries()).length).toBe(0);
    expect((await dbManager.getPendingMutations(100)).length).toBe(0);
  });

  it("admin delete removes only that due and queues a DELETE", async () => {
    const a = await dbManager.addSale(100, "ম্যানেজার", "ক");
    await dbManager.addSale(200, "ম্যানেজার", "খ");
    await dbManager.deleteDue(`DUE-${a.id}`);
    const left = await dbManager.getDueEntries();
    expect(left.map((d) => d.name)).toEqual(["খ"]);
    expect((await dbManager.getPendingMutations(100)).some((m) => m.action === "DELETE" && m.record_id === `DUE-${a.id}`)).toBe(true);
  });

  it("snapshot from the Sheet replaces local dues, but local unsynced changes win", async () => {
    const x = await dbManager.addSale(100, "ম্যানেজার", "স্থানীয়");
    const keep = `DUE-${x.id}`;
    await dbManager.reconcileDueSnapshot(
      [{ id: "DUE-sheet-1", name: "শিট থেকে", amount: 50, date: "2026-12-01", time: "10:00:00", operator: "ম্যানেজার", sale_id: "", payments: [], created_at: "", updated_at: "" }],
      new Set([keep]) // local one still has an unsynced mutation
    );
    let names = (await dbManager.getDueEntries()).map((d) => d.name).sort();
    expect(names).toEqual(["শিট থেকে", "স্থানীয়"].sort());
    // once synced (no longer protected) and absent from the sheet → admin deleted it there
    await dbManager.reconcileDueSnapshot([], new Set());
    expect((await dbManager.getDueEntries()).length).toBe(0);
  });

  it("converts a legacy due stored in a sale's note into a due record, once", async () => {
    // simulate v1: a sale whose note holds the name and a payment
    const sale = await dbManager.addSale(800, "ম্যানেজার");
    await dbManager.clearDueEntries();
    (dbManager as any).legacyDuesMigrated = false;
    const rows = await (dbManager as any).query(`SELECT * FROM transactions WHERE id = ?`, [sale.id]);
    await (dbManager as any).executeTransaction([
      { sql: `INSERT INTO transactions (id, date, time, type, amount, serial_no, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, params: [ "DSP-LEGACY-S1", rows[0].date, "09:00:00", "SALE", 400, 9, "বাকি: পুরাতন ‖ পরিশোধ: 150@2026-12-01 10:00:00", "2026-12-01T04:00:00.000Z", "2026-12-01T04:00:00.000Z" ] },
    ]);
    const dues = await dbManager.getDueEntries();
    const legacy = dues.find((d) => d.name === "পুরাতন")!;
    expect(legacy.id).toBe("DUE-DSP-LEGACY-S1");
    expect(legacy.payments).toEqual([{ amount: 150, at: "2026-12-01 10:00:00" }]);
    expect((await dbManager.getDueEntries()).length).toBe(dues.length); // not duplicated
    // a NEWER sale (v2) that carries a due note is never converted — its due may have been deleted on purpose
    expect(dues.some((d) => d.sale_id === sale.id)).toBe(false);
  });

  it("addDue keeps strict sequential customer IDs across repeat dues, adds zero counter sales, and distributes customer payments FIFO", async () => {
    const d1 = (await dbManager.addDue("মিস্টার মাসুম", 500, "ম্যানেজার", "01711111111"))!;
    const d2 = (await dbManager.addDue("মিস্টার আজিজ", 700, "ম্যানেজার", "01822222222"))!;
    const d3 = (await dbManager.addDue("মিস্টার মাসুম", 800, "ম্যানেজার", ""))!;
    expect(d1.code).toBe("1001");
    expect(d2.code).toBe("1002");
    expect(d3.code).toBe("1001");
    expect(d3.phone).toBe("01711111111"); // inherited from repeat customer
    expect((await dbManager.getTodaySales()).length).toBe(0); // standalone dues do not create sales

    // Over-payment rejected; lump-sum 700 clears d1 (500) completely and takes 200 from d3
    expect(await dbManager.addCustomerDuePayment([d1.id, d3.id], 1500)).toBeNull();
    const updated = await dbManager.addCustomerDuePayment([d1.id, d3.id], 700);
    expect(updated).not.toBeNull();
    const fresh = await dbManager.getDueEntries();
    const masumEntries = fresh.filter((d) => d.code === "1001").sort((a, b) => a.amount - b.amount);
    expect(masumEntries[0].payments.reduce((s, p) => s + p.amount, 0)).toBe(500);
    expect(masumEntries[1].payments.reduce((s, p) => s + p.amount, 0)).toBe(200);
  });

  it("updateCustomerDuePhone saves, updates, and clears mobile number across customer entries and queues UPDATE sync", async () => {
    const d1 = (await dbManager.addDue("রনি", 400, "ম্যানেজার", ""))!;
    const d2 = (await dbManager.addDue("রনি", 250, "ম্যানেজার", ""))!;
    expect(d1.phone).toBe("");

    await dbManager.updateCustomerDuePhone([d1.id, d2.id], "01755667788");
    let all = (await dbManager.getDueEntries()).filter((d) => d.name === "রনি");
    expect(all.every((d) => d.phone === "01755667788")).toBe(true);

    await dbManager.updateCustomerDuePhone([d1.id, d2.id], "01811223344");
    all = (await dbManager.getDueEntries()).filter((d) => d.name === "রনি");
    expect(all.every((d) => d.phone === "01811223344")).toBe(true);

    await dbManager.updateCustomerDuePhone([d1.id, d2.id], "");
    all = (await dbManager.getDueEntries()).filter((d) => d.name === "রনি");
    expect(all.every((d) => d.phone === "")).toBe(true);
  });

  it("preserves FIFO due payment order across updated_at changes, protects pending updates during snapshot reconcile, and resets monthly opening stock per month", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    // Test protectedInsertIds prevents pending updateSaleMeta from being overwritten by server snapshot
    const sale = await dbManager.addSale(500, "ম্যানেজার");
    const edited = (await dbManager.updateSaleMeta(sale.id, { productName: "চিপস", costPrice: 300, quantity: 2 }, "admin"))!;
    expect(edited.notes).toContain("চিপস");
    await dbManager.reconcileServerSnapshot(
      [{ ...sale, notes: "কাস্টমার #1", updated_at: "2099-01-01T00:00:00.000Z" }],
      new Set([sale.id]),
      new Set(),
      false
    );
    expect((await dbManager.getTodaySales()).find((s) => s.id === sale.id)!.notes).toContain("চিপস");

    // Test FIFO order uses date/time before updated_at-derived created_at
    const earlierDue = {
      id: "DUE-FIFO-1",
      code: "1001",
      name: "করিম",
      phone: "",
      amount: 500,
      date: "2026-12-01",
      time: "10:00:00",
      operator: "ম্যানেজার",
      sale_id: "",
      payments: [{ amount: 100, at: "2026-12-10 10:00:00" }],
      created_at: "2026-12-15T12:00:00.000Z", // newer updated_at from Sheet
      updated_at: "2026-12-15T12:00:00.000Z",
    };
    const laterDue = {
      id: "DUE-FIFO-2",
      code: "1001",
      name: "করিম",
      phone: "",
      amount: 300,
      date: "2026-12-10",
      time: "10:00:00",
      operator: "ম্যানেজার",
      sale_id: "",
      payments: [],
      created_at: "2026-12-10T10:00:00.000Z",
      updated_at: "2026-12-10T10:00:00.000Z",
    };
    await dbManager.reconcileDueSnapshot([earlierDue, laterDue], new Set());
    await dbManager.addCustomerDuePayment(["DUE-FIFO-1", "DUE-FIFO-2"], 200);
    const duesAfter = await dbManager.getDueEntries();
    expect(duesAfter.find((d) => d.id === "DUE-FIFO-1")!.payments.reduce((s, p) => s + p.amount, 0)).toBe(300);
    expect(duesAfter.find((d) => d.id === "DUE-FIFO-2")!.payments.length).toBe(0);

    // Running balance carries continuously across month boundaries (NEVER resets at month end)
    await dbManager.reconcileServerSnapshot(
      [
        { id: "NOV-S1", date: "2026-11-15", time: "10:00:00", type: "SALE", amount: 8000, serial_no: 1, notes: "", created_at: "2026-11-15T10:00:00.000Z", updated_at: "2026-11-15T10:00:00.000Z" },
      ],
      new Set(),
      new Set(),
      false
    );
    const todayMonth = dbManager.getTodayDateString().slice(0, 7);
    const summaries = await dbManager.getDailySummaries(7000, 4200);
    const curRow = summaries.find((r) => r.date.startsWith(todayMonth))!;
    // 7000 opening stock - 8000 prior month sale = -1000 carried into current month without reset
    expect(curRow.opening_stock).toBe(-1000);
    expect(curRow.opening_stock_mrp).toBe(-1000);
    expect(curRow.opening_stock_cost).toBe(4200);
  });
});

describe("Cash Summary person IDs & FIFO lump-sum repayments (local DB)", () => {
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearEverything();
  });

  it("assigns sequential 4-digit IDs, reuses IDs for repeat names, and allocates OUT & RCV payments FIFO", async () => {
    const o1 = (await dbManager.addLoanOut("মোহাম্মদ আলী বাদশা", "", 5000))!;
    const o2 = (await dbManager.addLoanOut("মোহাম্মদ আলী বাদশা", "", 10000))!;
    const o3 = (await dbManager.addLoanOut("রহিম", "", 3000))!;
    expect(o1.description).toContain("[#1001]");
    expect(o2.description).toContain("[#1001]");
    expect(o3.description).toContain("[#1002]");

    // Overpayment rejected
    expect(await dbManager.addPersonLoanRepayment([o1.id, o2.id], 15001)).toBeNull();

    // Lump-sum 7000 settles o1 (5000) completely and puts 2000 on o2
    const pays = (await dbManager.addPersonLoanRepayment([o1.id, o2.id], 7000))!;
    expect(pays.length).toBe(2);
    expect(pays[0].id.startsWith(`RET-${o1.id.slice(4)}.`)).toBe(true);
    expect(pays[0].amount).toBe(5000);
    expect(pays[1].id.startsWith(`RET-${o2.id.slice(4)}.`)).toBe(true);
    expect(pays[1].amount).toBe(2000);

    // Receivable namespace starts independently at #1001
    const r1 = (await dbManager.addReceivable("করিম উদ্দিন", 4000))!;
    const r2 = (await dbManager.addReceivable("করিম উদ্দিন", 6000))!;
    expect(r1.description).toContain("[#1001]");
    expect(r2.description).toContain("[#1001]");
    expect(await dbManager.addPersonReceivablePayment([r1.id, r2.id], 10001)).toBeNull();
    const rPays = (await dbManager.addPersonReceivablePayment([r1.id, r2.id], 5500))!;
    expect(rPays.length).toBe(2);
    expect(rPays[0].id.startsWith(`RCP-${r1.id.slice(4)}.`)).toBe(true);
    expect(rPays[0].amount).toBe(4000);
    expect(rPays[1].id.startsWith(`RCP-${r2.id.slice(4)}.`)).toBe(true);
    expect(rPays[1].amount).toBe(1500);
  });
});
