// Homepage: only 3 cards for now (আজকের বিক্রি / আজকের পণ্য ক্রয় / আজকের মোট খরচ); the rest are hidden, not removed.
import { describe, it, expect, vi, beforeAll } from "vitest";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import ShowroomApp from "@/app/ShowroomApp";
import { dbManager } from "@/lib/db/db-client";
import { formatCurrency } from "@/lib/i18n";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const wait = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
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
const cards = () => Array.from(document.querySelectorAll<HTMLElement>(".kpi-card"));

describe("homepage cards", () => {
  beforeAll(async () => {
    await dbManager.init();
    (window as any).matchMedia ||= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
    (globalThis as any).fetch = vi.fn(async () => new Response("{}", { status: 500 }));
    sessionStorage.setItem("dsp_session_role", "manager");
  });

  it("default: the 4 basic cards (বিক্রি / পণ্য ক্রয় / মোট খরচ / আজকের ক্যাশ), with the new পণ্য ক্রয় name; numbers are right", async () => {
    await dbManager.clearEverything();
    await dbManager.clearDueEntries();
    await dbManager.addSale(1000);
    await dbManager.addPurchase(400, "mal");
    await dbManager.addExpense("ভাড়া", 150);
    localStorage.removeItem("dsp_show_home_extra_cards");
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_due_ledger: true }));
    const root = await mount();
    const c = cards();
    expect(c.length).toBe(4);
    expect(c[0].textContent).toContain("আজকের বিক্রি");
    expect(c[0].textContent).toContain(money(1000));
    expect(c[1].textContent).toContain("আজকের পণ্য ক্রয়");
    expect(c[1].textContent).not.toContain("মাল ক্রয়");
    expect(c[1].textContent).toContain(money(400));
    expect(c[2].textContent).toContain("আজকের মোট খরচ");
    expect(c[2].textContent).toContain(money(150));
    expect(c[3].textContent).toContain("আজকের ক্যাশ");
    expect(c[3].textContent).toContain(money(850)); // 1000 − 150
    expect(c[3].textContent).toContain("আজকের হ্যান্ড ক্যাশ");
    for (const hidden of ["kpi-cash-box", "kpi-opening-stock", "kpi-today-due", "kpi-hand-cash"]) {
      expect(document.querySelector(`[data-testid="${hidden}"]`)).toBeNull();
    }
    await act(async () => { root.unmount(); });
  });

  it("hidden, not removed: with the preview switch the other cards are back and their numbers are still calculated", async () => {
    localStorage.setItem("dsp_show_home_extra_cards", "1");
    const root = await mount();
    expect(cards().length).toBe(8); // + baki card (baki ON)
    expect(document.querySelector('[data-testid="kpi-today-cash"] .kpi-value')!.textContent).toContain(money(850)); // 1000 − 150
    expect(document.querySelector('[data-testid="kpi-drawer-cash"]')!.textContent).toContain(money(850)); // আজকের হ্যান্ড ক্যাশ = 850 − 0 taken out
    expect(document.querySelector('[data-testid="kpi-hand-cash"]')!.textContent).toContain(money(0)); // দোকান শুরুর হ্যান্ড ক্যাশ: no opening cash yet
    await act(async () => { root.unmount(); });
    localStorage.removeItem("dsp_show_home_extra_cards");
  });
});
