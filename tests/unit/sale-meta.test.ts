import { describe, it, expect } from "vitest";
import {
  cleanProductName,
  parseCostPrice,
  parseQuantity,
  parseSaleMeta,
  buildSaleNote,
  buildPurchaseNote,
  parsePurchaseMeta,
  summarizeOpeningStockItems,
  buildProductCatalog,
  lookupAutoCost,
  lookupAutoSalePrice,
  saleProfit,
  canEditSaleMeta,
} from "@/lib/sale-meta";
import type { ExpenseRecord, TransactionRecord } from "@/lib/db/types";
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

    // Admin strictly follows active switches (hiding edit button when switches are OFF)
    expect(canEditSaleMeta("admin", full, { counter_product_name: false, counter_cost_price: false })).toEqual({
      canEditProduct: false,
      canEditCost: false,
      canOpen: false,
    });
    expect(canEditSaleMeta("admin", full, flagsBoth)).toEqual({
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

    const pNote = buildPurchaseNote("বোম্বে কোম্পানি", "বোম্বে চিপস", 48, 10, 15, 720);
    expect(pNote).toBe("পণ্য: বোম্বে চিপস | পিস: 48 | দর: 10 | বিক্রয়দর: 15 | মোটবিক্রয়: 720 | কোম্পানি: বোম্বে কোম্পানি");
    expect(parsePurchaseMeta(pNote, 480)).toEqual({
      supplier: "বোম্বে কোম্পানি",
      productName: "বোম্বে চিপস",
      qty: 48,
      unitCost: 10,
      unitSalePrice: 15,
      totalSalePrice: 720,
    });
    expect(parsePurchaseMeta("পণ্য: কেক | পিস: 5", 100)).toEqual({
      supplier: "",
      productName: "কেক",
      qty: 5,
      unitCost: 20,
      unitSalePrice: null,
      totalSalePrice: null,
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

  it("tracks unitSalePrice & auto-calculates Counter selling price for multiple pieces", () => {
    const p: TransactionRecord = {
      id: "P48",
      date: "2026-12-14",
      time: "10:00:00",
      type: "PURCHASE",
      amount: 480,
      serial_no: 0,
      notes: buildPurchaseNote("বোম্বে", "বোম্বে চিপস", 48, 10, 15, 720),
      created_at: "2026-12-14T10:00:00.000Z",
      updated_at: "2026-12-14T10:00:00.000Z",
    };
    const catalog = buildProductCatalog([p]);
    expect(catalog[0].avgUnitCost).toBe(10);
    expect(catalog[0].lastUnitSalePrice).toBe(15);
    expect(lookupAutoSalePrice(catalog, "বোম্বে চিপস", 1)).toBe(15);
    expect(lookupAutoSalePrice(catalog, "বোম্বে চিপস", 3)).toBe(45);
  });

  it("summarizes itemized opening stock and combines with later purchases using Moving Weighted Average", () => {
    const osChips: ExpenseRecord = {
      id: "STI-1",
      description: buildPurchaseNote("প্রাণ", "বোম্বে চিপস", 20, 10, 15, 300),
      amount: 200,
      date: "2026-12-01",
      time: "09:00:00",
      operator: "অ্যাডমিন",
      created_at: "2026-12-01T09:00:00.000Z",
      updated_at: "2026-12-01T09:00:00.000Z",
    };
    const osCake: ExpenseRecord = {
      id: "STI-2",
      description: buildPurchaseNote("অলিম্পিক", "কেক", 10, 12, 20, 200),
      amount: 120,
      date: "2026-12-01",
      time: "09:05:00",
      operator: "অ্যাডমিন",
      created_at: "2026-12-01T09:05:00.000Z",
      updated_at: "2026-12-01T09:05:00.000Z",
    };

    const summary = summarizeOpeningStockItems([osChips, osCake]);
    expect(summary.totalQty).toBe(30);
    expect(summary.totalCost).toBe(320);
    expect(summary.totalMrp).toBe(500);

    // 1) Opening stock alone auto-fills cost & selling price
    let catalog = buildProductCatalog([], [osChips, osCake]);
    expect(lookupAutoCost(catalog, "বোম্বে চিপস", 1)).toBe(10);
    expect(lookupAutoSalePrice(catalog, "বোম্বে চিপস", 1)).toBe(15);

    // 2) Opening stock (20 @ 200 = 10/pc) + later purchase (10 @ 130 = 13/pc) => 330/30 = 11.00/pc
    const pLater: TransactionRecord = {
      id: "P10",
      date: "2026-12-05",
      time: "10:00:00",
      type: "PURCHASE",
      amount: 130,
      serial_no: 0,
      notes: buildPurchaseNote("প্রাণ", "বোম্বে চিপস", 10, 13, 15, 150),
      created_at: "2026-12-05T10:00:00.000Z",
      updated_at: "2026-12-05T10:00:00.000Z",
    };
    catalog = buildProductCatalog([pLater], [osChips]);
    expect(catalog[0].stockQty).toBe(30);
    expect(catalog[0].avgUnitCost).toBe(11);
    expect(lookupAutoCost(catalog, "বোম্বে চিপস", 3)).toBe(33);

    // 3) Opening (20 @ 200) -> sale (5 pcs => 15 pcs / 150 left) -> purchase (10 @ 130) => 280/25 = 11.20/pc
    const sEarly: TransactionRecord = {
      id: "S1",
      date: "2026-12-03",
      time: "12:00:00",
      type: "SALE",
      amount: 75,
      serial_no: 1,
      notes: buildSaleNote(1, "বোম্বে চিপস", 50, 5),
      created_at: "2026-12-03T12:00:00.000Z",
      updated_at: "2026-12-03T12:00:00.000Z",
    };
    catalog = buildProductCatalog([sEarly, pLater], [osChips]);
    expect(catalog[0].stockQty).toBe(25);
    expect(catalog[0].avgUnitCost).toBe(11.2);
  });

  it("preserves plain supplier notes containing 'দর' substring and isolates multi-month opening stock checkpoints", () => {
    expect(parsePurchaseMeta("সদর: ঢাকা", 500)).toEqual({
      supplier: "সদর: ঢাকা",
      productName: "",
      qty: null,
      unitCost: null,
      unitSalePrice: null,
      totalSalePrice: null,
    });

    const novOs: ExpenseRecord = {
      id: "STI-NOV",
      description: buildPurchaseNote("প্রাণ", "বোম্বে চিপস", 20, 10, 15, 300),
      amount: 200,
      date: "2026-11-01",
      time: "09:00:00",
      operator: "অ্যাডমিন",
      created_at: "2026-11-01T09:00:00.000Z",
      updated_at: "2026-11-01T09:00:00.000Z",
    };
    const novPurchase: TransactionRecord = {
      id: "P-NOV",
      date: "2026-11-15",
      time: "10:00:00",
      type: "PURCHASE",
      amount: 110,
      serial_no: 0,
      notes: buildPurchaseNote("প্রাণ", "বোম্বে চিপস", 10, 11, 16, 160),
      created_at: "2026-11-15T10:00:00.000Z",
      updated_at: "2026-11-15T10:00:00.000Z",
    };
    const decOs: ExpenseRecord = {
      id: "STI-DEC",
      description: buildPurchaseNote("প্রাণ", "বোম্বে চিপস", 10, 12, 18, 180),
      amount: 120,
      date: "2026-12-01",
      time: "09:00:00",
      operator: "অ্যাডমিন",
      created_at: "2026-12-01T09:00:00.000Z",
      updated_at: "2026-12-01T09:00:00.000Z",
    };
    const catalog = buildProductCatalog([novPurchase], [novOs, decOs]);
    expect(catalog[0].stockQty).toBe(10);
    expect(catalog[0].avgUnitCost).toBe(12);
    expect(catalog[0].lastUnitSalePrice).toBe(18);
  });
});
