import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { GAS_CODE_TEMPLATE } from "@/lib/gas-template";

export const dynamic = "force-dynamic";

const FALLBACK_SALT = "dsp-epos-super-admin-v1:";
const FALLBACK_HASH = "f4650775d72243ea58bfcf5c347ccf737d2067672a8fcad3c81b338c3ba4fef6";

function safeCompareStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a).digest();
  const hashB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function verifySuperAdminPassword(candidate: string): boolean {
  const envSecret = process.env.SUPER_ADMIN_PASSWORD?.trim();
  if (envSecret && envSecret.length > 0) {
    return safeCompareStrings(candidate, envSecret);
  }
  const candidateHash = crypto
    .createHash("sha256")
    .update(FALLBACK_SALT + candidate)
    .digest("hex");
  return safeCompareStrings(candidateHash, FALLBACK_HASH);
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const password = typeof body?.password === "string" ? body.password.trim() : "";

    if (!password) {
      return NextResponse.json(
        { success: false, error: "সুপার অ্যাডমিন পাসওয়ার্ড দিন।" },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    const isValid = verifySuperAdminPassword(password);
    if (!isValid) {
      return NextResponse.json(
        { success: false, error: "ভুল সুপার অ্যাডমিন পাসওয়ার্ড!" },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      );
    }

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
