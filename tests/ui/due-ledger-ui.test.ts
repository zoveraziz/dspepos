// Drives the REAL ShowroomApp component (happy-dom) like a manager would:
// open বাকি খাতা, enter 5 customers, take part/full payments, open the WhatsApp slip.
import { describe, it, expect, vi, beforeAll } from "vitest";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import ShowroomApp from "@/app/ShowroomApp";
import { dbManager } from "@/lib/db/db-client";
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

describe("Due Ledger UI (real component)", () => {
  beforeAll(async () => {
    await dbManager.init();
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_due_ledger: true }));
    sessionStorage.setItem("dsp_session_role", "manager");
    (window as any).open = vi.fn();
    (window as any).print = vi.fn();
    (window as any).matchMedia ||= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
    // no sheet configured: keep the network out of it
    (globalThis as any).fetch = vi.fn(async () => new Response("{}", { status: 500 }));
  });

  it("5 customers: add dues, partial + full payments, slip + WhatsApp", async () => {
    // Existing counter sales of 5250 already recorded on Counter BEFORE entering dues
    await dbManager.addSale(5250);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => { root.render(React.createElement(ShowroomApp)); });
    await wait(400);

    // the tab exists only because the flag is ON
    const dueTab = byText("button.tab-btn", "বাকি খাতা");
    expect(dueTab).toBeTruthy();
    await click(dueTab!);

    const customers: [string, string, string][] = [
      ["করিম সাহেব", "01711000001", "500"],
      ["রহিম", "01712345678", "1200"],
      ["সালমা বেগম", "01811000003", "300"],
      ["জব্বার", "01911000004", "750"],
      ["নাসরিন", "01611000005", "2000"],
    ];
    for (const [name, phone, amt] of customers) {
      const nameInput = q<HTMLInputElement>('[data-testid="due-name-input"]')!;
      const phoneInput = q<HTMLInputElement>('[data-testid="due-phone-input"]')!;
      const amountInput = q<HTMLInputElement>('[data-testid="due-amount-input"]')!;
      await setValue(nameInput, name);
      await setValue(phoneInput, phone);
      await setValue(amountInput, amt);
      await submit(nameInput.closest("form")!);
    }

    // Add a repeat due for রহিম (+500) by typing his name and picking the auto-suggestion
    await setValue(q<HTMLInputElement>('[data-testid="due-name-input"]')!, "রহিম");
    const suggestion = q<HTMLElement>('[data-testid="due-customer-suggestion"]')!;
    expect(suggestion).toBeTruthy();
    expect(suggestion.textContent).toContain("১০০২");
    await act(async () => {
      suggestion.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    await wait(40);
    expect(q('[data-testid="due-selected-customer-badge"]')!.textContent).toContain("#১০০২");
    await setValue(q<HTMLInputElement>('[data-testid="due-amount-input"]')!, "500");
    await submit(q<HTMLInputElement>('[data-testid="due-name-input"]')!.closest("form")!);

    // Homepage has no KPI cards; entering 6 dues MUST NOT add new sales to সেলস কাউন্টার (stays 5250)
    expect(document.querySelectorAll(".kpi-card").length).toBe(0);
    expect((await dbManager.getTodaySales()).reduce((s, r) => s + r.amount, 0)).toBe(5250);
    expect((await dbManager.getDueEntries()).length).toBe(6);

    // Default View: Customer Summary Table shows 5 distinct customers with strict sequential IDs (১০০১..১০০৫)
    const custCodes = Array.from(document.querySelectorAll('[data-testid="due-customer-code"]')).map((e) => (e.textContent || "").trim());
    expect(custCodes).toEqual(["১০০১", "১০০২", "১০০৩", "১০০৪", "১০০৫"]);
    const rahimSummaryRow = byText('[data-testid="due-customer-table"] tbody tr', "রহিম")!;
    expect(rahimSummaryRow.textContent).toContain("২ বার");
    expect(rahimSummaryRow.textContent).toContain("০১৭১২৩৪৫৬৭৮");

    // Search box filters customer table cleanly
    await setValue(q<HTMLInputElement>('[data-testid="due-search-input"]')!, "রহিম");
    expect(document.querySelectorAll('[data-testid="due-customer-table"] tbody tr').length).toBe(1);
    await setValue(q<HTMLInputElement>('[data-testid="due-search-input"]')!, "");
    expect(document.querySelectorAll('[data-testid="due-customer-table"] tbody tr').length).toBe(5);

    // Action cell carries single-row classes for mobile view
    expect(q('[data-testid="due-customer-table"] .due-customer-actions')).toBeTruthy();

    // Click Rahim's name -> Customer Statement Modal opens showing combined total (1700) & timeline
    await click(byText('[data-testid="due-customer-name-btn"]', "রহিম")!);
    const custModal = q('[data-testid="due-customer-modal"]')!;
    expect(custModal).toBeTruthy();
    expect(custModal.textContent).toContain("#১০০২");
    expect(custModal.textContent).toContain("রহিম");

    // SMS & Copy buttons are removed from Customer Statement Modal
    expect(q('[data-testid="customer-statement-sms-btn"]')).toBeNull();
    expect(q('[data-testid="customer-statement-copy-btn"]')).toBeNull();

    // Edit, clear, and save customer mobile number inside বিস্তারিত modal
    expect(q<HTMLInputElement>('[data-testid="customer-statement-phone"]')!.value).toBe("01712345678");
    await setValue(q<HTMLInputElement>('[data-testid="customer-statement-phone"]')!, "01899887766");
    await submit(q('[data-testid="customer-phone-form"]')!);
    expect(q('[data-testid="due-customer-table"]')!.textContent).toContain("০১৮৯৯৮৮৭৭৬৬");

    await setValue(q<HTMLInputElement>('[data-testid="customer-statement-phone"]')!, "");
    await submit(q('[data-testid="customer-phone-form"]')!);
    expect(q('[data-testid="due-customer-table"]')!.textContent).not.toContain("০১৮৯৯৮৮৭৭৬৬");

    await setValue(q<HTMLInputElement>('[data-testid="customer-statement-phone"]')!, "01712345678");
    await submit(q('[data-testid="customer-phone-form"]')!);
    expect(q('[data-testid="due-customer-table"]')!.textContent).toContain("০১৭১২৩৪৫৬৭৮");

    // Take lump-sum FIFO payment (200) inside Customer Statement Modal
    await setValue(q<HTMLInputElement>('[data-testid="customer-due-pay-input"]')!, "200");
    await submit(q('[data-testid="customer-due-pay-form"]')!);
    expect(q('[data-testid="customer-ledger-timeline"]')!.textContent).toContain("জমা");

    // Send full statement on WhatsApp (auto-prefilled 01712345678) & Print statement
    expect(q<HTMLInputElement>('[data-testid="customer-statement-phone"]')!.value).toBe("01712345678");
    await click(q('[data-testid="customer-statement-wa-btn"]')!);
    const custWaUrl = String((window.open as any).mock.calls.at(-1)[0]);
    expect(custWaUrl).toContain("wa.me/8801712345678");
    const custWaMsg = decodeURIComponent(custWaUrl.split("text=")[1]);
    expect(custWaMsg).toContain("রহিম");
    expect(custWaMsg).toContain("#1002");
    expect(custWaMsg).toContain("৳1500");

    await click(q('[data-testid="customer-statement-print-btn"]')!);
    expect((window.print as any).mock.calls.length).toBe(1);
    await click(q('[data-testid="due-customer-modal"] .modal-close-btn')!);

    // Switch to Date-wise Entries view -> check আইডি নং, মোবাইল নাম্বার, individual slip & payment
    await click(q('[data-testid="due-view-entries"]')!);
    const headers = Array.from(document.querySelectorAll('[data-testid="due-table"] th')).map((h) => (h.textContent || "").trim());
    expect(headers).toContain("আইডি নং");
    expect(headers).toContain("মোবাইল নাম্বার");
    const entryCodes = Array.from(document.querySelectorAll('[data-testid="due-row-code"]')).map((e) => (e.textContent || "").trim());
    expect(entryCodes).toContain("১০০১");
    expect(entryCodes).toContain("১০০৫");

    // Take remaining 1000 on Rahim's first 1200 entry via individual slip modal + WhatsApp + Print
    const rahimRow = Array.from(document.querySelectorAll('[data-testid="due-table"] tbody tr')).find(
      (r) => (r.textContent || "").includes("রহিম") && (r.textContent || "").includes("১,২০০")
    )!;
    const payBtn = Array.from(rahimRow.querySelectorAll("button")).find((b) => (b.textContent || "").includes("বাকি পাইলাম"))!;
    await click(payBtn);
    expect(document.body.textContent).toContain("বাকি টাকা গ্রহণ");
    let amountInput = document.querySelector<HTMLInputElement>('.modal-card input[type="number"]')!;
    expect(amountInput.value).toBe("1000"); // 200 already paid via FIFO
    await setValue(amountInput, "1000");
    await click(byText(".modal-card button", "হ্যাঁ, টাকা পেয়েছি")!);

    expect(document.body.textContent).toContain("বাকি পরিশোধ রসিদ");
    const wa = byText(".modal-card button", "হোয়াটসঅ্যাপে পাঠান")!;
    const tel = document.querySelector<HTMLInputElement>('.modal-card input[type="tel"]')!;
    expect(tel.value).toBe("01712345678");
    await click(wa);
    const url = String((window.open as any).mock.calls.at(-1)[0]);
    expect(url).toContain("wa.me/8801712345678");
    const msg = decodeURIComponent(url.split("text=")[1]);
    expect(msg).toContain("রহিম");
    expect(msg).toContain("1000.00");

    await click(byText(".modal-card button", "রসিদ প্রিন্ট")!);
    expect((window.print as any).mock.calls.length).toBe(2);

    // close slip -> Cash Summary: আজকের বাকি বিক্রি 5250, আজকের ক্যাশ 5250, আজকের হ্যান্ড ক্যাশ = 5250 - 5250 + 1200 = 1200
    // Stock & Summary: permanent বাকি খাতা box = 5250 - 1200 = 4050
    await click(document.querySelector(".modal-card .modal-close-btn")!);
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="today-due-sales-value"]')!.textContent).toContain(formatCurrency(5250, "bn"));
    expect(q('[data-testid="today-due-collected-value"]')!.textContent).toContain(formatCurrency(1200, "bn"));
    expect(document.querySelector('[data-testid="today-cash-value"]')!.textContent).toContain(formatCurrency(5250, "bn"));
    expect(document.querySelector('[data-testid="today-hand-cash-value"]')!.textContent).toContain(formatCurrency(1200, "bn"));
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-due-ledger-value"]')!.textContent).toContain(formatCurrency(4050, "bn"));
    await click(byText("button.tab-btn", "বাকি খাতা")!);
    expect((await dbManager.getTodaySales()).reduce((s, r) => s + r.amount, 0)).toBe(5250);

    // manager sees NO delete button; admin does, and needs the admin PIN
    expect(document.querySelector("tbody .btn-table-danger")).toBeNull();
    sessionStorage.setItem("dsp_session_role", "admin");
    await act(async () => { root.unmount(); });
    document.body.innerHTML = "";
    const host2 = document.createElement("div");
    document.body.appendChild(host2);
    const root2 = createRoot(host2);
    await act(async () => { root2.render(React.createElement(ShowroomApp)); });
    await wait(400);
    await click(byText("button.tab-btn", "বাকি খাতা")!);
    await click(q('[data-testid="due-view-entries"]')!);
    const delBtn = byText("tbody tr", "জব্বার")!.querySelector<HTMLElement>(".btn-table-danger")!;
    expect(delBtn).toBeTruthy();
    await click(delBtn);
    expect(document.body.textContent).toContain("বিক্রির এন্ট্রি অপরিবর্তিত থাকবে");
    const pin = document.querySelector<HTMLInputElement>(".modal-card input")!;
    await setValue(pin, "0000"); // wrong PIN → refused
    await submit(pin.closest("form")!);
    expect((await dbManager.getDueEntries()).length).toBe(6);
    const adminPin = localStorage.getItem("dsp_admin_pin") || "7788";
    await setValue(document.querySelector<HTMLInputElement>(".modal-card input")!, adminPin);
    await submit(document.querySelector(".modal-card form")!);
    expect((await dbManager.getDueEntries()).length).toBe(5);
    expect((await dbManager.getDueEntries()).some((d) => d.name === "জব্বার")).toBe(false);
    expect((await dbManager.getTodaySales()).reduce((s, r) => s + r.amount, 0)).toBe(5250); // sale untouched
    await act(async () => { root2.unmount(); });
  }, 15000);

  it("the tab is hidden when the flag is OFF", async () => {
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_due_ledger: false }));
    document.body.innerHTML = "";
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => { root.render(React.createElement(ShowroomApp)); });
    await wait(400);
    expect(byText("button.tab-btn", "বাকি খাতা")).toBeUndefined();
    expect(document.querySelectorAll(".kpi-card").length).toBe(0);
    await act(async () => { root.unmount(); });
  });
});
