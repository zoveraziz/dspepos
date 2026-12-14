import { describe, it, expect } from "vitest";
import {
  cleanProductName,
  parseCostPrice,
  parseQuantity,
  parseSaleMeta,
  buildSaleNote,
  buildPurchaseNote,
  parsePurchaseMeta,
  buildProductCatalog,
  lookupAutoCost,
  saleProfit,
  canEditSaleMeta,
} from "@/lib/sale-meta";
import type { TransactionRecord } from "@/lib/db/types";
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

    expect(parseSaleMeta("কাস্টমার #3")).toEqual({ productName: "", costPrice: null, quantity: 1 });
    expect(parseSaleMeta("বাকি: করিম সাহেব")).toEqual({ productName: "", costPrice: null, quantity: 1 });
    expect(parseSaleMeta("পণ্য: চিনি ২ কেজি | ক্রয়: 220")).toEqual({
      productName: "চিনি ২ কেজি",
      costPrice: 220,
      quantity: 1,
    });
    expect(parseSaleMeta("কাস্টমার #6 | ক্রয়: 180")).toEqual({
      productName: "",
      costPrice: 180,
      quantity: 1,
    });
  });

  it("calculates profit accurately when cost is set, or null when missing", () => {
    expect(saleProfit(500, 350)).toBe(150);
    expect(saleProfit(200, 250)).toBe(-50);
    expect(saleProfit(500, null)).toBeNull();
  });

  it("enforces fill-once lock for Manager and always-editable access for Admin", () => {
    const flagsBoth = { counter_product_name: true, counter_cost_price: true };
    const blank = { productName: "", costPrice: null, quantity: 1 };
    const partial = { productName: "রসমালাই", costPrice: null, quantity: 1 };
    const full = { productName: "রসমালাই", costPrice: 350, quantity: 1 };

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

  it("round-trips sale quantities and purchase itemized metadata", () => {
    expect(parseQuantity("৩")).toBe(3);
    expect(buildSaleNote(2, "বোম্বে চিপস", 31, 3)).toBe("পণ্য: বোম্বে চিপস | পিস: 3 | ক্রয়: 31");
    expect(parseSaleMeta("পণ্য: বোম্বে চিপস | পিস: 3 | ক্রয়: 31")).toEqual({
      productName: "বোম্বে চিপস",
      costPrice: 31,
      quantity: 3,
    });

    const pNote = buildPurchaseNote("বোম্বে কোম্পানি", "বোম্বে চিপস", 10, 8);
    expect(pNote).toBe("পণ্য: বোম্বে চিপস | পিস: 10 | দর: 8 | কোম্পানি: বোম্বে কোম্পানি");
    expect(parsePurchaseMeta(pNote, 80)).toEqual({
      supplier: "বোম্বে কোম্পানি",
      productName: "বোম্বে চিপস",
      qty: 10,
      unitCost: 8,
    });
    expect(parsePurchaseMeta("পণ্য: কেক | পিস: 5", 100)).toEqual({
      supplier: "",
      productName: "কেক",
      qty: 5,
      unitCost: 20,
    });
  });

  it("computes Moving Weighted Average across multiple purchase batches and resets cleanly after stockout", () => {
    const mkPurchase = (id: string, date: string, createdAt: string, qty: number, unitCost: number): TransactionRecord => ({
      id,
      date,
      time: "10:00:00",
      type: "PURCHASE",
      amount: qty * unitCost,
      serial_no: 0,
      notes: buildPurchaseNote("বোম্বে", "বোম্বে চিপস", qty, unitCost),
      created_at: createdAt,
      updated_at: createdAt,
    });
    const mkSale = (id: string, date: string, createdAt: string, qty: number, amount: number, cost: number): TransactionRecord => ({
      id,
      date,
      time: "12:00:00",
      type: "SALE",
      amount,
      serial_no: 1,
      notes: buildSaleNote(1, "বোম্বে চিপস", cost, qty),
      created_at: createdAt,
      updated_at: createdAt,
    });

    // 3 batches: 10 @ 10 (100), 10 @ 8 (80), 10 @ 13 (130) => 30 pcs, total 310, avg 10.3333...
    const txs: TransactionRecord[] = [
      mkPurchase("P1", "2026-12-10", "2026-12-10T10:00:00.000Z", 10, 10),
      mkPurchase("P2", "2026-12-11", "2026-12-11T10:00:00.000Z", 10, 8),
      mkPurchase("P3", "2026-12-12", "2026-12-12T10:00:00.000Z", 10, 13),
    ];

    let catalog = buildProductCatalog(txs);
    expect(catalog.length).toBe(1);
    expect(catalog[0].stockQty).toBe(30);
    expect(catalog[0].avgUnitCost).toBe(10.33);
    expect(lookupAutoCost(catalog, "বোম্বে চিপস", 1)).toBe(10.33);
    expect(lookupAutoCost(catalog, "বোম্বে চিপস", 3)).toBe(31); // 310/30 * 3 = 31

    // Sell all 30 pcs, then buy new batch of 20 @ 14 => average resets cleanly to 14
    txs.push(mkSale("S1", "2026-12-13", "2026-12-13T12:00:00.000Z", 30, 450, 310));
    catalog = buildProductCatalog(txs);
    expect(catalog[0].stockQty).toBe(0);
    expect(lookupAutoCost(catalog, "বোম্বে চিপস", 1)).toBe(10.33); // keeps last known avg until restock

    txs.push(mkPurchase("P4", "2026-12-14", "2026-12-14T10:00:00.000Z", 20, 14));
    catalog = buildProductCatalog(txs);
    expect(catalog[0].stockQty).toBe(20);
    expect(catalog[0].avgUnitCost).toBe(14);
    expect(lookupAutoCost(catalog, "বোম্বে চিপস", 2)).toBe(28);
  });
});
