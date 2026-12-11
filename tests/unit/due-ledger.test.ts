import { describe, it, expect } from "vitest";
import {
  makeDueNote, dueNameFromNote, duePaymentsFromNote, dueRemaining, duePaidTotal,
  addDuePaymentToNote, mergeDueNotes, isDueFullyPaid, cleanDueName,
} from "@/lib/due-ledger";

describe("due-ledger notes", () => {
  it("builds and reads back the customer name", () => {
    expect(dueNameFromNote(makeDueNote("  করিম   সাহেব "))).toBe("করিম সাহেব");
  });

  it("strips the characters used as separators from a customer name", () => {
    const n = cleanDueName("Ra‖him@x\nY");
    expect(n).not.toContain("‖");
    expect(n).not.toContain("@");
    expect(n).not.toContain("\n");
  });

  it("tracks partial payments and the remaining amount", () => {
    let n = makeDueNote("রহিম");
    n = addDuePaymentToNote(n, 200, "2026-12-11 10:00:00", 1000)!;
    n = addDuePaymentToNote(n, 300.5, "2026-12-12 10:00:00", 1000)!;
    expect(duePaidTotal(n, 1000)).toBe(500.5);
    expect(dueRemaining(n, 1000)).toBe(499.5);
    expect(isDueFullyPaid(n, 1000)).toBe(false);
    expect(duePaymentsFromNote(n, 1000).map((p) => p.amount)).toEqual([200, 300.5]);
    expect(dueNameFromNote(n)).toBe("রহিম");
  });

  it("rejects zero, negative, NaN and over-payments", () => {
    const n = makeDueNote("সালমা");
    expect(addDuePaymentToNote(n, 0, "t", 100)).toBeNull();
    expect(addDuePaymentToNote(n, -5, "t", 100)).toBeNull();
    expect(addDuePaymentToNote(n, NaN, "t", 100)).toBeNull();
    expect(addDuePaymentToNote(n, 100.01, "t", 100)).toBeNull();
    expect(addDuePaymentToNote(n, 100, "t", 100)).not.toBeNull();
  });

  it("has no floating point drift (0.1 + 0.2 style)", () => {
    let n = makeDueNote("x");
    n = addDuePaymentToNote(n, 0.1, "2026-01-01 00:00:01", 0.3)!;
    n = addDuePaymentToNote(n, 0.2, "2026-01-01 00:00:02", 0.3)!;
    expect(dueRemaining(n, 0.3)).toBe(0);
    expect(isDueFullyPaid(n, 0.3)).toBe(true);
  });

  it("understands the legacy 'paid in full' token", () => {
    const n = "বাকি: করিম ‖ পরিশোধ: 2026-12-11 14:30:00";
    expect(dueRemaining(n, 500)).toBe(0);
    expect(duePaymentsFromNote(n, 500)).toEqual([{ amount: 500, at: "2026-12-11 14:30:00" }]);
  });

  it("merging two devices' payments keeps both, once each, and never over-collects", () => {
    const base = makeDueNote("জব্বার");
    const a = addDuePaymentToNote(base, 100, "2026-12-11 10:00:00", 500)!;
    const b = addDuePaymentToNote(base, 150, "2026-12-11 10:05:00", 500)!;
    const merged = mergeDueNotes(a, b, 500);
    expect(duePaidTotal(merged, 500)).toBe(250);
    expect(mergeDueNotes(merged, b, 500)).toBe(merged); // idempotent
    const big1 = addDuePaymentToNote(base, 400, "2026-12-11 11:00:00", 500)!;
    const big2 = addDuePaymentToNote(base, 300, "2026-12-11 11:01:00", 500)!;
    expect(duePaidTotal(mergeDueNotes(big1, big2, 500), 500)).toBeLessThanOrEqual(500);
  });
});
