import { describe, it, expect, afterEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { POST } from "@/app/api/sync/route";

type MockMutation = { mutation_id: string; record_id: string; action: string; payload: Record<string, unknown> };
type MockFetchResponse = { text: () => Promise<string> };
type MockFetch = (url: string, init?: { body?: string }) => Promise<MockFetchResponse>;

function mockFetch(fn: MockFetch) {
  globalThis.fetch = vi.fn(fn) as unknown as typeof fetch;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function postTo(body: unknown, extraHeaders: Record<string, string> = {}) {
  const payload = JSON.stringify(body);
  const req = new Request("http://localhost/api/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json", "content-length": String(Buffer.byteLength(payload)), ...extraHeaders },
    body: payload,
  });
  return POST(req as unknown as NextRequest);
}

const VALID_ENDPOINT = "https://script.google.com/macros/s/fake-deployment/exec";

describe("POST /api/sync", () => {
  it("rejects a non-script.google.com endpointUrl", async () => {
    const res = await postTo({ endpointUrl: "https://evil.example.com/steal", payload: { action: "BATCH_SYNC" } });
    expect(res.status).toBe(400);
  });

  it("rejects a missing endpointUrl", async () => {
    const res = await postTo({ payload: { action: "BATCH_SYNC" } });
    expect(res.status).toBe(400);
  });

  it("rejects a loopback endpointUrl by default (the local-test escape hatch is opt-in only, via env var, never ambient)", async () => {
    expect(process.env.ALLOW_LOCAL_SYNC_ENDPOINT_FOR_LOAD_TEST).not.toBe("1");
    const res = await postTo({ endpointUrl: "http://127.0.0.1:8901/exec", payload: { action: "BATCH_SYNC" } });
    expect(res.status).toBe(400);
  });

  it("rejects an action outside the allowlist (hardens the open proxy against abuse)", async () => {
    const res = await postTo({ endpointUrl: VALID_ENDPOINT, payload: { action: "DELETE_EVERYTHING_FOREVER" } });
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.success).toBe(false);
  });

  it("rejects a request with no action field at all", async () => {
    const res = await postTo({ endpointUrl: VALID_ENDPOINT, payload: {} });
    expect(res.status).toBe(400);
  });

  it("rejects an oversized request body before even parsing it", async () => {
    // "content-length" is a forbidden header name on a constructed Request/fetch call (the
    // Fetch spec strips it), so a real Request object can't simulate an inbound request
    // declaring a large body the way Vercel's runtime actually passes it through. A minimal
    // duck-typed request (only .headers.get and .json are used by the route) sidesteps that.
    const fakeReq = {
      headers: { get: (k: string) => (k === "content-length" ? String(3 * 1024 * 1024) : null) },
      json: async () => ({ endpointUrl: VALID_ENDPOINT, payload: { action: "BATCH_SYNC" } }),
    };
    const res = await POST(fakeReq as unknown as NextRequest);
    expect(res.status).toBe(413);
  });

  it("forwards an allowed action to the configured endpoint and returns its response", async () => {
    mockFetch(async (url) => {
      expect(String(url)).toBe(VALID_ENDPOINT);
      return { text: async () => JSON.stringify({ success: true, serverTime: "2026-01-01T00:00:00.000Z", serverChanges: [] }) };
    });

    const res = await postTo({ endpointUrl: VALID_ENDPOINT, payload: { action: "BATCH_SYNC", mutations: [] } });
    const body = await res.json();
    expect(body.success).toBe(true);
  });

  it("filters out mutations with a zero or negative amount before forwarding", async () => {
    let forwardedBody: { mutations: MockMutation[] } | null = null;
    mockFetch(async (_url, init) => {
      forwardedBody = JSON.parse(init?.body ?? "{}");
      return { text: async () => JSON.stringify({ success: true, serverTime: "x", serverChanges: [] }) };
    });

    await postTo({
      endpointUrl: VALID_ENDPOINT,
      payload: {
        action: "BATCH_SYNC",
        mutations: [
          { mutation_id: "m1", record_id: "r1", action: "INSERT", payload: { amount: 100, date: "2026-01-01", time: "10:00:00" } },
          { mutation_id: "m2", record_id: "r2", action: "INSERT", payload: { amount: 0, date: "2026-01-01", time: "10:00:00" } },
          { mutation_id: "m3", record_id: "r3", action: "INSERT", payload: { amount: -50, date: "2026-01-01", time: "10:00:00" } },
          { mutation_id: "m4", record_id: "r4", action: "DELETE", payload: { id: "r4" } },
        ],
      },
    });

    const ids = forwardedBody!.mutations.map((m) => m.mutation_id);
    expect(ids).toContain("m1");
    expect(ids).toContain("m4"); // deletes are never amount-filtered
    expect(ids).not.toContain("m2");
    expect(ids).not.toContain("m3");
  });

  it("sorts forwarded mutations chronologically by date/time/serial_no", async () => {
    let forwardedBody: { mutations: MockMutation[] } | null = null;
    mockFetch(async (_url, init) => {
      forwardedBody = JSON.parse(init?.body ?? "{}");
      return { text: async () => JSON.stringify({ success: true, serverTime: "x", serverChanges: [] }) };
    });

    await postTo({
      endpointUrl: VALID_ENDPOINT,
      payload: {
        action: "BATCH_SYNC",
        mutations: [
          { mutation_id: "late", record_id: "r2", action: "INSERT", payload: { amount: 10, date: "2026-01-02", time: "09:00:00", serial_no: 1 } },
          { mutation_id: "early", record_id: "r1", action: "INSERT", payload: { amount: 10, date: "2026-01-01", time: "09:00:00", serial_no: 1 } },
        ],
      },
    });

    expect(forwardedBody!.mutations.map((m) => m.mutation_id)).toEqual(["early", "late"]);
  });

  it("returns 502 when the upstream Apps Script responds with non-JSON (e.g. an HTML redirect page)", async () => {
    mockFetch(async () => ({ text: async () => "<html>not json</html>" }));
    const res = await postTo({ endpointUrl: VALID_ENDPOINT, payload: { action: "BATCH_SYNC", mutations: [] } });
    expect(res.status).toBe(502);
  });

  it("normalizes and filters serverChanges returned from upstream (drops invalid dates/non-positive amounts)", async () => {
    mockFetch(async () => ({
      text: async () =>
        JSON.stringify({
          success: true,
          serverTime: "x",
          serverChanges: [
            { id: "ok1", date: "03/25/2026", time: "10:00:00", amount: 100, is_deleted: 0 },
            { id: "bad-amount", date: "2026-01-01", time: "10:00:00", amount: 0, is_deleted: 0 },
            { id: "tombstone", date: "2026-01-01", time: "10:00:00", amount: 0, is_deleted: 1 },
          ],
        }),
    }));

    const res = await postTo({ endpointUrl: VALID_ENDPOINT, payload: { action: "BATCH_SYNC", mutations: [] } });
    const body = await res.json();
    const ids = body.serverChanges.map((c: { id: string }) => c.id);
    expect(ids).toContain("ok1");
    expect(ids).toContain("tombstone"); // tombstones are kept regardless of amount
    expect(ids).not.toContain("bad-amount");
    expect(body.serverChanges.find((c: { id: string }) => c.id === "ok1").date).toBe("2026-03-25");
  });
});
