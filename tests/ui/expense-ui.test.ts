// Drives the REAL ShowroomApp (happy-dom): দৈনিক খরচ tab + the two new homepage cards.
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
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function click(el: Element) { await act(async () => { (el as HTMLElement).click(); }); await wait(); }
async function submit(form: Element) {
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await wait(120);
}
const money = (n: number) => formatCurrency(n, "en");
async function mount() {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(ShowroomApp)); });
  await wait(400);
  return root;
}
const cash = () => q('[data-testid="kpi-today-cash"]')!.textContent || "";
const expenseCard = () => q('[data-testid="kpi-today-expense"]')!.textContent || "";

describe("Daily Expense UI (real component)", () => {
  beforeAll(async () => {
    await dbManager.init();
    (window as any).matchMedia ||= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
    (globalThis as any).fetch = vi.fn(async () => new Response("{}", { status: 500 }));
    sessionStorage.setItem("dsp_session_role", "manager");
  });

  it("flag OFF: no tab, still exactly the 4 original cards", async () => {
    await dbManager.clearAllData();
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: false }));
    const root = await mount();
    expect(byText("button.tab-btn", "দৈনিক খরচ")).toBeUndefined();
    expect(q('[data-testid="kpi-today-cash"]')).toBeNull();
    expect(document.querySelectorAll(".kpi-card").length).toBe(4);
    await act(async () => { root.unmount(); });
  });

  it("flag ON (no baki): add expenses → tab total + 2 cards; cash = sales − expense; purchase & stock untouched", async () => {
    await dbManager.clearAllData();
    await dbManager.addSale(1000);
    await dbManager.addSale(500);
    await dbManager.addPurchase(400, "mal");
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    const root = await mount();
    expect(document.querySelectorAll(".kpi-card").length).toBe(6);
    expect(cash()).toContain(money(1500));
    expect(expenseCard()).toContain(money(0));

    await click(byText("button.tab-btn", "দৈনিক খরচ")!);
    expect(q('[data-testid="expense-today-total"]')!.textContent).toContain("আজকের মোট খরচ");
    for (const [desc, amt] of [["দোকান ভাড়া", "300"], ["চা-নাস্তা", "50.5"]] as const) {
      const inputs = document.querySelectorAll<HTMLInputElement>(".form-input");
      await setValue(inputs[0], desc);
      await setValue(inputs[1], amt);
      await submit(inputs[0].closest("form")!);
    }
    expect(q('[data-testid="expense-today-total"]')!.textContent).toContain(money(350.5));
    expect(expenseCard()).toContain(money(350.5));
    expect(cash()).toContain(money(1149.5)); // 1500 − 350.5
    expect(document.body.textContent).toContain("দোকান ভাড়া");

    // empty description / bad amount are refused
    let inputs = document.querySelectorAll<HTMLInputElement>(".form-input");
    await setValue(inputs[0], "   ");
    await setValue(inputs[1], "100");
    await submit(inputs[0].closest("form")!);
    expect((await dbManager.getExpenseEntries()).length).toBe(2);
    await setValue(inputs[0], "x");
    await setValue(inputs[1], "-5");
    await submit(inputs[0].closest("form")!);
    expect((await dbManager.getExpenseEntries()).length).toBe(2);

    // sales / purchase KPI cards unchanged by expenses
    expect(q(".kpi-card-emerald")!.textContent).toContain(money(1500));
    expect(q(".kpi-card-blue")!.textContent).toContain(money(400));
    expect((await dbManager.getTodayPurchases()).reduce((s, p) => s + p.amount, 0)).toBe(400);
    // manager sees no delete button
    expect(document.querySelector("tbody .btn-table-danger")).toBeNull();
    await act(async () => { root.unmount(); });
  });

  it("flag ON + baki ON: cash = cash sales + collected − expense (baki is NOT cash)", async () => {
    await dbManager.clearAllData();
    await dbManager.clearDueEntries();
    await dbManager.addSale(8000); // cash sale
    const credit = await dbManager.addSale(2000, "ম্যানেজার", "করিম"); // baki sale → counted in sales, not cash
    await dbManager.addExpense("ভাড়া", 300);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true, addon_due_ledger: true }));
    const root = await mount();
    expect(document.querySelectorAll(".kpi-card").length).toBe(7);
    expect(q(".kpi-card-emerald")!.textContent).toContain(money(10000)); // sales include baki
    expect(cash()).toContain(money(7700)); // 8000 + 0 − 300
    await act(async () => { root.unmount(); });

    // Karim pays 500 today → cash +500
    await dbManager.addDuePayment(`DUE-${credit.id}`, 500);
    const root2 = await mount();
    expect(cash()).toContain(money(8200));
    await act(async () => { root2.unmount(); });
  });

  it("admin can delete an expense (needs the admin PIN); cash goes back up", async () => {
    await dbManager.clearAllData();
    await dbManager.clearDueEntries();
    await dbManager.addSale(1000);
    await dbManager.addExpense("ভুল এন্ট্রি", 400);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "admin");
    const root = await mount();
    expect(cash()).toContain(money(600));
    await click(byText("button.tab-btn", "দৈনিক খরচ")!);
    await click(byText("tbody tr", "ভুল এন্ট্রি")!.querySelector<HTMLElement>(".btn-table-danger")!);
    const pin = q<HTMLInputElement>(".modal-card input")!;
    await setValue(pin, "0000");
    await submit(pin.closest("form")!);
    expect((await dbManager.getExpenseEntries()).length).toBe(1); // wrong PIN refused
    await setValue(q<HTMLInputElement>(".modal-card input")!, localStorage.getItem("dsp_admin_pin") || "7788");
    await submit(q(".modal-card form")!);
    expect((await dbManager.getExpenseEntries()).length).toBe(0);
    expect(cash()).toContain(money(1000));
    await act(async () => { root.unmount(); });
    sessionStorage.setItem("dsp_session_role", "manager");
  });

  it("guest cannot add expenses (locked form)", async () => {
    await dbManager.clearAllData();
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "guest");
    const root = await mount();
    await click(byText("button.tab-btn", "দৈনিক খরচ")!);
    expect(document.body.textContent).toContain("খরচের ঘর লক করা");
    expect(document.querySelector<HTMLInputElement>(".form-input")!.disabled).toBe(true);
    await act(async () => { root.unmount(); });
    sessionStorage.setItem("dsp_session_role", "manager");
  });
});
