// Drives the REAL ShowroomApp (happy-dom): দৈনিক খরচ tab + the two new homepage cards.
import { describe, it, expect, vi, beforeAll } from "vitest";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import ShowroomApp from "@/app/ShowroomApp";
import { dbManager } from "@/lib/db/db-client";
import { syncEngine } from "@/lib/sync/sync-engine";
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
async function confirmLock() {
  const btn = q('[data-testid="permanent-lock-confirm-btn"]');
  expect(btn).not.toBeNull();
  await click(btn!);
}
const money = (n: number, decimals?: number) => formatCurrency(n, "bn", decimals === undefined ? {} : { decimals });
async function mount() {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(ShowroomApp)); });
  await wait(400);
  return root;
}
const todayCashValue = () => q('[data-testid="today-cash-value"]')!.textContent || "";
const handCashText = () => q('[data-testid="opening-cash-view"]')!.textContent || ""; // ক্যাশ সামারী: ওপেনিং নগদ ক্যাশ
const todayHandText = () => q('[data-testid="today-hand-cash-value"]')!.textContent || ""; // ক্যাশ সামারী: আজকের হ্যান্ড ক্যাশ
const cash = () => q('[data-testid="today-cash-value"]')!.textContent || "";
const expenseCard = () => q('[data-testid="kpi-today-expense"]')!.textContent || "";

