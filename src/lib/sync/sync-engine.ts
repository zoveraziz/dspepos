import { dbManager } from "../db/db-client";
import { TransactionRecord, DueRecord, ExpenseRecord } from "../db/types";
import { isExpenseId } from "../expense";
import { FeatureFlags, normalizeFeatureFlags } from "../features";

export type SyncState = "idle" | "syncing" | "offline" | "synced" | "error";

// A bare Google Sheet ID (the token in docs.google.com/spreadsheets/d/<THIS>/edit) vs.
// a full Apps Script Web App URL — same input box in the UI, auto-detected by shape, so
// existing shops on the legacy GAS backend are unaffected and new ones just paste a Sheet ID.
const SHEET_ID_PATTERN = /^[a-zA-Z0-9_-]{20,80}$/;

type BackendResult = {
  success?: boolean;
  error?: string;
  serverTime?: string;
  serverChanges?: unknown[];
  authConfig?: { managerPin?: string; adminPin?: string };
  featureFlags?: Record<string, unknown>;
  dueEntries?: unknown[];
  expenseEntries?: unknown[];
} | null;

class SyncEngine {
  private isRunning = false;
  private isClearing = false;
  private pendingResync = false;
  private syncEpoch = 0;
  private endpointUrl: string = "";
  private listeners: Set<(state: SyncState, message?: string) => void> = new Set();
  private lastSyncTime: string = "";
  private lastDuePullAt = 0;
  private lastExpensePullAt = 0;
  private featureWriteSeq = 0;
  private featureWriteInFlight = 0;
  private featureSaveChain: Promise<boolean> = Promise.resolve(true);

