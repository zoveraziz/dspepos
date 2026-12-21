import { describe, it, expect } from "vitest";
import { normalizeFeatureFlags, DEFAULT_FEATURE_FLAGS, FEATURE_DEFINITIONS, COUNTER_OPTION_DEFINITIONS } from "@/lib/features";

describe("normalizeFeatureFlags", () => {
  it("returns defaults when given nothing", () => {
    expect(normalizeFeatureFlags(undefined)).toEqual(DEFAULT_FEATURE_FLAGS);
    expect(normalizeFeatureFlags(null)).toEqual(DEFAULT_FEATURE_FLAGS);
  });

  it("accepts boolean values as-is", () => {
    const result = normalizeFeatureFlags({ addon_due_ledger: true, addon_multi_counter: false });
    expect(result.addon_due_ledger).toBe(true);
    expect(result.addon_multi_counter).toBe(false);
    expect(result.purchase_tab).toBe(true); // untouched default preserved
  });

  it("accepts the Google-Sheet ON/OFF string convention", () => {
    expect(normalizeFeatureFlags({ addon_due_ledger: "ON" }).addon_due_ledger).toBe(true);
    expect(normalizeFeatureFlags({ addon_due_ledger: "OFF" }).addon_due_ledger).toBe(false);
  });

  it("core menus (দৈনিক খরচ, পণ্য ক্রয়, স্টক ও সামারি হিসাব) are always ON and core tab toggles are removed from Super Admin", () => {
    expect(normalizeFeatureFlags().addon_expense).toBe(true);
    expect(normalizeFeatureFlags({ addon_expense: "OFF" }).addon_expense).toBe(true);
    expect(normalizeFeatureFlags({ addon_expense: false }).addon_expense).toBe(true);
    const forced = normalizeFeatureFlags({ purchase_tab: false, monthly_tab: "OFF" });
    expect(forced.purchase_tab).toBe(true);
    expect(forced.monthly_tab).toBe(true);
    const keys = FEATURE_DEFINITIONS.map((f) => f.key);
    expect(keys).not.toContain("purchase_tab");
    expect(keys).not.toContain("monthly_tab");
  });

  it("accepts the Bengali চালু/বন্ধ convention", () => {
    expect(normalizeFeatureFlags({ addon_due_ledger: "চালু" }).addon_due_ledger).toBe(true);
    expect(normalizeFeatureFlags({ addon_due_ledger: "বন্ধ" }).addon_due_ledger).toBe(false);
  });

  it("addon_due_ledger defaults to ON and lives in Admin options (not Super Admin)", () => {
    expect(DEFAULT_FEATURE_FLAGS.addon_due_ledger).toBe(true);
    expect(COUNTER_OPTION_DEFINITIONS.map((f) => f.key)).toContain("addon_due_ledger");
    expect(FEATURE_DEFINITIONS.map((f) => f.key)).not.toContain("addon_due_ledger");
  });

  it("ignores unrecognized string values rather than corrupting the flag", () => {
    const result = normalizeFeatureFlags({ addon_due_ledger: "maybe", addon_multi_counter: "maybe" });
    expect(result.addon_due_ledger).toBe(true); // falls back to default (ON)
    expect(result.addon_multi_counter).toBe(false); // falls back to default (OFF)
  });

  it("preserves unknown add-on keys for forward compatibility", () => {
    const result = normalizeFeatureFlags({ some_future_addon: true });
    expect(result.some_future_addon).toBe(true);
  });
});