describe("Daily Expense UI (real component)", () => {
  beforeAll(async () => {
    await dbManager.init();
    (window as any).matchMedia ||= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
    (globalThis as any).fetch = vi.fn(async () => new Response("{}", { status: 500 }));
    sessionStorage.setItem("dsp_session_role", "manager");
  });

  it("always ON for every shop: even if settings say OFF (or nothing is saved) the tab + cards show", async () => {
    await dbManager.clearEverything();
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: false }));
    let root = await mount();
    expect(byText("button.tab-btn", "দৈনিক খরচ")).toBeDefined();
    expect(document.querySelector(".kpi-section")).toBeNull();
    expect(document.querySelectorAll(".kpi-card").length).toBe(0);
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="today-cash-box"]')).not.toBeNull();
    await act(async () => { root.unmount(); });
    localStorage.removeItem("dsp_feature_flags");
    root = await mount();
    expect(byText("button.tab-btn", "দৈনিক খরচ")).toBeDefined();
    expect(document.querySelectorAll(".kpi-card").length).toBe(0);
    await act(async () => { root.unmount(); });
  });

  it("flag ON (no baki): add expenses → tab total + 2 cards; cash = sales − expense; purchase & stock untouched", async () => {
    await dbManager.clearEverything();
    await dbManager.addSale(1000);
    await dbManager.addSale(500);
    await dbManager.addPurchase(400, "mal");
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    const root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(cash()).toContain(money(1500));
    expect(expenseCard()).toContain(money(0));

    await click(byText("button.tab-btn", "দৈনিক খরচ")!);
    expect(q('[data-testid="expense-today-total"]')!.textContent).toContain("আজকের মোট খরচ");
    for (const [desc, amt] of [["দোকান ভাড়া", "300"], ["চা-নাস্তা", "50.5"]] as const) {
      const inputs = document.querySelectorAll<HTMLInputElement>('[data-testid="expense-form"] input');
      await setValue(inputs[0], desc);
      await setValue(inputs[1], amt);
      await submit(inputs[0].closest("form")!);
    }
    expect(q('[data-testid="expense-today-total"]')!.textContent).toContain(money(350.5));
    expect(document.body.textContent).toContain("দোকান ভাড়া");

    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(expenseCard()).toContain(money(350.5));
    expect(cash()).toContain(money(1149.5)); // 1500 − 350.5
    // sales / purchase KPI cards unchanged by expenses
    expect(q('[data-testid="kpi-today-sales"]')!.textContent).toContain(money(1500));
    expect(q('[data-testid="kpi-today-purchase"]')!.textContent).toContain(money(400));

    await click(byText("button.tab-btn", "দৈনিক খরচ")!);
    // empty description / bad amount are refused
    let inputs = document.querySelectorAll<HTMLInputElement>('[data-testid="expense-form"] input');
    await setValue(inputs[0], "   ");
    await setValue(inputs[1], "100");
    await submit(inputs[0].closest("form")!);
    expect((await dbManager.getExpenseEntries()).length).toBe(2);
    await setValue(inputs[0], "x");
    await setValue(inputs[1], "-5");
    await submit(inputs[0].closest("form")!);
    expect((await dbManager.getExpenseEntries()).length).toBe(2);

    expect((await dbManager.getTodayPurchases()).reduce((s, p) => s + p.amount, 0)).toBe(400);
    // manager sees no delete button
    expect(document.querySelector("tbody .btn-table-danger")).toBeNull();
    // the expense list has no time / action columns for the manager: just description + amount
    const expHeads = Array.from(document.querySelectorAll("table.data-table")).find((t) => (t.textContent || "").includes("খরচের বিবরণ"))!.querySelectorAll("th");
    expect(Array.from(expHeads).map((h) => h.textContent)).toEqual(["খরচের বিবরণ", "টাকা (৳)"]);
    await act(async () => { root.unmount(); });
  });

  it("flag ON + baki ON: আজকের ক্যাশ = sales − expense; আজকের হ্যান্ড ক্যাশ deducts আজকের বাকি বিক্রি + adds collection; permanent বাকি খাতা box on Stock Summary drops on payment", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addSale(8000); // cash sale
    const credit = await dbManager.addSale(2000, "ম্যানেজার", "করিম"); // baki sale → counted in sales & আজকের বাকি বিক্রি
    await dbManager.addExpense("ভাড়া", 300);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true, addon_due_ledger: true }));
    const root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="kpi-today-sales"]')!.textContent).toContain(money(10000)); // sales include baki
    expect(q('[data-testid="today-due-sales-value"]')!.textContent).toContain(money(2000)); // আজকের বাকি বিক্রি
    expect(q('[data-testid="today-due-collected-item"]')!.textContent).toContain("বাকি উত্তোলন");
    expect(q('[data-testid="today-due-collected-value"]')!.textContent).toContain(money(0));
    expect(cash()).toContain(money(9700)); // আজকের ক্যাশ = 10000 − 300
    expect(todayHandText()).toContain(money(7700)); // আজকের হ্যান্ড ক্যাশ = 9700 − 2000
    await act(async () => { root.unmount(); });

    // Karim pays 500 today → বাকি উত্তোলন = 500, আজকের হ্যান্ড ক্যাশ +500 (8200), আজকের ক্যাশ stays 9700, Stock Summary বাকি খাতা drops 2000 -> 1500
    await dbManager.addDuePayment(`DUE-${credit.id}`, 500);
    const root2 = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="today-due-collected-value"]')!.textContent).toContain(money(500));
    expect(cash()).toContain(money(9700));
    expect(todayHandText()).toContain(money(8200));
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-due-ledger-value"]')!.textContent).toContain(money(1500));
    await act(async () => { root2.unmount(); });
  });

  it("admin can delete an expense (needs the admin PIN); cash goes back up", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addSale(1000);
    await dbManager.addExpense("ভুল এন্ট্রি", 400);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "admin");
    const root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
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
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(cash()).toContain(money(1000));
    await act(async () => { root.unmount(); });
    sessionStorage.setItem("dsp_session_role", "manager");
  });

  it("শুরুর ক্যাশ: permanently locked (no delete even for admin); cash & hand cash carry forward cumulatively from OPN date", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addSale(1000); // today
    // earlier days: opening cash + an expense two days ago, a cash-out yesterday
    const ago = (n: number) => { const d = new Date(Date.now() - n * 86400000); return d.toISOString().slice(0, 10); };
    const put = (id: string, desc: string, amt: number, date: string) =>
      (dbManager as any).executeTransaction([{
        sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: [id, desc, amt, date, "10:00:00", "ম্যানেজার", date + "T10:00:00.000Z", date + "T10:00:00.000Z"],
      }]);
    await put("OPN-test", "শুরুর ক্যাশ", 500, ago(2));
    await put("EXP-test", "ভাড়া", 100, ago(2));
    await put("OUT-test", "মালিক", 200, ago(1));
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));

    sessionStorage.setItem("dsp_session_role", "manager");
    let root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(handCashText()).toContain(money(500)); // ওপেনিং নগদ ক্যাশ = 500
    expect(todayCashValue()).toContain(money(1400)); // 500 opening - 100 exp (ago 2) + 1000 sale (today)
    expect(todayHandText()).toContain(money(1200)); // 1400 - 200 out (ago 1)
    expect(q('[data-testid="opening-delete"]')).toBeNull();
    expect(q('[data-testid="opening-cash-locked-badge"]')).not.toBeNull();
    await act(async () => { root.unmount(); });

    // Even Admin sees NO delete button — only Full Reset clears Opening Cash
    sessionStorage.setItem("dsp_session_role", "admin");
    root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="opening-delete"]')).toBeNull();
    expect(q('[data-testid="opening-form"]')).toBeNull();
    expect(q('[data-testid="opening-cash-locked-badge"]')).not.toBeNull();
    await act(async () => { root.unmount(); });

    // Full reset unlocks Opening Cash cleanly
    await dbManager.clearAllData();
    root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="opening-form"]')).not.toBeNull();
    expect(todayCashValue()).toContain(money(0));
    await act(async () => { root.unmount(); });
    sessionStorage.setItem("dsp_session_role", "manager");
  });

  it("monthly tab: ওপেনিং স্টক card; remaining stock = opening + purchases − sales, never reset", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    localStorage.setItem("dsp_opening_stock", "5000");
    await dbManager.addPurchase(400, "mal");
    await dbManager.addSale(100);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    const root = await mount();
    expect(document.querySelector(".kpi-section")).toBeNull();
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    const grid = q('[data-testid="monthly-kpi-grid"]')!;
    expect(grid.textContent).toContain("ওপেনিং স্টক");
    expect(q('[data-testid="monthly-opening-stock-value"]')!.textContent).toContain(money(5000));
    expect(grid.textContent).toContain(money(5300)); // 5000 + 400 − 100
    await act(async () => { root.unmount(); });
    localStorage.removeItem("dsp_opening_stock");
  });

  it("guest cannot add expenses (locked form) when a Google Sheet is connected", async () => {
    await dbManager.clearEverything();
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "guest");
    syncEngine.setEndpointUrl("a".repeat(44));
    let root: ReturnType<typeof createRoot> | null = null;
    try {
      root = await mount();
      expect(q('[data-testid="demo-mode-banner"]')).toBeNull();
      await click(byText("button.tab-btn", "দৈনিক খরচ")!);
      expect(document.body.textContent).toContain("খরচের ঘর লক করা");
      expect(document.querySelector<HTMLInputElement>('[data-testid="expense-form"] input')!.disabled).toBe(true);
    } finally {
      if (root) await act(async () => { root!.unmount(); });
      syncEngine.setEndpointUrl("");
      sessionStorage.setItem("dsp_session_role", "manager");
    }
  });

  it("drawer: opening cash, cash taken out today (not an expense), earlier-day outflow stays in the list, return counted on its day", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    // 100000 sales, 20000 expense → cash 80000 (as the owner described)
    await dbManager.addSale(100000);
    await dbManager.addExpense("খরচ", 20000);
    // an older outflow from "yesterday" (must stay in the list but not change today's drawer)
    const old = await dbManager.addLoanOut("মালিক", "গতকাল নগদ নিলেন", 5000);
    {
      const rows = await (dbManager as any).query("SELECT * FROM expense_entries");
      expect(rows.length).toBe(2);
    }
    await (dbManager as any).executeTransaction([
      { sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: [old!.id, old!.description, old!.amount, "2020-01-01", "10:00:00", "ম্যানেজার", old!.created_at, old!.updated_at] },
    ]);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "admin");
    let root = await mount();
    const drawer = () => q('[data-testid="today-hand-cash-value"]')!.textContent || ""; // আজকের হ্যান্ড ক্যাশ (on the ক্যাশ সামারী page)

    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(cash()).toContain(money(80000)); // আজকের ক্যাশ = 100000 − 20000
    // old bottom section is gone; new 2 boxes sit inside ক্যাশ সামারী
    expect(q('[data-testid="cash-box-tab"]')).toBeNull();
    expect(q('[data-testid="opening-receivable-boxes"]')).not.toBeNull();
    expect(q('[data-testid="opening-cash-input"]')!.textContent).toContain("ওপেনিং নগদ ক্যাশ");
    expect(q('[data-testid="receivable-cash-box"]')!.textContent).toContain("পাওনা ক্যাশ");
    // opening cash 2000 (Admin sets once with confirmation popup; permanently locked after save)
    await setValue(q<HTMLInputElement>('[data-testid="opening-form"] input')!, "2000");
    await submit(q('[data-testid="opening-form"]')!);
    // Cancel leaves it unsaved
    await click(q('[data-testid="permanent-lock-cancel-btn"]')!);
    expect(q('[data-testid="opening-form"]')).not.toBeNull();
    // Confirm locks permanently
    await submit(q('[data-testid="opening-form"]')!);
    await confirmLock();
    expect(q('[data-testid="opening-cash-view"]')!.textContent).toContain(money(2000));
    expect(q('[data-testid="opening-cash-locked-badge"]')).not.toBeNull();
    expect(q('[data-testid="opening-delete"]')).toBeNull();
    expect(cash()).toContain(money(82000)); // opening 2000 + 100000 − 20000
    await act(async () => { root.unmount(); });

    sessionStorage.setItem("dsp_session_role", "manager");
    root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    // set once: the form is gone, a manager cannot change it and only an admin gets the delete button
    expect(q('[data-testid="opening-form"]')).toBeNull();
    expect(q('[data-testid="opening-delete"]')).toBeNull();
    expect((await dbManager.getExpenseEntries()).filter((x) => x.id.startsWith("OPN-")).length).toBe(1);

    // owner takes 10000 by bKash → drawer −10000, expense total and "today's cash" unchanged
    const form = q('[data-testid="cash-move-form"]')!;
    const inputs = form.querySelectorAll<HTMLInputElement>("input");
    expect(inputs.length).toBe(2); // নাম + টাকা (no description box)
    await setValue(inputs[0], "মালিক");
    await setValue(inputs[1], "10000");
    await submit(form);
    expect(expenseCard()).toContain(money(20000)); // unchanged (the cash taken out is not an expense)
    expect(drawer()).toContain(money(72000)); // 82000 − 10000 (cash taken out is NOT an expense, but hand cash goes down)
    // the two boxes on this page: 1. আজকের ক্যাশ = ওপেনিং + বিক্রি − খরচ, 2. আজকের হ্যান্ড ক্যাশ = ১ − আজ বের হয়েছে
    const todayBox = () => q('[data-testid="today-cash-value"]')!.textContent || "";
    const todayHand = () => q('[data-testid="today-hand-cash-value"]')!.textContent || "";
    expect(todayBox()).toContain(money(82000)); // 2000 + 100000 − 20000
    expect(todayHand()).toContain(money(72000)); // 82000 − 10000
    const totals = q('[data-testid="cash-move-totals"]')!.textContent || "";
    expect(totals).toContain(money(10000)); // out today
    expect(totals).toContain(money(15000)); // still outside, all days: 5000 old + 10000
    // the old outflow is listed (with its date) but did not touch today's drawer
    await click(q('[data-testid="cash-view-entries"]')!);
    const table = q('[data-testid="cash-move-table"]')!.textContent || "";
    expect(table).toContain("মালিক");
    expect(table).toContain("২০২০-০১-০১");
    expect(Array.from(document.querySelectorAll('[data-testid="cash-move-table"] th')).map((h) => (h.textContent || "").trim())).toEqual([
      "তারিখ", "আইডি নং", "নাম", "ক্যাশ থেকে নেওয়া", "পাওনা ক্যাশ", "পরিশোধিত টাকার পরিমাণ", "অবশিষ্ট পাওনা", "অ্যাকশন",
    ]);

    // "টাকা পাইছি": 4000 comes back today against today's 10000 → recorded on today's date only
    const todayRow = Array.from(document.querySelectorAll<HTMLElement>("[data-loan-id]")).find((r) => (r.textContent || "").includes(money(10000)))!; // today's 10000 row (the old one is 5000)
    // Regression: when submitted without detail, the Name cell MUST show the name ("মালিক"), never "—"
    expect(todayRow.querySelectorAll("td")[2].textContent?.trim()).toBe("মালিক");
    await click(todayRow.querySelector('[data-testid="repay-btn"]')!);
    const modal = q('[data-testid="repay-modal"]')!;
    expect(modal.textContent).toContain("মালিক");
    expect(modal.textContent).toContain(money(10000)); // still owed shown
    // more than owed is refused
    await setValue(modal.querySelector<HTMLInputElement>("input")!, "10001");
    await submit(modal.querySelector("form")!);
    expect(drawer()).toContain(money(72000));
    await setValue(q('[data-testid="repay-modal"]')!.querySelector<HTMLInputElement>("input")!, "4000");
    await submit(q('[data-testid="repay-modal"]')!.querySelector("form")!);
    expect(q('[data-testid="repay-modal"]')).toBeNull();
    expect(drawer()).toContain(money(76000)); // 72000 + 4000 back
    expect(todayBox()).toContain(money(82000)); // unchanged: money coming back is not a sale
    expect(todayHand()).toContain(money(76000)); // 82000 − 10000 + 4000 back
    expect(expenseCard()).toContain(money(20000));
    expect((q('[data-testid="cash-move-totals"]')!.textContent || "")).toContain(money(11000)); // still owed 15000−4000
    const rowAfter = document.querySelector<HTMLElement>(`[data-loan-id="${todayRow.getAttribute("data-loan-id")}"]`)!.textContent || "";
    expect(rowAfter).toContain(money(4000)); // paid
    expect(rowAfter).toContain(money(6000)); // still owed on this entry
    // the rest, then it is settled and the button disappears
    await click(document.querySelector<HTMLElement>(`[data-loan-id="${todayRow.getAttribute("data-loan-id")}"] [data-testid="repay-btn"]`)!);
    await setValue(q('[data-testid="repay-modal"]')!.querySelector<HTMLInputElement>("input")!, "6000");
    await submit(q('[data-testid="repay-modal"]')!.querySelector("form")!);
    expect(drawer()).toContain(money(82000)); // all of it is back
    expect(document.querySelector(`[data-loan-id="${todayRow.getAttribute("data-loan-id")}"] [data-testid="repay-btn"]`)).toBeNull();
    expect(document.querySelector(`[data-loan-id="${todayRow.getAttribute("data-loan-id")}"]`)!.textContent).toContain("পরিশোধিত");
    // purchases/sales untouched by any of this
    expect(q(".kpi-card-emerald")!.textContent).toContain(money(100000));
    await act(async () => { root.unmount(); });
  });

  it("homepage has zero KPI cards; Cash Summary shows expense/cash cleanly and opening-cash works", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addSale(500, "ম্যানেজার", "করিম");
    await dbManager.addExpense("চা", 50);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true, addon_due_ledger: true }));
    sessionStorage.setItem("dsp_session_role", "admin");
    let root = await mount();
    expect(document.querySelectorAll(".kpi-card").length).toBe(0);
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="kpi-today-expense"]')!.textContent).not.toContain("এন্ট্রি");
    expect(q('[data-testid="today-cash-box"]')!.textContent).not.toContain("নগদ বিক্রি");
    await setValue(q<HTMLInputElement>('[data-testid="opening-form"] input')!, "3000");
    await submit(q('[data-testid="opening-form"]')!);
    await confirmLock();
    expect(q('[data-testid="opening-cash-view"]')!.textContent).toContain(money(3000));
    expect(q('[data-testid="today-cash-value"]')!.textContent).toContain(money(3450)); // 3000 ওপেনিং + 500 বিক্রি − 50 খরচ
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(2950)); // 3450 − 500 বাকি বিক্রি
    expect(handCashText()).toContain(money(3000));
    await act(async () => { root.unmount(); });
  });
});

