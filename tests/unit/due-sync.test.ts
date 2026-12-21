import { describe, it, expect, beforeEach, vi } from "vitest";
import { createFakeSheetsClient } from "../helpers/fake-sheets-client";

const fake = createFakeSheetsClient();
vi.mock("@/lib/sheets/auth", () => ({ getSheetsClient: async () => fake.client, isPermissionError: () => false }));

import { ensureSheets, _resetEnsureCacheForTests } from "@/lib/sheets/ensure";
import { syncDues, _resetDueEnsureCacheForTests, isDueMutation } from "@/lib/sheets/due-sync";
import { batchSync, clearAllData } from "@/lib/sheets/sync";
import { TABS } from "@/lib/sheets/schema";

const SHEET = "fake-sheet-id";
const due = (id: string, name: string, amount: number, extra: Record<string, unknown> = {}) => ({
  mutation_id: `m-${id}-${Math.random()}`,
  record_id: id,
  action: "INSERT" as const,
  payload: { kind: "DUE", id, name, amount, date: "2026-12-11", time: "10:30:00", operator: "ম্যানেজার", sale_id: "S", payments: [], ...extra },
});
const rows = () => fake._sheets.get(TABS.DUE)!.rows;
const rowOf = (name: string) => rows().find((r) => r[2] === name)!;

