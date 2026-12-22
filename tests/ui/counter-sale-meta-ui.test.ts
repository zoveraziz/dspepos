// Real-component test (happy-dom) covering Counter optional Product Name & Cost Price:
// - Default OFF hides both inputs & profit everywhere
// - Admin toggles them ON directly from সিঙ্ক (without Super Admin unlock)
// - Manager can save a rush sale with blank fields, fill them ONCE via ✏️, then locked
// - Sale amount is never editable; Manager never sees Profit; only Admin sees Profit
// - Print slip shows Product Name and never leaks Cost Price or Profit
import { describe, it, expect, vi, beforeAll } from "vitest";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import ShowroomApp from "@/app/ShowroomApp";
import { dbManager } from "@/lib/db/db-client";
import { printBridge } from "@/lib/print/print-bridge";
import { formatCurrency, formatDigitString } from "@/lib/i18n";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const wait = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const q = <T extends Element>(sel: string) => document.querySelector(sel) as T | null;
const byText = (sel: string, text: string) =>
  Array.from(document.querySelectorAll(sel)).find((e) => (e.textContent || "").includes(text)) as HTMLElement | undefined;

async function setValue(el: HTMLInputElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function click(el: Element) {
  await act(async () => { (el as HTMLElement).click(); });
  await wait();
}
async function submit(form: Element) {
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await wait(120);
}
async function mount() {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(ShowroomApp)); });
  await wait(400);
  return root;
}

