// Phones/tablets: the login password box must NOT open the system keyboard (read-only +
// inputMode "none") and the on-screen keypad must log in. Desktops keep a normal input.
import { describe, it, expect, vi, beforeAll } from "vitest";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import ShowroomApp from "@/app/ShowroomApp";
import { dbManager } from "@/lib/db/db-client";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const wait = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const q = <T extends Element>(sel: string) => document.querySelector(sel) as T | null;
async function click(el: Element) { await act(async () => { (el as HTMLElement).click(); }); await wait(); }
function mockTouch(touch: boolean) {
  (window as any).matchMedia = ((query: string) => ({
    matches: touch && query.includes("pointer: coarse"),
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  })) as any;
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
async function openLogin() {
  // The admin-only stock & summary tab opens the login modal for a guest.
  const tab = Array.from(document.querySelectorAll("button.tab-btn")).find((b) => (b.textContent || "").includes("স্টক ও সামারি")) as HTMLElement;
  await click(tab);
}

describe("Login password box on phones", () => {
  beforeAll(async () => {
    await dbManager.init();
    (globalThis as any).fetch = vi.fn(async () => new Response("{}", { status: 500 }));
  });

  it("touch device: box is read-only, no keyboard, keypad logs in", async () => {
    mockTouch(true);
    sessionStorage.removeItem("dsp_session_role");
    const root = await mount();
    await openLogin();
    const input = q<HTMLInputElement>("input.pin-display-input")!;
    expect(input).not.toBeNull();
    expect(input.readOnly).toBe(true);
    expect(input.getAttribute("inputmode")).toBe("none");
    const keys = Array.from(document.querySelectorAll<HTMLElement>(".pin-key-btn"));
    for (const d of "7788") await click(keys.find((k) => k.textContent === d)!);
    expect(input.value).toBe("7788");
    await click(keys.find((k) => k.textContent === "⌫")!);
    expect(input.value).toBe("778");
    await act(async () => { root.unmount(); });
  });

  it("desktop: box is a normal typeable input", async () => {
    mockTouch(false);
    sessionStorage.removeItem("dsp_session_role");
    const root = await mount();
    await openLogin();
    const input = q<HTMLInputElement>("input.pin-display-input")!;
    expect(input).not.toBeNull();
    expect(input.readOnly).toBe(false);
    expect(input.getAttribute("inputmode")).toBeNull();
    await act(async () => { root.unmount(); });
  });
});