describe("ওপেনিং স্টক from the Sheet-synced entries (UI)", () => {
  it("an old phone-only value is moved into the synced entries once and is permanently locked in classic mode", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    localStorage.setItem("dsp_opening_stock", "4000"); // saved the old way (only on this phone)
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "admin");
    const root = await mount();
    expect(localStorage.getItem("dsp_opening_stock")).toBeNull(); // old copy removed
    expect((await dbManager.getExpenseEntries()).filter((x) => x.id.startsWith("STK-")).map((x) => x.amount)).toEqual([4000]);

    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    // Already migrated (> 0) so permanently locked even for Admin
    expect(document.querySelector<HTMLInputElement>(".opening-stock-input")).toBeNull();
    expect(q('[data-testid="monthly-opening-stock-value"]')!.textContent).toContain(money(4000));
    expect(q('[data-testid="opening-stock-locked-badge"]')).not.toBeNull();
    expect(localStorage.getItem("dsp_opening_stock")).toBeNull();
    await act(async () => { root.unmount(); });
    sessionStorage.setItem("dsp_session_role", "manager");
  });
});

describe("দৈনিক ক্রয়, বিক্রি ও অবশিষ্ট স্টক শিট: খরচ column", () => {
  it("last column shows each day's expenses (a day with only expenses gets a row); footer total; stock columns unchanged; CSV has it", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addPurchase(400, "mal");
    await dbManager.addSale(1000);
    await dbManager.addExpense("ভাড়া", 150);
    await dbManager.addExpense("চা", 50);
    await dbManager.addLoanOut("মালিক", "", 999); // not an expense
    const ago = (n: number) => { const d = new Date(Date.now() - n * 86400000); return d.toISOString().slice(0, 10); };
    await (dbManager as any).executeTransaction([{
      sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      params: ["EXP-old", "পুরোনো খরচ", 70, ago(3), "10:00:00", "ম্যানেজার", ago(3) + "T10:00:00.000Z", ago(3) + "T10:00:00.000Z"],
    }]);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "admin");
    const root = await mount();
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    const heads = Array.from(document.querySelectorAll("table.data-table thead th")).map((h) => (h.textContent || "").trim());
    expect(heads[heads.length - 1]).toBe("খরচ (টাকা ৳)");
    const rows = Array.from(document.querySelectorAll<HTMLElement>("table.data-table tbody tr")).filter((r) => r.querySelector(".ledger-cell-date"));
    const exp = rows.map((r) => (r.querySelector(".ledger-cell-expense")?.textContent || ""));
    expect(rows.length).toBe(2); // today + the old day that only had an expense
    expect(exp.some((t) => t.includes(money(200)))).toBe(true); // today: 150 + 50 (the 999 cash-out is not an expense)
    expect(exp.some((t) => t.includes(money(70)))).toBe(true);
    const todayRow = rows.find((r) => (r.textContent || "").includes(money(1000)))!;
    expect(todayRow.textContent).toContain(money(400)); // purchase column still there
    expect(document.querySelector("tfoot")!.textContent).toContain(money(270)); // 200 + 70
    await act(async () => { root.unmount(); });
    sessionStorage.setItem("dsp_session_role", "manager");
  });
});

describe("A4 print report: খরচ column", () => {
  it("the printed ledger has the খরচ (৳) column and its total", async () => {
    const { printBridge } = await import("@/lib/print/print-bridge");
    (window as any).print = () => {};
    const row = (date: string, expense: number) => ({ date, opening_stock: 0, total_purchase: 400, total_stock: 400, total_sale: 1000, remaining_stock: -600, sales_count: 3, total_expense: expense });
    printBridge.printLedgerReport(
      [row("2026-12-12", 200), row("2026-12-11", 70)],
      "সব দিন",
      { opening: 0, purchase: 800, totalStock: 800, sale: 2000, stock: -1200, customers: 6, expense: 270 },
      { shopName: "টেস্ট", subtitle: "", phone: "" }
    );
    const html = document.getElementById("epos-print-mount")!;
    const heads = Array.from(html.querySelectorAll("thead th")).map((h) => (h.textContent || "").trim());
    expect(heads[heads.length - 1]).toBe("খরচ (৳)");
    const bodyRows = Array.from(html.querySelectorAll("tbody tr"));
    expect(bodyRows.length).toBe(2);
    expect(bodyRows.every((r) => r.querySelectorAll("td").length === heads.length)).toBe(true);
    expect(bodyRows[0].textContent).toContain("২০০");
    const foot = html.querySelector("tfoot tr")!;
    expect(foot.querySelectorAll("td").length).toBe(heads.length);
    expect(foot.textContent).toContain("২৭০"); // total
  });
});

describe("pages: দৈনিক খরচ and ক্যাশ সামারী", () => {
  it("দৈনিক খরচ has only the daily expense; ক্যাশ সামারী is its own page: 1. ক্যাশ সামারী 2. শুরুর ক্যাশ; intro line gone", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    sessionStorage.setItem("dsp_session_role", "manager");
    const root = await mount();
    await click(byText("button.tab-btn", "দৈনিক খরচ")!);
    expect(q('[data-testid="expense-form"]')).not.toBeNull();
    expect(q('[data-testid="cash-move-form"]')).toBeNull();
    expect(q('[data-testid="cash-box-tab"]')).toBeNull();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="expense-form"]')).toBeNull();
    expect(q('[data-testid="cash-box-tab"]')).toBeNull();
    expect(q('[data-testid="cash-section-divider"]')).toBeNull();
    expect(q('[data-testid="recv-form"]')).toBeNull();
    expect(q('[data-testid="recv-table"]')).toBeNull();
    expect(q('[data-testid="cash-move-form"]')).not.toBeNull();
    expect(q('[data-testid="opening-receivable-boxes"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("যে টাকা ড্রয়ার থেকে বেরিয়েছে কিন্তু খরচ নয়");
    expect(q('[data-testid="cash-move-totals"]')).not.toBeNull();
    expect(q('[data-testid="today-receivable-collected-item"]')).not.toBeNull();
    await act(async () => { root.unmount(); });
  });
});