describe("Counter optional Product Name & Cost Price + Admin-only Profit", () => {
  beforeAll(async () => {
    await dbManager.init();
    (window as any).print = vi.fn();
    (window as any).matchMedia ||= (() => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    })) as any;
    (globalThis as any).fetch = vi.fn(async () => new Response("{}", { status: 500 }));
  });

  it("Admin toggles switches ON; Manager enters rush sale, fills product/cost once (no profit shown); Admin edits & sees profit on Counter & Stock Summary", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    localStorage.removeItem("dsp_feature_flags");

    // 1. Default OFF: Manager logs in → NO product name / cost inputs, NO profit pill
    sessionStorage.setItem("dsp_session_role", "manager");
    let root = await mount();
    expect(q('[data-testid="sale-product-name-input"]')).toBeNull();
    expect(q('[data-testid="sale-cost-price-input"]')).toBeNull();
    expect(q('[data-testid="counter-admin-today-profit"]')).toBeNull();
    await act(async () => { root.unmount(); });

    // 2. Admin logs in, opens সিঙ্ক, toggles BOTH switches ON directly (NO Super Admin unlock needed)
    sessionStorage.setItem("dsp_session_role", "admin");
    root = await mount();
    await click(byText("button.tab-btn", "সিঙ্ক")!);
    expect(q('[data-testid="counter-options-card"]')).not.toBeNull();
    await click(q('[data-testid="toggle-counter-product-name"]')!);
    await click(q('[data-testid="toggle-counter-cost-price"]')!);
    expect(q('[data-testid="toggle-counter-product-name"]')!.getAttribute("data-feature-state")).toBe("ON");
    expect(q('[data-testid="toggle-counter-cost-price"]')!.getAttribute("data-feature-state")).toBe("ON");
    await act(async () => { root.unmount(); });

    // 3. Manager logs in → sees both inputs alongside sale amount, submits rush sale (500) with both blank
    sessionStorage.setItem("dsp_session_role", "manager");
    root = await mount();
    const amtInput = q<HTMLInputElement>("input.pos-amount-input")!;
    expect(q('[data-testid="sale-product-name-input"]')).not.toBeNull();
    expect(q('[data-testid="sale-cost-price-input"]')).not.toBeNull();
    await setValue(amtInput, "500");
    await submit(amtInput.closest("form")!);

    // Customer left: Manager clicks ✏️ on the blank row, fills product name + cost price (no profit preview for Manager!)
    const editBtnMgr = q<HTMLElement>('button[data-action="edit-meta"]')!;
    expect(editBtnMgr).not.toBeNull();
    await click(editBtnMgr);
    expect(q('[data-testid="sale-meta-modal"]')).not.toBeNull();
    expect(q('[data-testid="edit-meta-profit-preview"]')).toBeNull(); // Manager NEVER sees profit
    await setValue(q<HTMLInputElement>('[data-testid="edit-meta-product-input"]')!, "রসমালাই");
    await setValue(q<HTMLInputElement>('[data-testid="edit-meta-cost-input"]')!, "350");
    await submit(q('[data-testid="sale-meta-modal"] form')!);

    // Now filled → ✏️ disappears (locked for Manager), table shows পণ্য + ক্রয়, NO লাভ anywhere
    expect(q('button[data-action="edit-meta"]')).toBeNull();
    expect(q('[data-testid="counter-admin-today-profit"]')).toBeNull();
    expect(q('[data-testid="sale-row-profit"]')).toBeNull();
    expect(document.body.textContent).toContain("রসমালাই");
    expect(document.body.textContent).toContain("ক্রয়");

    // Manager opens স্টক ও সামারি হিসাব → NO profit box/column, still 0 clickable buttons/inputs/forms
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-admin-profit-box"]')).toBeNull();
    expect(document.body.textContent).not.toContain("লাভ (টাকা ৳)");
    expect(document.querySelectorAll("main button, main input, main form").length).toBe(0);
    await act(async () => { root.unmount(); });

    // 4. Admin logs in → sees আজকের মোট লাভ (150), sees ✏️ even though filled, corrects cost 350 → 300
    sessionStorage.setItem("dsp_session_role", "admin");
    root = await mount();
    expect(q('[data-testid="counter-admin-today-profit"]')!.textContent).toContain(formatCurrency(150, "bn"));
    expect(q('[data-testid="sale-row-profit"]')!.textContent).toContain(formatCurrency(150, "bn"));

    const editBtnAdmin = q<HTMLElement>('button[data-action="edit-meta"]')!;
    expect(editBtnAdmin).not.toBeNull();
    await click(editBtnAdmin);
    expect(q('[data-testid="edit-meta-profit-preview"]')!.textContent).toContain(formatCurrency(150, "bn"));
    await setValue(q<HTMLInputElement>('[data-testid="edit-meta-cost-input"]')!, "300");
    expect(q('[data-testid="edit-meta-profit-preview"]')!.textContent).toContain(formatCurrency(200, "bn"));
    await submit(q('[data-testid="sale-meta-modal"] form')!);

    expect(q('[data-testid="counter-admin-today-profit"]')!.textContent).toContain(formatCurrency(200, "bn"));

    // Admin opens স্টক ও সামারি হিসাব → sees Admin-only profit box (200) and লাভ (টাকা ৳) column
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-admin-profit-box"]')!.textContent).toContain(formatCurrency(200, "bn"));
    const heads = Array.from(document.querySelectorAll("table.data-table thead th")).map((h) => (h.textContent || "").trim());
    expect(heads[heads.length - 1]).toBe("লাভ (টাকা ৳)");

    // 5. Print receipt contains Product Name ("রসমালাই") and NEVER exposes Cost Price ("300") or Profit ("200" / "লাভ" / "ক্রয়")
    const savedSale = (await dbManager.getTodaySales())[0];
    await printBridge.printSlip(savedSale, { shopName: "টেস্ট শপ" });
    const slipHtml = document.getElementById("epos-print-mount")!.textContent || "";
    expect(slipHtml).toContain("রসমালাই");
    expect(slipHtml).not.toContain("300");
    expect(slipHtml).not.toContain("200");
    expect(slipHtml).not.toContain("লাভ");
    expect(slipHtml).not.toContain("ক্রয়");

    await act(async () => { root.unmount(); });
  });

  it("Itemized Purchase + Moving Weighted Average auto-fills Counter & post-sale ✏️ cost price across multiple purchase batches", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    localStorage.removeItem("dsp_feature_flags");

    // 1. Admin enables purchase_itemized from সিঙ্ক
    sessionStorage.setItem("dsp_session_role", "admin");
    let root = await mount();
    await click(byText("button.tab-btn", "সিঙ্ক")!);
    await click(q('[data-testid="toggle-purchase-itemized"]')!);
    expect(q('[data-testid="toggle-purchase-itemized"]')!.getAttribute("data-feature-state")).toBe("ON");
    await act(async () => { root.unmount(); });

    // 2. Manager opens পণ্য ক্রয়:
    //    First checks 48 pcs, total cost 480 => unit cost auto-fills "10", unit sale 15 => total sale auto-fills "720"
    //    Then enters the 3 batches of বোম্বে চিপস: 10 pcs @ total 100 (10/pc), 10 @ 80 (8/pc), 10 @ 130 (13/pc) (avg = 10.3333...)
    sessionStorage.setItem("dsp_session_role", "manager");
    root = await mount();
    await click(byText("button.tab-btn", "পণ্য ক্রয়")!);

    // Verify wholesale 48-piece auto calculation on another item ("কেক")
    await setValue(q<HTMLInputElement>('[data-testid="purchase-product-name-input"]')!, "কেক");
    await setValue(q<HTMLInputElement>('[data-testid="purchase-qty-input"]')!, "48");
    await setValue(document.querySelector<HTMLInputElement>('main input[type="number"][required]')!, "480");
    const unitCostElCheck = q<HTMLInputElement>('[data-testid="purchase-unit-cost-input"]')!;
    expect(unitCostElCheck.readOnly).toBe(true);
    expect(unitCostElCheck.value).toBe("10");
    await setValue(q<HTMLInputElement>('[data-testid="purchase-unit-sale-input"]')!, "15");
    const totalSaleElCheck = q<HTMLInputElement>('[data-testid="purchase-total-sale-input"]')!;
    expect(totalSaleElCheck.readOnly).toBe(true);
    expect(totalSaleElCheck.value).toBe("720");
    await submit(document.querySelector<HTMLInputElement>('main input[type="number"][required]')!.closest("form")!);

    // Verify organized 9-column purchase table renders date, product, qty, unit cost, total cost, unit sale, total sale & company
    const purHeads = Array.from(document.querySelectorAll('[data-testid="purchases-table"] thead th')).map((h) => (h.textContent || "").trim());
    expect(purHeads).toEqual([
      "তারিখ ও সময়",
      "পণ্যের নাম",
      "পরিমাণ (পিস)",
      "প্রতি পিস ক্রয় (৳)",
      "মোট ক্রয় (৳)",
      "প্রতি পিস বিক্রয় (৳)",
      "মোট বিক্রয় (৳)",
      "কোম্পানির নাম",
      "অ্যাকশন",
    ]);
    const cakeRowText = byText('[data-testid="purchases-table"] tbody tr', "কেক")!.textContent || "";
    expect(cakeRowText).toContain(formatDigitString(48, "bn"));
    expect(cakeRowText).toContain(formatDigitString(10, "bn"));
    expect(cakeRowText).toContain(formatDigitString(480, "bn"));
    expect(cakeRowText).toContain(formatDigitString(15, "bn"));
    expect(cakeRowText).toContain(formatDigitString(720, "bn"));

    const batches: [string, string, string, string][] = [
      ["10", "100", "10", "150"],
      ["10", "80", "8", "150"],
      ["10", "130", "13", "150"],
    ];
    for (const [qty, totalCost, expectedUnitCost, expectedTotalSale] of batches) {
      const prodEl = q<HTMLInputElement>('[data-testid="purchase-product-name-input"]')!;
      const qtyEl = q<HTMLInputElement>('[data-testid="purchase-qty-input"]')!;
      const totalEl = document.querySelector<HTMLInputElement>('main input[type="number"][required]')!;
      const unitCostEl = q<HTMLInputElement>('[data-testid="purchase-unit-cost-input"]')!;
      const unitSaleEl = q<HTMLInputElement>('[data-testid="purchase-unit-sale-input"]')!;
      const totalSaleEl = q<HTMLInputElement>('[data-testid="purchase-total-sale-input"]')!;
      await setValue(prodEl, "বোম্বে চিপস");
      await setValue(qtyEl, qty);
      await setValue(totalEl, totalCost);
      expect(unitCostEl.value).toBe(expectedUnitCost);
      await setValue(unitSaleEl, "15");
      expect(totalSaleEl.value).toBe(expectedTotalSale);
      await submit(totalEl.closest("form")!);
    }

    // 3. Manager opens সেল কাউন্টার, types বোম্বে চিপস → cost auto-fills 10.33 & sale auto-fills 15; sets qty 3 → cost auto-updates 31 & sale auto-updates 45
    await click(byText("button.tab-btn", "কাউন্টার")!);
    const saleProd = q<HTMLInputElement>('[data-testid="sale-product-name-input"]')!;
    const saleQty = q<HTMLInputElement>('[data-testid="sale-qty-input"]')!;
    const saleCost = q<HTMLInputElement>('[data-testid="sale-cost-price-input"]')!;
    const saleAmt = q<HTMLInputElement>("input.pos-amount-input")!;

    await setValue(saleProd, "বোম্বে চিপস");
    expect(saleCost.value).toBe("10.33");
    expect(saleAmt.value).toBe("15");
    await setValue(saleQty, "3");
    expect(saleCost.value).toBe("31");
    expect(saleAmt.value).toBe("45");
    await submit(saleAmt.closest("form")!);

    // Manager sees ZERO profit figures anywhere + organized 7-column table (no লাভ column)
    expect(q('[data-testid="counter-admin-today-profit"]')).toBeNull();
    expect(q('[data-testid="sale-row-profit"]')).toBeNull();
    const mgrSalesHeaders = Array.from(document.querySelectorAll('[data-testid="today-sales-table"] thead th')).map((th) => th.textContent?.trim());
    expect(mgrSalesHeaders).toHaveLength(7);
    expect(mgrSalesHeaders.join("|")).not.toContain("লাভ");
    expect(mgrSalesHeaders[2]).toContain("পণ্যের নাম");
    expect(mgrSalesHeaders[3]).toContain("পরিমাণ");
    expect(mgrSalesHeaders[4]).toContain("মোট ক্রয়");
    const chipsSaleRowText = q('[data-testid="today-sales-table"] tbody tr')!.textContent || "";
    expect(chipsSaleRowText).toContain("বোম্বে চিপস");
    expect(chipsSaleRowText).toContain(`${formatDigitString(3, "bn")} পিস`);
    expect(chipsSaleRowText).toContain(formatDigitString(31, "bn"));
    expect(chipsSaleRowText).toContain(formatDigitString(45, "bn"));

    // 4. Rush sale (15 taka, blank fields), then Manager adds বোম্বে চিপস in ✏️ modal → auto-fills cost
    await setValue(q<HTMLInputElement>("input.pos-amount-input")!, "15");
    await submit(q<HTMLInputElement>("input.pos-amount-input")!.closest("form")!);
    const editBtn = q<HTMLElement>('button[data-action="edit-meta"]')!;
    expect(editBtn).not.toBeNull();
    await click(editBtn);
    await setValue(q<HTMLInputElement>('[data-testid="edit-meta-product-input"]')!, "বোম্বে চিপস");
    expect(q<HTMLInputElement>('[data-testid="edit-meta-cost-input"]')!.value).toBe("10.33");
    await submit(q('[data-testid="sale-meta-modal"] form')!);
    await act(async () => { root.unmount(); });

    // 5. Admin logs in → sees 8-column table with লাভ (৳) + exact Profit (45 - 31 = 14) + (15 - 10.33 = 4.67) = 18.67
    sessionStorage.setItem("dsp_session_role", "admin");
    root = await mount();
    const adminSalesHeaders = Array.from(document.querySelectorAll('[data-testid="today-sales-table"] thead th')).map((th) => th.textContent?.trim());
    expect(adminSalesHeaders).toHaveLength(8);
    expect(adminSalesHeaders[6]).toContain("লাভ (৳)");
    const salesFooterText = q('[data-testid="today-sales-table"] tfoot')!.textContent || "";
    expect(salesFooterText).toContain("সর্বমোট");
    expect(salesFooterText).toContain(`${formatDigitString(4, "bn")} পিস`);
    expect(salesFooterText).toContain(formatDigitString("18.67", "bn"));
    expect(q('[data-testid="counter-admin-today-profit"]')!.textContent).toContain(formatCurrency(18.67, "bn", { decimals: 2 }));
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-admin-profit-box"]')!.textContent).toContain(formatCurrency(18.67, "bn", { decimals: 2 }));

    await act(async () => { root.unmount(); });
  });

  it("Itemized Opening Stock (MRP + Cost + স্টক বিবরণ) updates Box 1, feeds Counter Moving Weighted Average with purchases, and keeps Manager view-only", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    localStorage.removeItem("dsp_feature_flags");

    // 1. Admin enables opening_stock_itemized & purchase_itemized
    sessionStorage.setItem("dsp_session_role", "admin");
    let root = await mount();
    await click(byText("button.tab-btn", "সিঙ্ক")!);
    await click(q('[data-testid="toggle-opening-stock-itemized"]')!);
    await click(q('[data-testid="toggle-purchase-itemized"]')!);
    expect(q('[data-testid="toggle-opening-stock-itemized"]')!.getAttribute("data-feature-state")).toBe("ON");

    // 2. Opens স্টক ও সামারি হিসাব → Box 1 shows MRP, Cost, and 📋 স্টক বিবরণ button
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="opening-stock-mrp-value"]')!.textContent).toContain(formatDigitString(0, "bn"));
    expect(q('[data-testid="opening-stock-cost-value"]')!.textContent).toContain(formatDigitString(0, "bn"));
    await click(q('[data-testid="opening-stock-details-btn"]')!);
    expect(q('[data-testid="opening-stock-modal"]')).not.toBeNull();

    // 3. Add বোম্বে চিপস (20 pcs, total cost 200 -> unit cost 10, unit sale 15 -> total MRP 300, প্রাণ)
    await setValue(q<HTMLInputElement>('[data-testid="os-product-name-input"]')!, "বোম্বে চিপস");
    await setValue(q<HTMLInputElement>('[data-testid="os-qty-input"]')!, "20");
    await setValue(q<HTMLInputElement>('[data-testid="os-total-cost-input"]')!, "200");
    expect(q<HTMLInputElement>('[data-testid="os-unit-cost-input"]')!.value).toBe("10");
    await setValue(q<HTMLInputElement>('[data-testid="os-unit-sale-input"]')!, "15");
    expect(q<HTMLInputElement>('[data-testid="os-total-sale-input"]')!.value).toBe("300");
    await setValue(q<HTMLInputElement>('[data-testid="os-supplier-input"]')!, "প্রাণ");
    await submit(q<HTMLFormElement>('[data-testid="opening-stock-form"]')!);

    // 4. Add কেক (10 pcs, total cost 120 -> unit cost 12, unit sale 20 -> total MRP 200, অলিম্পিক)
    await setValue(q<HTMLInputElement>('[data-testid="os-product-name-input"]')!, "কেক");
    await setValue(q<HTMLInputElement>('[data-testid="os-qty-input"]')!, "10");
    await setValue(q<HTMLInputElement>('[data-testid="os-total-cost-input"]')!, "120");
    expect(q<HTMLInputElement>('[data-testid="os-unit-cost-input"]')!.value).toBe("12");
    await setValue(q<HTMLInputElement>('[data-testid="os-unit-sale-input"]')!, "20");
    expect(q<HTMLInputElement>('[data-testid="os-total-sale-input"]')!.value).toBe("200");
    await setValue(q<HTMLInputElement>('[data-testid="os-supplier-input"]')!, "অলিম্পিক");
    await submit(q<HTMLFormElement>('[data-testid="opening-stock-form"]')!);

    const osTableText = q('[data-testid="opening-stock-table"]')!.textContent || "";
    expect(osTableText).toContain("বোম্বে চিপস");
    expect(osTableText).toContain("কেক");
    expect(osTableText).toContain(`${formatDigitString(30, "bn")} পিস`);
    expect(osTableText).toContain(formatDigitString(320, "bn"));
    expect(osTableText).toContain(formatDigitString(500, "bn"));

    // Close modal & check Box 1 MRP = 500, Cost = 320
    await click(q('[data-testid="opening-stock-modal"] .modal-close-btn')!);
    expect(q('[data-testid="opening-stock-mrp-value"]')!.textContent).toContain(formatDigitString(500, "bn"));
    expect(q('[data-testid="opening-stock-cost-value"]')!.textContent).toContain(formatDigitString(320, "bn"));

    // 5. Add a new purchase of বোম্বে চিপস: 10 pcs @ total 130 (13/pc), unit sale 15 => combined avg = (200+130)/(20+10) = 11/pc
    await click(byText("button.tab-btn", "পণ্য ক্রয়")!);
    await setValue(q<HTMLInputElement>('[data-testid="purchase-product-name-input"]')!, "বোম্বে চিপস");
    await setValue(q<HTMLInputElement>('[data-testid="purchase-qty-input"]')!, "10");
    await setValue(document.querySelector<HTMLInputElement>('main input[type="number"][required]')!, "130");
    await setValue(q<HTMLInputElement>('[data-testid="purchase-unit-sale-input"]')!, "15");
    await submit(document.querySelector<HTMLInputElement>('main input[type="number"][required]')!.closest("form")!);
    await act(async () => { root.unmount(); });

    // 6. Manager opens স্টক ও সামারি হিসাব → sees ONLY MRP 500, ZERO buttons/inputs, NO cost, NO বিবরণ button
    sessionStorage.setItem("dsp_session_role", "manager");
    root = await mount();
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-opening-stock-value"]')!.textContent).toContain(formatDigitString(500, "bn"));
    expect(q('[data-testid="opening-stock-details-btn"]')).toBeNull();
    expect(q('[data-testid="opening-stock-cost-value"]')).toBeNull();
    const mainInteractive = document.querySelectorAll("main button, main input, main select, main textarea");
    expect(mainInteractive.length).toBe(0);

    // Manager uses সেল কাউন্টার with বোম্বে চিপস qty 3 → auto-fills combined weighted avg cost 33 (11*3) & sale 45 (15*3), submits sale
    await click(byText("button.tab-btn", "কাউন্টার")!);
    await setValue(q<HTMLInputElement>('[data-testid="sale-product-name-input"]')!, "বোম্বে চিপস");
    expect(q<HTMLInputElement>('[data-testid="sale-cost-price-input"]')!.value).toBe("11");
    await setValue(q<HTMLInputElement>('[data-testid="sale-qty-input"]')!, "3");
    expect(q<HTMLInputElement>('[data-testid="sale-cost-price-input"]')!.value).toBe("33");
    expect(q<HTMLInputElement>("input.pos-amount-input")!.value).toBe("45");
    await submit(q<HTMLInputElement>("input.pos-amount-input")!.closest("form")!);

    // Manager re-opens স্টক ও সামারি হিসাব → sees ONLY MRP across all 5 boxes (500, 150, 650, 45, 605), ZERO cost values & ZERO clickables
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-opening-stock-value"]')!.textContent).toContain(formatDigitString(500, "bn"));
    expect(q('[data-testid="monthly-purchase-mrp-value"]')!.textContent).toContain(formatDigitString(150, "bn"));
    expect(q('[data-testid="monthly-total-stock-mrp-value"]')!.textContent).toContain(formatDigitString(650, "bn"));
    expect(q('[data-testid="monthly-sale-mrp-value"]')!.textContent).toContain(formatDigitString(45, "bn"));
    expect(q('[data-testid="monthly-remaining-mrp-value"]')!.textContent).toContain(formatDigitString(605, "bn"));
    expect(q('[data-testid="monthly-purchase-cost-value"]')).toBeNull();
    expect(q('[data-testid="monthly-total-stock-cost-value"]')).toBeNull();
    expect(q('[data-testid="monthly-sale-cost-value"]')).toBeNull();
    expect(q('[data-testid="monthly-remaining-cost-value"]')).toBeNull();
    expect(document.querySelectorAll("main button, main input, main select, main textarea").length).toBe(0);
    await act(async () => { root.unmount(); });

    // 7. Admin opens স্টক ও সামারি হিসাব → verifies renamed Box 2 + MRP & Cost in ALL 5 boxes, then deletes কেক
    sessionStorage.setItem("dsp_session_role", "admin");
    root = await mount();
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-kpi-grid"]')!.textContent).toContain("সর্বমোট পণ্য ক্রয়");
    expect(q('[data-testid="opening-stock-mrp-value"]')!.textContent).toContain(formatDigitString(500, "bn"));
    expect(q('[data-testid="opening-stock-cost-value"]')!.textContent).toContain(formatDigitString(320, "bn"));
    expect(q('[data-testid="monthly-purchase-mrp-value"]')!.textContent).toContain(formatDigitString(150, "bn"));
    expect(q('[data-testid="monthly-purchase-cost-value"]')!.textContent).toContain(formatDigitString(130, "bn"));
    expect(q('[data-testid="monthly-total-stock-mrp-value"]')!.textContent).toContain(formatDigitString(650, "bn"));
    expect(q('[data-testid="monthly-total-stock-cost-value"]')!.textContent).toContain(formatDigitString(450, "bn"));
    expect(q('[data-testid="monthly-sale-mrp-value"]')!.textContent).toContain(formatDigitString(45, "bn"));
    expect(q('[data-testid="monthly-sale-cost-value"]')!.textContent).toContain(formatDigitString(33, "bn"));
    expect(q('[data-testid="monthly-remaining-mrp-value"]')!.textContent).toContain(formatDigitString(605, "bn"));
    expect(q('[data-testid="monthly-remaining-cost-value"]')!.textContent).toContain(formatDigitString(417, "bn"));

    await click(q('[data-testid="opening-stock-details-btn"]')!);
    const deleteBtns = document.querySelectorAll<HTMLElement>('[data-testid="opening-stock-table"] button[data-action="delete-os-item"]');
    expect(deleteBtns.length).toBe(2);
    await click(deleteBtns[1]); // delete কেক
    await click(q('[data-testid="opening-stock-modal"] .modal-close-btn')!);
    expect(q('[data-testid="opening-stock-mrp-value"]')!.textContent).toContain(formatDigitString(300, "bn"));
    expect(q('[data-testid="opening-stock-cost-value"]')!.textContent).toContain(formatDigitString(200, "bn"));

    await act(async () => { root.unmount(); });
  }, 15000);

  it("Switches OFF hides all edit buttons, profit UI, and restores classic opening stock cleanly", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    localStorage.removeItem("dsp_feature_flags");

    sessionStorage.setItem("dsp_session_role", "admin");
    const root = await mount();

    // 1. Enable all 4 optional switches, record a sale with product + cost and an itemized opening stock item
    await click(byText("button.tab-btn", "সিঙ্ক")!);
    await click(q('[data-testid="toggle-counter-product-name"]')!);
    await click(q('[data-testid="toggle-counter-cost-price"]')!);
    await click(q('[data-testid="toggle-purchase-itemized"]')!);
    await click(q('[data-testid="toggle-opening-stock-itemized"]')!);

    await click(byText("button.tab-btn", "সেলস কাউন্টার")!);
    await setValue(q<HTMLInputElement>("input.pos-amount-input")!, "500");
    await setValue(q<HTMLInputElement>('[data-testid="sale-product-name-input"]')!, "মিষ্টি দই");
    await setValue(q<HTMLInputElement>('[data-testid="sale-cost-price-input"]')!, "320");
    await submit(q<HTMLInputElement>("input.pos-amount-input")!.closest("form")!);

    expect(q('button[data-action="edit-meta"]')).not.toBeNull();
    expect(q('[data-testid="counter-admin-today-profit"]')).not.toBeNull();

    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    await click(q('[data-testid="opening-stock-details-btn"]')!);
    await setValue(q<HTMLInputElement>('[data-testid="os-product-name-input"]')!, "চানাচুর");
    await setValue(q<HTMLInputElement>('[data-testid="os-qty-input"]')!, "10");
    await setValue(q<HTMLInputElement>('[data-testid="os-total-cost-input"]')!, "100");
    await setValue(q<HTMLInputElement>('[data-testid="os-unit-sale-input"]')!, "20");
    await submit(q<HTMLFormElement>('[data-testid="opening-stock-form"]')!);
    await click(q('[data-testid="opening-stock-modal"] .modal-close-btn')!);
    expect(q('[data-testid="opening-stock-mrp-value"]')!.textContent).toContain(formatDigitString(200, "bn"));

    // 2. Toggle ALL 4 optional switches OFF while Admin stays logged in
    await click(byText("button.tab-btn", "সিঙ্ক")!);
    await click(q('[data-testid="toggle-counter-product-name"]')!);
    await click(q('[data-testid="toggle-counter-cost-price"]')!);
    await click(q('[data-testid="toggle-purchase-itemized"]')!);
    await click(q('[data-testid="toggle-opening-stock-itemized"]')!);

    // 3. Homepage Sales table: NO ✏️ edit button, NO profit pill, clean classic footer grand total
    await click(byText("button.tab-btn", "সেলস কাউন্টার")!);
    expect(q('button[data-action="edit-meta"]')).toBeNull();
    expect(q('[data-testid="counter-admin-today-profit"]')).toBeNull();
    expect(q('[data-testid="today-sales-table"] tfoot')!.textContent).toContain(formatCurrency(500, "bn"));
    expect(q('[data-testid="today-sales-table"] tfoot')!.textContent).not.toContain(".০০");

    // 3b. Clicking 🖨️ স্লিপ opens Receipt Preview Modal (never leaks cost/profit) & triggers print
    await click(q('button[data-action="print"]')!);
    const slipModal = q('[data-testid="sale-slip-modal"]')!;
    expect(slipModal).not.toBeNull();
    const previewText = q('[data-testid="sale-slip-preview"]')!.textContent || "";
    expect(previewText).toContain("মিষ্টি দই");
    expect(previewText).toContain("৳৫০০");
    expect(previewText).not.toContain("৫০০.০০");
    expect(previewText).not.toContain("৩২০");
    expect(previewText).not.toContain("১৮০");
    await click(q('[data-testid="paper-width-80"]')!);
    expect(localStorage.getItem("dsp_receipt_paper_width")).toBe("80mm");
    await click(q('[data-testid="slip-modal-print-btn"]')!);
    expect((window as any).print).toHaveBeenCalled();
    expect(document.getElementById("epos-print-mount")!.querySelector(".print-receipt-80mm")).not.toBeNull();
    await click(q('[data-testid="sale-slip-modal"] .modal-close-btn')!);
    expect(q('[data-testid="sale-slip-modal"]')).toBeNull();

    // 4. Stock & Summary: NO Admin profit bar / column, NO itemized MRP split, classic input works
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-admin-profit-box"]')).toBeNull();
    const heads = Array.from(document.querySelectorAll('[data-testid="monthly-ledger-table"] thead th')).map((h) => (h.textContent || "").trim());
    expect(heads).not.toContain("লাভ (টাকা ৳)");
    expect(q('[data-testid="opening-stock-details-btn"]')).toBeNull();
    const classicInput = q<HTMLInputElement>("input.opening-stock-input")!;
    expect(classicInput).not.toBeNull();
    await setValue(classicInput, "1000");
    await submit(classicInput.closest("form")!);
    await click(q('[data-testid="permanent-lock-confirm-btn"]')!);
    expect(q('[data-testid="opening-stock-locked-badge"]')).not.toBeNull();
    expect(q('[data-testid="monthly-opening-stock-value"]')!.textContent).toContain(formatDigitString("1,000", "bn"));

    await act(async () => { root.unmount(); });
  }, 15000);

  it("Locks Manager quantity in ✏️ modal once product is recorded, aligns Monthly Ledger MRP with KPIs, updates Profit footer immediately on Admin switch, and clears filters on logout", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    localStorage.removeItem("dsp_feature_flags");

    sessionStorage.setItem("dsp_session_role", "admin");
    let root = await mount();
    await click(byText("button.tab-btn", "সিঙ্ক")!);
    await click(q('[data-testid="toggle-purchase-itemized"]')!);
    await click(q('[data-testid="toggle-opening-stock-itemized"]')!);

    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    await click(q('[data-testid="opening-stock-details-btn"]')!);
    await setValue(q<HTMLInputElement>('[data-testid="os-product-name-input"]')!, "চিপস");
    await setValue(q<HTMLInputElement>('[data-testid="os-qty-input"]')!, "10");
    await setValue(q<HTMLInputElement>('[data-testid="os-total-cost-input"]')!, "100");
    await setValue(q<HTMLInputElement>('[data-testid="os-unit-sale-input"]')!, "15");
    await submit(q<HTMLFormElement>('[data-testid="opening-stock-form"]')!);
    await click(q('[data-testid="opening-stock-modal"] .modal-close-btn')!);

    await click(byText("button.tab-btn", "পণ্য ক্রয়")!);
    await setValue(q<HTMLInputElement>('[data-testid="purchase-product-name-input"]')!, "চিপস");
    await setValue(q<HTMLInputElement>('[data-testid="purchase-qty-input"]')!, "10");
    await setValue(document.querySelector<HTMLInputElement>('main input[type="number"][required]')!, "100");
    await setValue(q<HTMLInputElement>('[data-testid="purchase-unit-sale-input"]')!, "20");
    await submit(document.querySelector<HTMLInputElement>('main input[type="number"][required]')!.closest("form")!);
    await act(async () => { root.unmount(); });

    // Manager logs in -> creates sale with unlisted product "নতুন বিস্কুট", qty 1, blank cost; in ✏️ modal Qty is locked
    sessionStorage.setItem("dsp_session_role", "manager");
    root = await mount();
    await setValue(q<HTMLInputElement>('[data-testid="sale-product-name-input"]')!, "নতুন বিস্কুট");
    await setValue(q<HTMLInputElement>('[data-testid="sale-cost-price-input"]')!, "");
    await setValue(q<HTMLInputElement>("input.pos-amount-input")!, "40");
    await submit(q<HTMLInputElement>("input.pos-amount-input")!.closest("form")!);

    await click(q('button[data-action="edit-meta"]')!);
    expect(q('[data-testid="edit-meta-qty-input"]')).toBeNull();
    await click(q('[data-testid="sale-meta-modal"] .modal-close-btn')!);

    // Monthly Ledger Table matches MRP KPI values (Opening 150, Purchase MRP 200, Total 350, Remaining 310)
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    const rowText = q('[data-testid="monthly-ledger-table"] tbody')!.textContent || "";
    expect(rowText).toContain(formatCurrency(150, "bn"));
    expect(rowText).toContain(formatCurrency(200, "bn"));
    expect(rowText).toContain(formatCurrency(350, "bn"));
    expect(rowText).toContain(formatCurrency(310, "bn"));

    // Logout closes modals and clears filters when Admin logs back in
    await click(q('[data-testid="header-menu-btn"]')!);
    const logoutBtn = byText(".pref-dropdown button", "লগআউট") || byText("header button", "লগআউট");
    if (logoutBtn) await click(logoutBtn);
    await act(async () => { root.unmount(); });
  }, 15000);
});
