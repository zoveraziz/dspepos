// Clicks the REAL "WhatsApp-এ পাঠান" button under the sales counter and checks the message.
import { describe, it, expect, vi, beforeAll } from "vitest";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import ShowroomApp from "@/app/ShowroomApp";
import { dbManager } from "@/lib/db/db-client";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const wait = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function mount() {
  document.body.innerHTML = "";
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(React.createElement(ShowroomApp)); });
  await wait(400);
  return root;
}
// icon only (no text) and sits in the footer next to "Install App", not in the sales table header
function checkPlacement() {
  const btn = document.querySelector<HTMLElement>('[data-testid="whatsapp-summary-btn"]')!;
  expect(btn.closest("footer")).not.toBeNull();
  expect((btn.textContent || "").trim()).toBe("");
  expect(btn.querySelector("svg")).not.toBeNull();
  expect(btn.previousElementSibling?.className).toContain("footer-link-install");
  expect(document.querySelector(".table-header-total")).toBeNull();
}
async function sendAndRead(): Promise<string> {
  const open = vi.fn();
  (window as any).open = open;
  const btn = document.querySelector<HTMLElement>('[data-testid="whatsapp-summary-btn"]')!;
  expect(btn).not.toBeNull();
  checkPlacement();
  await act(async () => { btn.click(); });
  await wait(200);
  expect(open).toHaveBeenCalledTimes(1);
  const url = String(open.mock.calls[0][0]);
  return decodeURIComponent(url.split("text=")[1]);
}

describe("WhatsApp daily summary button (real component)", () => {
  beforeAll(async () => {
    await dbManager.init();
    (window as any).matchMedia ||= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as any;
    (globalThis as any).fetch = vi.fn(async () => new Response("{}", { status: 500 }));
    sessionStorage.setItem("dsp_session_role", "manager");
  });

  it("baki OFF → no baki lines; baki ON → baki lines added; expense/drawer always included", async () => {
    await dbManager.clearEverything();
    await dbManager.addSale(1000);
    await dbManager.addPurchase(400, "mal");
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: false, addon_due_ledger: false }));
    let root = await mount();
    let msg = await sendAndRead();
    expect(msg).toContain("আজকের মোট বিক্রি");
    expect(msg).toContain("হ্যান্ড ক্যাশ");
    expect(msg).not.toContain("বাকি");
    await act(async () => { root.unmount(); });

    await dbManager.addExpense("দোকান ভাড়া", 300);
    await dbManager.setOpeningCash(500);
    await dbManager.addLoanOut("মালিক", "বিকাশে নিলেন", 200);
    localStorage.setItem("dsp_feature_flags", JSON.stringify({ addon_expense: true, addon_due_ledger: true }));
    root = await mount();
    msg = await sendAndRead();
    expect(msg).toContain("আজকের মোট খরচ");
    expect(msg).toContain("• দোকান ভাড়া");
    expect(msg).toContain("শুরুর ক্যাশ");
    expect(msg).toContain("• মালিক — বিকাশে নিলেন");
    expect(msg).toContain("দোকান শুরুর হ্যান্ড ক্যাশ:* ৳500"); // নগদ 500, no পাওনা paid
    expect(msg).toContain("আজকের ক্যাশ:* ৳700"); // 1000 − 300
    expect(msg).toContain("আজকের হ্যান্ড ক্যাশ:* ৳500"); // 700 − 200
    expect(msg).toContain("নগদ বিক্রি");
    await act(async () => { root.unmount(); });
  });
});