describe("ক্যাশ সামারী unified: ওপেনিং নগদ ক্যাশ + পাওনা ক্যাশ (মাসুদ সাহেব)", () => {
  it("Admin sets opening cash once (locked permanently); Manager adds পাওনা ক্যাশ via tick selector, cannot set opening cash or delete; repayments reduce পাওনা and grow ওপেনিং নগদ ক্যাশ", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));

    // Admin sets opening cash (100000) via permanent lock confirmation popup
    sessionStorage.setItem("dsp_session_role", "admin");
    let root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    await setValue(q<HTMLInputElement>('[data-testid="opening-form"] input')!, "100000");
    await submit(q('[data-testid="opening-form"]')!);
    await confirmLock();
    expect(q('[data-testid="opening-form"]')).toBeNull(); // permanently locked once saved
    expect(q('[data-testid="opening-delete"]')).toBeNull(); // Admin cannot delete either
    expect(q('[data-testid="opening-cash-locked-badge"]')).not.toBeNull();
    await act(async () => { root.unmount(); });

    // Manager adds receivable (Masud 50000) using tick selector
    sessionStorage.setItem("dsp_session_role", "manager");
    root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="opening-form"]')).toBeNull();
    expect(q('[data-testid="opening-delete"]')).toBeNull();

    await click(q('[data-testid="cash-type-receivable"]')!);
    const f = q('[data-testid="cash-move-form"]')!;
    const inputs = f.querySelectorAll<HTMLInputElement>("input");
    await setValue(inputs[0], "মাসুদ সাহেব");
    await setValue(inputs[1], "50000");
    await submit(f);

    expect(q('[data-testid="opening-cash-view"]')!.textContent).toContain(money(100000));
    expect(q('[data-testid="receivable-cash-value"]')!.textContent).toContain(money(50000));
    await click(q('[data-testid="cash-view-entries"]')!);
    let heads = Array.from(document.querySelectorAll('[data-testid="cash-move-table"] th')).map((h) => (h.textContent || "").trim());
    expect(heads).toEqual(["তারিখ", "আইডি নং", "নাম", "ক্যাশ থেকে নেওয়া", "পাওনা ক্যাশ", "পরিশোধিত টাকার পরিমাণ", "অবশিষ্ট পাওনা", "অ্যাকশন"]);
    let row = document.querySelector<HTMLElement>("[data-recv-id]")!;
    expect(row.textContent).toContain("মাসুদ সাহেব");
    expect(row.querySelectorAll("td")[3].textContent?.trim()).toBe("—");
    expect(row.querySelectorAll("td")[4].textContent).toContain(money(50000));

    // he pays 20000, then tries too much, then the rest
    await click(row.querySelector('[data-testid="recv-repay-btn"]')!);
    await setValue(q('[data-testid="repay-modal"]')!.querySelector<HTMLInputElement>("input")!, "20000");
    await submit(q('[data-testid="repay-modal"]')!.querySelector("form")!);
    expect(q('[data-testid="opening-cash-view"]')!.textContent).toContain(money(120000));
    expect(q('[data-testid="receivable-cash-value"]')!.textContent).toContain(money(30000));
    expect(q('[data-testid="today-receivable-collected-value"]')!.textContent).toContain(money(20000));
    row = document.querySelector<HTMLElement>("[data-recv-id]")!;
    expect(row.textContent).toContain(money(20000)); // repaid
    expect(row.textContent).toContain(money(30000)); // still owed
    await click(row.querySelector('[data-testid="recv-repay-btn"]')!);
    await setValue(q('[data-testid="repay-modal"]')!.querySelector<HTMLInputElement>("input")!, "30001");
    await submit(q('[data-testid="repay-modal"]')!.querySelector("form")!);
    expect(q('[data-testid="opening-cash-view"]')!.textContent).toContain(money(120000)); // refused
    await setValue(q('[data-testid="repay-modal"]')!.querySelector<HTMLInputElement>("input")!, "30000");
    await submit(q('[data-testid="repay-modal"]')!.querySelector("form")!);
    expect(q('[data-testid="opening-cash-view"]')!.textContent).toContain(money(150000));
    expect(q('[data-testid="receivable-cash-value"]')!.textContent).toContain(money(0));
    expect(q('[data-testid="today-receivable-collected-value"]')!.textContent).toContain(money(50000));
    row = document.querySelector<HTMLElement>("[data-recv-id]")!;
    expect(row.textContent).toContain("পরিশোধিত");
    expect(row.querySelector('[data-testid="recv-repay-btn"]')).toBeNull();

    // a manager has no delete button anywhere on this page
    expect(document.querySelector("main .btn-table-danger")).toBeNull();
    await act(async () => { root.unmount(); });

    // an admin can delete the পাওনা entry (PIN), its payments go with it
    sessionStorage.setItem("dsp_session_role", "admin");
    root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    await click(q('[data-testid="cash-view-entries"]')!);
    await click(document.querySelector<HTMLElement>("[data-recv-id] .btn-table-danger")!);
    await setValue(q<HTMLInputElement>(".modal-card input")!, localStorage.getItem("dsp_admin_pin") || "7788");
    await submit(q(".modal-card form")!);
    expect(document.querySelector("[data-recv-id]")).toBeNull();
    expect((await dbManager.getExpenseEntries()).filter((x) => x.id.startsWith("RCV-") || x.id.startsWith("RCP-")).length).toBe(0);
    await act(async () => { root.unmount(); });

    // "সব ডাটা মুছে নতুন করে শুরু" wipes opening cash & all data cleanly (opening form reappears, receivable box is 0)
    await dbManager.clearAllData();
    root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="opening-form"]')).not.toBeNull();
    expect(q('[data-testid="receivable-cash-value"]')!.textContent).toContain(money(0));
    await act(async () => { root.unmount(); });
    sessionStorage.setItem("dsp_session_role", "manager");
  }, 15000);
});

describe("Owner exact scenario: ওপেনিং 50000 + পাওনা উত্তোলন 1000 + বিক্রি 1000 - খরচ 500 = 51500; - বের 1000 = 50500", () => {
  it("computes every box, meta pill, and unified table column accurately", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addSale(1000);
    await dbManager.addExpense("দোকান খরচ", 500);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "admin");
    const root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);

    // Set opening cash 50000 (confirm permanent lock)
    await setValue(q<HTMLInputElement>('[data-testid="opening-form"] input')!, "50000");
    await submit(q('[data-testid="opening-form"]')!);
    await confirmLock();

    // Add receivable: Karim Uddin 1000
    await click(q('[data-testid="cash-type-receivable"]')!);
    let inputs = q('[data-testid="cash-move-form"]')!.querySelectorAll<HTMLInputElement>("input");
    await setValue(inputs[0], "করিম উদ্দিন");
    await setValue(inputs[1], "1000");
    await submit(q('[data-testid="cash-move-form"]')!);
    expect(q('[data-testid="receivable-cash-value"]')!.textContent).toContain(money(1000));

    // Add cash taken out: Malik 1000
    await click(q('[data-testid="cash-type-out"]')!);
    inputs = q('[data-testid="cash-move-form"]')!.querySelectorAll<HTMLInputElement>("input");
    await setValue(inputs[0], "মালিক");
    await setValue(inputs[1], "1000");
    await submit(q('[data-testid="cash-move-form"]')!);

    // Before Karim pays: cash = 50000 + 1000 (receivable) + 1000 (sale) - 500 (exp) = 51500;
    // handCash = 51500 - 1000 (unpaid recv) - 1000 (out) = 49500
    expect(q('[data-testid="today-cash-value"]')!.textContent).toContain(money(51500));
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(49500));

    // Karim pays 1000 -> receivable box 0, opening box 51000, meta pill 1000, cash 51500, handCash 50500
    await click(q('[data-testid="cash-view-entries"]')!);
    await click(q('[data-testid="recv-repay-btn"]')!);
    await setValue(q('[data-testid="repay-modal"]')!.querySelector<HTMLInputElement>("input")!, "1000");
    await submit(q('[data-testid="repay-modal"]')!.querySelector("form")!);
    expect(q('[data-testid="receivable-cash-value"]')!.textContent).toContain(money(0));
    expect(q('[data-testid="opening-cash-view"]')!.textContent).toContain(money(51000));
    expect(q('[data-testid="today-receivable-collected-value"]')!.textContent).toContain(money(1000));
    expect(q('[data-testid="today-cash-value"]')!.textContent).toContain(money(51500));
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(50500));
    await act(async () => { root.unmount(); });
  });
});

describe("ক্যাশ সামারী boxes: the owner's example", () => {
  it("বিক্রি 1500, খরচ 100, বের 100 → আজকের ক্যাশ 1400, আজকের হ্যান্ড ক্যাশ 1300; with no খরচ আজকের ক্যাশ = 1500", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addSale(1500);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "manager");
    let root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="today-cash-value"]')!.textContent).toContain(money(1500)); // 1500 − 0
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(1500));
    await act(async () => { root.unmount(); });

    await dbManager.addExpense("চা", 100);
    await dbManager.addLoanOut("মালিক", "", 100);
    root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="today-cash-value"]')!.textContent).toContain(money(1400)); // 1500 − 100
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(1300)); // 1400 − 100
    // clean cards without verbose formula explanation lines
    expect(q('[data-testid="today-cash-calc"]')).toBeNull();
    expect(q('[data-testid="today-hand-cash-calc"]')).toBeNull();
    await act(async () => { root.unmount(); });
  });
});

describe("নগদ ক্যাশ box: 🔒 locked badge beside the amount", () => {
  it("for an admin once locked there is NO delete button, only the 🔒 badge sitting right after the amount", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.setOpeningCash(500000);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "admin");
    const root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    const row = q('[data-testid="opening-cash-row"]')!;
    const value = row.querySelector('[data-testid="opening-cash-view"]')!;
    const lockBadge = row.querySelector('[data-testid="opening-cash-locked-badge"]')!;
    expect(row.querySelector('[data-testid="opening-delete"]')).toBeNull();
    expect(value.nextElementSibling).toBe(lockBadge); // same row, lock icon right after the amount
    expect(row.className).toContain("flex");
    expect(row.className).not.toContain("flex-col");
    expect(row.className).not.toContain("flex-wrap");
    expect(row.getAttribute("style")).toContain("nowrap");
    // nothing else is stacked below the amount in this box
    const card = row.closest(".kpi-card")!;
    expect(Array.from(card.children).map((c) => c.className.split(" ")[0])).toEqual(["kpi-label", "flex"]);
    await act(async () => { root.unmount(); });
    sessionStorage.setItem("dsp_session_role", "manager");
  });
});

