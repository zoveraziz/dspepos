// End-to-end scenario: 5 customers buy on credit (বাকি), pay in parts, one sale is
// deleted, two devices pay the same due at once. Uses the REAL local DB layer, the REAL
// Sheets sync code, and a fake Google Sheet — checks every number in all three places:
// local app, sales totals, and the বাকি_খাতা tab.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createFakeSheetsClient } from "../helpers/fake-sheets-client";

const fake = createFakeSheetsClient();
vi.mock("@/lib/sheets/auth", () => ({
  getSheetsClient: async () => fake.client,
  isPermissionError: () => false,
}));

import { dbManager } from "@/lib/db/db-client";
import { ensureSheets, _resetEnsureCacheForTests } from "@/lib/sheets/ensure";
import { batchSync } from "@/lib/sheets/sync";
import { TABS } from "@/lib/sheets/schema";
import { dueRemaining, duePaidTotal, dueNameFromNote } from "@/lib/due-ledger";

const SHEET = "fake-sheet-id";

// One sync round-trip exactly like sync-engine does it.
async function syncNow() {
  const pending = await dbManager.getPendingMutations(200);
  const mutations = pending.map((m) => ({
    mutation_id: m.mutation_id,
    record_id: m.record_id,
    action: m.action,
    payload: typeof m.payload === "string" ? JSON.parse(m.payload) : (m.payload as any),
  }));
  const res = await batchSync(SHEET, mutations as any, "");
  await dbManager.markMutationsSynced(pending.map((m) => m.mutation_id));
  await dbManager.reconcileServerSnapshot(res.serverChanges as any, new Set(), new Set(), true);
  return res;
}

const dueTab = () => fake._sheets.get(TABS.DUE)!.rows;
const dueRow = (name: string) => dueTab().find((r) => r[2] === name)!;

