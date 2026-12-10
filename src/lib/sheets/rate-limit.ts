// Best-effort brute-force guard for PIN-protected actions (UPDATE_PASSWORDS,
// CLEAR_ALL_DATA, UPDATE_FEATURES). A 4-digit PIN is only 10,000 combinations, and
// without this, a script could try all of them against a serverless endpoint in well
// under a minute. In-memory only: it resets on a cold start and doesn't coordinate
// across concurrent instances, so it raises the bar rather than closing it completely —
// a real distributed limiter would need an external store (e.g. Redis), out of scope
// here. Keyed per sheetId, not per IP: that's the actual protection boundary (the
// shop whose PIN is being guessed), and IPs aren't reliably attributable behind proxies.

const MAX_ATTEMPTS = 5;
const WINDOW_MS = 5 * 60 * 1000;

interface AttemptRecord {
  count: number;
  windowStart: number;
}

const attempts = new Map<string, AttemptRecord>();

export function _resetRateLimitForTests() {
  attempts.clear();
}

function keyFor(sheetId: string, action: string): string {
  return `${sheetId}:${action}`;
}

export function checkRateLimit(sheetId: string, action: string): { allowed: boolean; retryAfterSec?: number } {
  const key = keyFor(sheetId, action);
  const rec = attempts.get(key);
  if (!rec) return { allowed: true };

  const elapsed = Date.now() - rec.windowStart;
  if (elapsed > WINDOW_MS) {
    attempts.delete(key);
    return { allowed: true };
  }
  if (rec.count >= MAX_ATTEMPTS) {
    return { allowed: false, retryAfterSec: Math.ceil((WINDOW_MS - elapsed) / 1000) };
  }
  return { allowed: true };
}

export function recordFailedAttempt(sheetId: string, action: string) {
  const key = keyFor(sheetId, action);
  const rec = attempts.get(key);
  const now = Date.now();
  if (!rec || now - rec.windowStart > WINDOW_MS) {
    attempts.set(key, { count: 1, windowStart: now });
  } else {
    rec.count += 1;
  }
}

export function recordSuccess(sheetId: string, action: string) {
  attempts.delete(keyFor(sheetId, action));
}
