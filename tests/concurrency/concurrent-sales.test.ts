import { describe, it, expect, beforeEach } from "vitest";
import { dbManager } from "@/lib/db/db-client";

describe("Concurrency: addSale()/addPurchase() under concurrent calls on one device", () => {
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearAllData();
  });

  it("never hands out a duplicate serial_no when two addSale() calls race (double-submit)", async () => {
    // Before the mutationQueue fix in db-client.ts, addSale() read "today's max serial"
    // then wrote a new row with max+1 with no locking in between -- two calls started
    // back-to-back (double Enter, double click, or a slow device firing twice) could both
    // read the same max and insert the same serial_no.
    const [a, b] = await Promise.all([dbManager.addSale(100), dbManager.addSale(150)]);
    expect(a.serial_no).not.toBe(b.serial_no);
    expect(new Set([a.serial_no, b.serial_no]).size).toBe(2);
  });

  it("assigns N strictly increasing, unique serial numbers under a burst of concurrent sales", async () => {
    const N = 20;
    const records = await Promise.all(Array.from({ length: N }, (_, i) => dbManager.addSale(10 + i)));
    const serials = records.map((r) => r.serial_no).sort((x, y) => x - y);
    expect(serials).toEqual(Array.from({ length: N }, (_, i) => i + 1));
  });

  it("every concurrently-inserted sale is actually persisted (no lost writes)", async () => {
    const N = 15;
    await Promise.all(Array.from({ length: N }, (_, i) => dbManager.addSale(5 + i)));
    const sales = await dbManager.getTodaySales();
    expect(sales.length).toBe(N);
  });

  it("interleaving addSale() and addPurchase() concurrently does not corrupt either list", async () => {
    await Promise.all([
      dbManager.addSale(10),
      dbManager.addPurchase(20),
      dbManager.addSale(30),
      dbManager.addPurchase(40),
      dbManager.addSale(50),
    ]);
    const sales = await dbManager.getTodaySales();
    const purchases = await dbManager.getTodayPurchases();
    expect(sales.length).toBe(3);
    expect(purchases.length).toBe(2);
    expect(sales.map((s) => s.serial_no).sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it("a delete racing against a concurrent insert leaves the system in a consistent state", async () => {
    const first = await dbManager.addSale(10);
    const [, second] = await Promise.all([dbManager.deleteTransaction(first.id), dbManager.addSale(20)]);
    const sales = await dbManager.getTodaySales();
    expect(sales.find((s) => s.id === first.id)).toBeUndefined();
    expect(sales.find((s) => s.id === second.id)).toBeDefined();
  });
});
