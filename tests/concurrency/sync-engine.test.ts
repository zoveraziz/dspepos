import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { syncEngine } from "@/lib/sync/sync-engine";

// Deliberately NOT using fake timers here: the dbManager -> fake-indexeddb chain that
// triggerSync() calls into schedules its IDBRequest callbacks via real timers/microtasks,
// which fake timers would block (every dbManager call would hang forever). These tests
// run in milliseconds, well under the singleton's internal 5s poll interval, so there's
// no real risk of that background poll firing mid-test.
//
// vi.stubGlobal("fetch", ...) doesn't reliably intercept calls in the happy-dom
// environment here (happy-dom's own window.fetch implementation still wins and attempts
// a real network request), so fetch is swapped out directly and restored by hand instead.
const originalFetch = globalThis.fetch;

beforeEach(() => {
  // happy-dom's navigator.onLine doesn't default to true the way a real online browser
  // does; triggerSync() treats offline as an immediate no-op, so force it for these tests.
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  syncEngine.setEndpointUrl("https://script.google.com/macros/s/fake-test-endpoint/exec");
});

afterEach(() => {
  syncEngine.setEndpointUrl("");
  globalThis.fetch = originalFetch;
});

function jsonResponse(body: unknown, ok = true) {
  return { ok, json: async () => body } as Response;
}

describe("syncEngine.triggerSync() concurrency and failure handling", () => {
  it("does nothing and reports idle when no endpoint is configured", async () => {
    syncEngine.setEndpointUrl("");
    const result = await syncEngine.triggerSync();
    expect(result).toBe(false);
  });

  it("a second triggerSync() call while one is already in flight does not start a parallel request", async () => {
    let callCount = 0;
    let resolveFirst!: (v: Response) => void;
    globalThis.fetch = vi.fn(() => {
      callCount++;
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ success: true, serverChanges: [], serverTime: new Date().toISOString() }));
    }) as unknown as typeof fetch;

    const firstCall = syncEngine.triggerSync();
    const secondCall = syncEngine.triggerSync(); // fired while the first is still awaiting its fetch

    const secondResult = await secondCall;
    expect(secondResult).toBe(false); // the second call must bail out immediately, not queue a real second request

    // firstCall's own chain (dbManager.getPendingMutations -> fetch) needs a few more event-loop
    // turns before it actually reaches the fetch call; wait for that rather than assuming it has
    // already happened by the time the (synchronously-resolving) secondCall settled.
    await vi.waitFor(() => expect(callCount).toBe(1));
    resolveFirst(jsonResponse({ success: true, serverChanges: [], serverTime: new Date().toISOString() }));
    await firstCall; // must actually complete, or isRunning leaks `true` into later tests
  });

  it("recovers on the next call after a network failure (retry works, isRunning is not left stuck)", async () => {
    // A failed proxy fetch is immediately followed by a direct-endpoint fallback fetch
    // within the SAME triggerSync() call, so a fully-failed call consumes two fetch
    // invocations before the next triggerSync() call gets to try again.
    globalThis.fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("network down")) // proxy attempt
      .mockRejectedValueOnce(new Error("network down")) // direct-endpoint fallback attempt
      .mockResolvedValueOnce(jsonResponse({ success: true, serverChanges: [], serverTime: new Date().toISOString() })) as unknown as typeof fetch;

    const firstResult = await syncEngine.triggerSync();
    expect(firstResult).toBe(false);

    const secondResult = await syncEngine.triggerSync();
    expect(secondResult).toBe(true);
  });

  it("treats a non-throwing failure response (success: false) as a failed sync, not a crash", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ success: false, error: "server busy" })) as unknown as typeof fetch;
    const result = await syncEngine.triggerSync();
    expect(result).toBe(false);
  });
});

describe("syncEngine backend auto-detection (legacy GAS URL vs. new Sheets API Sheet ID)", () => {
  it("routes a bare Sheet-ID-shaped endpoint to /api/sheets-sync, not the legacy GAS proxy", async () => {
    syncEngine.setEndpointUrl("1orZ075oGlP2EetMiCAMfpRETIpZzGr58Ye3Gl7rqr6w");
    let calledUrl = "";
    const captured: { body?: { sheetId: string; payload: { action: string } } } = {};
    globalThis.fetch = vi.fn((url: string, init: { body: string }) => {
      calledUrl = String(url);
      captured.body = JSON.parse(init.body);
      return Promise.resolve(jsonResponse({ success: true, serverChanges: [], serverTime: new Date().toISOString() }));
    }) as unknown as typeof fetch;

    const result = await syncEngine.triggerSync();
    expect(result).toBe(true);
    expect(calledUrl).toBe("/api/sheets-sync");
    expect(captured.body?.sheetId).toBe("1orZ075oGlP2EetMiCAMfpRETIpZzGr58Ye3Gl7rqr6w");
    expect(captured.body?.payload.action).toBe("BATCH_SYNC");
    expect(globalThis.fetch).toHaveBeenCalledTimes(1); // no GAS-style direct-fetch fallback for this backend
  });

  it("still routes a script.google.com endpoint to the legacy /api/sync proxy", async () => {
    syncEngine.setEndpointUrl("https://script.google.com/macros/s/fake-test-endpoint/exec");
    let calledUrl = "";
    globalThis.fetch = vi.fn((url: string) => {
      calledUrl = String(url);
      return Promise.resolve(jsonResponse({ success: true, serverChanges: [], serverTime: new Date().toISOString() }));
    }) as unknown as typeof fetch;

    await syncEngine.triggerSync();
    expect(calledUrl).toBe("/api/sync");
  });

  it("treats an unrecognizable endpoint string as unconfigured rather than crashing", async () => {
    syncEngine.setEndpointUrl("not a url and too short for a sheet id");
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
    const result = await syncEngine.triggerSync();
    expect(result).toBe(false);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
