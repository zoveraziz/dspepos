import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { syncEngine } from "@/lib/sync/sync-engine";
import { dbManager } from "@/lib/db/db-client";
import { DEFAULT_FEATURE_FLAGS } from "@/lib/features";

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

// The engine schedules a follow-up sync 120 ms after a run that asked for one, and a
// background poll can also fire. If such a background sync is still in flight when the
// NEXT test calls triggerSync(), that call correctly returns false ("already running") and
// the test fails at random, depending on machine load. So after every test, wait until the
// engine is truly quiet (nothing running, nothing waiting to be re-run) before moving on.
async function waitForEngineIdle() {
  const eng = syncEngine as unknown as { isRunning: boolean; pendingResync: boolean };
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 150)); // longer than the 120 ms follow-up timer
    if (!eng.isRunning && !eng.pendingResync) return;
  }
}

afterEach(async () => {
  await waitForEngineIdle(); // (while the test's own fetch mock is still installed)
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

describe("full client scenario: a cashier's device across repeated real-world poll cycles (Sheets API backend)", () => {
  // End-to-end regression coverage for the production incident this was built to catch:
  // a cashier enters a sale, it syncs fine, but the app polls the server again ~15s later
  // (every open shop does, forever) and that second reply -- a delta with nothing new --
  // must never be read as "every record not in this reply was deleted". Drives the REAL
  // syncEngine against the REAL dbManager/IndexedDB, mocking only the network boundary, so
  // it exercises the exact integration path a real multi-poll session goes through instead
  // of a single isolated reconcile call.
  beforeEach(async () => {
    await dbManager.init();
    await dbManager.clearAllData();
    syncEngine.setEndpointUrl("1orZ075oGlP2EetMiCAMfpRETIpZzGr58Ye3Gl7rqr6w"); // Sheet-ID-shaped -> Sheets API path
  });

  it("a sale survives an immediate first sync AND a later poll cycle that returns no changes", async () => {
    const sale = await dbManager.addSale(500);

    // Cycle 1: server confirms the insert by echoing the record back, as the real
    // /api/sheets-sync route does after a successful BATCH_SYNC.
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          success: true,
          serverTime: new Date().toISOString(),
          serverChanges: [{ ...sale, is_deleted: 0 }],
        })
      )
    ) as unknown as typeof fetch;
    expect(await syncEngine.triggerSync()).toBe(true);
    expect((await dbManager.getTodaySales()).find((s) => s.id === sale.id)).toBeDefined();

    // Cycle 2 (~15s later in real life): nothing changed server-side, so the delta is
    // empty. This must NOT be read as "the sale is gone" -- that was the actual bug.
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({ success: true, serverTime: new Date().toISOString(), serverChanges: [] })
      )
    ) as unknown as typeof fetch;
    expect(await syncEngine.triggerSync()).toBe(true);
    expect((await dbManager.getTodaySales()).find((s) => s.id === sale.id)).toBeDefined();

    // Cycle 3, for good measure -- the bug compounded with every additional empty poll.
    expect(await syncEngine.triggerSync()).toBe(true);
    expect((await dbManager.getTodaySales()).find((s) => s.id === sale.id)).toBeDefined();
  });

  it("multiple sales entered across separate poll cycles all accumulate instead of being wiped by the next poll", async () => {
    const first = await dbManager.addSale(100);
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({ success: true, serverTime: new Date().toISOString(), serverChanges: [{ ...first, is_deleted: 0 }] })
      )
    ) as unknown as typeof fetch;
    await syncEngine.triggerSync();

    const second = await dbManager.addSale(200);
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({ success: true, serverTime: new Date().toISOString(), serverChanges: [{ ...second, is_deleted: 0 }] })
      )
    ) as unknown as typeof fetch;
    await syncEngine.triggerSync();

    // An idle poll with nothing new must not erase either earlier sale.
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse({ success: true, serverTime: new Date().toISOString(), serverChanges: [] }))
    ) as unknown as typeof fetch;
    await syncEngine.triggerSync();

    const todaySales = await dbManager.getTodaySales();
    expect(todaySales.find((s) => s.id === first.id)).toBeDefined();
    expect(todaySales.find((s) => s.id === second.id)).toBeDefined();
  });

  it("a genuine deletion (another device, explicit is_deleted:1 in the delta) still removes the record locally", async () => {
    const sale = await dbManager.addSale(300);
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({ success: true, serverTime: new Date().toISOString(), serverChanges: [{ ...sale, is_deleted: 0 }] })
      )
    ) as unknown as typeof fetch;
    await syncEngine.triggerSync();
    expect((await dbManager.getTodaySales()).find((s) => s.id === sale.id)).toBeDefined();

    // Another device deleted it; the delta carries that explicitly.
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({ success: true, serverTime: new Date().toISOString(), serverChanges: [{ ...sale, is_deleted: 1 }] })
      )
    ) as unknown as typeof fetch;
    await syncEngine.triggerSync();
    expect((await dbManager.getTodaySales()).find((s) => s.id === sale.id)).toBeUndefined();
  });

  it("self-heals when local storage is lost but the sync checkpoint survives (new device, reinstall, browser data clear)", async () => {
    const sale = await dbManager.addSale(500);

    // Cycle 1: normal first sync -- sets a non-empty lastSyncTime checkpoint, same as any
    // real sync. The server already has other history from before this device ever synced.
    const serverHistory = [
      { ...sale, is_deleted: 0 },
      {
        id: "DSP-OLD-RECORD",
        date: sale.date,
        time: "09:00:00",
        type: "SALE",
        amount: 999,
        serial_no: 0,
        notes: "",
        created_at: "2026-01-01T09:00:00.000Z",
        updated_at: "2026-01-01T09:00:00.000Z",
        is_deleted: 0,
      },
    ];
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(jsonResponse({ success: true, serverTime: new Date().toISOString(), serverChanges: serverHistory }))
    ) as unknown as typeof fetch;
    await syncEngine.triggerSync();
    expect((await dbManager.getTodaySales()).length).toBe(2);

    // Local storage is lost -- a browser data clear, a reinstall, a brand-new device
    // restoring from a backup of localStorage but not IndexedDB. The sync checkpoint
    // survives (it's a separate, smaller piece of state); the actual data does not.
    await dbManager.clearAllData();
    expect(await dbManager.hasAnyLocalRecords()).toBe(false);

    // Without the self-heal, this device would send its old (now orphaned) lastSyncTime,
    // the server would correctly reply with an empty delta (nothing changed since then),
    // and the full server history would stay permanently invisible on this device.
    let sentLastSyncTime: string | undefined;
    globalThis.fetch = vi.fn((_url: string, init: { body: string }) => {
      sentLastSyncTime = JSON.parse(init.body).payload.lastSyncTime;
      const isFullSnapshotRequest = !sentLastSyncTime;
      return Promise.resolve(
        jsonResponse({
          success: true,
          serverTime: new Date().toISOString(),
          serverChanges: isFullSnapshotRequest ? serverHistory : [],
        })
      );
    }) as unknown as typeof fetch;

    expect(await syncEngine.triggerSync()).toBe(true);
    expect(sentLastSyncTime).toBe(""); // self-heal must have reset the stale checkpoint before this request
    const recovered = await dbManager.getTodaySales();
    expect(recovered.length).toBe(2);
    expect(recovered.find((s) => s.id === sale.id)).toBeDefined();
    expect(recovered.find((s) => s.id === "DSP-OLD-RECORD")).toBeDefined();
  });

  it("does not force a full snapshot when local records genuinely exist (normal delta path is untouched)", async () => {
    const sale = await dbManager.addSale(500);
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        jsonResponse({ success: true, serverTime: new Date().toISOString(), serverChanges: [{ ...sale, is_deleted: 0 }] })
      )
    ) as unknown as typeof fetch;
    await syncEngine.triggerSync();

    let sentLastSyncTime: string | undefined;
    globalThis.fetch = vi.fn((_url: string, init: { body: string }) => {
      sentLastSyncTime = JSON.parse(init.body).payload.lastSyncTime;
      return Promise.resolve(jsonResponse({ success: true, serverTime: new Date().toISOString(), serverChanges: [] }));
    }) as unknown as typeof fetch;
    await syncEngine.triggerSync();

    expect(sentLastSyncTime).not.toBe(""); // real local data present -- must stay on the cheap delta path
  });

  it("serializes rapid updateRemoteFeatureFlags toggles and prevents stale responses from reverting newer flags", async () => {
    let resolveFirst!: (res: Response) => void;
    const firstPending = new Promise<Response>((r) => { resolveFirst = r; });
    const sentPayloads: any[] = [];
    let callNum = 0;

    globalThis.fetch = vi.fn((_url: string, init: { body: string }) => {
      callNum += 1;
      sentPayloads.push(JSON.parse(init.body));
      if (callNum === 1) return firstPending;
      return Promise.resolve(
        jsonResponse({
          success: true,
          featureFlags: { ...DEFAULT_FEATURE_FLAGS, purchase_itemized: true, opening_stock_itemized: true },
        })
      );
    }) as unknown as typeof fetch;

    const flags1 = { ...DEFAULT_FEATURE_FLAGS, purchase_itemized: true };
    const flags2 = { ...DEFAULT_FEATURE_FLAGS, purchase_itemized: true, opening_stock_itemized: true };

    const p1 = syncEngine.updateRemoteFeatureFlags(flags1, "7788");
    // Wait a microtask so p1 starts fetch #1 and sits in flight
    await Promise.resolve();
    const p2 = syncEngine.updateRemoteFeatureFlags(flags2, "7788");

    // Second write must queue behind first (fetch only called once so far)
    expect(callNum).toBe(1);

    // Resolve first call with stale flags1 (opening_stock_itemized still false)
    resolveFirst(jsonResponse({ success: true, featureFlags: flags1 }));
    const [ok1, ok2] = await Promise.all([p1, p2]);
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(callNum).toBe(2);
    expect(sentPayloads[1].payload.featureFlags.opening_stock_itemized).toBe(true);

    const saved = JSON.parse(localStorage.getItem("dsp_feature_flags") || "{}");
    expect(saved.purchase_itemized).toBe(true);
    expect(saved.opening_stock_itemized).toBe(true);
  });
});
