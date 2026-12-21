// End-to-end scenario: 5 customers buy on credit (বাকি), pay in parts, a sale is deleted,
// the whole system is reset, an admin deletes dues (in the app and directly in the Sheet).
// Uses the REAL local DB layer and the REAL server sync code (sales + dues, split exactly
// like the API route does) against a fake Google Sheet.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createFakeSheetsClient } from "../helpers/fake-sheets-client";

const fake = createFakeSheetsClient();
vi.mock("@/lib/sheets/auth", () => ({
  getSheetsClient: async () => fake.client,
  isPermissionError: () => false,
}));

import { dbManager } from "@/lib/db/db-client";
import { ensureSheets, _resetEnsureCacheForTests } from "@/lib/sheets/ensure";
import { batchSync, clearAllData } from "@/lib/sheets/sync";
import { syncDues, isDueMutation, _resetDueEnsureCacheForTests } from "@/lib/sheets/due-sync";
import { TABS } from "@/lib/sheets/schema";
import { remainingOf, paidTotal } from "@/lib/due-ledger";

const SHEET = "fake-sheet-id";

// One sync round-trip, mirroring sync-engine + /api/sheets-sync.
async function syncNow() {
  const pending = await dbManager.getPendingMutations(250);
  const muts = pending.map((m) => ({
    mutation_id: m.mutation_id,
    record_id: m.record_id,
    action: m.action,
    payload: typeof m.payload === "string" ? JSON.parse(m.payload) : (m.payload as any),
  }));
  const res = await batchSync(SHEET, muts.filter((m) => !isDueMutation(m)) as any, "");
  const dues = await syncDues(SHEET, muts.filter(isDueMutation) as any, true);
  await dbManager.markMutationsSynced(pending.map((m) => m.mutation_id));
  await dbManager.reconcileServerSnapshot(res.serverChanges as any, new Set(), new Set(), true);
  const stillPending = new Set((await dbManager.getPendingMutations(250)).map((m) => m.record_id));
  if (dues) await dbManager.reconcileDueSnapshot(dues as any, stillPending);
}

const dueRows = () => fake._sheets.get(TABS.DUE)!.rows.slice(1).filter((r) => r[10]);
const dueRow = (name: string) => dueRows().find((r) => r[2] === name)!;
// [0 date,1 time,2 name,3 amount,4 operator,5 paid,6 remaining,7 payments,8 sale_id,9 updated,10 id]

