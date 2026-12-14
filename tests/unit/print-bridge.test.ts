import { describe, it, expect, beforeEach, vi } from "vitest";
import { printBridge } from "@/lib/print/print-bridge";
import type { TransactionRecord } from "@/lib/db/types";

const sampleSale: TransactionRecord = {
  id: "SALE-PRINT-1",
  date: "2026-12-15",
  time: "10:15:30",
  type: "SALE",
  amount: 550,
  serial_no: 7,
  notes: "পণ্য: বোম্বে চিপস | পিস: 2 | ক্রয়: 320",
  created_at: "2026-12-15T10:15:30.000Z",
  updated_at: "2026-12-15T10:15:30.000Z",
};

describe("PrintBridge universal POS slip", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    (window as any).print = vi.fn();
  });

  it("builds a RawBT ESC/POS URL with 58mm/80mm support and never leaks cost or profit", () => {
    const url58 = printBridge.buildRawBTUrl(sampleSale, {
      shopName: "মেসার্স জামান ট্রেডার্স",
      subtitle: "চকবাজার শাখা",
      phone: "01711000000",
      paperWidth: "58mm",
    });
    expect(url58.startsWith("rawbt:base64,")).toBe(true);
    const b64 = url58.slice("rawbt:base64,".length);
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const decoded = new TextDecoder().decode(bytes);
    expect(decoded).toContain("মেসার্স জামান ট্রেডার্স");
    expect(decoded).toContain("বোম্বে চিপস (×2)");
    expect(decoded).toContain("৳550.00");
    expect(decoded).not.toContain("320");
    expect(decoded).not.toContain("230");
    expect(decoded).not.toContain("ক্রয়");
    expect(decoded).not.toContain("লাভ");
  });

  it("builds a WhatsApp customer receipt without cost or profit", () => {
    const msg = printBridge.buildWhatsAppSlipText(sampleSale, {
      shopName: "মেসার্স জামান ট্রেডার্স",
      subtitle: "চকবাজার শাখা",
    });
    expect(msg).toContain("মেসার্স জামান ট্রেডার্স");
    expect(msg).toContain("#7");
    expect(msg).toContain("বোম্বে চিপস (×2)");
    expect(msg).toContain("৳550.00");
    expect(msg).not.toContain("320");
    expect(msg).not.toContain("লাভ");
  });

  it("populates #epos-print-mount with print-receipt-58mm by default and print-receipt-80mm when selected", async () => {
    await printBridge.printSlip(sampleSale, { shopName: "টেস্ট দোকান" });
    const mount = document.getElementById("epos-print-mount")!;
    expect(mount.querySelector(".print-receipt-58mm")).not.toBeNull();
    expect((window as any).print).toHaveBeenCalledTimes(1);

    await printBridge.printSlip(sampleSale, { shopName: "টেস্ট দোকান", paperWidth: "80mm" });
    expect(mount.querySelector(".print-receipt-80mm")).not.toBeNull();
    expect((window as any).print).toHaveBeenCalledTimes(2);
  });
});
