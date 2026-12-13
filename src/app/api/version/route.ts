// Which build is live right now. Open windows ask this once a minute and reload themselves when
// they are older than the live build (a window left open for hours otherwise keeps running old code).
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(
    { build: process.env.VERCEL_GIT_COMMIT_SHA || "" },
    { headers: { "Cache-Control": "no-store" } }
  );
}
