import { describe, it, expect } from "vitest";
import {
  makeDueNote, dueNameFromNote, cleanDueName, cleanDuePhone, cleanDueCode, nextDueCode, displayDueCode,
  buildDueCustomers, resolveCustomerCode, formatCustomerStatementText, normalizePaymentAt,
  legacyPaymentsFromNote, paidTotal, remainingOf, isFullyPaid, withPayment, mergePayments, formatPayments, parsePayments,
} from "@/lib/due-ledger";
import { formatCurrency } from "@/lib/i18n";

describe("due-ledger", () => {
  it("display note round-trips the name; strips separator characters", () => {
    expect(dueNameFromNote(makeDueNote("  করিম   সাহেব "))).toBe("করিম সাহেব");
    expect(cleanDueName("Ra‖him\nY")).not.toMatch(/[‖\n]/);
  });

  it("tracks partial payments and remaining", () => {
    let p = withPayment(1000, [], 200, "2026-12-11 10:00:00")!;
    p = withPayment(1000, p, 300.5, "2026-12-12 10:00:00")!;
    expect(paidTotal(p)).toBe(500.5);
    expect(remainingOf(1000, p)).toBe(499.5);
    expect(isFullyPaid(1000, p)).toBe(false);
  });

  it("rejects zero, negative, NaN and over-payments", () => {
    expect(withPayment(100, [], 0, "t")).toBeNull();
    expect(withPayment(100, [], -5, "t")).toBeNull();
    expect(withPayment(100, [], NaN, "t")).toBeNull();
    expect(withPayment(100, [], 100.01, "t")).toBeNull();
    expect(withPayment(100, [], 100, "t")).not.toBeNull();
  });

  it("has no floating point drift", () => {
    let p = withPayment(0.3, [], 0.1, "a")!;
    p = withPayment(0.3, p, 0.2, "b")!;
    expect(remainingOf(0.3, p)).toBe(0);
    expect(isFullyPaid(0.3, p)).toBe(true);
  });

  it("merges payments from two sources: keeps both once, never over-collects", () => {
    const a = [{ amount: 100, at: "2026-12-11 10:00:00" }];
    const b = [{ amount: 150, at: "2026-12-11 10:05:00" }];
    const m = mergePayments(500, a, b);
    expect(paidTotal(m)).toBe(250);
    expect(mergePayments(500, m, b)).toEqual(m); // idempotent
    expect(paidTotal(mergePayments(500, [{ amount: 400, at: "1" }], [{ amount: 300, at: "2" }]))).toBeLessThanOrEqual(500);
  });

  it("formats/parses the Sheet cell, tolerating hand edits", () => {
    const p = [{ amount: 200, at: "2026-12-11 14:30:00" }, { amount: 300, at: "2026-12-12 10:00:00" }];
    expect(parsePayments(formatPayments(p))).toEqual(p);
    expect(parsePayments("  200@2026-12-11 14:30:00 |  garbage | 0@x | -5@y ")).toEqual([{ amount: 200, at: "2026-12-11 14:30:00" }]);
    expect(parsePayments("")).toEqual([]);
  });

  it("reads legacy v1 note payments (with amount, or 'paid in full')", () => {
    expect(legacyPaymentsFromNote("বাকি: ক ‖ পরিশোধ: 150@2026-12-01 10:00:00", 400)).toEqual([{ amount: 150, at: "2026-12-01 10:00:00" }]);
    expect(legacyPaymentsFromNote("বাকি: ক ‖ পরিশোধ: 2026-12-11 14:30:00", 500)).toEqual([{ amount: 500, at: "2026-12-11 14:30:00" }]);
  });

  it("cleans phone numbers, generates sequential 4-digit codes, and provides deterministic fallback", () => {
    expect(cleanDuePhone("০১৭১২-৩৪৫৬৭৮ (personal)")).toBe("01712-345678");
    expect(cleanDueCode("১০০৫")).toBe("1005");
    expect(cleanDueCode("123")).toBe("");
    expect(nextDueCode([])).toBe("1001");
    expect(nextDueCode(["1001", "1002", undefined])).toBe("1003");
    expect(nextDueCode(["9999"])).toBe("1001");
    expect(displayDueCode({ id: "DUE-1", code: "1042" })).toBe("1042");
    const fallback = displayDueCode({ id: "DUE-legacy-abc" });
    expect(fallback).toMatch(/^\d{4}$/);
    expect(displayDueCode({ id: "DUE-legacy-abc" })).toBe(fallback);
  });

  it("groups repeat customers, assigns strict sequential 4-digit IDs (1001, 1002, ...), and formats statement text", () => {
    const entries = [
      { id: "DUE-legacy-1", name: "মিস্টার মাসুম", phone: "01711111111", amount: 500, date: "2026-12-10", time: "10:00:00", payments: [{ amount: 200, at: "2026-12-11 12:00:00" }] },
      { id: "DUE-legacy-2", name: "মিস্টার আজিজ", phone: "01822222222", amount: 700, date: "2026-12-11", time: "11:00:00", payments: [] },
      { id: "DUE-legacy-3", name: "মিস্টার মাসুম", phone: "", amount: 800, date: "2026-12-12", time: "09:30:00", payments: [] },
    ];
    const { customers, codeByEntryId } = buildDueCustomers(entries);
    expect(customers.map((c) => [c.code, c.name, c.totalDue, c.totalPaid, c.remaining, c.entryCount])).toEqual([
      ["1001", "মিস্টার মাসুম", 1300, 200, 1100, 2],
      ["1002", "মিস্টার আজিজ", 700, 0, 700, 1],
    ]);
    expect(codeByEntryId.get("DUE-legacy-1")).toBe("1001");
    expect(codeByEntryId.get("DUE-legacy-3")).toBe("1001");
    expect(codeByEntryId.get("DUE-legacy-2")).toBe("1002");

    // Existing customer reuses their ID; new customer gets next sequential ID 1003
    expect(resolveCustomerCode(entries, "মিস্টার মাসুম", "")).toEqual({ code: "1001", phone: "01711111111" });
    expect(resolveCustomerCode(entries, "নতুন ক্রেতা", "01933333333")).toEqual({ code: "1003", phone: "01933333333" });

    const msg = formatCustomerStatementText(customers[0], { shopName: "মধুবন স্টোর", phone: "01700000000" }, "bn");
    expect(msg).toContain("মধুবন স্টোর");
    expect(msg).toContain("মিস্টার মাসুম");
    expect(msg).toContain("#1001");
    expect(msg).toContain("2026-12-10 — বাকি: ৳500");
    expect(msg).toContain("2026-12-11 — জমা: ৳200");
    expect(msg).toContain("বর্তমান অবশিষ্ট পাওনা: ৳1100");
  });

  it("keeps distinct same-name customers with different phones/codes separate, parses Bengali sheet payments, and never emits -৳0", () => {
    const entries = [
      { id: "DUE-1", code: "1001", name: "রহিম", phone: "01711111111", amount: 500, date: "2026-12-10", time: "10:00:00", payments: [] },
      { id: "DUE-2", code: "1002", name: "রহিম", phone: "01822222222", amount: 300, date: "2026-12-11", time: "10:00:00", payments: [] },
    ];
    const { customers } = buildDueCustomers(entries);
    expect(customers.length).toBe(2);
    expect(customers.map((c) => [c.code, c.phone])).toEqual([
      ["1001", "01711111111"],
      ["1002", "01822222222"],
    ]);
    expect(resolveCustomerCode(entries, "রহিম", "01933333333").code).toBe("1003");

    expect(parsePayments("৫০০@15/12/2026 11:00:00 | 200@46371")).toEqual([
      { amount: 500, at: "2026-12-15 11:00:00" },
      { amount: 200, at: "2026-12-15" },
    ]);
    expect(normalizePaymentAt("২০২৬-১২-১৫ ১১:০০:০০")).toBe("2026-12-15 11:00:00");
    expect(formatCurrency(10.6 - (5.2 + 5.4), "bn")).toBe("৳০");
    expect(formatCurrency(-1e-14, "en")).toBe("৳0");
  });
});