describe("Due Ledger — 5 customers end to end", () => {
  beforeEach(async () => {
    fake._sheets.clear();
    _resetEnsureCacheForTests();
    await dbManager.init();
    await dbManager.clearAllData();
    await ensureSheets(SHEET);
  });

  it("keeps sales, dues, payments and the Google Sheet consistent", async () => {
    // two ordinary cash sales + five credit sales
    await dbManager.addSale(100);
    await dbManager.addSale(250);
    const karim = await dbManager.addSale(500, "ম্যানেজার", "করিম সাহেব");
    const rahim = await dbManager.addSale(1200, "ম্যানেজার", "রহিম");
    const salma = await dbManager.addSale(300, "অ্যাডমিন", "সালমা বেগম");
    const jabbar = await dbManager.addSale(750, "ম্যানেজার", "জব্বার");
    const nasrin = await dbManager.addSale(2000, "ম্যানেজার", "নাসরিন");

    // sales counter sees all 7 sales: 100+250+500+1200+300+750+2000
    let sales = await dbManager.getTodaySales();
    expect(sales.length).toBe(7);
    expect(sales.reduce((s, r) => s + r.amount, 0)).toBe(5100);
    expect((await dbManager.getDueEntries()).length).toBe(5);

    await syncNow();
    expect(dueTab().length).toBe(1 + 5 + 1); // header + 5 customers + total
    expect(dueRow("করিম সাহেব").slice(3, 5)).toEqual([500, "ম্যানেজার"]);
    expect(dueRow("সালমা বেগম")[4]).toBe("অ্যাডমিন"); // operator kept
    expect(dueTab()[6].slice(0, 4)).toEqual(["সর্বমোট", "", "", 4750]);

    // Karim pays in full
    expect(await dbManager.markDuePaid(karim.id, 500)).not.toBeNull();
    // Rahim: part, part, then an over-payment that must be refused
    expect(await dbManager.markDuePaid(rahim.id, 200)).not.toBeNull();
    expect(await dbManager.markDuePaid(rahim.id, 400)).not.toBeNull();
    expect(await dbManager.markDuePaid(rahim.id, 700)).toBeNull(); // only 600 left
    expect(await dbManager.markDuePaid(rahim.id, 0)).toBeNull();
    expect(await dbManager.markDuePaid(rahim.id, -10)).toBeNull();
    // Salma: part payment
    expect(await dbManager.markDuePaid(salma.id, 100)).not.toBeNull();
    // Nasrin: leaves 0.50 (decimal handling)
    expect(await dbManager.markDuePaid(nasrin.id, 1999.5)).not.toBeNull();
    // Jabbar: nothing paid

    // payments never change sales
    sales = await dbManager.getTodaySales();
    expect(sales.reduce((s, r) => s + r.amount, 0)).toBe(5100);

    // admin deletes Salma's sale entry — her due must survive
    await dbManager.deleteTransaction(salma.id);
    sales = await dbManager.getTodaySales();
    expect(sales.reduce((s, r) => s + r.amount, 0)).toBe(4800);

    await syncNow();

    // local ledger
    const local = Object.fromEntries((await dbManager.getDueEntries()).map((d) => [dueNameFromNote(d.notes), d]));
    expect(Object.keys(local).length).toBe(5);
    expect(dueRemaining(local["করিম সাহেব"].notes, 500)).toBe(0);
    expect(dueRemaining(local["রহিম"].notes, 1200)).toBe(600);
    expect(duePaidTotal(local["রহিম"].notes, 1200)).toBe(600);
    expect(dueRemaining(local["সালমা বেগম"].notes, 300)).toBe(200);
    expect(dueRemaining(local["জব্বার"].notes, 750)).toBe(750);
    expect(dueRemaining(local["নাসরিন"].notes, 2000)).toBe(0.5);
    expect(local["সালমা বেগম"].is_deleted).toBeTruthy();

    // Google Sheet বাকি_খাতা  [.., total, op, id, saleStatus, paid, remaining, history]
    expect(dueRow("করিম সাহেব").slice(7, 9)).toEqual([500, 0]);
    expect(dueRow("রহিম").slice(7, 9)).toEqual([600, 600]);
    expect(dueRow("রহিম")[9]).toContain("৳200");
    expect(dueRow("রহিম")[9]).toContain("৳400");
    expect(dueRow("সালমা বেগম").slice(6, 9)).toEqual(["বিক্রি মোছা হয়েছে", 100, 200]);
    expect(dueRow("জব্বার").slice(7, 9)).toEqual([0, 750]);
    expect(dueRow("নাসরিন").slice(7, 9)).toEqual([1999.5, 0.5]);
    // totals: due 4750, paid 500+600+100+1999.5=3199.5, remaining 1550.5
    expect(dueTab()[6].slice(3, 9)).toEqual([4750, "", "", "", 3199.5, 1550.5]);

    // sheet's sales log still has every sale once (7), none duplicated by the payment UPDATEs
    const log = fake._sheets.get(TABS.LOG)!.rows.slice(1);
    expect(log.length).toBe(7);
    expect(log.filter((r) => r[9] === 1).length).toBe(1); // only Salma's sale deleted

    // a second sync with nothing new changes nothing
    const before = JSON.stringify(dueTab());
    await syncNow();
    expect(JSON.stringify(dueTab())).toBe(before);
  });

  it("two devices paying the same due at the same time — both payments survive", async () => {
    const j = await dbManager.addSale(1000, "ম্যানেজার", "জব্বার");
    await syncNow();

    // device A (this one) records 300 locally, not yet synced
    await dbManager.markDuePaid(j.id, 300);
    // device B recorded 200 and already pushed it to the sheet
    await batchSync(
      SHEET,
      [{
        mutation_id: "devB",
        record_id: j.id,
        action: "UPDATE",
        payload: { ...j, notes: "বাকি: জব্বার ‖ পরিশোধ: 200@2026-12-11 10:00:00" },
      }] as any,
      ""
    );
    await syncNow(); // device A pushes its 300 and pulls the merged result

    expect(dueRow("জব্বার").slice(7, 9)).toEqual([500, 500]);
    const local = (await dbManager.getDueEntries())[0];
    expect(duePaidTotal(local.notes, 1000)).toBe(500);
  });
});
