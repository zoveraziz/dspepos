import { describe, it, expect } from "vitest";
import { GAS_CODE_TEMPLATE } from "@/lib/gas-template";
import { normalizeDate as tsNormalizeDate, normalizeTime as tsNormalizeTime, parseAmount as tsParseAmount, extractDateFromId as tsExtractDateFromId } from "@/lib/sync/normalize";

// gas-template.ts (and its byte-identical twin backend-gas/Code.js, see the mirroring
// check below) is Apps Script code -- it cannot import src/lib/sync/normalize.ts, so it
// necessarily carries its own hand-written copies of the same date/time/amount parsing
// logic. That is an unavoidable duplication, but it's exactly the kind of thing that
// silently drifts (the whole MM/DD-locale-swap bug class in this repo's git history came
// from precisely this pattern). These tests extract the GAS template's pure helper
// functions and run them side-by-side against the TS module on the same fixtures, so a
// future edit to one without the other shows up here instead of in a customer's sheet.
function loadGasHelpers() {
  // GAS_CODE_TEMPLATE is already the fully-resolved plain JS source string.
  const factory = new Function(
    "SpreadsheetApp",
    "Utilities",
    "LockService",
    "ContentService",
    `${GAS_CODE_TEMPLATE}\nreturn { parseAmount, extractDateFromId, normalizeDate, normalizeTime };`
  );
  // Only the pure helpers are under test; doPost/ensureSheets etc. are never invoked, so
  // these Apps-Script-only globals just need to exist, not do anything real.
  return factory(
    {},
    { formatDate: (d: Date) => d.toISOString().slice(0, 10) },
    {},
    {}
  );
}

const gas = loadGasHelpers();

describe("gas-template.ts helpers vs src/lib/sync/normalize.ts (drift detection)", () => {
  const dateFixtures = ["2026-03-05", "03/25/2026", "25/12/2026", "2026/03/05", "", undefined];
  for (const f of dateFixtures) {
    it(`normalizeDate("${f}") agrees between GAS and TS`, () => {
      expect(gas.normalizeDate(f)).toBe(tsNormalizeDate(f));
    });
  }

  // Non-empty inputs must agree exactly. Empty/missing input is deliberately where the two
  // diverge: normalizeTime's GAS implementation returns "" (matching normalizeDate's own
  // convention within gas-template.ts, so call sites can `|| existingTime`), while the TS
  // module's normalizeTime defaults to "00:00:00" (its own established, tested contract
  // used elsewhere, e.g. db-client.ts). That split is intentional, not drift.
  const timeFixtures = ["15:30:00", "3:30:00 PM", "3:30 PM"];
  for (const f of timeFixtures) {
    it(`normalizeTime("${f}") agrees between GAS and TS`, () => {
      expect(gas.normalizeTime(f)).toBe(tsNormalizeTime(f));
    });
  }

  it("normalizeTime's empty-input fallback intentionally differs between GAS (\"\") and TS (\"00:00:00\")", () => {
    expect(gas.normalizeTime("")).toBe("");
    expect(gas.normalizeTime(undefined)).toBe("");
    expect(tsNormalizeTime("")).toBe("00:00:00");
    expect(tsNormalizeTime(undefined)).toBe("00:00:00");
  });

  const amountFixtures = [100, "100", "৳1,234.50", "১২৩.৫০", "abc", null, undefined, "-50", NaN, Infinity, -Infinity];
  for (const f of amountFixtures) {
    it(`parseAmount(${JSON.stringify(f)}) agrees between GAS and TS`, () => {
      expect(gas.parseAmount(f)).toBe(tsParseAmount(f));
    });
  }

  it("extractDateFromId agrees between GAS and TS", () => {
    expect(gas.extractDateFromId("DSP-261209-SAB12")).toBe(tsExtractDateFromId("DSP-261209-SAB12"));
    expect(gas.extractDateFromId("not-an-id")).toBe(tsExtractDateFromId("not-an-id"));
  });

  it("normalizeDate prefers the id-embedded date over a mismatched date field, in both implementations", () => {
    expect(gas.normalizeDate("2020-01-01", "DSP-261209-SAB12")).toBe("2026-12-09");
    expect(tsNormalizeDate("2020-01-01", "DSP-261209-SAB12")).toBe("2026-12-09");
  });
});