describe("ওপেনিং নগদ ক্যাশ = শুরুর নগদ + পরিশোধিত পাওনা", () => {
  it("500000 নগদ + 50000 পাওনা থেকে পরিশোধ = 550000; fresh start keeps it", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.setOpeningCash(500000);
    const masud = await dbManager.addReceivable("মাসুদ সাহেব", 100000);
    await dbManager.addReceivablePayment(masud!.id, 50000);
    await dbManager.addSale(7000);
    await dbManager.addExpense("ভাড়া", 300);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "manager");
    let root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="opening-cash-view"]')!.textContent).toContain(money(550000));
    expect(q('[data-testid="opening-cash-calc"]')).toBeNull();
    expect(q('[data-testid="receivable-cash-value"]')!.textContent).toContain(money(50000));
    expect(q('[data-testid="today-cash-value"]')!.textContent).toContain(money(606700)); // 550000 + 50000 (recv) + 7000 - 300
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(556700)); // 606700 - 50000 (unpaid recv)
    await act(async () => { root.unmount(); });

    await dbManager.clearAllData(); // "নতুন করে শুরু": wipes all data including opening cash
    sessionStorage.setItem("dsp_session_role", "manager");
    root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="opening-form"]')).toBeNull(); // Manager cannot set Opening Cash
    expect(q('[data-testid="receivable-cash-value"]')!.textContent).toContain(money(0));
    await act(async () => { root.unmount(); });

    sessionStorage.setItem("dsp_session_role", "admin");
    root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="opening-form"]')).not.toBeNull(); // Admin can set fresh Opening Cash
    await act(async () => { root.unmount(); });
    sessionStorage.setItem("dsp_session_role", "manager");
  });
});

describe("ক্যাশ সামারী counts পাওনা payments under পাওনা ক্যাশ উত্তোলন (never ফেরত)", () => {
  it("Masud pays 50000 today, nothing taken out → আজকের ক্যাশ = আজকের হ্যান্ড ক্যাশ = 551500 and no 'ফেরত' of 50000", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addSale(1500);
    await dbManager.setOpeningCash(500000);
    const masud = await dbManager.addReceivable("মাসুদ সাহেব", 100000);
    await dbManager.addReceivablePayment(masud!.id, 50000);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "manager");
    const root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="today-cash-value"]')!.textContent).toContain(money(601500)); // 550000 + 50000 (unpaid recv) + 1500
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(551500)); // 601500 - 50000 (unpaid recv)
    expect(q('[data-testid="today-receivable-collected-value"]')!.textContent).toContain(money(50000));
    expect(q('[data-testid="today-hand-cash-calc"]')).toBeNull();
    expect(q('[data-testid="cash-move-totals"]')!.textContent).toContain(money(0)); // আজ ফেরত এসেছে stays 0
    // a REAL return of cash that was taken out is still added back
    const out = await dbManager.addLoanOut("মালিক", "", 400);
    await dbManager.addRepayment(out!.id, 150);
    await act(async () => { root.unmount(); });
    const root2 = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(551250)); // 551500 − 400 + 150
    expect(q('[data-testid="cash-move-totals"]')!.textContent).toContain(money(150)); // real ফেরত counted
    await act(async () => { root2.unmount(); });
  });
});

describe("Sheet status line on the খরচ / ক্যাশ সামারী pages", () => {
  it("tells the owner when entries are not reaching the Google Sheet (Apps Script link / not connected / waiting) and when all is sent", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addExpense("চা", 100);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "manager");
    const { syncEngine } = await import("@/lib/sync/sync-engine");
    const banner = (id: string) => q(`[data-testid="${id}"]`);
    const open = async (tab: string) => {
      const root = await mount();
      await click(byText("button.tab-btn", tab)!);
      return root;
    };

    // Apps Script link: expenses / cash samari never go to the Sheet
    syncEngine.setEndpointUrl("https://script.google.com/macros/s/AKfycbxxxxxxxxxxxxxxxxxxxxxxxxxx/exec");
    let root = await open("ক্যাশ সামারী");
    expect(banner("sync-banner-gas")).not.toBeNull();
    expect(banner("sync-banner-gas")!.textContent).toContain("Sheet ID");
    await act(async () => { root.unmount(); });

    // nothing connected
    syncEngine.setEndpointUrl("");
    root = await open("দৈনিক খরচ");
    expect(banner("sync-banner-none")).not.toBeNull();
    await act(async () => { root.unmount(); });

    // Sheet ID, but the entry has not been sent yet (sync failing / offline) → says how many wait
    syncEngine.setEndpointUrl("z".repeat(44));
    root = await open("ক্যাশ সামারী");
    expect(banner("sync-banner-pending")!.textContent).toContain("1");
    await act(async () => { root.unmount(); });

    // everything sent
    await dbManager.markMutationsSynced((await dbManager.getPendingMutations(100)).map((m) => m.mutation_id));
    root = await open("ক্যাশ সামারী");
    expect(banner("sync-banner-ok")).not.toBeNull();
    await act(async () => { root.unmount(); });
    syncEngine.setEndpointUrl("");
  });
});

describe("সমস্যা ধরার রিপোর্ট", () => {
  it("one tap shows the sync state (mode, link end, waiting count, today's numbers, entries, diary) and never the PINs or the full Sheet link", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addSale(1500);
    await dbManager.addExpense("চা", 100);
    await dbManager.addLoanOut("মালিক", "", 100);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "admin");
    const { syncEngine } = await import("@/lib/sync/sync-engine");
    syncEngine.setEndpointUrl("q".repeat(30) + "ABCDEF");
    const root = await mount();
    await click(byText("button.tab-btn", "সিঙ্ক")!);
    await click(q('[data-testid="diag-btn"]')!);
    const txt = q<HTMLTextAreaElement>('[data-testid="diag-text"]')!.value;
    expect(txt).toContain("mode: sheets");
    expect(txt).toContain("…ABCDEF");
    expect(txt).not.toContain("q".repeat(30));
    expect(txt).toContain("waiting to be sent: 3"); // sale + expense + cash-out
    expect(txt).toContain("আজকের ক্যাশ=1400");
    expect(txt).toContain("আজকের হ্যান্ড ক্যাশ=1300");
    expect(txt).toContain("sync diary:");
    expect(txt).not.toContain("7788");
    expect(txt).not.toContain("1122");
    await act(async () => { root.unmount(); });
    syncEngine.setEndpointUrl("");
    sessionStorage.setItem("dsp_session_role", "manager");
  });
});

describe("স্টক ও সামারি হিসাব tab: unified 5-box KPI grid", () => {
  it("shows renamed tab, removes separate opening-stock bar, and renders 5 ordered boxes with inline opening stock input", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addPurchase(5000, "test purchase");
    await dbManager.addSale(2000);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "admin");
    const root = await mount();

    const stockTab = byText("button.tab-btn", "স্টক ও সামারি হিসাব");
    expect(stockTab).not.toBeNull();
    await click(stockTab!);

    expect(document.querySelector(".opening-stock-card")).toBeNull();
    const grid = q('[data-testid="monthly-kpi-grid"]')!;
    const cards = Array.from(grid.querySelectorAll(".monthly-kpi-card"));
    expect(cards.length).toBe(6); // includes বাকি খাতা card now that addon_due_ledger defaults to ON
    expect(cards[0].textContent).toContain("ওপেনিং স্টক");
    expect(cards[0].querySelector(".opening-stock-input")).not.toBeNull();
    expect(cards[1].textContent).toContain("সর্বমোট পণ্য ক্রয়");
    expect(cards[2].textContent).toContain("সর্বমোট স্টক");
    expect(cards[3].textContent).toContain("সর্বমোট পণ্য বিক্রি");
    expect(cards[4].textContent).toContain("অবশিষ্ট স্টক");

    const input = cards[0].querySelector<HTMLInputElement>(".opening-stock-input")!;
    await setValue(input, "10000");
    await submit(input.closest("form")!);
    await confirmLock();

    expect(cards[0].querySelector(".opening-stock-input")).toBeNull();
    expect(q('[data-testid="opening-stock-locked-badge"]')).not.toBeNull();
    expect(q('[data-testid="monthly-opening-stock-value"]')!.textContent).toContain(money(10000));
    expect(cards[1].textContent).toContain(money(5000));
    expect(cards[2].textContent).toContain(money(15000));
    expect(cards[3].textContent).toContain(money(2000));
    expect(cards[4].textContent).toContain(money(13000));

    await act(async () => { root.unmount(); });
    sessionStorage.setItem("dsp_session_role", "manager");
  });
});

