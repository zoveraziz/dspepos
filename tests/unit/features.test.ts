import { describe, it, expect } from "vitest";
import { normalizeFeatureFlags, DEFAULT_FEATURE_FLAGS } from "@/lib/features";

describe("normalizeFeatureFlags", () => {
  it("returns defaults when given nothing", () => {
    expect(normalizeFeatureFlags(undefined)).toEqual(DEFAULT_FEATURE_FLAGS);
    expect(normalizeFeatureFlags(null)).toEqual(DEFAULT_FEATURE_FLAGS);
  });

  it("accepts boolean values as-is", () => {
    const result = normalizeFeatureFlags({ purchase_tab: false });
    expect(result.purchase_tab).toBe(false);
    expect(result.monthly_tab).toBe(true); // untouched default preserved
  });

  it("accepts the Google-Sheet ON/OFF string convention", () => {
    expect(normalizeFeatureFlags({ addon_due_ledger: "ON" }).addon_due_ledger).toBe(true);
    expect(normalizeFeatureFlags({ addon_due_ledger: "OFF" }).addon_due_ledger).toBe(false);
  });

  it("দৈনিক খরচ is always ON, whatever the settings say", () => {
    expect(normalizeFeatureFlags().addon_expense).toBe(true);
    expect(normalizeFeatureFlags({ addon_expense: "OFF" }).addon_expense).toBe(true);
    expect(normalizeFeatureFlags({ addon_expense: false }).addon_expense).toBe(true);
  });

  it("accepts the Bengali চালু/বন্ধ convention", () => {
    expect(normalizeFeatureFlags({ addon_due_ledger: "চালু" }).addon_due_ledger).toBe(true);
    expect(normalizeFeatureFlags({ addon_due_ledger: "বন্ধ" }).addon_due_ledger).toBe(false);
  });

  it("ignores unrecognized string values rather than corrupting the flag", () => {
    const result = normalizeFeatureFlags({ purchase_tab: "maybe" });
    expect(result.purchase_tab).toBe(true); // falls back to default, not clobbered to a bad value
  });

  it("preserves unknown add-on keys for forward compatibility", () => {
    const result = normalizeFeatureFlags({ some_future_addon: true });
    expect(result.some_future_addon).toBe(true);
  });
});
