import { dbManager } from "../db/db-client";
import { TransactionRecord } from "../db/types";
import { FeatureFlags, normalizeFeatureFlags } from "../features";

export type SyncState = "idle" | "syncing" | "offline" | "synced" | "error";

class SyncEngine {
  private isRunning = false;
  private isClearing = false;
  private pendingResync = false;
  private syncEpoch = 0;
  private endpointUrl: string = "";
  private listeners: Set<(state: SyncState, message?: string) => void> = new Set();
  private lastSyncTime: string = "";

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
          this.triggerSync();
        }
      });

      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && navigator.onLine && !this.isRunning && this.endpointUrl) {
          this.triggerSync();
        }
      });

      setInterval(() => {
        if (navigator.onLine && !this.isRunning && this.endpointUrl) {
          this.triggerSync();
        }
      }, 5000);
    }
  }

  setEndpointUrl(url: string) {
    this.endpointUrl = url.trim();
    if (typeof window !== "undefined") {
      localStorage.setItem("madhuban_gas_url", this.endpointUrl);
    }
  }

  getEndpointUrl(): string {
    return this.endpointUrl;
  }

  hasEndpoint(): boolean {
    return Boolean(this.endpointUrl && this.endpointUrl.trim().length > 0);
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

  private applyFeatureFlags(rawFlags?: Record<string, any>) {
    if (!rawFlags || typeof rawFlags !== "object" || typeof window === "undefined") return;
    const normalized = normalizeFeatureFlags(rawFlags);
    try {
      localStorage.setItem("dsp_feature_flags", JSON.stringify(normalized));
    } catch {}
    window.dispatchEvent(new CustomEvent("dsp-feature-flags-updated", { detail: normalized }));
  }

  async updateRemoteFeatureFlags(flags: FeatureFlags): Promise<boolean> {
    const normalized = normalizeFeatureFlags(flags);
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("dsp_feature_flags", JSON.stringify(normalized));
      } catch {}
    }
    if (!this.endpointUrl) return false;
    const requestPayload = {
      action: "UPDATE_FEATURES",
      featureFlags: normalized,
    };
    try {
      const proxyRes = await fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpointUrl: this.endpointUrl,
          payload: requestPayload,
        }),
      });
      if (proxyRes.ok) {
        const resJson = await proxyRes.json();
        if (resJson && resJson.featureFlags) {
          this.applyFeatureFlags(resJson.featureFlags);
        }
        return Boolean(resJson && resJson.success);
      }
    } catch {}

    try {
      const directRes = await fetch(this.endpointUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(requestPayload),
      });
      const directJson = await directRes.json();
      if (directJson && directJson.featureFlags) {
        this.applyFeatureFlags(directJson.featureFlags);
      }
      return Boolean(directJson && directJson.success);
    } catch {
      return false;
    }
  }

  async updateRemotePasswords(managerPin: string, adminPin: string): Promise<boolean> {
    if (!this.endpointUrl) return false;
    const requestPayload = {
      action: "UPDATE_PASSWORDS",
      managerPin: managerPin.trim(),
      adminPin: adminPin.trim(),
    };
    try {
      const proxyRes = await fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpointUrl: this.endpointUrl,
          payload: requestPayload,
        }),
      });
      if (proxyRes.ok) {
        const resJson = await proxyRes.json();
        if (resJson && resJson.authConfig) {
          this.applyAuthConfig(resJson.authConfig);
        }
        return Boolean(resJson && resJson.success);
      }
    } catch {}

    try {
      const directRes = await fetch(this.endpointUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(requestPayload),
      });
      const directJson = await directRes.json();
      if (directJson && directJson.authConfig) {
        this.applyAuthConfig(directJson.authConfig);
      }
      return Boolean(directJson && directJson.success);
    } catch {
      return false;
    }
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

  async triggerSync(): Promise<boolean> {
    if (this.isClearing) return false;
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
    this.emit("syncing", "গুগল শিটে সিঙ্ক হচ্ছে...");

    try {
      const pendingMutations = await dbManager.getPendingMutations(50);
      const mutationIds = pendingMutations.map((m) => m.mutation_id);

      const requestPayload = {
        action: "BATCH_SYNC",
        lastSyncTime: this.lastSyncTime,
        mutations: pendingMutations.map((m) => {
          let parsedPayload: any = m.payload;
          let action = m.action;

          // Self-heal: If m.payload is missing/empty and m.action contains JSON string from previous bug
          if (
            (!parsedPayload || (typeof parsedPayload === "object" && Object.keys(parsedPayload).length === 0)) &&
            typeof action === "string" &&
            (action.startsWith("{") || action.includes("amount"))
          ) {
            try {
              parsedPayload = JSON.parse(action);
              action = parsedPayload.is_deleted ? "DELETE" : "INSERT";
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

      let data: any = null;
      let errorMsg = "";

      try {
        const proxyRes = await fetch("/api/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            endpointUrl: this.endpointUrl,
            payload: requestPayload,
          }),
        });
        if (proxyRes.ok) {
          data = await proxyRes.json();
        } else {
          try {
            const errJson = await proxyRes.json();
            errorMsg = errJson.error || `HTTP ${proxyRes.status}`;
          } catch {
            errorMsg = `HTTP ${proxyRes.status}`;
          }
        }
      } catch (proxyErr: any) {
        console.warn("[SyncEngine] Proxy fetch error:", proxyErr);
        errorMsg = proxyErr?.message || "Proxy request failed";
      }

      if (!data && this.endpointUrl) {
        try {
          const res = await fetch(this.endpointUrl, {
            method: "POST",
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: JSON.stringify(requestPayload),
          });
          data = await res.json();
        } catch (directErr) {
          console.warn("[SyncEngine] Direct fetch fallback failed:", directErr);
        }
      }

      if (data && data.success) {
        // If a CLEAR_ALL_DATA happened while this sync was in flight, discard stale results!
        if (myEpoch !== this.syncEpoch || this.isClearing) {
          return false;
        }

        if (mutationIds.length > 0) {
          await dbManager.markMutationsSynced(mutationIds);
        }

        // Check if any new local inserts or deletes occurred while this sync was in flight
        const remainingPending = await dbManager.getPendingMutations(200);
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
          await dbManager.reconcileServerSnapshot(
            data.serverChanges as TransactionRecord[],
            protectedInsertIds,
            protectedDeleteIds
          );
        }

        if (data.authConfig) {
          this.applyAuthConfig(data.authConfig);
        }

        if (data.featureFlags) {
          this.applyFeatureFlags(data.featureFlags);
        }

        this.lastSyncTime = data.serverTime || new Date().toISOString();
        if (typeof window !== "undefined") {
          localStorage.setItem("madhuban_last_sync_time", this.lastSyncTime);
        }

        this.emit("synced", `গুগল শিটে সিঙ্ক সম্পন্ন (${pendingMutations.length} এন্ট্রি)`);
        return true;
      } else {
        const finalError = data?.error || errorMsg || "সিঙ্ক এরর";
        this.emit("error", finalError);
        return false;
      }
    } catch (err: any) {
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

  async clearRemoteAndLocalData(): Promise<boolean> {
    this.isClearing = true;
    this.pendingResync = false;
    this.syncEpoch += 1; // Invalidate any currently in-flight triggerSync()
    this.emit("syncing", "গুগল শিট ও লোকাল ডাটা পরিষ্কার করা হচ্ছে...");
    try {
      // 1. Immediately clear local DB & outbox first (awaiting IndexedDB/SQLite completion)
      await dbManager.clearAllData();

      // 2. Clear remote Google Sheet if endpoint is configured
      if (this.endpointUrl) {
        const requestPayload = {
          action: "CLEAR_ALL_DATA",
        };
        let remoteOk = false;

        try {
          const proxyRes = await fetch("/api/sync", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              endpointUrl: this.endpointUrl,
              payload: requestPayload,
            }),
          });
          if (proxyRes.ok) {
            const resJson = await proxyRes.json();
            remoteOk = Boolean(resJson && resJson.success);
          }
        } catch (e) {
          console.warn("[SyncEngine] Proxy CLEAR_ALL_DATA failed, trying direct:", e);
        }

        if (!remoteOk) {
          try {
            const directRes = await fetch(this.endpointUrl, {
              method: "POST",
              headers: { "Content-Type": "text/plain;charset=utf-8" },
              body: JSON.stringify(requestPayload),
            });
            const directJson = await directRes.json();
            remoteOk = Boolean(directJson && directJson.success);
          } catch (directErr) {
            console.warn("[SyncEngine] Direct CLEAR_ALL_DATA failed:", directErr);
          }
        }
      }

      // 3. Ensure local DB stays completely clean after remote clear completes
      await dbManager.clearAllData();
      this.lastSyncTime = "";
      if (typeof window !== "undefined") {
        localStorage.removeItem("madhuban_last_sync_time");
        localStorage.removeItem("dsp_opening_stock");
      }
      this.emit("synced", "ডাটাবেজ ও গুগল শিট সম্পূর্ণ ফ্রেশ করা হয়েছে");
      return true;
    } catch (err: any) {
      console.warn("[SyncEngine] Clear error:", err);
      this.emit("error", "ডাটা ক্লিয়ার করতে সমস্যা হয়েছে");
      return false;
    } finally {
      this.isClearing = false;
    }
  }
}

export const syncEngine = new SyncEngine();