describe("ক্যাশ সামারী: midnight carry-forward + Box 3/4 গতদিনের ক্যাশ ও হ্যান্ড ক্যাশ", () => {
  it("carries yesterday's closing Cash & Hand Cash straight into today while Box 3/4 show yesterday's snapshot", async () => {
    const { previousDateString } = await import("@/lib/expense");
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();

    const today = dbManager.getTodayDateString();
    const yesterday = previousDateString(today);
    const twoDaysAgo = previousDateString(yesterday);

    // Seed yesterday (1500 sale - 100 expense = 1400 cash; - 200 out + 50 return = 1250 hand cash)
    // and two days ago (1000 sale — excluded once OPN-yest starts on yesterday)
    await (dbManager as any).executeTransaction([
      {
        sql: "INSERT INTO transactions (id, date, time, type, amount, serial_no, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["DSP-YEST-S1", yesterday, "12:00:00", "SALE", 1500, 1, "কাস্টমার #1", yesterday + "T12:00:00.000Z", yesterday + "T12:00:00.000Z"],
      },
      {
        sql: "INSERT INTO transactions (id, date, time, type, amount, serial_no, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["DSP-OLDER-S1", twoDaysAgo, "12:00:00", "SALE", 1000, 1, "কাস্টমার #1", twoDaysAgo + "T12:00:00.000Z", twoDaysAgo + "T12:00:00.000Z"],
      },
      {
        sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["OPN-yest", "শুরুর ক্যাশ", 0, yesterday, "08:00:00", "অ্যাডমিন", yesterday + "T08:00:00.000Z", yesterday + "T08:00:00.000Z"],
      },
      {
        sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["EXP-yest-1", "চা", 100, yesterday, "13:00:00", "ম্যানেজার", yesterday + "T13:00:00.000Z", yesterday + "T13:00:00.000Z"],
      },
      {
        sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["OUT-yest-1", "মালিক", 200, yesterday, "14:00:00", "ম্যানেজার", yesterday + "T14:00:00.000Z", yesterday + "T14:00:00.000Z"],
      },
      {
        sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["RET-yest-1.1", "মালিক", 50, yesterday, "15:00:00", "ম্যানেজার", yesterday + "T15:00:00.000Z", yesterday + "T15:00:00.000Z"],
      },
    ]);

    // Seed today (500 sale - 50 expense = +450 net today)
    await dbManager.addSale(500);
    await dbManager.addExpense("নাস্তা", 50);

    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "manager");
    const root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);

    const overviewGrid = q('[data-testid="cash-daily-overview-boxes"]')!;
    expect(overviewGrid.querySelectorAll(".kpi-card").length).toBe(4); // includes আজকের বাকি বিক্রি (addon_due_ledger defaults to ON)

    const grid = q('[data-testid="today-cash-boxes"]')!;
    expect(grid.querySelectorAll(".kpi-card").length).toBe(4);

    // Carry-forward from yesterday (1400 cash, 1250 hand cash) + today (+450)
    expect(q('[data-testid="today-cash-value"]')!.textContent).toContain(money(1850));
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(1700));

    // Yesterday's closing snapshot stays unchanged in Boxes 3 & 4
    const box3 = q('[data-testid="closing-opening-cash-box"]')!;
    const box4 = q('[data-testid="closing-opening-hand-cash-box"]')!;
    expect(box3.textContent).toContain("গতদিনের ক্যাশ");
    expect(box4.textContent).toContain("গতদিনের হ্যান্ড ক্যাশ");
    expect(q('[data-testid="closing-opening-date"]')).toBeNull();
    expect(q('[data-testid="closing-opening-hand-date"]')).toBeNull();
    expect(q('[data-testid="closing-cash-value"]')!.textContent).toContain(money(1400));
    expect(q('[data-testid="closing-hand-cash-value"]')!.textContent).toContain(money(1250));

    await act(async () => { root.unmount(); });
  });
});

describe("স্টক ও সামারি হিসাব: Admin sets Opening Stock, Manager sees read-only amount", () => {
  it("Admin sees input + save button and sets 25000; Manager opens tab without lock and sees only ৳25,000 with no input or save button", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addPurchase(5000, "test purchase");
    await dbManager.addSale(2000);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));

    // 1. Admin logs in, opens স্টক ও সামারি হিসাব, sets 25000
    sessionStorage.setItem("dsp_session_role", "admin");
    let root = await mount();
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);

    const adminCard = q('[data-testid="monthly-opening-stock-card"]')!;
    const input = adminCard.querySelector<HTMLInputElement>(".opening-stock-input")!;
    expect(input).not.toBeNull();
    expect(adminCard.querySelector('button[type="submit"]')).not.toBeNull();
    await setValue(input, "25000");
    await submit(input.closest("form")!);
    await confirmLock();
    // Admin is now locked too (no input/save button)
    expect(q('[data-testid="monthly-opening-stock-card"]')!.querySelector("input")).toBeNull();
    expect(q('[data-testid="opening-stock-locked-badge"]')).not.toBeNull();
    await act(async () => { root.unmount(); });

    // 2. Manager logs in, opens স্টক ও সামারি হিসাব, sees read-only ৳25,000 only (no form/input/save button)
    sessionStorage.setItem("dsp_session_role", "manager");
    root = await mount();
    const stockTab = byText("button.tab-btn", "স্টক ও সামারি")!;
    expect(stockTab.querySelector(".tab-lock-icon")).toBeNull();
    const syncTab = byText("button.tab-btn", "সিঙ্ক")!;
    expect(syncTab.querySelector(".tab-lock-icon")).toBeNull(); // Manager can view সিঙ্ক too (view-only)

    await click(stockTab);
    const managerCard = q('[data-testid="monthly-opening-stock-card"]')!;
    expect(managerCard.querySelector("form")).toBeNull();
    expect(managerCard.querySelector("input")).toBeNull();
    expect(managerCard.querySelector("button")).toBeNull();
    expect(q('[data-testid="monthly-opening-stock-value"]')!.textContent).toContain(money(25000));

    const cards = Array.from(q('[data-testid="monthly-kpi-grid"]')!.querySelectorAll(".monthly-kpi-card"));
    expect(cards[2].textContent).toContain(money(30000)); // সর্বমোট স্টক = 25000 + 5000
    expect(cards[4].textContent).toContain(money(28000)); // অবশিষ্ট স্টক = 30000 - 2000

    await act(async () => { root.unmount(); });
  });
});

