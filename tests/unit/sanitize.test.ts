import { describe, it, expect } from "vitest";
import { escapeHtml } from "@/lib/sanitize";

describe("escapeHtml", () => {
  it("escapes the standard HTML-significant characters", () => {
    expect(escapeHtml(`<img src=x onerror=alert(1)>`)).toBe(
      "&lt;img src=x onerror=alert(1)&gt;"
    );
  });

  it("escapes quotes so attribute-context injection is also blocked", () => {
    expect(escapeHtml(`"><script>alert(1)</script>`)).toBe(
      "&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"
    );
  });

  it("handles ampersands without double-escaping", () => {
    expect(escapeHtml("Rahim & Co.")).toBe("Rahim &amp; Co.");
  });

  it("treats null/undefined as empty string", () => {
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(null)).toBe("");
  });

  it("round-trips plain Bengali text unchanged", () => {
    expect(escapeHtml("কাস্টমার #১")).toBe("কাস্টমার #১");
  });
});
