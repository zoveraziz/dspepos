import { describe, it, expect } from "vitest";
import {
  cleanProductName,
  parseCostPrice,
  parseSaleMeta,
  buildSaleNote,
  saleProfit,
  canEditSaleMeta,
} from "@/lib/sale-meta";
import { normalizeFeatureFlags } from "@/lib/features";

describe("sale-meta helpers", () => {
  it("normalizes counter flags to false by default", () => {
    const flags = normalizeFeatureFlags({});
    expect(flags.counter_product_name).toBe(false);
    expect(flags.counter_cost_price).toBe(false);
  });

  it("cleans product names and parses Bengali/English cost prices", () => {
    expect(cleanProductName("  রসমালাই | ১ কেজি\n")).toBe("রসমালাই ১ কেজি");
    expect(parseCostPrice("৩৫০")).toBe(350);
    expect(parseCostPrice("1,250.50")).toBe(1250.5);
    expect(parseCostPrice("0")).toBeNull();
    expect(parseCostPrice("-50")).toBeNull();
    expect(parseCostPrice("")).toBeNull();
  });

  it("round-trips product name & cost price without breaking default notes or due notes", () => {
    expect(buildSaleNote(3, "", null)).toBe("কাস্টমার #3");
    expect(buildSaleNote(4, "চিনি ২ কেজি", 220)).toBe("পণ্য: চিনি ২ কেজি | ক্রয়: 220");
    expect(buildSaleNote(5, "দই", null)).toBe("পণ্য: দই");
    expect(buildSaleNote(6, "", 180)).toBe("কাস্টমার #6 | ক্রয়: 180");

    expect(parseSaleMeta("কাস্টমার #3")).toEqual({ productName: "", costPrice: null });
    expect(parseSaleMeta("বাকি: করিম সাহেব")).toEqual({ productName: "", costPrice: null });
    expect(parseSaleMeta("পণ্য: চিনি ২ কেজি | ক্রয়: 220")).toEqual({
      productName: "চিনি ২ কেজি",
      costPrice: 220,
    });
    expect(parseSaleMeta("কাস্টমার #6 | ক্রয়: 180")).toEqual({
      productName: "",
      costPrice: 180,
    });
  });

  it("calculates profit accurately when cost is set, or null when missing", () => {
    expect(saleProfit(500, 350)).toBe(150);
    expect(saleProfit(200, 250)).toBe(-50);
    expect(saleProfit(500, null)).toBeNull();
  });

  it("enforces fill-once lock for Manager and always-editable access for Admin", () => {
    const flagsBoth = { counter_product_name: true, counter_cost_price: true };
    const blank = { productName: "", costPrice: null };
    const partial = { productName: "রসমালাই", costPrice: null };
    const full = { productName: "রসমালাই", costPrice: 350 };

    expect(canEditSaleMeta("guest", blank, flagsBoth)).toEqual({
      canEditProduct: false,
      canEditCost: false,
      canOpen: false,
    });

    // Manager can fill blanks once, then locked forever for Manager
    expect(canEditSaleMeta("manager", blank, flagsBoth)).toEqual({
      canEditProduct: true,
      canEditCost: true,
      canOpen: true,
    });
    expect(canEditSaleMeta("manager", partial, flagsBoth)).toEqual({
      canEditProduct: false,
      canEditCost: true,
      canOpen: true,
    });
    expect(canEditSaleMeta("manager", full, flagsBoth)).toEqual({
      canEditProduct: false,
      canEditCost: false,
      canOpen: false,
    });

    // Admin can always edit existing values (even if switches were toggled off later)
    expect(canEditSaleMeta("admin", full, { counter_product_name: false, counter_cost_price: false })).toEqual({
      canEditProduct: true,
      canEditCost: true,
      canOpen: true,
    });
  });
});
