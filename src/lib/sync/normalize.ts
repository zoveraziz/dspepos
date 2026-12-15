// Single source of truth for date/time/amount normalization shared between the
// browser DB layer (db-client.ts) and the server-side sync proxy (api/sync/route.ts).
//
// Previously these were two hand-copied implementations that had drifted (different
// "already normalized" regexes and different hour12 settings for the Date() fallback).
// Because data flows through BOTH layers for every sync (proxy normalizes serverChanges,
// then the client re-normalizes the same data again in reconcileServerSnapshot), a
// mismatch here causes a value normalized by one layer to be re-mangled by the other.
// This implementation is written to be idempotent: anything it emits is itself
// recognized as "already normalized" on a second pass.

export function extractDateFromId(id: unknown): string {
  const m = String(id || "").trim().match(/^(?:DUE-)?DSP-(\d{2})(\d{2})(\d{2})-[SPD]/i);
  if (!m) return "";
  const year = 2000 + parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
    return `${year}-${m[2]}-${m[3]}`;
  }
  return "";
}

const BN_DIGIT_CHARS = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];
function toAsciiDigitsStr(s: string): string {
  return s.replace(/[০-৯]/g, (ch) => {
    const idx = BN_DIGIT_CHARS.indexOf(ch);
    return idx >= 0 ? String(idx) : ch;
  });
}

export function normalizeDate(d: unknown, recordId?: unknown): string {
  const idDate = extractDateFromId(recordId);
  if (idDate) return idDate;
  if (d === null || d === undefined || d === "") return "";
  if (typeof d === "number" && Number.isFinite(d) && d >= 25000 && d <= 100000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(d) * 86400000).toISOString().slice(0, 10);
  }
  if (Object.prototype.toString.call(d) === "[object Date]" && !isNaN((d as Date).getTime())) {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Dhaka",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(d as Date);
    } catch {
      // fall through to string handling below
    }
  }
  const str = toAsciiDigitsStr(String(d)).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  if (/^\d{5}(\.\d+)?$/.test(str)) {
    const serial = parseFloat(str);
    if (serial >= 25000 && serial <= 100000) {
      return new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000).toISOString().slice(0, 10);
    }
  }
  const head = str.split(/[T\s]/)[0];
  const candidate = /^\d{1,4}[\/\-.]\d{1,2}[\/\-.]\d{1,4}$/.test(head) ? head : str;
  if (/^\d{4}-\d{2}-\d{2}$/.test(candidate)) return candidate;
  const parts = candidate.split(/[\/\-.]/);
  if (parts.length === 3) {
    if (parts[0].length === 4) return `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;
    if (parts[2].length === 4) {
      const a = parseInt(parts[0], 10);
      const b = parseInt(parts[1], 10);
      // If first part > 12, it is definitely DD/MM/YYYY; otherwise Google Sheets default US locale is MM/DD/YYYY
      if (a > 12) return `${parts[2]}-${parts[1].padStart(2, "0")}-${parts[0].padStart(2, "0")}`;
      if (b > 12) return `${parts[2]}-${parts[0].padStart(2, "0")}-${parts[1].padStart(2, "0")}`;
      return `${parts[2]}-${parts[0].padStart(2, "0")}-${parts[1].padStart(2, "0")}`;
    }
  }
  const dateObj = new Date(candidate);
  if (!isNaN(dateObj.getTime())) {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Dhaka",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(dateObj);
    } catch {
      const y = dateObj.getFullYear();
      const m = String(dateObj.getMonth() + 1).padStart(2, "0");
      const day = String(dateObj.getDate()).padStart(2, "0");
      return `${y}-${m}-${day}`;
    }
  }
  return str;
}

// Recognizes BOTH canonical 24h output (HH:MM:SS) and legacy/Sheets-display AM/PM
// formats as "already normalized" so a value is never reformatted twice.
const ALREADY_NORMALIZED_TIME = /^([01]?\d|2[0-3]):[0-5]\d(:[0-5]\d)?(\s?[AP]M)?$/i;

export function normalizeTime(t: unknown): string {
  if (!t) return "00:00:00";
  const str = String(t).trim();
  if (ALREADY_NORMALIZED_TIME.test(str)) return str;
  const d = new Date(str);
  if (!isNaN(d.getTime())) {
    try {
      return d
        .toLocaleTimeString("en-US", {
          timeZone: "Asia/Dhaka",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23",
        })
        .replace(/^24:/, "00:");
    } catch {
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    }
  }
  return str;
}

export function parseAmount(val: unknown): number {
  // NaN/Infinity are still typeof "number" and must not pass through: a crafted request
  // body like {"amount":1e400} parses to Infinity in standard JSON, which would otherwise
  // slip past every "amount <= 0" guard (any comparison against NaN/Infinity-the-wrong-way
  // is false) and poison a shop's cumulative purchase/sale totals permanently.
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  let s = String(val || "").trim();
  const bnDigits = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];
  for (let i = 0; i < 10; i++) {
    s = s.split(bnDigits[i]).join(String(i));
  }
  s = s.replace(/[^0-9.]/g, "");
  return parseFloat(s) || 0;
}