describe("Due Ledger — 5 customers end to end", () => {
  beforeEach(async () => {
    fake._sheets.clear();
    _resetEnsureCacheForTests();
    _resetDueEnsureCacheForTests();
    await dbManager.init();
    await dbManager.clearAllData();
    await dbManager.clearDueEntries();
    await ensureSheets(SHEET);
  });

  it("keeps sales, dues, payments and the Google Sheet consistent — and dues survive a full reset", async () => {
    await dbManager.addSale(100);
    await dbManager.addSale(250);
    const karim = await dbManager.addSale(500, "ম্যানেজার", "করিম সাহেব");
    const rahim = await dbManager.addSale(1200, "ম্যানেজার", "রহিম");
    const salma = await dbManager.addSale(300, "অ্যাডমিন", "সালমা বেগম");
    const jabbar = await dbManager.addSale(750, "ম্যানেজার", "জব্বার");
    const nasrin = await dbManager.addSale(2000, "ম্যানেজার", "নাসরিন");
    const D = (s: { id: string }) => `DUE-${s.id}`;

    expect((await dbManager.getTodaySales()).reduce((s, r) => s + r.amount, 0)).toBe(5100);
    expect((await dbManager.getDueEntries()).length).toBe(5);

    await syncNow();
    expect(dueRows().length).toBe(5);
    expect(dueRow("করিম সাহেব").slice(3, 7)).toEqual([500, "ম্যানেজার", 0, 500]);
    expect(dueRow("সালমা বেগম")[4]).toBe("অ্যাডমিন");

    // payments
    expect(await dbManager.addDuePayment(D(karim), 500)).not.toBeNull();
    expect(await dbManager.addDuePayment(D(rahim), 200)).not.toBeNull();
    expect(await dbManager.addDuePayment(D(rahim), 400)).not.toBeNull();
    expect(await dbManager.addDuePayment(D(rahim), 700)).toBeNull(); // only 600 left
    expect(await dbManager.addDuePayment(D(salma), 100)).not.toBeNull();
    expect(await dbManager.addDuePayment(D(nasrin), 1999.5)).not.toBeNull();
    expect((await dbManager.getTodaySales()).reduce((s, r) => s + r.amount, 0)).toBe(5100); // unchanged

    // sale deleted → due stays
    await dbManager.deleteTransaction(salma.id);
    await syncNow();
    expect(dueRow("সালমা বেগম").slice(5, 7)).toEqual([100, 200]);
    expect(dueRow("করিম সাহেব").slice(5, 7)).toEqual([500, 0]);
    expect(dueRow("রহিম").slice(5, 7)).toEqual([600, 600]);
    expect(dueRow("জব্বার").slice(5, 7)).toEqual([0, 750]);
    expect(dueRow("নাসরিন").slice(5, 7)).toEqual([1999.5, 0.5]);
    expect(String(dueRow("রহিম")[7])).toMatch(/200@.*\|.*400@/);

    // ===== admin deletes ONE due inside the app =====
    await dbManager.deleteDue(D(karim));
    await syncNow();
    expect(dueRows().map((r) => r[2]).sort()).toEqual(["জব্বার", "নাসরিন", "রহিম", "সালমা বেগম"].sort());
    expect((await dbManager.getDueEntries()).length).toBe(4);

    // ===== admin deletes a row DIRECTLY in the Google Sheet =====
    const t = fake._sheets.get(TABS.DUE)!;
    t.rows.splice(t.rows.findIndex((r) => r[2] === "নাসরিন"), 1);
    await syncNow();
    expect((await dbManager.getDueEntries()).map((d) => d.name).sort()).toEqual(["জব্বার", "রহিম", "সালমা বেগম"].sort());

    // totals the app shows (before full reset)
    const all = await dbManager.getDueEntries();
    expect(all.reduce((s, d) => s + remainingOf(d.amount, d.payments), 0)).toBe(600 + 200 + 750);
    expect(all.reduce((s, d) => s + paidTotal(d.payments), 0)).toBe(600 + 100 + 0);

    // a second sync with nothing new changes nothing
    const before = JSON.stringify(dueRows().map((r) => r.slice(0, 9)));
    await syncNow();
    expect(JSON.stringify(dueRows().map((r) => r.slice(0, 9)))).toBe(before);

    // ===== FULL RESET (app + server): wipes BOTH sales and dues =====
    expect((await clearAllData(SHEET, "7788")).ok).toBe(true);
    await dbManager.clearAllData();
    await syncNow();
    expect((await dbManager.getTodaySales()).length).toBe(0);
    expect(fake._sheets.get(TABS.LOG)!.rows.length).toBe(1); // sales sheet: header only
    expect(dueRows().length).toBe(0); // dues wiped in the Sheet
    expect((await dbManager.getDueEntries()).length).toBe(0); // dues wiped in the app
    // fresh dues can be added cleanly after reset
    const freshSale = await dbManager.addSale(300, "ম্যানেজার", "নতুন বাকি");
    expect(await dbManager.addDuePayment(D(freshSale), 100)).not.toBeNull();
    await syncNow();
    expect(dueRow("নতুন বাকি").slice(5, 7)).toEqual([100, 200]);
  });

  it("two devices paying the same due at the same time — both payments survive", async () => {
    const sale = await dbManager.addSale(1000, "ম্যানেজার", "জব্বার");
    await syncNow();
    await dbManager.addDuePayment(`DUE-${sale.id}`, 300); // this device, not yet synced
    // another device already pushed its own 200
    await syncDues(SHEET, [{
      mutation_id: "devB", record_id: `DUE-${sale.id}`, action: "UPDATE",
      payload: { kind: "DUE", id: `DUE-${sale.id}`, name: "জব্বার", amount: 1000, payments: [{ amount: 200, at: "2026-12-11 10:00:00" }] },
    }] as any, false);
    await syncNow();
    expect(dueRow("জব্বার").slice(5, 7)).toEqual([500, 500]);
    expect(paidTotal((await dbManager.getDueEntries())[0].payments)).toBe(500);
  });

  it("a due created on one phone appears on another; a local unsynced payment is not overwritten", async () => {
    const sale = await dbManager.addSale(400, "ম্যানেজার", "নতুন");
    await syncNow();
    // "phone 2": wipe local state entirely, then sync
    await dbManager.clearAllData();
    await dbManager.clearDueEntries();
    expect((await dbManager.getDueEntries()).length).toBe(0);
    await syncNow();
    const got = await dbManager.getDueEntries();
    expect(got.map((d) => d.name)).toEqual(["নতুন"]);
    // phone 2 takes a payment offline; a sync snapshot must not wipe it before it is pushed
    await dbManager.addDuePayment(got[0].id, 100);
    const stale = (await dbManager.getDueEntries())[0];
    await dbManager.reconcileDueSnapshot([{ ...stale, payments: [] }], new Set([stale.id]));
    expect((await dbManager.getDueEntries())[0].payments.length).toBe(1);
    await syncNow();
    expect(dueRow("নতুন").slice(5, 7)).toEqual([100, 300]);
    expect(sale.id).toBeTruthy();
  });
});