describe("Manager RBAC: works in counter, expense, cash, purchase & due; zero-click view-only ONLY in monthly & sync", () => {
  it("Manager can submit in counter, expense, cash, purchase & due, and has ZERO clickable elements in স্টক ও সামারি হিসাব and গুগল শিট সিঙ্ক", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addPurchase(1500, "শীতের স্টক");
    await dbManager.addSale(900, "অ্যাডমিন", "জব্বার"); // creates a due entry too
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true, addon_due_ledger: true }));

    // Guest sees lock icons on স্টক ও সামারি হিসাব and গুগল শিট সিঙ্ক
    sessionStorage.removeItem("dsp_session_role");
    let root = await mount();
    expect(byText("button.tab-btn", "স্টক ও সামারি")!.querySelector(".tab-lock-icon")).not.toBeNull();
    expect(byText("button.tab-btn", "সিঙ্ক")!.querySelector(".tab-lock-icon")).not.toBeNull();
    await act(async () => { root.unmount(); });

    // Login as Manager
    sessionStorage.setItem("dsp_session_role", "manager");
    root = await mount();

    // 1. সেল কাউন্টার (workable)
    const saleInput = document.querySelector<HTMLInputElement>("input.pos-amount-input")!;
    expect(saleInput).not.toBeNull();
    expect(saleInput.disabled).toBe(false);
    await setValue(saleInput, "450");
    await submit(saleInput.closest("form")!);
    expect((await dbManager.getTodaySales()).some((s) => s.amount === 450)).toBe(true);

    // 2. দৈনিক খরচ (workable)
    await click(byText("button.tab-btn", "দৈনিক খরচ")!);
    const expForm = q('[data-testid="expense-form"]')!;
    expect(expForm).not.toBeNull();
    const expInputs = expForm.querySelectorAll<HTMLInputElement>("input");
    expect(expInputs[0].disabled).toBe(false);
    await setValue(expInputs[0], "চা-নাস্তা");
    await setValue(expInputs[1], "80");
    await submit(expForm);
    expect((await dbManager.getExpenseEntries()).some((e) => e.amount === 80 && e.description === "চা-নাস্তা")).toBe(true);

    // Seed one receivable before testing Manager permissions in ক্যাশ সামারী
    await dbManager.addReceivable("করিম উদ্দিন", 10000, "অ্যাডমিন");

    // 3. ক্যাশ সামারী (Manager chooses out/receivable, repays; cannot set opening cash; ZERO delete buttons)
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    expect(q('[data-testid="cash-move-form"]')).not.toBeNull();
    expect(q<HTMLInputElement>('[data-testid="cash-move-form"] input')!.disabled).toBe(false);
    expect(q('[data-testid="cash-type-out"]')).not.toBeNull();
    expect(q('[data-testid="cash-type-receivable"]')).not.toBeNull();
    expect(q('[data-testid="opening-form"]')).toBeNull();
    expect(document.querySelector("main .btn-table-danger")).toBeNull();
    await click(q('[data-testid="cash-view-entries"]')!);
    const recvPayBtn = q('[data-testid="recv-repay-btn"]');
    expect(recvPayBtn).not.toBeNull();
    await click(recvPayBtn!);
    await setValue(q('[data-testid="repay-modal"] input')!, "2500");
    await submit(q('[data-testid="repay-modal"] form')!);
    expect(q('[data-testid="today-receivable-collected-value"]')!.textContent).toContain(money(2500));
    expect(q('[data-testid="receivable-cash-value"]')!.textContent).toContain(money(7500));

    // 4. পণ্য ক্রয় (workable for Manager; deletes still Admin-only)
    await click(byText("button.tab-btn", "পণ্য ক্রয়")!);
    expect(q('[data-testid="purchase-readonly-banner"]')).toBeNull();
    const purForm = document.querySelector("main form")!;
    expect(purForm).not.toBeNull();
    const purInputs = purForm.querySelectorAll<HTMLInputElement>("input");
    expect(purInputs[0].disabled).toBe(false);
    await setValue(purInputs[0], "2200");
    await setValue(purInputs[1], "নতুন স্টক");
    await submit(purForm);
    expect((await dbManager.getTodayPurchases()).some((p) => p.amount === 2200)).toBe(true);
    expect(document.querySelector("main .btn-table-danger")).toBeNull();

    // 5. বাকি খাতা (workable for Manager; deletes still Admin-only)
    await click(byText("button.tab-btn", "বাকি খাতা")!);
    expect(q('[data-testid="due-readonly-banner"]')).toBeNull();
    const dueForm = document.querySelector("main form")!;
    expect(dueForm).not.toBeNull();
    const dueInputs = dueForm.querySelectorAll<HTMLInputElement>("input");
    expect(dueInputs[0].disabled).toBe(false);
    expect(document.querySelector("main .btn-table-danger")).toBeNull();

    // 6. স্টক ও সামারি হিসাব (strictly ZERO-CLICK view-only for Manager)
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="monthly-readonly-banner"]')).not.toBeNull();
    expect(q('[data-testid="monthly-opening-stock-value"]')).not.toBeNull();
    expect(document.querySelectorAll("main button, main input, main form").length).toBe(0);

    // 7. গুগল শিট সিঙ্ক (strictly ZERO-CLICK view-only for Manager)
    await click(byText("button.tab-btn", "সিঙ্ক")!);
    expect(q('[data-testid="sync-readonly-banner"]')).not.toBeNull();
    expect(q('[data-testid="sync-readonly-profile"]')).not.toBeNull();
    expect(document.querySelectorAll("main button, main input, main form").length).toBe(0);

    await act(async () => { root.unmount(); });
  });

  it("ওপেনিং স্টক NEVER resets across months and stays permanently locked until full system reset", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();

    const today = dbManager.getTodayDateString();
    const curYear = parseInt(today.slice(0, 4), 10);
    const curMon = parseInt(today.slice(5, 7), 10);
    const prevMonth = curMon === 1 ? `${curYear - 1}-12-15` : `${curYear}-${String(curMon - 1).padStart(2, "0")}-15`;

    await (dbManager as any).executeTransaction([
      {
        sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["STK-prev-month", "ওপেনিং স্টক", 50000, prevMonth, "10:00:00", "অ্যাডমিন", `${prevMonth}T10:00:00.000Z`, `${prevMonth}T10:00:00.000Z`],
      },
      {
        sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["STI-prev-month", "পণ্য: পুরনো পণ্য | পিস: 10 | দর: 200 | বিক্রয়দর: 300 | মোটবিক্রয়: 3000", 2000, prevMonth, "10:05:00", "অ্যাডমিন", `${prevMonth}T10:05:00.000Z`, `${prevMonth}T10:05:00.000Z`],
      },
    ]);

    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true, opening_stock_itemized: false }));
    sessionStorage.setItem("dsp_session_role", "admin");
    let root = await mount();

    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    // Previous month's 50,000 carries straight into the current month and stays permanently locked
    expect(document.querySelector<HTMLInputElement>(".opening-stock-input")).toBeNull();
    expect(q('[data-testid="monthly-opening-stock-value"]')!.textContent).toContain(money(50000));
    expect(q('[data-testid="opening-stock-locked-badge"]')).not.toBeNull();

    // Itemized opening stock also persists across months (never auto-resets)
    await act(async () => { root.unmount(); });
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true, opening_stock_itemized: true }));
    root = await mount();
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(q('[data-testid="opening-stock-mrp-value"]')!.textContent).toContain(money(3000));
    expect(q('[data-testid="opening-stock-cost-value"]')!.textContent).toContain(money(2000));

    // Full reset unlocks Opening Stock cleanly
    await act(async () => { root.unmount(); });
    await dbManager.clearAllData();
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true, opening_stock_itemized: false }));
    root = await mount();
    await click(byText("button.tab-btn", "স্টক ও সামারি")!);
    expect(document.querySelector<HTMLInputElement>(".opening-stock-input")).not.toBeNull();
    await act(async () => { root.unmount(); });
  });
});