describe("বাকি_খাতা server sync", () => {
  beforeEach(async () => {
    fake._sheets.clear();
    _resetEnsureCacheForTests();
    _resetDueEnsureCacheForTests();
    await ensureSheets(SHEET);
  });

  it("recognises due mutations", () => {
    expect(isDueMutation({ payload: { kind: "DUE" } })).toBe(true);
    expect(isDueMutation({ payload: { amount: 5 } })).toBe(false);
  });

  it("creates the tab lazily; ordinary shops never get it", async () => {
    await syncDues(SHEET, [], false);
    expect(fake._sheets.has(TABS.DUE)).toBe(false);
    await syncDues(SHEET, [due("DUE-1", "করিম", 500)], false);
    expect(fake._sheets.has(TABS.DUE)).toBe(true);
    expect(rows()[0][2]).toBe("কাস্টমারের নাম");
    expect(rowOf("করিম").slice(0, 8)).toEqual(["2026-12-11", "10:30:00", "করিম", 500, "ম্যানেজার", 0, 500, ""]);
  });

  it("totals use whole-column formulas (row inserts can't shift them) and a broken old formula self-heals", async () => {
    await syncDues(SHEET, [due("DUE-1", "ক", 100)], false);
    expect(rows()[0].slice(12, 18)).toEqual(["মোট বাকি (সব)", "=SUM(D:D)", "মোট পরিশোধিত", "=SUM(F:F)", "এখনো বাকি", "=SUM(G:G)"]);
    rows()[0][13] = "=SUM(D10:D)"; // what a live sheet drifted to
    _resetDueEnsureCacheForTests();
    await syncDues(SHEET, [], true);
    expect(rows()[0][13]).toBe("=SUM(D:D)");
  });

  it("INSERT is idempotent (a retried push never duplicates)", async () => {
    const m = due("DUE-1", "করিম", 500);
    await syncDues(SHEET, [m], false);
    await syncDues(SHEET, [m], false);
    expect(rows().length).toBe(2);
  });

  it("payments update paid / remaining in place and are merged across devices", async () => {
    await syncDues(SHEET, [due("DUE-1", "জব্বার", 1000)], false);
    const upd = (payments: unknown[]) => ({ ...due("DUE-1", "জব্বার", 1000, { payments }), action: "UPDATE" as const });
    await syncDues(SHEET, [upd([{ amount: 200, at: "2026-12-11 10:00:00" }])], false);
    // another device that never saw the 200 pushes its own 300
    await syncDues(SHEET, [upd([{ amount: 300, at: "2026-12-11 11:00:00" }])], false);
    expect(rows().length).toBe(2);
    expect(rowOf("জব্বার").slice(5, 7)).toEqual([500, 500]);
    expect(String(rowOf("জব্বার")[7])).toContain("200@");
    expect(String(rowOf("জব্বার")[7])).toContain("300@");
  });

  it("returns the snapshot, so an admin's row deletion / edit in the Sheet reaches the app", async () => {
    await syncDues(SHEET, [due("DUE-1", "ক", 100), due("DUE-2", "খ", 200)], false);
    let snap = (await syncDues(SHEET, [], true))!;
    expect(snap.map((d) => d.name)).toEqual(["ক", "খ"]);
    // admin deletes row for ক and edits খ's amount straight in the sheet
    const t = fake._sheets.get(TABS.DUE)!;
    t.rows.splice(1, 1);
    t.rows[1][3] = 250;
    snap = (await syncDues(SHEET, [], true))!;
    expect(snap.map((d) => [d.name, d.amount])).toEqual([["খ", 250]]);
  });

  it("an app edit never overwrites the Sheet's corrected name/amount, only merges payments", async () => {
    await syncDues(SHEET, [due("DUE-1", "ভুল নাম", 100)], false);
    fake._sheets.get(TABS.DUE)!.rows[1][2] = "সঠিক নাম";
    await syncDues(SHEET, [{ ...due("DUE-1", "ভুল নাম", 100, { payments: [{ amount: 40, at: "2026-12-11 12:00:00" }] }), action: "UPDATE" }], false);
    expect(rows()[1][2]).toBe("সঠিক নাম");
    expect(rows()[1][5]).toBe(40);
  });

  it("DELETE removes exactly that row; a late UPDATE for a deleted row does not resurrect it", async () => {
    await syncDues(SHEET, [due("DUE-1", "ক", 100), due("DUE-2", "খ", 200), due("DUE-3", "গ", 300)], false);
    await syncDues(SHEET, [{ mutation_id: "d", record_id: "DUE-2", action: "DELETE", payload: { kind: "DUE", id: "DUE-2" } }], false);
    expect(rows().map((r) => r[2]).slice(1)).toEqual(["ক", "গ"]);
    await syncDues(SHEET, [{ ...due("DUE-2", "খ", 200), action: "UPDATE" }], false);
    expect(rows().map((r) => r[2]).slice(1)).toEqual(["ক", "গ"]);
  });

  it("ignores junk: empty name, zero amount", async () => {
    await syncDues(SHEET, [due("DUE-1", "", 100), due("DUE-2", "ক", 0)], false);
    expect(rows().length).toBe(1);
  });

  it("renames an old-layout tab instead of destroying it", async () => {
    fake._sheets.set(TABS.DUE, { title: TABS.DUE, sheetId: 99, rows: [["তারিখ", "সময়", "কাস্টমারের নাম"], ["2026-01-01", "10:00:00", "পুরাতন ডাটা"]] });
    await syncDues(SHEET, [due("DUE-1", "ক", 100)], false);
    const old = [...fake._sheets.keys()].find((k) => k.includes("পুরাতন"))!;
    expect(fake._sheets.get(old)!.rows[1][2]).toBe("পুরাতন ডাটা");
    expect(rows()[1][2]).toBe("ক");
  });

  it("'clear all data' on the server clears বাকি_খাতা rows while keeping headers & totals formulas", async () => {
    await syncDues(SHEET, [due("DUE-1", "ক", 100)], false);
    await batchSync(SHEET, [{ mutation_id: "s", record_id: "DSP-261211-S1", action: "INSERT", payload: { date: "2026-12-11", time: "10:00:00", type: "SALE", amount: 50, serial_no: 1 } }], "");
    const r = await clearAllData(SHEET, "7788");
    expect(r.ok).toBe(true);
    expect(fake._sheets.get(TABS.LOG)!.rows.length).toBe(1); // sales gone
    expect(rows().slice(1).filter((row) => row && row[10]).length).toBe(0); // due data rows gone
    expect(rows()[0].slice(12, 18)).toEqual(["মোট বাকি (সব)", "=SUM(D:D)", "মোট পরিশোধিত", "=SUM(F:F)", "এখনো বাকি", "=SUM(G:G)"]);
  });

  it("round-trips 4-digit customer ID (code) and mobile phone in S:T while keeping A:K and M1:R1 totals intact", async () => {
    await syncDues(
      SHEET,
      [due("DUE-CODE-1", "তারেক", 800, { code: "1001", phone: "01711223344", sale_id: "" })],
      false
    );
    expect(rows()[0].slice(18, 20)).toEqual(["আইডি নং", "মোবাইল নাম্বার"]);
    expect(rows()[0].slice(12, 18)).toEqual(["মোট বাকি (সব)", "=SUM(D:D)", "মোট পরিশোধিত", "=SUM(F:F)", "এখনো বাকি", "=SUM(G:G)"]);
    expect(rowOf("তারেক").slice(0, 4)).toEqual(["2026-12-11", "10:30:00", "তারেক", 800]);
    expect(rowOf("তারেক")[18]).toBe("1001");
    expect(rowOf("তারেক")[19]).toBe("01711223344");
    const snap = (await syncDues(SHEET, [], true))!;
    expect(snap[0].code).toBe("1001");
    expect(snap[0].phone).toBe("01711223344");

    // UPDATE overwrites an existing phone number and can clear it to empty
    await syncDues(
      SHEET,
      [{ mutation_id: "m-upd-phone-1", record_id: "DUE-CODE-1", action: "UPDATE", payload: { kind: "DUE", id: "DUE-CODE-1", phone: "01900112233" } }],
      false
    );
    expect(rowOf("তারেক")[19]).toBe("01900112233");

    await syncDues(
      SHEET,
      [{ mutation_id: "m-upd-phone-2", record_id: "DUE-CODE-1", action: "UPDATE", payload: { kind: "DUE", id: "DUE-CODE-1", phone: "" } }],
      false
    );
    expect(rowOf("তারেক")[19]).toBe("");
  });
});
