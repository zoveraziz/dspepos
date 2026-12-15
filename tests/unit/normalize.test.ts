import { describe, it, expect } from "vitest";
import { normalizeDate, normalizeTime, parseAmount, extractDateFromId } from "@/lib/sync/normalize";

describe("extractDateFromId", () => {
  it("extracts YYYY-MM-DD from a DSP short id", () => {
    expect(extractDateFromId("DSP-261209-SAB12")).toBe("2026-12-09");
  });

  it("returns empty string for an id with an impossible month/day", () => {
    expect(extractDateFromId("DSP-261399-SAB12")).toBe("");
  });

  it("returns empty string when the id doesn't match the pattern", () => {
    expect(extractDateFromId("not-an-id")).toBe("");
    expect(extractDateFromId(undefined)).toBe("");
  });
});

describe("normalizeDate", () => {
  it("prefers the date embedded in the record id over a mismatched date field", () => {
    // This is exactly the kind of mismatch a Sheets-edited row could introduce.
    expect(normalizeDate("2020-01-01", "DSP-261209-SAB12")).toBe("2026-12-09");
  });

  it("passes through an already-ISO date unchanged", () => {
    expect(normalizeDate("2026-03-05")).toBe("2026-03-05");
  });

  it("disambiguates DD/MM/YYYY when the day component is > 12", () => {
    expect(normalizeDate("25/12/2026")).toBe("2026-12-25");
  });

  it("disambiguates MM/DD/YYYY (Sheets US-locale default) when the first component is <= 12 and second is > 12", () => {
    expect(normalizeDate("03/25/2026")).toBe("2026-03-25");
  });

  it("handles YYYY/MM/DD slash form", () => {
    expect(normalizeDate("2026/03/05")).toBe("2026-03-05");
  });

  it("returns empty string for empty input with no id", () => {
    expect(normalizeDate("", undefined)).toBe("");
  });

  it("is idempotent: normalizing an already-normalized date returns the same value", () => {
    const once = normalizeDate("03/25/2026");
    const twice = normalizeDate(once);
    expect(twice).toBe(once);
  });
});

describe("normalizeTime", () => {
  it("passes through strict 24h HH:MM:SS unchanged", () => {
    expect(normalizeTime("15:30:00")).toBe("15:30:00");
  });

  it("passes through 12h AM/PM Sheets-display format unchanged (does not reformat it)", () => {
    expect(normalizeTime("3:30:00 PM")).toBe("3:30:00 PM");
    expect(normalizeTime("3:30 PM")).toBe("3:30 PM");
  });

  it("defaults empty/missing time to midnight", () => {
    expect(normalizeTime("")).toBe("00:00:00");
    expect(normalizeTime(undefined)).toBe("00:00:00");
  });

  it("is idempotent for every format it already recognizes (no double-processing drift)", () => {
    const samples = ["15:30:00", "3:30:00 PM", "3:30 PM", "09:05:00", "9:05 AM"];
    for (const s of samples) {
      expect(normalizeTime(normalizeTime(s))).toBe(normalizeTime(s));
    }
  });
});

describe("parseAmount", () => {
  it("parses a plain number", () => {
    expect(parseAmount(100)).toBe(100);
  });

  it("converts Bengali digits to a number", () => {
    expect(parseAmount("১২৩.৫০")).toBeCloseTo(123.5);
  });

  it("strips currency symbols and stray characters", () => {
    expect(parseAmount("৳1,234.50")).toBeCloseTo(1234.5);
  });

  it("returns 0 for garbage input", () => {
    expect(parseAmount("abc")).toBe(0);
    expect(parseAmount(null)).toBe(0);
    expect(parseAmount(undefined)).toBe(0);
  });

  it("never returns NaN", () => {
    expect(Number.isNaN(parseAmount("")) ).toBe(false);
  });

  it("extracts date from DUE-DSP short ids", () => {
    expect(extractDateFromId("DUE-DSP-261215-DXY12")).toBe("2026-12-15");
    expect(normalizeDate("01/01/2020", "DUE-DSP-261215-DXY12")).toBe("2026-12-15");
  });

  it("converts Google Sheets serial numbers and strips timestamp suffixes cleanly", () => {
    expect(normalizeDate(46371)).toBe("2026-12-15");
    expect(normalizeDate("46371")).toBe("2026-12-15");
    expect(normalizeDate("2026-12-15 14:30:00")).toBe("2026-12-15");
    expect(normalizeDate("15/12/2026 14:30:00")).toBe("2026-12-15");
    expect(normalizeDate("১৫/১২/২০২৬")).toBe("2026-12-15");
  });

  it("never emits 24:xx:xx for midnight Asia/Dhaka timestamps", () => {
    // 2026-12-15T18:05:00Z is 2026-12-16 00:05:00 Asia/Dhaka
    expect(normalizeTime("2026-12-15T18:05:00.000Z")).toBe("00:05:00");
  });

  it("rejects NaN/Infinity even when they arrive as typeof \"number\" (e.g. a crafted {\"amount\":1e400} request body)", () => {
    expect(parseAmount(NaN)).toBe(0);
    expect(parseAmount(Infinity)).toBe(0);
    expect(parseAmount(-Infinity)).toBe(0);
  });
});