describe("ক্যাশ সামারী ব্যক্তিভিত্তিক তালিকা, স্থায়ী ৪ সংখ্যার আইডি ও FIFO পরিশোধ (মোহাম্মদ আলী বাদশা)", () => {
  it("groups multi-day entries under #1001, auto-suggests, filters by Bengali/English ID, settles FIFO while keeping row, separates পাওনা ক্যাশ, and restricts delete to Admin", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.setOpeningCash(50000);
    await dbManager.addSale(5000);

    // Seed 3 earlier entries across days for মোহাম্মদ আলী বাদশা (total 15000)
    await (dbManager as any).executeTransaction([
      {
        sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["OUT-badsha-1", "মোহাম্মদ আলী বাদশা [#1001]", 5000, "2026-12-10", "09:00:00", "ম্যানেজার", "2026-12-10T09:00:00.000Z", "2026-12-10T09:00:00.000Z"],
      },
      {
        sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["OUT-badsha-2", "মোহাম্মদ আলী বাদশা [#1001]", 5000, "2026-12-10", "16:00:00", "ম্যানেজার", "2026-12-10T16:00:00.000Z", "2026-12-10T16:00:00.000Z"],
      },
      {
        sql: "INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params: ["OUT-badsha-3", "মোহাম্মদ আলী বাদশা [#1001]", 5000, "2026-12-11", "11:00:00", "ম্যানেজার", "2026-12-11T11:00:00.000Z", "2026-12-11T11:00:00.000Z"],
      },
    ]);

    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true }));
    sessionStorage.setItem("dsp_session_role", "manager");
    let root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);

    // Auto-suggest: type "বাদশা" and click suggestion #১০০১
    const nameInput = q<HTMLInputElement>('[data-testid="cash-name-input"]')!;
    await setValue(nameInput, "বাদশা");
    const sug = q('[data-testid="cash-person-suggestion"]')!;
    expect(sug.textContent).toContain("১০০১");
    expect(sug.textContent).toContain("মোহাম্মদ আলী বাদশা");
    await act(async () => {
      sug.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    expect(q('[data-testid="cash-selected-person-badge"]')!.textContent).toContain("১০০১");

    // Add 4th entry of 10,000 today -> total 25,000 in ONE row
    await setValue(q('[data-testid="cash-move-form"] input[type="number"]')!, "10000");
    await submit(q('[data-testid="cash-move-form"]')!);

    const personRows = document.querySelectorAll('[data-testid="cash-person-table"] tbody tr');
    expect(personRows.length).toBe(1);
    const badshaRow = personRows[0];
    expect(badshaRow.textContent).toContain("১০০১");
    expect(badshaRow.textContent).toContain("মোহাম্মদ আলী বাদশা");
    expect(badshaRow.textContent).toContain("৪ বার");
    expect(badshaRow.textContent).toContain(money(25000));

    // Separate receivable list stays independent (starts at its own #1001)
    await click(q('[data-testid="cash-type-receivable"]')!);
    await setValue(q<HTMLInputElement>('[data-testid="cash-name-input"]')!, "করিম উদ্দিন");
    await setValue(q('[data-testid="cash-move-form"] input[type="number"]')!, "6000");
    await submit(q('[data-testid="cash-move-form"]')!);
    expect(q('[data-testid="cash-person-table"]')!.textContent).toContain("করিম উদ্দিন");
    expect(q('[data-testid="cash-person-table"]')!.textContent).toContain("১০০১");
    expect(q('[data-testid="receivable-cash-value"]')!.textContent).toContain(money(6000));

    // Search works with English "1001", Bengali "১০০১", and name
    await click(q('[data-testid="cash-view-out"]')!);
    await setValue(q<HTMLInputElement>('[data-testid="cash-search-input"]')!, "1001");
    expect(q('[data-testid="cash-person-table"]')!.textContent).toContain("মোহাম্মদ আলী বাদশা");
    await setValue(q<HTMLInputElement>('[data-testid="cash-search-input"]')!, "১০০১");
    expect(q('[data-testid="cash-person-table"]')!.textContent).toContain("মোহাম্মদ আলী বাদশা");
    await setValue(q<HTMLInputElement>('[data-testid="cash-search-input"]')!, "9999");
    expect(q('[data-testid="cash-person-table"]')!.textContent).not.toContain("মোহাম্মদ আলী বাদশা");
    await setValue(q<HTMLInputElement>('[data-testid="cash-search-input"]')!, "");

    // Open Badsha detail modal -> 4 entries timeline, ZERO delete buttons for Manager
    await click(q('[data-testid="cash-person-name-btn"]')!);
    const modal = q('[data-testid="cash-person-modal"]')!;
    expect(modal.textContent).toContain("মোহাম্মদ আলী বাদশা");
    expect(modal.textContent).toContain(money(25000));
    expect(modal.querySelectorAll('[data-testid="cash-person-timeline"] .due-timeline-row').length).toBe(4);
    expect(modal.querySelector('[data-testid="cash-person-delete-entry"]')).toBeNull();

    // Partial FIFO repayment: 12,000 -> hand cash increases from 45,000 (50000+5000-10000) to 57,000
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(45000));
    await setValue(q<HTMLInputElement>('[data-testid="cash-person-pay-input"]')!, "12000");
    await submit(q('[data-testid="cash-person-pay-form"]')!);
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(57000));
    expect(q('[data-testid="cash-move-totals"]')!.textContent).toContain(money(12000));
    expect(q('[data-testid="cash-person-modal"]')!.textContent).toContain(money(13000));

    // Remaining FIFO repayment: 13,000 -> settled "পরিশোধিত", stays in person list!
    await setValue(q<HTMLInputElement>('[data-testid="cash-person-pay-input"]')!, "13000");
    await submit(q('[data-testid="cash-person-pay-form"]')!);
    expect(q('[data-testid="cash-person-modal"]')!.textContent).toContain("পরিশোধিত");
    expect(q('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(70000));
    await click(q('[data-testid="cash-person-modal"] .modal-close-btn')!);
    expect(q('[data-testid="cash-person-table"]')!.textContent).toContain("মোহাম্মদ আলী বাদশা");
    expect(q('[data-testid="cash-person-table"]')!.textContent).toContain("পরিশোধিত");

    // Admin can delete an individual entry from the person modal
    await act(async () => { root.unmount(); });
    sessionStorage.setItem("dsp_session_role", "admin");
    root = await mount();
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
    await click(q('[data-testid="cash-person-name-btn"]')!);
    const adminDelBtn = q('[data-testid="cash-person-delete-entry"]')!;
    expect(adminDelBtn).not.toBeNull();
    await click(adminDelBtn);
    await setValue(q<HTMLInputElement>('input[placeholder="অ্যাডমিন পাসওয়ার্ড"]')!, localStorage.getItem("dsp_admin_pin") || "7788");
    await submit(q('input[placeholder="অ্যাডমিন পাসওয়ার্ড"]')!.closest("form")!);
    expect(q('[data-testid="cash-person-modal"]')!.textContent).toContain(money(15000)); // 25000 - 10000 deleted entry
    await act(async () => { root.unmount(); });
  });

  it("Smart Auto-Demo Mode: local-only entries & reset without Sheet; strictly locked with Sheet", async () => {
    await dbManager.clearEverything();
    localStorage.removeItem("dsp_demo_data_dirty");
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true, addon_due_ledger: true, monthly_tab: true }));
    syncEngine.setEndpointUrl("");
    sessionStorage.setItem("dsp_session_role", "guest");
    let root: ReturnType<typeof createRoot> | null = null;
    try {
      // 1. Unconnected guest -> Auto-Demo Mode enabled
      root = await mount();
      expect(q('[data-testid="demo-mode-banner"]')).not.toBeNull();
      expect(q('[data-testid="demo-reset-btn"]')).not.toBeNull();

      // Restricted tabs stay locked (🔒) even in Demo Mode
      expect(byText("button.tab-btn", "স্টক ও সামারি")?.textContent).toContain("🔒");
      expect(byText("button.tab-btn", "সিঙ্ক")?.textContent).toContain("🔒");

      // Sales Counter entry (500)
      const saleInput = q<HTMLInputElement>('input.pos-amount-input')!;
      expect(saleInput.disabled).toBe(false);
      await setValue(saleInput, "500");
      await submit(saleInput.closest("form")!);
      expect((await dbManager.getTodaySales()).reduce((s, r) => s + r.amount, 0)).toBe(500);
      expect(document.querySelectorAll(".btn-table-danger").length).toBe(0);

      // Daily Expense entry (100)
      await click(byText("button.tab-btn", "দৈনিক খরচ")!);
      const expInputs = Array.from(document.querySelectorAll<HTMLInputElement>('[data-testid="expense-form"] input'));
      expect(expInputs[0].disabled).toBe(false);
      await setValue(expInputs[0], "চা-নাস্তা");
      await setValue(expInputs[1], "100");
      await submit(q('[data-testid="expense-form"]')!);
      expect((await dbManager.getExpenseEntries()).filter((x) => !x.id.startsWith("OPN-") && !x.id.startsWith("OUT-")).length).toBe(1);
      expect(document.querySelectorAll(".btn-table-danger").length).toBe(0);

      // Product Purchase entry (300)
      await click(byText("button.tab-btn", "পণ্য ক্রয়")!);
      const purchaseAmt = q<HTMLInputElement>('input.text-blue-400')!;
      expect(purchaseAmt.disabled).toBe(false);
      await setValue(purchaseAmt, "300");
      await submit(purchaseAmt.closest("form")!);
      expect((await dbManager.getTodayPurchases()).reduce((s, r) => s + r.amount, 0)).toBe(300);
      expect(document.querySelectorAll(".btn-table-danger").length).toBe(0);

      // Due Ledger entry (200)
      await click(byText("button.tab-btn", "বাকি খাতা")!);
      const dueName = q<HTMLInputElement>('[data-testid="due-name-input"]')!;
      expect(dueName.disabled).toBe(false);
      await setValue(dueName, "ডেমো ক্রেতা");
      await setValue(q<HTMLInputElement>('[data-testid="due-amount-input"]')!, "200");
      await submit(dueName.closest("form")!);
      expect((await dbManager.getDueEntries()).reduce((s, r) => s + r.amount, 0)).toBe(200);
      expect(document.querySelectorAll(".btn-table-danger").length).toBe(0);

      // Cash Summary: Opening Cash (1000) & Cash Out (50)
      await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
      const opnInput = q<HTMLInputElement>('[data-testid="opening-form"] input')!;
      expect(opnInput.disabled).toBe(false);
      await setValue(opnInput, "1000");
      await submit(q('[data-testid="opening-form"]')!);
      await confirmLock();
      expect(q('[data-testid="opening-cash-view"]')!.textContent).toContain(money(1000));
      expect(q('[data-testid="opening-delete"]')).toBeNull();

      const outName = q<HTMLInputElement>('[data-testid="cash-name-input"]')!;
      const outAmt = q<HTMLInputElement>('[data-testid="cash-move-form"] input[type="number"]')!;
      await setValue(outName, "ডেমো মালিক");
      await setValue(outAmt, "50");
      await submit(q('[data-testid="cash-move-form"]')!);
      expect(q('[data-testid="cash-move-totals"]')!.textContent).toContain(money(50));
      expect(document.querySelectorAll(".btn-table-danger").length).toBe(0);
      expect(localStorage.getItem("dsp_demo_data_dirty")).toBe("1");

      // One-click Demo Reset clears all local demo entries & dirty flag
      await click(q('[data-testid="demo-reset-btn"]')!);
      expect(localStorage.getItem("dsp_demo_data_dirty")).toBeNull();
      expect((await dbManager.getTodaySales()).length).toBe(0);
      expect((await dbManager.getTodayPurchases()).length).toBe(0);
      expect((await dbManager.getDueEntries()).length).toBe(0);
      expect((await dbManager.getExpenseEntries()).length).toBe(0);
      await act(async () => { root!.unmount(); root = null; });

      // 2. Connected shop (with Sheet endpoint) -> guest stays 100% locked across all forms
      syncEngine.setEndpointUrl("b".repeat(44));
      root = await mount();
      expect(q('[data-testid="demo-mode-banner"]')).toBeNull();
      expect(q<HTMLInputElement>('input.pos-amount-input')!.disabled).toBe(true);
      await click(byText("button.tab-btn", "দৈনিক খরচ")!);
      expect(q<HTMLInputElement>('[data-testid="expense-form"] input')!.disabled).toBe(true);
      await click(byText("button.tab-btn", "পণ্য ক্রয়")!);
      expect(q<HTMLInputElement>('input.text-blue-400')!.disabled).toBe(true);
      await click(byText("button.tab-btn", "বাকি খাতা")!);
      expect(q<HTMLInputElement>('[data-testid="due-name-input"]')!.disabled).toBe(true);
      await click(byText("button.tab-btn", "ক্যাশ সামারী")!);
      expect(q('[data-testid="opening-form"]')).toBeNull();
      expect(q<HTMLInputElement>('[data-testid="cash-name-input"]')!.disabled).toBe(true);
    } finally {
      if (root) await act(async () => { root!.unmount(); });
      syncEngine.setEndpointUrl("");
      localStorage.removeItem("dsp_demo_data_dirty");
      sessionStorage.setItem("dsp_session_role", "manager");
    }
  });
});
