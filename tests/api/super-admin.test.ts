import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { NextRequest } from "next/server";
import { POST } from "@/app/api/super-admin/route";
import { _resetRateLimitForTests } from "@/lib/sheets/rate-limit";

const ENV_KEY = "SUPER_ADMIN_PASSWORD";
const original = process.env[ENV_KEY];

beforeEach(() => {
  _resetRateLimitForTests();
});

afterEach(() => {
  _resetRateLimitForTests();
  if (original === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = original;
});

function postWith(password: unknown, ip = "127.0.0.1") {
  const req = new Request("http://localhost/api/super-admin", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({ password }),
  });
  return POST(req as unknown as NextRequest);
}

describe("POST /api/super-admin", () => {
  it("fails closed (503) when SUPER_ADMIN_PASSWORD is not configured, even with the old hardcoded fallback password", async () => {
    delete process.env[ENV_KEY];
    // This exact password/salt combination is the hardcoded fallback that used to be
    // baked into committed source (crackable offline by anyone with repo read access).
    // It must NOT work anymore under any circumstance.
    const res = await postWith("admin123");
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body.success).toBe(false);
  });

  it("rejects an incorrect password when the env secret is configured", async () => {
    process.env[ENV_KEY] = "correct-horse-battery-staple";
    const res = await postWith("wrong-password");
    const body = await res.json();
    expect(res.status).toBe(401);
    expect(body.success).toBe(false);
  });

  it("accepts the correct password when the env secret is configured", async () => {
    process.env[ENV_KEY] = "correct-horse-battery-staple";
    const res = await postWith("correct-horse-battery-staple");
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.unlocked).toBe(true);
    expect(typeof body.gasCode).toBe("string");
  });

  it("rejects an empty password", async () => {
    process.env[ENV_KEY] = "correct-horse-battery-staple";
    const res = await postWith("");
    expect(res.status).toBe(400);
  });

  it("never leaks timing information that trivially distinguishes 'close' from 'far' guesses (uses constant-time compare)", async () => {
    process.env[ENV_KEY] = "correct-horse-battery-staple";
    // Not a real timing-attack test (too noisy in CI), just confirms both near-miss and
    // wildly-wrong guesses are rejected the same way (401), not with different error codes.
    const close = await postWith("correct-horse-battery-staplx");
    const far = await postWith("zzzzzzzzzzzzzzzzzzzzzzzzzzzz");
    expect(close.status).toBe(401);
    expect(far.status).toBe(401);
  });

  it("rate-limits repeated failed password guesses (returns 429 with Retry-After after 5 failures)", async () => {
    process.env[ENV_KEY] = "correct-horse-battery-staple";
    for (let i = 0; i < 5; i++) {
      const res = await postWith(`bad-guess-${i}`, "203.0.113.10");
      expect(res.status).toBe(401);
    }
    const blocked = await postWith("correct-horse-battery-staple", "203.0.113.10");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);

    // Different client IP is not locked out
    const otherIp = await postWith("correct-horse-battery-staple", "203.0.113.20");
    expect(otherIp.status).toBe(200);
  });
});
