import { NextRequest, NextResponse } from "next/server";

function parseAmount(val: any): number {
  if (typeof val === "number") return val;
  let s = String(val || "").trim();
  const bnDigits = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];
  for (let i = 0; i < 10; i++) {
    s = s.split(bnDigits[i]).join(String(i));
  }
  s = s.replace(/[^0-9.]/g, "");
  return parseFloat(s) || 0;
}

function extractDateFromId(id: any): string {
  const m = String(id || "").trim().match(/^DSP-(\d{2})(\d{2})(\d{2})-[SP]/i);
  if (!m) return "";
  const year = 2000 + parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
    return `${year}-${m[2]}-${m[3]}`;
  }
  return "";
}

function normalizeDate(d: any, recordId?: any): string {
  const idDate = extractDateFromId(recordId);
  if (idDate) return idDate;
  if (!d) return "";
  const str = String(d).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  const parts = str.split(/[\/\-.]/);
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
  const dateObj = new Date(str);
  if (!isNaN(dateObj.getTime())) {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Dhaka",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    return fmt.format(dateObj);
  }
  return str;
}

function normalizeTime(t: any): string {
  if (!t) return "00:00:00";
  const str = String(t).trim();
  if (/^\d{1,2}:\d{2}(:\d{2})?(\s?[AP]M)?$/i.test(str)) return str;
  const d = new Date(str);
  if (!isNaN(d.getTime())) {
    return d.toLocaleTimeString("en-US", {
      timeZone: "Asia/Dhaka",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    });
  }
  return str;
}

export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const endpointUrl = typeof body.endpointUrl === "string" ? body.endpointUrl.trim() : "";
    if (!endpointUrl || !endpointUrl.startsWith("https://script.google.com/")) {
      return NextResponse.json(
        { success: false, error: "গুগল শিট Apps Script লিংক সংযুক্ত করা হয়নি।" },
        { status: 400 }
      );
    }

    let payload = body.payload || body;

    // Normalize and unwrap mutations so Google Apps Script always receives clean objects
    if (payload && Array.isArray(payload.mutations)) {
      payload.mutations = payload.mutations
        .map((m: any) => {
          let p = m.payload;
          let act = m.action;

          // Self-heal: If p is missing/empty and m.action is a JSON string
          if (
            (!p || (typeof p === "object" && Object.keys(p).length === 0)) &&
            typeof act === "string" &&
            (act.startsWith("{") || act.includes("amount"))
          ) {
            try {
              p = JSON.parse(act);
              act = p.is_deleted ? "DELETE" : "INSERT";
            } catch {}
          }

          while (typeof p === "string") {
            try {
              p = JSON.parse(p);
            } catch {
              break;
            }
          }
          p = p || {};
          if (p.date || m.record_id) p.date = normalizeDate(p.date, m.record_id || p.id);
          if (p.time) p.time = normalizeTime(p.time);
          if (p.amount !== undefined) p.amount = parseAmount(p.amount);
          return {
            mutation_id: String(m.mutation_id || ""),
            record_id: String(m.record_id || ""),
            action: act || "INSERT",
            payload: p,
          };
        })
        .filter((m: any) => {
          // Never allow 0 or negative amount transactions to be inserted or updated
          if (m.action !== "DELETE") {
            const amt = Number(m.payload?.amount) || 0;
            if (amt <= 0) return false;
          }
          return true;
        });

      // Sort mutations chronologically so Google Apps Script always receives them in order
      payload.mutations.sort((a: any, b: any) => {
        const d1 = String(a.payload?.date || "");
        const d2 = String(b.payload?.date || "");
        if (d1 !== d2) return d1.localeCompare(d2);

        const t1 = String(a.payload?.time || "");
        const t2 = String(b.payload?.time || "");
        if (t1 !== t2) return t1.localeCompare(t2);

        const s1 = Number(a.payload?.serial_no) || 0;
        const s2 = Number(b.payload?.serial_no) || 0;
        return s1 - s2;
      });
    }

    const res = await fetch(endpointUrl, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=utf-8",
      },
      body: JSON.stringify(payload),
      redirect: "follow",
    });

    const text = await res.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      return NextResponse.json(
        {
          success: false,
          error: "Google Apps Script returned invalid response (possibly HTML/redirect error)",
          raw: text.substring(0, 300),
        },
        { status: 502 }
      );
    }

    // Filter and normalize serverChanges so dates are strictly YYYY-MM-DD
    if (data && Array.isArray(data.serverChanges)) {
      data.serverChanges = data.serverChanges
        .map((item: any) => {
          if (!item) return null;
          const cleanDate = normalizeDate(item.date, item.id);
          const cleanTime = normalizeTime(item.time);
          return {
            ...item,
            date: cleanDate,
            time: cleanTime,
            amount: parseAmount(item.amount),
            serial_no: Number(item.serial_no) || 0,
          };
        })
        .filter((item: any) => {
          if (!item) return false;
          if (item.is_deleted) return true;
          return item.amount > 0 && item.date && item.date.length === 10;
        });
    }

    return NextResponse.json(data);
  } catch (error: any) {
    console.error("[API Sync Proxy Error]:", error);
    return NextResponse.json(
      { success: false, error: error.message || "Failed to communicate with Google Sheet backend" },
      { status: 500 }
    );
  }
}
