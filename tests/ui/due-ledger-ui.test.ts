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
    // Existing counter sales of 4750 already recorded on Counter BEFORE entering dues
    await dbManager.addSale(4750);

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

    // Homepage has no KPI cards anymore; entering 5 dues MUST NOT add new sales to সেলস কাউন্টার
    expect(document.querySelectorAll(".kpi-card").length).toBe(0);
    expect((await dbManager.getTodaySales()).reduce((s, r) => s + r.amount, 0)).toBe(4750);

    // Table includes আইডি নং (4-digit auto ID) and মোবাইল নাম্বার columns + all 5 rows
    const headers = Array.from(document.querySelectorAll('[data-testid="due-table"] th')).map((h) => (h.textContent || "").trim());
    expect(headers).toContain("আইডি নং");
    expect(headers).toContain("মোবাইল নাম্বার");

    let text = document.body.textContent || "";
    for (const [name] of customers) expect(text).toContain(name);
    const codes = Array.from(document.querySelectorAll('[data-testid="due-row-code"]')).map((e) => (e.textContent || "").trim());
    expect(codes).toContain("১০০১");
    expect(codes).toContain("১০০৫");
    const phones = Array.from(document.querySelectorAll('[data-testid="due-row-phone"]')).map((e) => (e.textContent || "").trim());
    expect(phones).toContain("০১৭১২৩৪৫৬৭৮");
    expect((await dbManager.getDueEntries()).length).toBe(5);

    // Rahim pays 200 of 1200 through the slip (phone number auto-pre-filled from Rahim's due record)
    const rahimRow = byText("tbody tr", "রহিম")!;
    await click(rahimRow.querySelector("button")!);
    expect(document.body.textContent).toContain("বাকি টাকা গ্রহণ");
    let amountInput = document.querySelector<HTMLInputElement>('.modal-card input[type="number"]')!;
    expect(amountInput.value).toBe("1200"); // defaults to what is still owed
    await setValue(amountInput, "200");
    await click(byText(".modal-card button", "হ্যাঁ, টাকা পেয়েছি")!);

    // receipt view with the new balance + WhatsApp / print buttons
    expect(document.body.textContent).toContain("বাকি পরিশোধ রসিদ");
    expect(document.body.textContent).toContain("এখনো বাকি");
    const wa = byText(".modal-card button", "হোয়াটসঅ্যাপে পাঠান")!;
    expect(wa).toBeTruthy();
    const tel = document.querySelector<HTMLInputElement>('.modal-card input[type="tel"]')!;
    expect(tel.value).toBe("01712345678");
    await click(wa);
    const url = String((window.open as any).mock.calls.at(-1)[0]);
    expect(url).toContain("wa.me/8801712345678");
    const msg = decodeURIComponent(url.split("text=")[1]);
    expect(msg).toContain("রহিম");
    expect(msg).toContain("200.00");
    expect(msg).toContain("1000.00"); // still due

    await click(byText(".modal-card button", "রসিদ প্রিন্ট")!);
    expect((window.print as any).mock.calls.length).toBe(1);

    // over-payment is refused (the amount box is validated before saving)
    await click(byText(".modal-card button", "আরেকটি পেমেন্ট নিন")!);
    amountInput = document.querySelector<HTMLInputElement>('.modal-card input[type="number"]')!;
    await setValue(amountInput, "5000");
    await click(byText(".modal-card button", "হ্যাঁ, টাকা পেয়েছি")!);
    const rahimAfter = (await dbManager.getDueEntries()).find((d) => d.name === "রহিম")!;
    expect(rahimAfter.payments.length).toBe(1); // still just the one payment

    // the remainder (1000) in full
    await setValue(amountInput, "1000");
    await click(byText(".modal-card button", "হ্যাঁ, টাকা পেয়েছি")!);
    expect(document.body.textContent).toContain("সম্পূর্ণ পরিশোধিত");
    // close slip → sales untouched by payments
    await click(document.querySelector(".modal-card .modal-close-btn")!);
    // Rahim paid 200 + 1000 today → ক্যাশ সামারী today's cash = 1200 (4750 counter sale - 4750 credit + 1200 collected)
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(document.querySelector('[data-testid="today-cash-value"]')!.textContent).toContain(formatCurrency(1200, "bn"));
    await click(byText("button.tab-btn", "বাকি খাতা")!);
    expect((await dbManager.getTodaySales()).reduce((s, r) => s + r.amount, 0)).toBe(4750);
    expect(document.body.textContent).toContain("✔ পরিশোধ");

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
    const delBtn = byText("tbody tr", "জব্বার")!.querySelector<HTMLElement>(".btn-table-danger")!;
    expect(delBtn).toBeTruthy();
    await click(delBtn);
    expect(document.body.textContent).toContain("বিক্রির এন্ট্রি অপরিবর্তিত থাকবে");
    const pin = document.querySelector<HTMLInputElement>(".modal-card input")!;
    await setValue(pin, "0000"); // wrong PIN → refused
    await submit(pin.closest("form")!);
    expect((await dbManager.getDueEntries()).length).toBe(5);
    const adminPin = localStorage.getItem("dsp_admin_pin") || "7788";
    await setValue(document.querySelector<HTMLInputElement>(".modal-card input")!, adminPin);
    await submit(document.querySelector(".modal-card form")!);
    expect((await dbManager.getDueEntries()).length).toBe(4);
    expect((await dbManager.getDueEntries()).some((d) => d.name === "জব্বার")).toBe(false);
    expect((await dbManager.getTodaySales()).reduce((s, r) => s + r.amount, 0)).toBe(4750); // sale untouched
    await act(async () => { root2.unmount(); });
  });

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
