import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { GAS_CODE_TEMPLATE } from "@/lib/gas-template";
import { checkRateLimit, recordFailedAttempt, recordSuccess } from "@/lib/sheets/rate-limit";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 16 * 1024; // 16KB

function safeCompareStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a).digest();
  const hashB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

// Fails closed: previously this fell back to a hardcoded hash baked into committed
// source (crackable offline by anyone with repo read access) whenever the env var
// wasn't set. Super Admin unlock must be refused, not silently backdoored, if the
// deployment hasn't configured a real secret.
function verifySuperAdminPassword(candidate: string): boolean | null {
  const envSecret = process.env.SUPER_ADMIN_PASSWORD?.trim();
  if (!envSecret) return null;
  return safeCompareStrings(candidate, envSecret);
}

export async function POST(req: NextRequest) {
  try {
    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return NextResponse.json(
        { success: false, error: "Request payload too large." },
        { status: 413, headers: { "Cache-Control": "no-store" } }
      );
    }

    const clientKey =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip")?.trim() ||
      "global";
    const rl = checkRateLimit(clientKey, "SUPER_ADMIN");
    if (!rl.allowed) {
      return NextResponse.json(
        { success: false, error: "অনেকবার ভুল সুপার অ্যাডমিন পাসওয়ার্ড দেওয়া হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন।" },
        { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(rl.retryAfterSec) } }
      );
    }

    const body = await req.json();
    const password = typeof body?.password === "string" ? body.password.trim() : "";

    if (!password) {
      return NextResponse.json(
        { success: false, error: "সুপার অ্যাডমিন পাসওয়ার্ড দিন।" },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    const isValid = verifySuperAdminPassword(password);
    if (isValid === null) {
      return NextResponse.json(
        { success: false, error: "Super Admin is not configured on this deployment (SUPER_ADMIN_PASSWORD missing)." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    if (!isValid) {
      recordFailedAttempt(clientKey, "SUPER_ADMIN");
      return NextResponse.json(
        { success: false, error: "ভুল সুপার অ্যাডমিন পাসওয়ার্ড!" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      );
    }

    recordSuccess(clientKey, "SUPER_ADMIN");
    return NextResponse.json(
      {
        success: true,
        unlocked: true,
        gasCode: GAS_CODE_TEMPLATE,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return NextResponse.json(
      { success: false, error: "সার্ভার যাচাইকরণে সমস্যা হয়েছে।" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
