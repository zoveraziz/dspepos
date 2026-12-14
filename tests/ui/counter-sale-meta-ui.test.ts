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
import { formatCurrency } from "@/lib/i18n";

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
    expect(q('[data-testid="counter-admin-today-profit"]')!.textContent).toContain(formatCurrency(150, "en"));
    expect(q('[data-testid="sale-row-profit"]')!.textContent).toContain(formatCurrency(150, "en"));

    const editBtnAdmin = q<HTMLElement>('button[data-action="edit-meta"]')!;
    expect(editBtnAdmin).not.toBeNull();
    await click(editBtnAdmin);
    expect(q('[data-testid="edit-meta-profit-preview"]')!.textContent).toContain(formatCurrency(150, "en"));
    await setValue(q<HTMLInputElement>('[data-testid="edit-meta-cost-input"]')!, "300");
    expect(q('[data-testid="edit-meta-profit-preview"]')!.textContent).toContain(formatCurrency(200, "en"));
    await submit(q('[data-testid="sale-meta-modal"] form')!);

    expect(q('[data-testid="counter-admin-today-profit"]')!.textContent).toContain(formatCurrency(200, "en"));

    // Admin opens স্টক ও সামারি হিসাব → sees Admin-only profit box (200) and লাভ (টাকা ৳) column
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-admin-profit-box"]')!.textContent).toContain(formatCurrency(200, "en"));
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

    // 2. Manager opens মাল ক্রয় এন্ট্রি and enters 3 batches of বোম্বে চিপস: 10@10, 10@8, 10@13 (avg = 10.3333...)
    sessionStorage.setItem("dsp_session_role", "manager");
    root = await mount();
    await click(byText("button.tab-btn", "মাল ক্রয়")!);

    const batches: [string, string, string][] = [
      ["10", "10", "100"],
      ["10", "8", "80"],
      ["10", "13", "130"],
    ];
    for (const [qty, unit, expectedTotal] of batches) {
      const prodEl = q<HTMLInputElement>('[data-testid="purchase-product-name-input"]')!;
      const qtyEl = q<HTMLInputElement>('[data-testid="purchase-qty-input"]')!;
      const unitEl = q<HTMLInputElement>('[data-testid="purchase-unit-cost-input"]')!;
      const totalEl = document.querySelector<HTMLInputElement>('main input[type="number"][required]')!;
      await setValue(prodEl, "বোম্বে চিপস");
      await setValue(qtyEl, qty);
      await setValue(unitEl, unit);
      expect(totalEl.value).toBe(expectedTotal);
      await submit(totalEl.closest("form")!);
    }

    // 3. Manager opens সেল কাউন্টার, types বোম্বে চিপস → cost auto-fills 10.33; sets qty 3 → cost auto-updates to 31
    await click(byText("button.tab-btn", "কাউন্টার")!);
    const saleProd = q<HTMLInputElement>('[data-testid="sale-product-name-input"]')!;
    const saleQty = q<HTMLInputElement>('[data-testid="sale-qty-input"]')!;
    const saleCost = q<HTMLInputElement>('[data-testid="sale-cost-price-input"]')!;
    const saleAmt = q<HTMLInputElement>("input.pos-amount-input")!;

    await setValue(saleProd, "বোম্বে চিপস");
    expect(saleCost.value).toBe("10.33");
    await setValue(saleQty, "3");
    expect(saleCost.value).toBe("31");
    await setValue(saleAmt, "45");
    await submit(saleAmt.closest("form")!);

    // Manager sees ZERO profit figures anywhere
    expect(q('[data-testid="counter-admin-today-profit"]')).toBeNull();
    expect(q('[data-testid="sale-row-profit"]')).toBeNull();
    expect(document.body.textContent).toContain("বোম্বে চিপস");
    expect(document.body.textContent).toContain("×3");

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

    // 5. Admin logs in → sees exact Profit (45 - 31 = 14) + (15 - 10.33 = 4.67) = 18.67
    sessionStorage.setItem("dsp_session_role", "admin");
    root = await mount();
    expect(q('[data-testid="counter-admin-today-profit"]')!.textContent).toContain(formatCurrency(18.67, "en", { decimals: 2 }));
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-admin-profit-box"]')!.textContent).toContain(formatCurrency(18.67, "en", { decimals: 2 }));

    await act(async () => { root.unmount(); });
  });
});