  constructor() {
    if (typeof window !== "undefined") {
      this.endpointUrl = localStorage.getItem("madhuban_gas_url") || "";
      this.lastSyncTime = localStorage.getItem("madhuban_last_sync_time") || "";

      window.addEventListener("online", () => {
        this.emit("idle", "অনলাইন পাওয়া গেছে, সিঙ্ক শুরু হচ্ছে...");
        this.triggerSync();
      });

      window.addEventListener("offline", () => {
        this.emit("offline", "অফলাইন মোড (লোকাল ডাটাবেজে সেভ হচ্ছে)");
      });

      window.addEventListener("focus", () => {
        if (navigator.onLine && !this.isRunning && this.endpointUrl) {
          this.triggerSync({ poll: true });
        }
      });

      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && navigator.onLine && !this.isRunning && this.endpointUrl) {
          this.triggerSync({ poll: true });
        }
      });

      // 15s, not 5s: every open shop polls this forever, and all shops share one Google
      // service account's 60-req/min quota (see readAuthAndFeatureFlags/ensureSheets
      // caching). At 5s this alone could exhaust the shared quota with just 1-2 shops
      // open at once; 15s leaves real headroom for several concurrent shops while still
      // feeling responsive. Focus/visibility/online events still sync immediately.
      setInterval(() => {
        if (navigator.onLine && !this.isRunning && this.endpointUrl) {
          this.triggerSync({ poll: true });
        }
      }, 15000);
    }
  }

  setEndpointUrl(url: string) {
    const next = url.trim();
    this.switchEndpoint(next);
    if (typeof window !== "undefined") {
      localStorage.setItem("madhuban_gas_url", this.endpointUrl);
    }
  }

  // Pointing the app at a DIFFERENT Sheet: the "changes since …" checkpoint and the pull timers
  // belonged to the old Sheet, so they start over (the new Sheet is read in full).
  private switchEndpoint(next: string) {
    if (next !== this.endpointUrl && this.endpointUrl) {
      this.lastSyncTime = "";
      this.lastDuePullAt = 0;
      this.lastExpensePullAt = 0;
      if (typeof window !== "undefined") {
        try {
          localStorage.removeItem("madhuban_last_sync_time");
        } catch {}
      }
      this.note(`sheet link changed (…${this.endpointUrl.slice(-6)} -> …${next.slice(-6)}): starting from a fresh checkpoint`);
    }
    this.endpointUrl = next;
  }

  // Two windows / tabs of the app share ONE local database. If the Sheet link was changed in one of
  // them, the other (still holding the old link in memory) kept syncing with the OLD Sheet and kept
  // "correcting" the shared database back to the old Sheet's rows — the numbers flipped every sync.
  // So every sync first adopts the link that is saved on this device.
  private adoptStoredEndpoint() {
    if (typeof window === "undefined") return;
    try {
      const stored = (localStorage.getItem("madhuban_gas_url") || "").trim();
      if (stored !== this.endpointUrl) this.switchEndpoint(stored);
    } catch {}
  }

  getEndpointUrl(): string {
    return this.endpointUrl;
  }

  /** which backend the saved link points to: "sheets" (a Sheet ID), "gas" (an Apps Script link) or "none" */
  getBackendMode(): "gas" | "sheets" | "none" {
    return this.backendMode();
  }

  hasEndpoint(): boolean {
    return Boolean(this.endpointUrl && this.endpointUrl.trim().length > 0);
  }

  private backendMode(): "gas" | "sheets" | "none" {
    if (!this.endpointUrl) return "none";
    if (this.endpointUrl.startsWith("https://script.google.com/")) return "gas";
    if (SHEET_ID_PATTERN.test(this.endpointUrl)) return "sheets";
    return "none";
  }

  // Single network entry point for both backends. The GAS path keeps its historical
  // proxy-then-direct-fetch fallback (script.google.com sometimes blocks server-to-server
  // calls from certain hosts); the Sheets-API path has no external endpoint to fall back to
  // — /api/sheets-sync IS the only hop, talking to Google's API with our own service account.
  private async callBackend(payload: Record<string, unknown>): Promise<BackendResult> {
    const mode = this.backendMode();

    if (mode === "sheets") {
      try {
        const res = await fetch("/api/sheets-sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sheetId: this.endpointUrl, payload }),
        });
        const json = await res.json().catch(() => null);
        return json;
      } catch (err) {
        console.warn("[SyncEngine] Sheets API call failed:", err);
        return null;
      }
    }

    if (mode === "gas") {
      try {
        const proxyRes = await fetch("/api/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpointUrl: this.endpointUrl, payload }),
        });
        if (proxyRes.ok) {
          return await proxyRes.json();
        }
      } catch (proxyErr) {
        console.warn("[SyncEngine] Proxy fetch error:", proxyErr);
      }

      try {
        const directRes = await fetch(this.endpointUrl, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify(payload),
        });
        return await directRes.json();
      } catch (directErr) {
        console.warn("[SyncEngine] Direct fetch fallback failed:", directErr);
        return null;
      }
    }

    return null;
  }

  subscribe(callback: (state: SyncState, message?: string) => void) {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  private applyAuthConfig(authConfig?: { managerPin?: string; adminPin?: string }) {
    if (!authConfig || typeof window === "undefined") return;
    const mPin = String(authConfig.managerPin || "").trim();
    const aPin = String(authConfig.adminPin || "").trim();
    const updated: { managerPin?: string; adminPin?: string } = {};

    if (mPin.length >= 4) {
      localStorage.setItem("dsp_manager_pin", mPin);
      updated.managerPin = mPin;
    }
    if (aPin.length >= 4) {
      localStorage.setItem("dsp_admin_pin", aPin);
      updated.adminPin = aPin;
    }

    if (updated.managerPin || updated.adminPin) {
      window.dispatchEvent(new CustomEvent("dsp-auth-config-updated", { detail: updated }));
    }
  }

  private applyFeatureFlags(rawFlags?: Record<string, unknown>) {
    if (!rawFlags || typeof rawFlags !== "object" || typeof window === "undefined") return;
    const normalized = normalizeFeatureFlags(rawFlags);
    try {
      localStorage.setItem("dsp_feature_flags", JSON.stringify(normalized));
    } catch {}
    window.dispatchEvent(new CustomEvent("dsp-feature-flags-updated", { detail: normalized }));
  }

  async updateRemoteFeatureFlags(flags: FeatureFlags, adminPin?: string): Promise<boolean> {
    const normalized = normalizeFeatureFlags(flags);
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("dsp_feature_flags", JSON.stringify(normalized));
      } catch {}
    }
    if (this.backendMode() === "none") return false;
    const pin = adminPin || (typeof window !== "undefined" ? localStorage.getItem("dsp_admin_pin") || "7788" : "");
    const mySeq = ++this.featureWriteSeq;
    this.featureWriteInFlight += 1;

    const runSave = async (): Promise<boolean> => {
      try {
        if (mySeq < this.featureWriteSeq) {
          return true;
        }
        const data = await this.callBackend({
          action: "UPDATE_FEATURES",
          featureFlags: normalized,
          adminPin: pin,
        });
        if (data?.featureFlags && mySeq === this.featureWriteSeq) {
          this.applyFeatureFlags(data.featureFlags);
        }
        return Boolean(data && data.success);
      } finally {
        this.featureWriteInFlight = Math.max(0, this.featureWriteInFlight - 1);
      }
    };

    const nextTask = this.featureSaveChain.then(runSave, runSave);
    this.featureSaveChain = nextTask.catch(() => false);
    return nextTask;
  }

  async updateRemotePasswords(managerPin: string, adminPin: string, currentAdminPin: string): Promise<boolean> {
    if (this.backendMode() === "none") return false;
    const data = await this.callBackend({
      action: "UPDATE_PASSWORDS",
      managerPin: managerPin.trim(),
      adminPin: adminPin.trim(),
      currentAdminPin: currentAdminPin.trim(),
    });
    if (data?.authConfig) {
      this.applyAuthConfig(data.authConfig);
    }
    return Boolean(data && data.success);
  }

  private emit(state: SyncState, message?: string) {
    this.listeners.forEach((cb) => cb(state, message));
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("madhuban-sync-event", {
          detail: { state, message, timestamp: new Date().toLocaleTimeString() },
        })
      );
    }
  }

  // A short in-memory diary of what the sync did (shown in "সমস্যা ধরার রিপোর্ট"): what was sent, what came
  // back, and every local row a Sheet snapshot removed or changed.
  private debugLog: string[] = [];
  private note(msg: string) {
    const t = new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Dhaka" });
    this.debugLog.push(`${t} ${msg}`);
    if (this.debugLog.length > 80) this.debugLog.shift();
  }
  getDebugLog(): string[] {
    return [...this.debugLog];
  }

  async triggerSync(opts: { poll?: boolean } = {}): Promise<boolean> {
    if (this.isClearing) return false;
    this.adoptStoredEndpoint();
    // Background polling is shared between all windows of the app on this device: if any window synced in the
    // last 12 seconds, skip (two windows polling doubled the Google Sheets read quota use — "Quota exceeded").
    // Explicit syncs (after saving something) are never throttled.
    if (opts.poll && typeof window !== "undefined") {
      try {
        const lastAt = Number(localStorage.getItem("dsp_last_sync_ts") || 0);
        if (lastAt && Date.now() - lastAt < 12000) return false;
      } catch {}
    }
    // Only ONE window/tab of the app may sync at a time (browser Web Locks). Two at once raced each other:
    // duplicate rows in the Sheet, and one window's older snapshot overwriting what the other just saved.
    const locks = typeof navigator !== "undefined" ? (navigator as unknown as { locks?: { request: (...a: unknown[]) => Promise<boolean> } }).locks : undefined;
    if (locks && typeof locks.request === "function") {
      return locks.request("dsp-epos-sync", { ifAvailable: true }, async (lock: unknown) => {
        if (!lock) {
          this.note("sync skipped: another window/tab of the app is syncing right now");
          return false;
        }
        return this.runSync();
      });
    }
    return this.runSync();
  }

  private async runSync(): Promise<boolean> {
    if (this.isClearing) return false;
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("dsp_last_sync_ts", String(Date.now()));
      } catch {}
    }
    if (this.isRunning) {
      this.pendingResync = true;
      return false;
    }
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      this.emit("offline", "অফলাইন মোড");
      return false;
    }

    if (!this.endpointUrl) {
      this.emit("idle", "গুগল শিট সিঙ্ক লিংক সেট করুন");
      return false;
    }

    this.isRunning = true;
    const myEpoch = this.syncEpoch;
    const seqBeforeSync = this.featureWriteSeq;
    this.emit("syncing", "গুগল শিটে সিঙ্ক হচ্ছে...");

    try {
      // Self-heal: a delta sync can only ever report changes made AFTER lastSyncTime, so it
      // can never recover records that already existed before that checkpoint. If local
      // storage has no active records at all (cleared by the browser, a prior bug, a new
      // device) while lastSyncTime still points at an old checkpoint, every future delta
      // reply looks correctly empty while real server data stays invisible forever. Detect
      // that gap here and force one full-snapshot resync to recover.
      if (this.lastSyncTime && !(await dbManager.hasAnyLocalRecords())) {
        this.lastSyncTime = "";
        if (typeof window !== "undefined") {
          localStorage.removeItem("madhuban_last_sync_time");
        }
      }

      // বাকি খাতা mutations only sync through the direct Sheets-API backend. On the legacy
      // Apps Script backend they stay pending locally (they must never be sent there: GAS
      // would record them as sales). Fetch extra so they can't crowd real sales out.
      const isSheets = this.backendMode() === "sheets";
      const isDueId = (m: { record_id: string }) => String(m.record_id || "").startsWith("DUE-");
      const isExpenseRid = (m: { record_id: string }) => isExpenseId(m.record_id);
      const pendingMutations = (await dbManager.getPendingMutations(250))
        .filter((m) => isSheets || (!isDueId(m) && !isExpenseRid(m)))
        .slice(0, 50);
      const mutationIds = pendingMutations.map((m) => m.mutation_id);

      // Pull the Sheet's বাকি_খাতা snapshot when the add-on is ON here and either we are
      // pushing due changes or it has been a while (each pull is one extra Sheets read).
      let dueFlagOn = false;
      try {
        dueFlagOn = Boolean(JSON.parse(localStorage.getItem("dsp_feature_flags") || "{}").addon_due_ledger);
      } catch {}
      const wantDue =
        isSheets &&
        (pendingMutations.some(isDueId) || (dueFlagOn && Date.now() - this.lastDuePullAt > 20000));

      // Same for the দৈনিক খরচ (expense) add-on and its খরচ_খাতা tab.
      let expenseFlagOn = false;
      try {
        expenseFlagOn = normalizeFeatureFlags(JSON.parse(localStorage.getItem("dsp_feature_flags") || "{}")).addon_expense;
      } catch {}
      const wantExpense =
        isSheets &&
        (pendingMutations.some(isExpenseRid) || (expenseFlagOn && Date.now() - this.lastExpensePullAt > 20000));

      const requestPayload = {
        action: "BATCH_SYNC",
        lastSyncTime: this.lastSyncTime,
        wantDue,
        wantExpense,
        mutations: pendingMutations.map((m) => {
          let parsedPayload: unknown = m.payload;
          let action = m.action;

          // Self-heal: If m.payload is missing/empty and m.action contains JSON string from previous bug
          if (
            (!parsedPayload || (typeof parsedPayload === "object" && Object.keys(parsedPayload as object).length === 0)) &&
            typeof action === "string" &&
            (action.startsWith("{") || action.includes("amount"))
          ) {
            try {
              parsedPayload = JSON.parse(action);
              action = (parsedPayload as { is_deleted?: unknown })?.is_deleted ? "DELETE" : "INSERT";
            } catch {}
          }

          while (typeof parsedPayload === "string") {
            try {
              parsedPayload = JSON.parse(parsedPayload);
            } catch {
              break;
            }
          }
          return {
            mutation_id: m.mutation_id,
            record_id: m.record_id,
            action: action || "INSERT",
            payload: parsedPayload || {},
          };
        }),
      };

      this.note(
        `sync: sending ${pendingMutations.length} change(s)${wantDue ? " +dues pull" : ""}${wantExpense ? " +cash/expense pull" : ""}` +
          (pendingMutations.length
            ? " [" + pendingMutations.slice(0, 8).map((m) => `${m.action[0]}:${String(m.record_id || "").slice(0, 8)}`).join(" ") + "]"
            : "")
      );
      const data = await this.callBackend(requestPayload);
      if (!data || !data.success) this.note(`sync FAILED: ${data?.error || "no/invalid answer from the server"}`);

      if (data && data.success) {
        // If a CLEAR_ALL_DATA happened while this sync was in flight, discard stale results!
        if (myEpoch !== this.syncEpoch || this.isClearing) {
          return false;
        }

        if (mutationIds.length > 0) {
          await dbManager.markMutationsSynced(mutationIds);
        }

        // Check if any new local inserts or deletes occurred while this sync was in flight
        const remainingPending = await dbManager.getPendingMutations(5000);
        const protectedInsertIds = new Set<string>();
        const protectedDeleteIds = new Set<string>();
        for (const rem of remainingPending) {
          const rid = String(rem.record_id || "").trim();
          if (!rid) continue;
          if (rem.action === "DELETE") {
            protectedDeleteIds.add(rid);
          } else {
            protectedInsertIds.add(rid);
          }
        }
        if (remainingPending.length > 0) {
          this.pendingResync = true;
        }

        if (Array.isArray(data.serverChanges)) {
          // this.lastSyncTime still holds the value SENT with this request (it's only
          // reassigned below, after this block) -- empty means the server replied with a
          // full snapshot rather than a delta, which is the only case where "this id is
          // absent from serverChanges" may be treated as "this id was deleted".
          await dbManager.reconcileServerSnapshot(
            data.serverChanges as TransactionRecord[],
            protectedInsertIds,
            protectedDeleteIds,
            !this.lastSyncTime || this.backendMode() === "gas"
          );
        }

        if (Array.isArray(data.dueEntries)) {
          // The Sheet is the source of truth for dues — except ids with a local change that
          // has not been pushed yet.
          const protectedDueIds = new Set(
            remainingPending.map((r) => String(r.record_id || "")).filter((id) => id.startsWith("DUE-"))
          );
          await dbManager.reconcileDueSnapshot(data.dueEntries as DueRecord[], protectedDueIds);
          this.lastDuePullAt = Date.now();
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("dsp-dues-updated"));
          }
        }

        if (Array.isArray(data.expenseEntries)) {
          const protectedExpenseIds = new Set(
            remainingPending.map((r) => String(r.record_id || "")).filter((id) => isExpenseId(id))
          );
          const rc = await dbManager.reconcileExpenseSnapshot(data.expenseEntries as ExpenseRecord[], protectedExpenseIds);
          const srv = data.expenseEntries as ExpenseRecord[];
          const distinct = new Set(srv.map((x) => x.id)).size;
          this.note(
            `pull: sheet has ${srv.length} row(s) (${distinct} different id) [${srv.slice(0, 10).map((x) => `${x.id.slice(0, 8)}:${x.amount}:${x.date.slice(5)}`).join(" ")}]; kept-pending ${protectedExpenseIds.size}` +
              (rc.removed.length ? `; REMOVED from phone: ${rc.removed.join(", ")}` : "") +
              (rc.changed.length ? `; CHANGED: ${rc.changed.join(", ")}` : "")
          );
          this.lastExpensePullAt = Date.now();
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("dsp-expenses-updated"));
          }
        }

        if (data.authConfig) {
          this.applyAuthConfig(data.authConfig);
        }

        if (data.featureFlags && this.featureWriteInFlight === 0 && seqBeforeSync === this.featureWriteSeq) {
          this.applyFeatureFlags(data.featureFlags);
        }

        this.lastSyncTime = data.serverTime || new Date().toISOString();
        if (typeof window !== "undefined") {
          localStorage.setItem("madhuban_last_sync_time", this.lastSyncTime);
        }

        this.emit("synced", `গুগল শিটে সিঙ্ক সম্পন্ন (${pendingMutations.length} এন্ট্রি)`);
        return true;
      } else {
        const finalError = data?.error || "সিঙ্ক এরর";
        this.emit("error", finalError);
        return false;
      }
    } catch (err: unknown) {
      console.warn("[SyncEngine] Sync error:", err);
      this.emit("error", "সার্ভার এরর বা নেটওয়ার্ক টাইমআউট");
      return false;
    } finally {
      this.isRunning = false;
      if (this.pendingResync && !this.isClearing) {
        this.pendingResync = false;
        setTimeout(() => {
          this.triggerSync();
        }, 120);
      }
    }
  }

  async clearRemoteAndLocalData(adminPin: string): Promise<boolean> {
    this.isClearing = true;
    this.pendingResync = false;
    this.syncEpoch += 1; // Invalidate any currently in-flight triggerSync()
    this.emit("syncing", "গুগল শিট ও লোকাল ডাটা পরিষ্কার করা হচ্ছে...");
    try {
      // The remote Google Sheet clear must be attempted (and confirmed) BEFORE wiping local
      // data. On the legacy GAS backend, BATCH_SYNC always returns the full sheet snapshot
      // regardless of lastSyncTime (it never actually filters by it) — so if local data were
      // wiped first and the remote clear then failed (wrong PIN, network error), the very next
      // periodic auto-sync would read the untouched sheet and silently resurrect everything
      // locally. The Sheets-API backend does filter real deltas, but keeping this ordering
      // costs nothing and stays safe under both backends.
      let remoteOk = true; // no endpoint configured => nothing remote to clear, trivially fine
      if (this.backendMode() !== "none") {
        const data = await this.callBackend({ action: "CLEAR_ALL_DATA", adminPin: adminPin.trim() });
        remoteOk = Boolean(data && data.success);
      }

      if (!remoteOk) {
        this.emit("error", "গুগল শিট থেকে ডাটা মুছে ফেলা যায়নি (ভুল পাসওয়ার্ড বা নেটওয়ার্ক সমস্যা) — লোকাল ডাটা অক্ষত রাখা হয়েছে।");
        return false;
      }

      // Remote clear confirmed (or no endpoint configured at all) -- now safe to clear local state.
      await dbManager.clearAllData();
      this.lastSyncTime = "";
      this.lastDuePullAt = 0;
      this.lastExpensePullAt = 0;
      if (typeof window !== "undefined") {
        localStorage.removeItem("madhuban_last_sync_time");
        localStorage.removeItem("dsp_opening_stock");
        window.dispatchEvent(new CustomEvent("dsp-dues-updated"));
        window.dispatchEvent(new CustomEvent("dsp-expenses-updated"));
      }
      this.emit("synced", "ডাটাবেজ ও গুগল শিট সম্পূর্ণ ফ্রেশ করা হয়েছে");
      return true;
    } catch (err: unknown) {
      console.warn("[SyncEngine] Clear error:", err);
      this.emit("error", "ডাটা ক্লিয়ার করতে সমস্যা হয়েছে");
      return false;
    } finally {
      this.isClearing = false;
    }
  }
}

export const syncEngine = new SyncEngine();
