// User-controlled strings (shop name/subtitle/phone, purchase notes) get interpolated
// into innerHTML template strings in several places (table row rendering, print
// receipts/reports). Those bypass React's JSX auto-escaping, so anything rendered
// that way must be escaped here first to avoid stored XSS.
export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return ch;
    }
  });
}
