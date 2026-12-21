// Homepage has no KPI cards (moved to ক্যাশ সামারী in a 2-row layout: Row 1 = Sales/Purchase/Expense, Row 2 = merged Cash+HandCash & Closing/Opening Cash).
import { describe, it, expect, vi, beforeAll } from "vitest";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import ShowroomApp from "@/app/ShowroomApp";
import { dbManager } from "@/lib/db/db-client";
import { formatCurrency } from "@/lib/i18n";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const wait = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const money = (n: number) => formatCurrency(n, "bn");
async function mount() {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(ShowroomApp)); });
  await wait(400);
  return root;
}
const click = async (el: Element) => {
  await act(async () => { (el as HTMLElement).click(); });
  await wait(80);
};
const byText = (sel: string, text: string) =>
  Array.from(document.querySelectorAll(sel)).find((e) => (e.textContent || "").includes(text)) as HTMLElement | undefined;

describe("homepage & Cash Summary 2-row cards", () => {
  beforeAll(async () => {
    await dbManager.init();
    (window as any).matchMedia ||= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
    (globalThis as any).fetch = vi.fn(async () => new Response("{}", { status: 500 }));
    sessionStorage.setItem("dsp_session_role", "manager");
  });

  it("homepage shows zero KPI cards (even if legacy preview flag is set), while ক্যাশ সামারী shows Row 1 (3 cards) + Row 2 (merged Cash & Closing/Opening)", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addSale(1000);
    await dbManager.addPurchase(400, "mal");
    await dbManager.addExpense("ভাড়া", 150);
    localStorage.setItem("dsp_show_home_extra_cards", "1");
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_due_ledger: true }));

    const root = await mount();
    // Homepage itself shows ZERO .kpi-section / .kpi-card elements
    expect(document.querySelector(".kpi-section")).toBeNull();
    expect(document.querySelectorAll(".kpi-card").length).toBe(0);

    // Navigate to ক্যাশ সামারী
    await click(byText("button.tab-btn", "ক্যাশ সামারী")!);

    const row1 = document.querySelector('[data-testid="cash-daily-overview-boxes"]')!;
    const row1Cards = Array.from(row1.querySelectorAll(".kpi-card"));
    expect(row1Cards.length).toBe(4);
    expect(row1Cards[0].textContent).toContain("আজকের বিক্রি");
    expect(row1Cards[0].textContent).toContain(money(1000));
    expect(row1Cards[1].textContent).toContain("আজকের ক্রয়");
    expect(row1Cards[1].textContent).toContain(money(400));
    expect(row1Cards[2].textContent).toContain("আজকের খরচ");
    expect(row1Cards[2].textContent).toContain(money(150));
    expect(row1Cards[3].textContent).toContain("আজকের বাকি বিক্রি");
    expect(row1Cards[3].textContent).toContain(money(0));

    const row2 = document.querySelector('[data-testid="today-cash-boxes"]')!;
    const row2Cards = Array.from(row2.querySelectorAll(".kpi-card"));
    expect(row2Cards.length).toBe(4);
    expect(document.querySelector('[data-testid="today-cash-box"]')!.textContent).toContain("আজকের ক্যাশ");
    expect(document.querySelector('[data-testid="today-cash-box"]')!.textContent).not.toContain("আজকের ক্যাশ ও হ্যান্ড ক্যাশ");
    expect(document.querySelector('[data-testid="today-hand-cash-box"]')!.textContent).toContain("আজকের হ্যান্ড ক্যাশ");
    expect(document.querySelector('[data-testid="today-cash-value"]')!.textContent).toContain(money(850));
    expect(document.querySelector('[data-testid="today-hand-cash-value"]')!.textContent).toContain(money(850));
    expect(document.querySelector('[data-testid="closing-opening-cash-box"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="closing-opening-hand-cash-box"]')).not.toBeNull();

    await act(async () => { root.unmount(); });
    localStorage.removeItem("dsp_show_home_extra_cards");
  });

  it("unified header menu (2 themes + role login/logout) & 3 primary tabs + 'আরও' dropdown work seamlessly", async () => {
    // Default (addon_due_ledger ON): 4 front direct tabs (Counter, Expense, Purchase, Due Ledger) + 'আরও'
    localStorage.removeItem("dsp_feature_flags");
    sessionStorage.setItem("dsp_session_role", "admin");
    const rootDefault = await mount();
    const defaultDirectTabs = Array.from(document.querySelectorAll(".tab-nav-inner > button.tab-btn"));
    expect(defaultDirectTabs.length).toBe(4);
    expect(defaultDirectTabs[3].textContent).toContain("বাকি খাতা");
    const defaultMoreMenu = document.querySelector('[data-testid="nav-more-menu"]')!;
    expect(defaultMoreMenu.textContent).not.toContain("বাকি খাতা");
    // Due Ledger switch lives inside Admin Options card
    await click(byText('[data-testid="nav-more-menu"] button.tab-btn', "সিঙ্ক")!);
    expect(document.querySelector('[data-testid="counter-options-card"] [data-testid="toggle-addon-due-ledger"]')).not.toBeNull();
    await act(async () => { rootDefault.unmount(); });

    // When Due Ledger is toggled OFF: 3 direct primary tabs (Counter, Expense, Purchase) + nav-more-btn dropdown trigger
    localStorage.setItem("dsp_epos_theme", "obsidian"); // legacy theme migrates cleanly to dark
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ purchase_tab: true, monthly_tab: true, addon_due_ledger: false }));
    sessionStorage.setItem("dsp_session_role", "manager");

    const root = await mount();
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

    const directTabs = Array.from(document.querySelectorAll(".tab-nav-inner > button.tab-btn"));
    expect(directTabs.length).toBe(3);
    expect(directTabs[0].textContent).toContain("সেলস কাউন্টার");
    expect(directTabs[1].textContent).toContain("দৈনিক খরচ");
    expect(directTabs[2].textContent).toContain("পণ্য ক্রয়");

    const moreMenu = document.querySelector('[data-testid="nav-more-menu"]')!;
    expect(moreMenu.getAttribute("data-open")).toBe("false");
    await click(document.querySelector('[data-testid="nav-more-btn"]')!);
    expect(moreMenu.getAttribute("data-open")).toBe("true");
    expect(moreMenu.textContent).toContain("ক্যাশ সামারী");
    expect(moreMenu.textContent).toContain("স্টক ও সামারি হিসাব");
    expect(moreMenu.textContent).toContain("সিঙ্ক");

    // Clicking secondary item navigates & closes dropdown
    await click(byText('[data-testid="nav-more-menu"] button.tab-btn', "ক্যাশ সামারী")!);
    expect(moreMenu.getAttribute("data-open")).toBe("false");
    expect(document.querySelector('[data-testid="nav-more-btn"]')!.className).toContain("tab-btn-active");

    // Header has unified menu button holding Manager/Admin/Logout + ONLY 2 themes (Dark & Light) + unified Language (no separate Number Format)
    expect(document.querySelector(".header-role-tabs")).toBeNull();
    expect(document.querySelector(".btn-theme-toggle")).toBeNull();
    await click(document.querySelector('[data-testid="header-menu-btn"]')!);
    const headerMenu = document.querySelector('[data-testid="header-menu-dropdown"]')!;
    expect(headerMenu).not.toBeNull();
    expect(headerMenu.textContent).toContain("ম্যানেজার");
    expect(headerMenu.textContent).toContain("অ্যাডমিন");
    expect(headerMenu.textContent).toContain("লগআউট");
    expect(headerMenu.textContent).not.toContain("সংখ্যার ফরম্যাট");
    expect(headerMenu.textContent).not.toContain("১২৩৪৫");
    expect(headerMenu.textContent).not.toContain("ফিনটেক প্রো");
    expect(headerMenu.textContent).not.toContain("রয়্যাল গোল্ড");

    // Unified Language Switch: English switches BOTH text and numbers to English; Bangla switches BOTH back to Bangla
    await click(document.querySelector('[data-testid="lang-opt-en"]')!);
    expect(document.querySelector('[data-testid="today-cash-value"]')!.textContent).toContain(formatCurrency(850, "en"));
    expect(document.querySelector(".tab-nav-inner")!.textContent).toContain("Sales Counter");

    await click(document.querySelector('[data-testid="header-menu-btn"]')!);
    await click(document.querySelector('[data-testid="lang-opt-bn"]')!);
    expect(document.querySelector('[data-testid="today-cash-value"]')!.textContent).toContain(formatCurrency(850, "bn"));

    await click(document.querySelector('[data-testid="header-menu-btn"]')!);
    await click(document.querySelector('[data-testid="theme-opt-light"]')!);
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(localStorage.getItem("dsp_epos_theme")).toBe("light");

    await click(document.querySelector('[data-testid="header-menu-btn"]')!);
    await click(document.querySelector('[data-testid="theme-opt-dark"]')!);
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

    await act(async () => { root.unmount(); });
  });
});
