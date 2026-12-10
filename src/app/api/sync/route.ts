import { NextRequest, NextResponse } from "next/server";
import { normalizeDate, normalizeTime, parseAmount } from "@/lib/sync/normalize";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

// This route is a deliberate CORS proxy to a shop-supplied Google Apps Script URL
// (the browser can't call script.google.com directly). That makes it inherently an
// open relay to *any* script.google.com endpoint, not just the caller's own shop --
// there's no way to scope it further without breaking the multi-tenant "bring your
// own sheet" design. These two checks only bound the blast radius of abuse (oversized
// bodies, garbage actions); they are not real authentication.
const ALLOWED_ACTIONS = new Set(["BATCH_SYNC", "CLEAR_ALL_DATA", "UPDATE_PASSWORDS", "UPDATE_FEATURES"]);
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2MB

// Off by default; only has any effect when a human/CI deliberately starts the server with
// ALLOW_LOCAL_SYNC_ENDPOINT_FOR_LOAD_TEST=1 (see scripts/load-test.js). Even then it only
// ever widens the allowlist to loopback addresses, never to an arbitrary host, so it cannot
// turn this into a broader open relay even if the env var were somehow set in production.
const ALLOW_LOCAL_TEST_ENDPOINT = process.env.ALLOW_LOCAL_SYNC_ENDPOINT_FOR_LOAD_TEST === "1";

function isAllowedEndpoint(url: string): boolean {
  if (url.startsWith("https://script.google.com/")) return true;
  return ALLOW_LOCAL_TEST_ENDPOINT && url.startsWith("http://127.0.0.1:");
}

export async function POST(req: NextRequest) {
  try {
    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return NextResponse.json({ success: false, error: "Request payload too large." }, { status: 413 });
    }

    const body = await req.json();
    const endpointUrl = typeof body.endpointUrl === "string" ? body.endpointUrl.trim() : "";
    if (!endpointUrl || !isAllowedEndpoint(endpointUrl)) {
      return NextResponse.json(
        { success: false, error: "গুগল শিট Apps Script লিংক সংযুক্ত করা হয়নি।" },
        { status: 400 }
      );
    }

    let payload = body.payload || body;
    if (!payload || typeof payload.action !== "string" || !ALLOWED_ACTIONS.has(payload.action)) {
      return NextResponse.json({ success: false, error: "Unknown or missing action." }, { status: 400 });
    }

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
