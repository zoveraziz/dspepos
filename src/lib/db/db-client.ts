import { TransactionRecord, DailySummaryRow, SyncMutation, DbTransactionStatement, DueRecord, ExpenseRecord } from "./types";
import { DB_SCHEMA_SQL } from "./schema";
import { normalizeDate, normalizeTime } from "../sync/normalize";
import { isCashSummaryId, keepCashSummarySql, cleanExpenseText, MAX_EXPENSE_DESC_LENGTH, MAX_STOCK_ITEM_DESC_LENGTH, CashEntryKind, KIND_PREFIX, makeOutText, buildLoans, retLoanId, repaymentId, buildReceivables, recvIdOfPayment, recvPaymentId, formatCashPersonLabel, resolveCashPersonCode } from "../expense";
import { cleanDueName, cleanDuePhone, cleanDueCode, resolveCustomerCode, remainingOf, isDueNote, makeDueNote, dueNameFromNote, legacyPaymentsFromNote, withPayment, DuePayment } from "../due-ledger";
import { buildSaleNote, parseSaleMeta, parsePurchaseMeta, saleProfit, cleanProductName, parseCostPrice, parseQuantity } from "../sale-meta";

const round2 = (n: number) => {
  const r = Math.round((n + Number.EPSILON) * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
};

class DatabaseManager {
  private worker: Worker | null = null;
  private dbId: string | null = null;
  private initPromise: Promise<void> | null = null;
  private messageCounter = 0;
  private pendingRequests = new Map<string, { resolve: (val: any) => void; reject: (err: any) => void }>();
  private isFallbackMode = false;
  private idb: IDBDatabase | null = null;
  // Serializes every mutating operation (addSale/addPurchase/deleteTransaction/
  // applyServerDeltas/reconcileServerSnapshot/clearAllData) within this tab. Without
  // this, addSale()'s read-then-write serial_no computation races under concurrent
  // calls (rapid double-submit, or a sale landing mid-sync-reconcile) and can hand
  // out duplicate serial numbers / interleave SQLite worker transactions.
  private mutationQueue: Promise<void> = Promise.resolve();

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(fn, fn);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._performInit();
    return this.initPromise;
  }

  private post(type: string, args: any = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.worker) return reject(new Error("Worker not initialized"));
      const messageId = `msg_${++this.messageCounter}_${Date.now()}`;

      const timeout = setTimeout(() => {
        if (this.pendingRequests.has(messageId)) {
          this.pendingRequests.delete(messageId);
          reject(new Error(`Worker request '${type}' timed out`));
        }
      }, 8000);

      this.pendingRequests.set(messageId, {
        resolve: (val) => {
          clearTimeout(timeout);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timeout);
          reject(err);
        },
      });

      this.worker.postMessage({
        type,
        messageId,
        dbId: this.dbId,
        args,
      });
    });
  }

  private async _performInit(): Promise<void> {
    if (typeof window === "undefined") return;

    try {
      const hasIsolation = window.crossOriginIsolated;
      const hasOPFS = typeof navigator !== "undefined" && "storage" in navigator && "getDirectory" in navigator.storage;

      if (!hasIsolation || !hasOPFS) {
        await this._initIndexedDBFallback();
        return;
      }

      this.worker = new Worker("/sqlite/sqlite3-worker1.mjs", { type: "module" });

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error("Timeout waiting for sqlite3 worker1-ready"));
        }, 3000);

        const onReady = (ev: MessageEvent) => {
          if (ev.data?.type === "sqlite3-api" && ev.data?.result === "worker1-ready") {
            clearTimeout(timeout);
            this.worker?.removeEventListener("message", onReady);
            resolve();
          }
        };

        this.worker!.addEventListener("message", onReady);
      });

      this.worker.onmessage = (ev: MessageEvent) => {
        const data = ev.data;
        if (!data) return;
        const { messageId, type, result, error } = data;
        if (messageId && this.pendingRequests.has(messageId)) {
          const handler = this.pendingRequests.get(messageId)!;
          this.pendingRequests.delete(messageId);
          if (type === "error") {
            handler.reject(new Error(result?.message || error || "SQLite Worker Error"));
          } else {
            handler.resolve(result);
          }
        }
      };

      const openRes = await this.post("open", {
        filename: "madhuban_showroom_v1.sqlite3",
        vfs: "opfs",
      });

      this.dbId = openRes.dbId;

      await this.post("exec", {
        sql: "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;",
      });

      await this.post("exec", {
        sql: DB_SCHEMA_SQL,
      });

      // Safe column upgrades for existing SQLite databases created before code/phone existed
      try { await this.post("exec", { sql: `ALTER TABLE due_entries ADD COLUMN code TEXT DEFAULT ''` }); } catch {}
      try { await this.post("exec", { sql: `ALTER TABLE due_entries ADD COLUMN phone TEXT DEFAULT ''` }); } catch {}

      console.log("[DB] SQLite3 WASM + OPFS Initialized successfully (0ms latency).");
    } catch (err) {
      console.warn("[DB] SQLite OPFS failed, activating Resilient IDB Engine:", err);
      if (this.worker) {
        try { this.worker.terminate(); } catch {}
        this.worker = null;
      }
      await this._initIndexedDBFallback();
    }
  }

  private async _initIndexedDBFallback(): Promise<void> {
    this.isFallbackMode = true;
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("madhuban_showroom_idb_v1", 3);
      request.onupgradeneeded = (e: any) => {
        const db = e.target.result as IDBDatabase;
        if (!db.objectStoreNames.contains("transactions")) {
          const store = db.createObjectStore("transactions", { keyPath: "id" });
          store.createIndex("date", "date", { unique: false });
          store.createIndex("type", "type", { unique: false });
        }
        if (!db.objectStoreNames.contains("due_entries")) {
          db.createObjectStore("due_entries", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("expense_entries")) {
          db.createObjectStore("expense_entries", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("sync_outbox")) {
          const store = db.createObjectStore("sync_outbox", { keyPath: "mutation_id" });
          store.createIndex("status", "status", { unique: false });
        }
      };
      request.onsuccess = (e: any) => {
        this.idb = e.target.result;
        console.log("[DB] Resilient IndexedDB fallback active.");
        resolve();
      };
      request.onerror = () => reject(request.error);
    });
  }

  async executeTransaction(statements: DbTransactionStatement[]): Promise<void> {
    await this.init();

    if (!this.isFallbackMode && this.worker && this.dbId) {
      await this.post("exec", { sql: "BEGIN IMMEDIATE TRANSACTION;" });
      try {
        for (const st of statements) {
          await this.post("exec", {
            sql: st.sql,
            bind: st.params || [],
          });
        }
        await this.post("exec", { sql: "COMMIT;" });
      } catch (e) {
        await this.post("exec", { sql: "ROLLBACK;" });
        throw e;
      }
      return;
    }

    if (this.idb) {
      return new Promise((resolve, reject) => {
        const tx = this.idb!.transaction(["transactions", "sync_outbox", "due_entries", "expense_entries"], "readwrite");
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);

        for (const st of statements) {
          const sql = st.sql.trim();
          if (sql.startsWith("INSERT INTO transactions")) {
            const p = st.params!;
            const amt = Number(p[4]) || 0;
            const dateStr = String(p[1] || "").trim();
            // Protect local store: never overwrite with 0 or missing date
            if (amt > 0 && dateStr.length >= 8) {
              const store = tx.objectStore("transactions");
              const recObj = {
                id: p[0],
                date: p[1],
                time: p[2],
                type: p[3],
                amount: amt,
                serial_no: Number(p[5]) || 0,
                notes: p[6] || "",
                created_at: p[7] || new Date().toISOString(),
                updated_at: p[8] || new Date().toISOString(),
                is_deleted: 0,
              };
              if (sql.includes("ON CONFLICT(id)")) {
                // Server delta upsert: never resurrect a locally deleted tombstone and never
                // overwrite a newer local edit (parity with SQLite updated_at >= guard).
                const getReq = store.get(p[0]);
                getReq.onsuccess = () => {
                  const existing = getReq.result;
                  if (existing && existing.is_deleted === 1) {
                    return;
                  }
                  if (
                    existing &&
                    existing.updated_at &&
                    recObj.updated_at &&
                    String(recObj.updated_at) < String(existing.updated_at)
                  ) {
                    return;
                  }
                  store.put(recObj);
                };
              } else {
                store.put(recObj);
              }
            }
          } else if (sql.startsWith("INSERT OR REPLACE INTO due_entries")) {
            const p = st.params!;
            tx.objectStore("due_entries").put({
              id: p[0], code: p[1], name: p[2], phone: p[3], amount: Number(p[4]) || 0, date: p[5], time: p[6], operator: p[7],
              sale_id: p[8], payments: p[9], created_at: p[10], updated_at: p[11],
            });
          } else if (sql.startsWith("INSERT OR REPLACE INTO expense_entries")) {
            const p = st.params!;
            tx.objectStore("expense_entries").put({
              id: p[0], description: p[1], amount: Number(p[2]) || 0, date: p[3], time: p[4], operator: p[5],
              created_at: p[6], updated_at: p[7],
            });
          } else if (sql.startsWith("DELETE FROM expense_entries WHERE id")) {
            tx.objectStore("expense_entries").delete(st.params![0]);
          } else if (sql.startsWith("DELETE FROM due_entries WHERE id")) {
            tx.objectStore("due_entries").delete(st.params![0]);
          } else if (sql.startsWith("INSERT INTO sync_outbox")) {
            const p = st.params!;
            let action = "INSERT";
            let payloadData: any = {};

            if (p.length === 3) {
              action = sql.includes("'DELETE'") ? "DELETE" : "INSERT";
              payloadData = p[2];
            } else if (p.length >= 4) {
              action = p[2];
              payloadData = p[3];
            }

            tx.objectStore("sync_outbox").put({
              mutation_id: p[0],
              record_id: p[1],
              action,
              payload: payloadData,
              status: "PENDING",
              retry_count: 0,
              created_at: this.nextTimestamp(),
            });
          } else if (sql.startsWith("DELETE FROM sync_outbox WHERE mutation_id IN")) {
            const matches = sql.match(/'([^']+)'/g);
            if (matches) {
              const outboxStore = tx.objectStore("sync_outbox");
              matches.forEach((m) => outboxStore.delete(m.replace(/'/g, "")));
            }
          } else if (sql.startsWith("UPDATE transactions SET notes =")) {
            const [newNotes, newUpdatedAt, recId] = st.params || [];
            if (recId) {
              const store = tx.objectStore("transactions");
              const req = store.get(recId);
              req.onsuccess = () => {
                if (req.result) {
                  req.result.notes = String(newNotes ?? "");
                  req.result.updated_at = String(newUpdatedAt || new Date().toISOString());
                  store.put(req.result);
                }
              };
            }
          } else if (sql.includes("transactions") && sql.includes("is_deleted = 1")) {
            const id = st.params && st.params.length > 1 ? st.params[1] : st.params?.[0];
            if (id) {
              const req = tx.objectStore("transactions").get(id);
              req.onsuccess = () => {
                if (req.result) {
                  req.result.is_deleted = 1;
                  tx.objectStore("transactions").put(req.result);
                }
              };
            }
          }
        }
      });
    }
  }

  async query<T = any>(sql: string, params: any[] = []): Promise<T[]> {
    await this.init();

    if (!this.isFallbackMode && this.worker && this.dbId) {
      const res = await this.post("exec", {
        sql,
        bind: params,
        rowMode: "object",
        resultRows: [],
      });
      return (res?.resultRows || []) as T[];
    }

    if (this.idb) {
      return new Promise((resolve) => {
        if (sql.includes("FROM expense_entries")) {
          const req = this.idb!.transaction("expense_entries", "readonly").objectStore("expense_entries").getAll();
          req.onsuccess = () => resolve(req.result as unknown as T[]);
        } else if (sql.includes("FROM due_entries")) {
          const req = this.idb!.transaction("due_entries", "readonly").objectStore("due_entries").getAll();
          req.onsuccess = () => resolve(req.result as unknown as T[]);
        } else if (sql.includes("FROM transactions")) {
          const tx = this.idb!.transaction("transactions", "readonly");
          const store = tx.objectStore("transactions");
          const req = store.getAll();
          req.onsuccess = () => {
            const keepDeleted = sql.includes("/*include-deleted*/");
            let list = (req.result as TransactionRecord[]).filter((r) => keepDeleted || !r.is_deleted);
            // Every current caller's SQL asks for ascending order (serial_no ASC / created_at ASC /
            // date ASC). This used to be hardcoded descending regardless of the query, which silently
            // reversed getTodaySales()/getTodayPurchases() on any browser using this fallback engine.
            list.sort(
              (a, b) =>
                (a.created_at || "").localeCompare(b.created_at || "") ||
                (Number(a.serial_no) || 0) - (Number(b.serial_no) || 0) ||
                String(a.id).localeCompare(String(b.id))
            );
            resolve(list as unknown as T[]);
          };
        } else if (sql.includes("FROM sync_outbox")) {
          const tx = this.idb!.transaction("sync_outbox", "readonly");
          const store = tx.objectStore("sync_outbox");
          const req = store.getAll();
          req.onsuccess = () => {
            const list = (req.result as SyncMutation[]).filter((m) => m.status === "PENDING");
            list.sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
            resolve(list as unknown as T[]);
          };
        } else {
          resolve([]);
        }
      });
    }

    return [];
  }

  // Strictly increasing ISO timestamps for new rows (sales, purchases, expenses, outbox rows),
  // so two things created in the same millisecond keep the order they were made in (lists
  // sorted by created_at, and the sync outbox replaying "add" before "delete").
  private lastOutboxTs = 0;
  private nextTimestamp(): string {
    const now = Date.now();
    this.lastOutboxTs = now > this.lastOutboxTs ? now : this.lastOutboxTs + 1;
    return new Date(this.lastOutboxTs).toISOString();
  }

  private generateShortId(type: "S" | "P" | "D", dateStr: string): string {
    const cleanDate = dateStr.replace(/-/g, "").slice(2);
    const randomSalt = Math.random().toString(36).substring(2, 7).toUpperCase();
    return `DSP-${cleanDate}-${type}${randomSalt}`;
  }

  // Quick Customer Sale (Just Amount, or optional product name & cost price!)
  // dueCustomer: when given, this is a "বাকি" (credit) sale — it is a normal SALE
  // (counts in today's sales) whose note carries the customer's name, which the Sheets
  // backend also copies into the "বাকি_খাতা" tab.
  async addSale(
    amount: number,
    operator: string = "ম্যানেজার",
    dueCustomer?: string,
    saleMeta?: { productName?: string; costPrice?: number | null; quantity?: number | null }
  ): Promise<TransactionRecord> {
    return this.serialize(async () => this._addSaleUnsafe(amount, operator, dueCustomer, saleMeta));
  }

  private async _addSaleUnsafe(
    amount: number,
    operator: string = "ম্যানেজার",
    dueCustomer?: string,
    saleMeta?: { productName?: string; costPrice?: number | null; quantity?: number | null }
  ): Promise<TransactionRecord> {
    const today = this.getTodayDateString();
    const todaySales = await this.getTodaySales();
    const maxSerial = todaySales.reduce((max, s) => Math.max(max, Number(s.serial_no) || 0), 0);
    const nextSerial = maxSerial + 1;

    const timeStr = this.getTodayTimeString();
    const nowIso = this.nextTimestamp();

    const cleanAmt = Number.isFinite(Number(amount)) ? round2(Number(amount)) : 0;

    const record: TransactionRecord = {
      id: this.generateShortId("S", today),
      date: today,
      time: timeStr,
      type: "SALE",
      amount: cleanAmt,
      serial_no: nextSerial,
      notes: dueCustomer
        ? makeDueNote(dueCustomer)
        : buildSaleNote(nextSerial, saleMeta?.productName, saleMeta?.costPrice, saleMeta?.quantity),
      operator: operator || "ম্যানেজার",
      created_at: nowIso,
      updated_at: nowIso,
      is_deleted: 0,
    };

    const mutationId = crypto.randomUUID();
    const payloadStr = JSON.stringify(record);

    const statements: DbTransactionStatement[] = [
      {
        sql: `INSERT INTO transactions (id, date, time, type, amount, serial_no, notes, created_at, updated_at) 
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          record.id,
          record.date,
          record.time,
          record.type,
          record.amount,
          record.serial_no,
          record.notes,
          record.created_at,
          record.updated_at,
        ],
      },
      {
        sql: `INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, 'INSERT', ?)`,
        params: [mutationId, record.id, payloadStr],
      },
    ];

    // A বাকি sale also creates its own, independent due record — in the SAME transaction,
    // so a sale and its due can never exist without each other at creation time.
    if (dueCustomer) {
      const existingDues = (await this.query<any>(`SELECT * FROM due_entries`)).map((r) => this.toDueRecord(r));
      const resolved = resolveCustomerCode(existingDues, dueCustomer, "");
      const due: DueRecord = {
        id: `DUE-${record.id}`,
        code: resolved.code,
        name: cleanDueName(dueCustomer),
        phone: resolved.phone,
        amount: record.amount,
        date: record.date,
        time: record.time,
        operator: record.operator || "ম্যানেজার",
        sale_id: record.id,
        payments: [],
        created_at: nowIso,
        updated_at: nowIso,
      };
      statements.push(...this.dueUpsertStatements(due, "INSERT"));
    }

    await this.executeTransaction(statements);
    return record;
  }

  // Fill or update optional product name & cost price on an existing non-due sale.
  // Security rule: sale amount never changes; Manager can only fill fields that are still blank
  // (once set, locked for Manager); Admin can edit any field anytime.
  async updateSaleMeta(
    saleId: string,
    update: { productName?: string; costPrice?: number | null; quantity?: number | null },
    role: "admin" | "manager"
  ): Promise<TransactionRecord | null> {
    return this.serialize(async () => {
      const all = await this.query<TransactionRecord>("SELECT * FROM transactions WHERE is_deleted = 0");
      const existing = all.find((r) => r.id === saleId && !r.is_deleted);
      if (!existing || existing.type !== "SALE" || isDueNote(existing.notes)) {
        return null;
      }

      const current = parseSaleMeta(existing.notes);
      const nextProduct =
        role === "admin"
          ? (update.productName !== undefined ? cleanProductName(update.productName) : current.productName)
          : (current.productName || cleanProductName(update.productName));

      const nextCost =
        role === "admin"
          ? (update.costPrice !== undefined ? parseCostPrice(update.costPrice) : current.costPrice)
          : (current.costPrice !== null ? current.costPrice : parseCostPrice(update.costPrice));

      const parsedQty = parseQuantity(update.quantity);
      const nextQty =
        role === "admin"
          ? (update.quantity !== undefined ? (parsedQty ?? 1) : current.quantity)
          : (current.productName || current.quantity > 1 ? current.quantity : (parsedQty ?? current.quantity));

      const nextNotes = buildSaleNote(existing.serial_no, nextProduct, nextCost, nextQty);
      const nowIso = this.nextTimestamp();
      const updatedRecord: TransactionRecord = {
        ...existing,
        notes: nextNotes,
        updated_at: nowIso,
      };

      await this.executeTransaction([
        {
          sql: "UPDATE transactions SET notes = ?, updated_at = ? WHERE id = ?",
          params: [nextNotes, nowIso, existing.id],
        },
        {
          sql: "INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, ?, ?)",
          params: [crypto.randomUUID(), existing.id, "UPDATE", JSON.stringify(updatedRecord)],
        },
      ]);

      return updatedRecord;
    });
  }

  // ---- দৈনিক খরচ (independent of sales / purchases / stock) -------------------------------

  private expenseUpsertSql = `INSERT OR REPLACE INTO expense_entries (id, description, amount, date, time, operator, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

  private expenseParams(e: ExpenseRecord): any[] {
    return [e.id, e.description, e.amount, e.date, e.time, e.operator, e.created_at, e.updated_at];
  }

  private toExpenseRecord(row: any): ExpenseRecord {
    return {
      id: String(row.id),
      description: String(row.description || ""),
      amount: Number(row.amount) || 0,
      date: String(row.date || ""),
      time: String(row.time || ""),
      operator: String(row.operator || ""),
      created_at: String(row.created_at || ""),
      updated_at: String(row.updated_at || ""),
    };
  }

  // Records an expense (row + the outbox mutation that syncs it, in one transaction).
  async addExpense(description: string, amount: number, operator: string = "ম্যানেজার"): Promise<ExpenseRecord | null> {
    return this.addCashEntry("EXPENSE", description, amount, operator);
  }

  // Any of the four kinds (expense / cash out of the drawer / returned to the drawer / opening cash).
  async addCashEntry(
    kind: CashEntryKind,
    description: string,
    amount: number,
    operator: string = "ম্যানেজার",
    idOverride?: string
  ): Promise<ExpenseRecord | null> {
    return this.serialize(async () => {
      const desc = cleanExpenseText(description, kind === "STOCK_ITEM" ? MAX_STOCK_ITEM_DESC_LENGTH : MAX_EXPENSE_DESC_LENGTH);
      const amt = Math.round((Number(amount) + Number.EPSILON) * 100) / 100;
      if (!desc || !Number.isFinite(amt) || amt <= 0) return null;
      const nowIso = this.nextTimestamp();
      const rec: ExpenseRecord = {
        id: idOverride ?? `${KIND_PREFIX[kind]}${crypto.randomUUID()}`,
        description: desc,
        amount: amt,
        date: this.getTodayDateString(),
        time: this.getTodayTimeString(),
        operator,
        created_at: nowIso,
        updated_at: nowIso,
      };
      await this.executeTransaction([
        { sql: this.expenseUpsertSql, params: this.expenseParams(rec) },
        {
          sql: `INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, ?, ?)`,
          params: [crypto.randomUUID(), rec.id, "INSERT", JSON.stringify({ kind: "EXPENSE", ...rec })],
        },
      ]);
      return rec;
    });
  }

  // ক্যাশ সামারী: money that left the drawer, with the person who took it ("নাম [#1001] ‖ বিবরণ").
  async addLoanOut(name: string, detail: string, amount: number, operator: string = "ম্যানেজার", explicitCode?: string): Promise<ExpenseRecord | null> {
    const who = cleanExpenseText(name);
    const amt = round2(Number(amount));
    if (!who || !Number.isFinite(amt) || amt <= 0) return null;
    return this.serialize(async () => {
      await this.init();
      const rows = await this.query<any>(`SELECT * FROM expense_entries`);
      const existing = rows.map((r) => this.toExpenseRecord(r));
      const code = resolveCashPersonCode(buildLoans(existing).loans, who, explicitCode);
      const desc = cleanExpenseText(makeOutText(who, detail, code), MAX_EXPENSE_DESC_LENGTH);
      if (!desc) return null;
      const nowIso = this.nextTimestamp();
      const rec: ExpenseRecord = {
        id: `${KIND_PREFIX.OUT}${crypto.randomUUID()}`,
        description: desc,
        amount: amt,
        date: this.getTodayDateString(),
        time: this.getTodayTimeString(),
        operator,
        created_at: nowIso,
        updated_at: nowIso,
      };
      await this.executeTransaction([
        { sql: this.expenseUpsertSql, params: this.expenseParams(rec) },
        {
          sql: `INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, ?, ?)`,
          params: [crypto.randomUUID(), rec.id, "INSERT", JSON.stringify({ kind: "EXPENSE", ...rec })],
        },
      ]);
      return rec;
    });
  }

  // "টাকা পাইছি": a (possibly partial) repayment against one OUT entry, dated today. Never more than
  // what is still owed; returns null when the entry is missing / already settled / amount too big.
  async addRepayment(outId: string, amount: number, operator: string = "ম্যানেজার"): Promise<ExpenseRecord | null> {
    const amt = round2(Number(amount));
    if (!Number.isFinite(amt) || amt <= 0) return null;
    const { loans } = buildLoans(await this.getExpenseEntries());
    const loan = loans.find((l) => l.id === outId);
    if (!loan || amt > loan.remaining + 0.0001) return null;
    return this.addCashEntry("RETURN", loan.name || loan.detail, amt, operator, repaymentId(outId, crypto.randomUUID()));
  }

  // Atomic FIFO lump-sum repayment across a person's open OUT entries (oldest entry settled first).
  async addPersonLoanRepayment(outIds: string[], amount: number, operator: string = "ম্যানেজার"): Promise<ExpenseRecord[] | null> {
    const amt = round2(Number(amount));
    if (!Number.isFinite(amt) || amt <= 0 || outIds.length === 0) return null;
    const idSet = new Set(outIds);
    return this.serialize(async () => {
      await this.init();
      const rows = await this.query<any>(`SELECT * FROM expense_entries`);
      const existing = rows.map((r) => this.toExpenseRecord(r));
      const createdAtById = new Map(existing.map((e) => [e.id, e.created_at || ""]));
      const { loans } = buildLoans(existing);
      const targets = loans
        .filter((l) => idSet.has(l.id) && l.remaining > 0.0001)
        .sort(
          (a, b) =>
            (a.date + " " + a.time).localeCompare(b.date + " " + b.time) ||
            (createdAtById.get(a.id) || "").localeCompare(createdAtById.get(b.id) || "") ||
            a.id.localeCompare(b.id)
        );
      const totalRem = round2(targets.reduce((s, l) => s + l.remaining, 0));
      if (targets.length === 0 || amt > totalRem + 0.0001) return null;

      const today = this.getTodayDateString();
      const timeStr = this.getTodayTimeString();
      const created: ExpenseRecord[] = [];
      const statements: DbTransactionStatement[] = [];
      let left = amt;
      for (const t of targets) {
        if (left <= 0.0001) break;
        const pay = round2(Math.min(left, t.remaining));
        if (pay <= 0) continue;
        const desc = cleanExpenseText(t.name || t.detail, MAX_EXPENSE_DESC_LENGTH);
        if (!desc) continue;
        const nowIso = this.nextTimestamp();
        const rec: ExpenseRecord = {
          id: repaymentId(t.id, crypto.randomUUID()),
          description: desc,
          amount: pay,
          date: today,
          time: timeStr,
          operator,
          created_at: nowIso,
          updated_at: nowIso,
        };
        created.push(rec);
        statements.push(
          { sql: this.expenseUpsertSql, params: this.expenseParams(rec) },
          {
            sql: `INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, ?, ?)`,
            params: [crypto.randomUUID(), rec.id, "INSERT", JSON.stringify({ kind: "EXPENSE", ...rec })],
          }
        );
        left = round2(left - pay);
      }
      if (created.length === 0) return null;
      await this.executeTransaction(statements);
      return created;
    });
  }

  // শুরুর পাওনা: money someone owes the shop at the start (e.g. "মাসুদ সাহেব [#1001]" 50,000).
  async addReceivable(name: string, amount: number, operator: string = "ম্যানেজার", explicitCode?: string): Promise<ExpenseRecord | null> {
    const who = cleanExpenseText(name).replace(/‖/g, " ").trim().slice(0, 40);
    const amt = round2(Number(amount));
    if (!who || !Number.isFinite(amt) || amt <= 0) return null;
    return this.serialize(async () => {
      await this.init();
      const rows = await this.query<any>(`SELECT * FROM expense_entries`);
      const existing = rows.map((r) => this.toExpenseRecord(r));
      const code = resolveCashPersonCode(buildReceivables(existing), who, explicitCode);
      const desc = cleanExpenseText(formatCashPersonLabel(who, code), MAX_EXPENSE_DESC_LENGTH);
      if (!desc) return null;
      const nowIso = this.nextTimestamp();
      const rec: ExpenseRecord = {
        id: `${KIND_PREFIX.RECV}${crypto.randomUUID()}`,
        description: desc,
        amount: amt,
        date: this.getTodayDateString(),
        time: this.getTodayTimeString(),
        operator,
        created_at: nowIso,
        updated_at: nowIso,
      };
      await this.executeTransaction([
        { sql: this.expenseUpsertSql, params: this.expenseParams(rec) },
        {
          sql: `INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, ?, ?)`,
          params: [crypto.randomUUID(), rec.id, "INSERT", JSON.stringify({ kind: "EXPENSE", ...rec })],
        },
      ]);
      return rec;
    });
  }

  // "টাকা পাইছি" against one শুরুর পাওনা: a (possibly partial) payment dated today; never above what is left.
  async addReceivablePayment(rcvId: string, amount: number, operator: string = "ম্যানেজার"): Promise<ExpenseRecord | null> {
    const amt = round2(Number(amount));
    if (!Number.isFinite(amt) || amt <= 0) return null;
    const item = buildReceivables(await this.getExpenseEntries()).find((r) => r.id === rcvId);
    if (!item || amt > item.remaining + 0.0001) return null;
    return this.addCashEntry("RECV_PAY", item.name, amt, operator, recvPaymentId(rcvId, crypto.randomUUID()));
  }

  // Atomic FIFO lump-sum repayment across a person's open RCV entries (oldest entry settled first).
  async addPersonReceivablePayment(rcvIds: string[], amount: number, operator: string = "ম্যানেজার"): Promise<ExpenseRecord[] | null> {
    const amt = round2(Number(amount));
    if (!Number.isFinite(amt) || amt <= 0 || rcvIds.length === 0) return null;
    const idSet = new Set(rcvIds);
    return this.serialize(async () => {
      await this.init();
      const rows = await this.query<any>(`SELECT * FROM expense_entries`);
      const existing = rows.map((r) => this.toExpenseRecord(r));
      const createdAtById = new Map(existing.map((e) => [e.id, e.created_at || ""]));
      const receivables = buildReceivables(existing);
      const targets = receivables
        .filter((r) => idSet.has(r.id) && r.remaining > 0.0001)
        .sort(
          (a, b) =>
            (a.date + " " + a.time).localeCompare(b.date + " " + b.time) ||
            (createdAtById.get(a.id) || "").localeCompare(createdAtById.get(b.id) || "") ||
            a.id.localeCompare(b.id)
        );
      const totalRem = round2(targets.reduce((s, r) => s + r.remaining, 0));
      if (targets.length === 0 || amt > totalRem + 0.0001) return null;

      const today = this.getTodayDateString();
      const timeStr = this.getTodayTimeString();
      const created: ExpenseRecord[] = [];
      const statements: DbTransactionStatement[] = [];
      let left = amt;
      for (const t of targets) {
        if (left <= 0.0001) break;
        const pay = round2(Math.min(left, t.remaining));
        if (pay <= 0) continue;
        const desc = cleanExpenseText(t.name, MAX_EXPENSE_DESC_LENGTH);
        if (!desc) continue;
        const nowIso = this.nextTimestamp();
        const rec: ExpenseRecord = {
          id: recvPaymentId(t.id, crypto.randomUUID()),
          description: desc,
          amount: pay,
          date: today,
          time: timeStr,
          operator,
          created_at: nowIso,
          updated_at: nowIso,
        };
        created.push(rec);
        statements.push(
          { sql: this.expenseUpsertSql, params: this.expenseParams(rec) },
          {
            sql: `INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, ?, ?)`,
            params: [crypto.randomUUID(), rec.id, "INSERT", JSON.stringify({ kind: "EXPENSE", ...rec })],
          }
        );
        left = round2(left - pay);
      }
      if (created.length === 0) return null;
      await this.executeTransaction(statements);
      return created;
    });
  }

  // Sets the opening cash (শুরুর ক্যাশ). There is only ever one; setting it again replaces it.
  async setOpeningCash(amount: number, operator: string = "ম্যানেজার"): Promise<ExpenseRecord | null> {
    const amt = Math.round((Number(amount) + Number.EPSILON) * 100) / 100;
    if (!Number.isFinite(amt) || amt <= 0) return null;
    // one persistent opening cash (it is not per-day any more): replace any earlier one
    const old = (await this.getExpenseEntries()).filter((x) => x.id.startsWith(KIND_PREFIX.OPENING));
    for (const o of old) await this.deleteExpense(o.id);
    return this.addCashEntry("OPENING", "শুরুর ক্যাশ", amt, operator);
  }

  // শুরুর স্টক MRP (opening stock): one persistent value, stored with the other Sheet-synced entries
  // so every phone sees the same number. Setting it again replaces it; 0 clears it.
  async setOpeningStock(amount: number, operator: string = "অ্যাডমিন"): Promise<ExpenseRecord | null> {
    const amt = Math.round((Number(amount) + Number.EPSILON) * 100) / 100;
    if (!Number.isFinite(amt) || amt < 0) return null;
    const currentMonth = this.getTodayDateString().slice(0, 7);
    const old = (await this.getExpenseEntries()).filter(
      (x) => x.id.startsWith(KIND_PREFIX.STOCK) && String(x.date || "").startsWith(currentMonth)
    );
    for (const o of old) await this.deleteExpense(o.id);
    if (amt === 0) return null;
    return this.addCashEntry("STOCK", "শুরুর স্টক MRP", amt, operator);
  }

  async addOpeningStockItem(description: string, totalCost: number, operator: string = "অ্যাডমিন"): Promise<ExpenseRecord | null> {
    return this.addCashEntry("STOCK_ITEM", description, totalCost, operator);
  }

  // All expenses, newest first.
  async getExpenseEntries(): Promise<ExpenseRecord[]> {
    await this.init();
    const rows = await this.query<any>(`SELECT * FROM expense_entries ORDER BY date DESC, time DESC`);
    return rows
      .map((r) => this.toExpenseRecord(r))
      .sort((a, b) => (b.date + " " + b.time).localeCompare(a.date + " " + a.time) || b.created_at.localeCompare(a.created_at));
  }

  async deleteExpense(id: string): Promise<void> {
    // deleting a cash-out entry also removes the repayments recorded against it
    const ids = [id];
    if (id.startsWith(KIND_PREFIX.OUT)) {
      for (const x of await this.getExpenseEntries()) if (retLoanId(x.id) === id) ids.push(x.id);
    } else if (id.startsWith(KIND_PREFIX.RECV)) {
      for (const x of await this.getExpenseEntries()) if (recvIdOfPayment(x.id) === id) ids.push(x.id);
    } else if (id.startsWith(KIND_PREFIX.OPENING)) {
      // there is only ONE opening cash: also drop any older copy (otherwise it would "come back" as the opening)
      for (const x of await this.getExpenseEntries()) if (x.id.startsWith(KIND_PREFIX.OPENING) && x.id !== id) ids.push(x.id);
    }
    return this.serialize(async () => {
      const statements: DbTransactionStatement[] = [];
      for (const rid of ids) {
        statements.push(
          { sql: `DELETE FROM expense_entries WHERE id = ?`, params: [rid] },
          {
            sql: `INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, ?, ?)`,
            params: [crypto.randomUUID(), rid, "DELETE", JSON.stringify({ kind: "EXPENSE", id: rid })],
          }
        );
      }
      await this.executeTransaction(statements);
    });
  }

  // Google Sheet is the source of truth (same rule as dues): match its snapshot, except ids
  // with a not-yet-synced local change.
  async reconcileExpenseSnapshot(
    serverRows: ExpenseRecord[],
    protectedIds: Set<string>
  ): Promise<{ removed: string[]; changed: string[] }> {
    return this.serialize(async () => {
      const local = new Map(
        (await this.query<any>(`SELECT * FROM expense_entries`)).map((r) => {
          const e = this.toExpenseRecord(r);
          return [e.id, e] as const;
        })
      );
      const statements: DbTransactionStatement[] = [];
      const serverIds = new Set<string>();
      const removed: string[] = [];
      const changed: string[] = [];
      for (const se of serverRows) {
        serverIds.add(se.id);
        if (protectedIds.has(se.id)) continue;
        const cur = local.get(se.id);
        if (cur && JSON.stringify(this.expenseParams(cur)) === JSON.stringify(this.expenseParams(se))) continue;
        statements.push({ sql: this.expenseUpsertSql, params: this.expenseParams(se) });
        // (created_at / updated_at differ on every first round trip; only real differences are worth reporting)
        if (cur && (cur.amount !== se.amount || cur.date !== se.date || cur.description !== se.description)) {
          changed.push(`${se.id.slice(0, 8)}: ${cur.amount}/${cur.date} -> ${se.amount}/${se.date}`);
        }
      }
      for (const id of local.keys()) {
        if (!serverIds.has(id) && !protectedIds.has(id)) {
          statements.push({ sql: `DELETE FROM expense_entries WHERE id = ?`, params: [id] });
          removed.push(`${id.slice(0, 8)}:${local.get(id)!.amount}`);
        }
      }
      if (statements.length > 0) await this.executeTransaction(statements);
      return { removed, changed };
    });
  }

  // ---- বাকি খাতা (independent of sales) ---------------------------------------------------

  private dueUpsertSql = `INSERT OR REPLACE INTO due_entries (id, code, name, phone, amount, date, time, operator, sale_id, payments, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

  private dueParams(d: DueRecord): any[] {
    return [
      d.id,
      cleanDueCode(d.code),
      d.name,
      cleanDuePhone(d.phone),
      d.amount,
      d.date,
      d.time,
      d.operator,
      d.sale_id,
      JSON.stringify(d.payments),
      d.created_at,
      d.updated_at,
    ];
  }

  // The row + the outbox mutation that syncs it (kind:"DUE" tells the server it is a due).
  private dueUpsertStatements(d: DueRecord, action: "INSERT" | "UPDATE"): DbTransactionStatement[] {
    return [
      { sql: this.dueUpsertSql, params: this.dueParams(d) },
      {
        sql: `INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, ?, ?)`,
        params: [crypto.randomUUID(), d.id, action, JSON.stringify({ kind: "DUE", ...d })],
      },
    ];
  }

  private toDueRecord(row: any): DueRecord {
    let payments: DuePayment[] = [];
    try {
      const raw = typeof row.payments === "string" ? JSON.parse(row.payments || "[]") : row.payments;
      if (Array.isArray(raw)) {
        payments = raw
          .map((p: any) => ({ amount: Number(p?.amount) || 0, at: String(p?.at || "") }))
          .filter((p) => p.amount > 0);
      }
    } catch {
      payments = [];
    }
    return {
      id: String(row.id),
      code: cleanDueCode(row.code),
      name: String(row.name || ""),
      phone: cleanDuePhone(row.phone),
      amount: Number(row.amount) || 0,
      date: String(row.date || ""),
      time: String(row.time || ""),
      operator: String(row.operator || ""),
      sale_id: String(row.sale_id || ""),
      payments,
      created_at: String(row.created_at || ""),
      updated_at: String(row.updated_at || ""),
    };
  }

  // Standalone due entry from বাকি খাতা: does NOT add a new sale to সেলস কাউন্টার.
  async addDue(
    name: string,
    amount: number,
    operator: string = "ম্যানেজার",
    phone: string = "",
    explicitCode: string = ""
  ): Promise<DueRecord | null> {
    return this.serialize(async () => {
      const cleanedName = cleanDueName(name);
      const rawVal = Number(amount);
      const val = Number.isFinite(rawVal) ? round2(rawVal) : 0;
      if (!cleanedName || !(val > 0)) return null;
      const cleanedPhone = cleanDuePhone(phone);
      const existingDues = (await this.query<any>(`SELECT * FROM due_entries`)).map((r) => this.toDueRecord(r));
      const resolved = resolveCustomerCode(existingDues, cleanedName, cleanedPhone, explicitCode);
      const today = this.getTodayDateString();
      const timeStr = this.getTodayTimeString();
      const nowIso = this.nextTimestamp();
      const due: DueRecord = {
        id: `DUE-${this.generateShortId("D", today)}`,
        code: resolved.code,
        name: cleanedName,
        phone: resolved.phone,
        amount: val,
        date: today,
        time: timeStr,
        operator: operator || "ম্যানেজার",
        sale_id: "",
        payments: [],
        created_at: nowIso,
        updated_at: nowIso,
      };
      await this.executeTransaction(this.dueUpsertStatements(due, "INSERT"));
      return due;
    });
  }

  private legacyDuesMigrated = false;
  // Only sales created BEFORE the standalone Due Ledger shipped can hold a v1 due in their
  // note. Newer ones never are converted — otherwise a due an admin deleted on purpose
  // would be "migrated" back from its still-existing sale (e.g. on a freshly-synced device).
  private static readonly LEGACY_DUE_CUTOFF = "2026-12-11T11:04:18.000Z";

  // v1 stored dues inside the sale row's note. Convert them (once) into real due records.
  // Ids are derived from the sale id ("DUE-<sale id>"), so every device converts the same
  // sale to the same id and the server just upserts it — no duplicates.
  private async migrateLegacyDues(): Promise<void> {
    if (this.legacyDuesMigrated) return;
    this.legacyDuesMigrated = true;
    try {
      if (typeof localStorage !== "undefined" && localStorage.getItem("dsp_due_migrated_v2")) return;
      const sales = await this.query<TransactionRecord>(
        `/*include-deleted*/ SELECT * FROM transactions WHERE type = 'SALE' AND notes LIKE ?`,
        ["বাকি: %"]
      );
      const existing = new Set((await this.query<any>(`SELECT * FROM due_entries`)).map((r) => String(r.id)));
      const statements: DbTransactionStatement[] = [];
      for (const sale of sales) {
        if (!isDueNote(sale.notes) || existing.has(`DUE-${sale.id}`)) continue;
        if (!sale.created_at || sale.created_at >= DatabaseManager.LEGACY_DUE_CUTOFF) continue;
        const nowIso = new Date().toISOString();
        statements.push(
          ...this.dueUpsertStatements(
            {
              id: `DUE-${sale.id}`,
              name: dueNameFromNote(sale.notes),
              amount: Number(sale.amount),
              date: sale.date,
              time: sale.time,
              operator: sale.operator || "ম্যানেজার",
              sale_id: sale.id,
              payments: legacyPaymentsFromNote(sale.notes, Number(sale.amount)),
              created_at: sale.created_at || nowIso,
              updated_at: nowIso,
            },
            "INSERT"
          )
        );
      }
      if (statements.length > 0) await this.executeTransaction(statements);
      if (typeof localStorage !== "undefined") localStorage.setItem("dsp_due_migrated_v2", "1");
    } catch (e) {
      this.legacyDuesMigrated = false; // retry on next call
      console.warn("[DB] legacy due migration failed:", e);
    }
  }

  // All due records, newest first.
  async getDueEntries(): Promise<DueRecord[]> {
    await this.init();
    await this.serialize(() => this.migrateLegacyDues());
    const rows = await this.query<any>(`SELECT * FROM due_entries ORDER BY date DESC, time DESC`);
    return rows
      .map((r) => this.toDueRecord(r))
      .sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));
  }

  // Customer paid (part of) their বাকি. Not a sale — sales/stock are unaffected. Returns the
  // updated record, or null if the due is missing, the amount is not positive, or it is more
  // than what is still owed.
  async addDuePayment(id: string, amount: number): Promise<DueRecord | null> {
    return this.serialize(async () => {
      const rows = await this.query<any>(`SELECT * FROM due_entries WHERE id = ?`, [id]);
      const row = rows.find((r) => String(r.id) === id);
      if (!row) return null;
      const due = this.toDueRecord(row);
      const at = `${this.getTodayDateString()} ${this.getTodayTimeString()}`;
      const payments = withPayment(due.amount, due.payments, amount, at);
      if (!payments) return null;
      const updated: DueRecord = { ...due, payments, updated_at: new Date().toISOString() };
      await this.executeTransaction(this.dueUpsertStatements(updated, "UPDATE"));
      return updated;
    });
  }

  // Record a lump-sum payment for a customer across their unpaid due entries oldest-first (FIFO).
  async addCustomerDuePayment(dueIds: string[], amount: number): Promise<DueRecord[] | null> {
    return this.serialize(async () => {
      const pay = Math.round((Number(amount) + Number.EPSILON) * 100) / 100;
      if (!(pay > 0) || !Array.isArray(dueIds) || dueIds.length === 0) return null;
      const wanted = new Set(dueIds.map((id) => String(id)));
      const allRows = (await this.query<any>(`SELECT * FROM due_entries`))
        .map((r) => this.toDueRecord(r))
        .filter((d) => wanted.has(d.id))
        .sort(
          (a, b) =>
            `${a.date || ""} ${a.time || ""}`.trim().localeCompare(`${b.date || ""} ${b.time || ""}`.trim()) ||
            (a.created_at || "").localeCompare(b.created_at || "") ||
            String(a.id).localeCompare(String(b.id))
        );

      const totalRemaining = Math.round(
        (allRows.reduce((s, d) => s + remainingOf(d.amount, d.payments), 0) + Number.EPSILON) * 100
      ) / 100;
      if (allRows.length === 0 || pay > totalRemaining + 0.001) return null;

      const at = `${this.getTodayDateString()} ${this.getTodayTimeString()}`;
      const nowIso = new Date().toISOString();
      const statements: DbTransactionStatement[] = [];
      const updatedList: DueRecord[] = [];
      let left = pay;

      for (const due of allRows) {
        if (left <= 0.0001) break;
        const rem = remainingOf(due.amount, due.payments);
        if (rem <= 0) continue;
        const take = Math.min(left, rem);
        const payments = withPayment(due.amount, due.payments, take, at);
        if (!payments) continue;
        const updated: DueRecord = { ...due, payments, updated_at: nowIso };
        statements.push(...this.dueUpsertStatements(updated, "UPDATE"));
        updatedList.push(updated);
        left = Math.round((left - take + Number.EPSILON) * 100) / 100;
      }

      if (statements.length === 0) return null;
      await this.executeTransaction(statements);
      return updatedList;
    });
  }

  // Updates or clears the customer's mobile number across all of their due entries
  // and queues sync outbox UPDATEs so the Sheet stays in sync.
  async updateCustomerDuePhone(dueIds: string[], phone: string): Promise<DueRecord[] | null> {
    return this.serialize(async () => {
      if (!Array.isArray(dueIds) || dueIds.length === 0) return null;
      const wanted = new Set(dueIds.map((id) => String(id)));
      const cleaned = cleanDuePhone(phone);
      const allRows = (await this.query<any>(`SELECT * FROM due_entries`))
        .map((r) => this.toDueRecord(r))
        .filter((d) => wanted.has(d.id));
      if (allRows.length === 0) return null;

      const nowIso = new Date().toISOString();
      const statements: DbTransactionStatement[] = [];
      const updatedList: DueRecord[] = [];
      for (const due of allRows) {
        const updated: DueRecord = { ...due, phone: cleaned, updated_at: nowIso };
        statements.push(...this.dueUpsertStatements(updated, "UPDATE"));
        updatedList.push(updated);
      }
      await this.executeTransaction(statements);
      return updatedList;
    });
  }

  // Admin removes a due (also removed from the Google Sheet on the next sync).
  async deleteDue(id: string): Promise<void> {
    return this.serialize(async () => {
      await this.executeTransaction([
        { sql: `DELETE FROM due_entries WHERE id = ?`, params: [id] },
        {
          sql: `INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, ?, ?)`,
          params: [crypto.randomUUID(), id, "DELETE", JSON.stringify({ kind: "DUE", id })],
        },
      ]);
    });
  }

  // Google Sheet is the source of truth: make the local set match its snapshot, except for
  // ids with a not-yet-synced local change (those win until they are pushed).
  async reconcileDueSnapshot(serverDues: DueRecord[], protectedIds: Set<string>): Promise<void> {
    return this.serialize(async () => {
      const local = new Map(
        (await this.query<any>(`SELECT * FROM due_entries`)).map((r) => {
          const d = this.toDueRecord(r);
          return [d.id, d] as const;
        })
      );
      const statements: DbTransactionStatement[] = [];
      const serverIds = new Set<string>();
      for (const sd of serverDues) {
        serverIds.add(sd.id);
        if (protectedIds.has(sd.id)) continue;
        const cur = local.get(sd.id);
        if (cur && JSON.stringify(this.dueParams(cur)) === JSON.stringify(this.dueParams(sd))) continue;
        statements.push({ sql: this.dueUpsertSql, params: this.dueParams(sd) });
      }
      for (const id of local.keys()) {
        if (!serverIds.has(id) && !protectedIds.has(id)) {
          statements.push({ sql: `DELETE FROM due_entries WHERE id = ?`, params: [id] });
        }
      }
      if (statements.length > 0) await this.executeTransaction(statements);
    });
  }

  // Test helper / explicit "delete every due" — NOT part of the normal "clear all data".
  async clearDueEntries(): Promise<void> {
    return this.serialize(async () => {
      await this.init();
      if (!this.isFallbackMode && this.worker && this.dbId) {
        await this.post("exec", {
          sql: `DELETE FROM due_entries; DELETE FROM sync_outbox WHERE payload LIKE '%"kind":"DUE"%';`,
        });
      }
      if (this.idb) await this.idbClearDues();
      if (typeof localStorage !== "undefined") localStorage.removeItem("dsp_due_migrated_v2");
      this.legacyDuesMigrated = false;
    });
  }

  private idbIsDueOutbox(m: any): boolean {
    const p = m?.payload;
    if (p && typeof p === "object") return p.kind === "DUE";
    return typeof p === "string" && p.includes('"kind":"DUE"');
  }

  private idbClearDues(): Promise<void> {
    return new Promise((resolve, reject) => {
      const tx = this.idb!.transaction(["due_entries", "sync_outbox"], "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.objectStore("due_entries").clear();
      const ob = tx.objectStore("sync_outbox");
      const req = ob.getAll();
      req.onsuccess = () => {
        for (const m of req.result as any[]) if (this.idbIsDueOutbox(m)) ob.delete(m.mutation_id);
      };
    });
  }

  // Add Daily Purchase (মাল ক্রয়)
  async addPurchase(amount: number, notes?: string, operator: string = "অ্যাডমিন"): Promise<TransactionRecord> {
    return this.serialize(async () => this._addPurchaseUnsafe(amount, notes, operator));
  }

  private async _addPurchaseUnsafe(amount: number, notes?: string, operator: string = "অ্যাডমিন"): Promise<TransactionRecord> {
    const today = this.getTodayDateString();
    const timeStr = this.getTodayTimeString();
    const nowIso = this.nextTimestamp();

    const cleanAmt = Number.isFinite(Number(amount)) ? round2(Number(amount)) : 0;

    const record: TransactionRecord = {
      id: this.generateShortId("P", today),
      date: today,
      time: timeStr,
      type: "PURCHASE",
      amount: cleanAmt,
      serial_no: 0,
      notes: notes || "DSP মাল ক্রয়",
      operator: operator || "অ্যাডমিন",
      created_at: nowIso,
      updated_at: nowIso,
      is_deleted: 0,
    };

    const mutationId = crypto.randomUUID();
    const payloadStr = JSON.stringify(record);

    await this.executeTransaction([
      {
        sql: `INSERT INTO transactions (id, date, time, type, amount, serial_no, notes, created_at, updated_at) 
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          record.id,
          record.date,
          record.time,
          record.type,
          record.amount,
          record.serial_no,
          record.notes,
          record.created_at,
          record.updated_at,
        ],
      },
      {
        sql: `INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, 'INSERT', ?)`,
        params: [mutationId, record.id, payloadStr],
      },
    ]);

    return record;
  }

  // Get Today's Sales
  // Lets the caller tell "truly no data yet" apart from "nothing changed since last sync" --
  // a delta sync can never recover records from before lastSyncTime, so if local storage is
  // ever empty (wiped by the browser, a bug, a new device) while lastSyncTime still points at
  // an old checkpoint, every future delta reply looks correctly empty while real server data
  // silently stays invisible forever. Callers use this to detect that gap and force one
  // full-snapshot resync.
  async hasAnyLocalRecords(): Promise<boolean> {
    const all = await this.query<TransactionRecord>(`SELECT id FROM transactions WHERE is_deleted = 0 LIMIT 1`);
    return all.length > 0;
  }

  async getTodaySales(): Promise<TransactionRecord[]> {
    const today = this.getTodayDateString();
    const all = await this.query<TransactionRecord>(
      `SELECT * FROM transactions WHERE date = ? AND type = 'SALE' AND is_deleted = 0 ORDER BY serial_no ASC`,
      [today]
    );
    return all.filter((r) => r.date === today && r.type === "SALE" && !r.is_deleted);
  }

  // Get Today's Purchases
  async getTodayPurchases(): Promise<TransactionRecord[]> {
    const today = this.getTodayDateString();
    const all = await this.query<TransactionRecord>(
      `SELECT * FROM transactions WHERE date = ? AND type = 'PURCHASE' AND is_deleted = 0 ORDER BY created_at ASC`,
      [today]
    );
    return all.filter((r) => r.date === today && r.type === "PURCHASE" && !r.is_deleted);
  }

  // Delete a transaction
  async deleteTransaction(id: string): Promise<void> {
    return this.serialize(() => this._deleteTransactionUnsafe(id));
  }

  private async _deleteTransactionUnsafe(id: string): Promise<void> {
    const mutationId = crypto.randomUUID();
    const now = new Date().toISOString();

    await this.executeTransaction([
      {
        sql: `UPDATE transactions SET is_deleted = 1, updated_at = ? WHERE id = ?`,
        params: [now, id],
      },
      {
        sql: `INSERT INTO sync_outbox (mutation_id, record_id, action, payload) VALUES (?, ?, 'DELETE', ?)`,
        params: [mutationId, id, JSON.stringify({ id, updated_at: now })],
      },
    ]);
  }

  async getAllActiveTransactions(): Promise<TransactionRecord[]> {
    const all = await this.query<TransactionRecord>(
      "SELECT * FROM transactions WHERE is_deleted = 0 ORDER BY date ASC, created_at ASC"
    );
    return all.filter((r) => !r.is_deleted);
  }

  // Google Sheets Style Combined Daily/Monthly Table:
  // [তারিখ, শুরুর স্টক (৳), মাল ক্রয় (৳), মোট স্টক (৳), মাল বিক্রি (৳), অবশিষ্ট স্টক (৳)]
  async getDailySummaries(
    openingStock: number = 0,
    openingStockCost: number = 0,
    monthlyOpeningMap?: Record<string, { mrp: number; cost: number }>
  ): Promise<DailySummaryRow[]> {
    const all = await this.query<TransactionRecord>(
      "SELECT * FROM transactions WHERE is_deleted = 0 ORDER BY date ASC, created_at ASC"
    );

    const activeRecords = all.filter((r) => !r.is_deleted);

    // Group by Date
    const dateMap = new Map<string, { purchase: number; purchaseMrp: number; sale: number; saleCost: number; count: number; profit: number; profitCount: number }>();

    activeRecords.forEach((r) => {
      const d = r.date;
      if (!dateMap.has(d)) {
        dateMap.set(d, { purchase: 0, purchaseMrp: 0, sale: 0, saleCost: 0, count: 0, profit: 0, profitCount: 0 });
      }
      const item = dateMap.get(d)!;
      if (r.type === "PURCHASE") {
        item.purchase += r.amount;
        const pm = parsePurchaseMeta(r.notes, r.amount);
        const pMrp = pm.totalSalePrice !== null ? pm.totalSalePrice : (pm.qty && pm.unitSalePrice !== null ? pm.qty * pm.unitSalePrice : r.amount);
        item.purchaseMrp += pMrp;
      } else if (r.type === "SALE") {
        item.sale += r.amount;
        item.count += 1;
        const sm = parseSaleMeta(r.notes);
        if (sm.costPrice !== null) {
          item.saleCost += sm.costPrice;
        }
        const p = saleProfit(r.amount, sm.costPrice);
        if (p !== null) {
          item.profit += p;
          item.profitCount += 1;
        }
      }
    });

    // Ensure today's date is always included in the ledger so "Today" filter and daily ledger always display today's row
    const todayStr = this.getTodayDateString();
    if (!dateMap.has(todayStr)) {
      dateMap.set(todayStr, { purchase: 0, purchaseMrp: 0, sale: 0, saleCost: 0, count: 0, profit: 0, profitCount: 0 });
    }

    // Sort Dates Ascending to calculate running cumulative stock starting from Month's Opening Stock
    const sortedDates = Array.from(dateMap.keys()).sort();
    const todayMonth = todayStr.slice(0, 7);
    const hasMonthlyMap = Boolean(monthlyOpeningMap && Object.keys(monthlyOpeningMap).length > 0);
    let lastMonth = "";
    let cumulativeStock = Math.max(0, Number(openingStock) || 0);
    let cumulativeMrp = Math.max(0, Number(openingStock) || 0);
    let cumulativeCost = Math.max(0, Number(openingStockCost) || 0);
    const result: DailySummaryRow[] = [];

    sortedDates.forEach((date) => {
      const month = date.slice(0, 7);
      if (hasMonthlyMap && month !== lastMonth) {
        const entry = monthlyOpeningMap![month];
        const fallbackMrp = month === todayMonth ? Number(openingStock) || 0 : 0;
        const fallbackCost = month === todayMonth ? Number(openingStockCost) || 0 : 0;
        cumulativeStock = Math.max(0, Number(entry ? entry.mrp : fallbackMrp) || 0);
        cumulativeMrp = cumulativeStock;
        cumulativeCost = Math.max(0, Number(entry ? entry.cost : fallbackCost) || 0);
        lastMonth = month;
      }
      const data = dateMap.get(date)!;
      const dayOpening = round2(cumulativeStock);
      const dayTotalStock = round2(dayOpening + data.purchase);
      const dayRemaining = round2(dayTotalStock - data.sale);
      cumulativeStock = dayRemaining;

      const dayOpeningMrp = round2(cumulativeMrp);
      const dayOpeningCost = round2(cumulativeCost);
      const dayTotalStockMrp = round2(dayOpeningMrp + data.purchaseMrp);
      const dayTotalStockCost = round2(dayOpeningCost + data.purchase);
      const dayRemainingMrp = round2(dayTotalStockMrp - data.sale);
      const dayRemainingCost = round2(dayTotalStockCost - data.saleCost);
      cumulativeMrp = dayRemainingMrp;
      cumulativeCost = dayRemainingCost;

      result.push({
        date,
        opening_stock: dayOpening,
        total_purchase: round2(data.purchase),
        total_stock: dayTotalStock,
        total_sale: round2(data.sale),
        remaining_stock: dayRemaining,
        sales_count: data.count,
        total_profit: round2(data.profit),
        profit_entries_count: data.profitCount,
        opening_stock_mrp: dayOpeningMrp,
        opening_stock_cost: dayOpeningCost,
        total_purchase_mrp: round2(data.purchaseMrp),
        total_stock_mrp: dayTotalStockMrp,
        total_stock_cost: dayTotalStockCost,
        total_sale_cost: round2(data.saleCost),
        remaining_stock_mrp: dayRemainingMrp,
        remaining_stock_cost: dayRemainingCost,
      });
    });

    // Return Descending so latest date is on top
    return result.reverse();
  }

  // Pending Outbox & Sync methods
  async getPendingMutations(limit = 50): Promise<SyncMutation[]> {
    return this.query<SyncMutation>(
      `SELECT * FROM sync_outbox WHERE status = 'PENDING' ORDER BY created_at ASC, rowid ASC LIMIT ${limit}`
    );
  }

  async markMutationsSynced(mutationIds: string[]): Promise<void> {
    if (mutationIds.length === 0) return;
    const formatted = mutationIds.map((id) => `'${id}'`).join(",");
    await this.executeTransaction([
      { sql: `DELETE FROM sync_outbox WHERE mutation_id IN (${formatted})` },
    ]);
  }

  async applyServerDeltas(serverRecords: TransactionRecord[]): Promise<void> {
    return this.serialize(() => this._applyServerDeltasUnsafe(serverRecords));
  }

  private async _applyServerDeltasUnsafe(serverRecords: TransactionRecord[]): Promise<void> {
    if (!serverRecords || serverRecords.length === 0) return;
    const statements: DbTransactionStatement[] = [];

    for (const item of serverRecords) {
      if (!item) continue;
      if (item.is_deleted) {
        statements.push({
          sql: `UPDATE transactions SET is_deleted = 1, updated_at = ? WHERE id = ?`,
          params: [item.updated_at, item.id],
        });
      } else {
        const amt = Number(item.amount) || 0;
        const dateStr = normalizeDate(item.date, item.id);
        const timeStr = normalizeTime(item.time);
        // Never allow invalid/empty server entries to overwrite valid local data
        if (amt <= 0 || !dateStr || dateStr.length !== 10) continue;

        statements.push({
          sql: `INSERT INTO transactions (id, date, time, type, amount, serial_no, notes, created_at, updated_at, is_deleted)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
                ON CONFLICT(id) DO UPDATE SET
                  date = excluded.date,
                  time = excluded.time,
                  type = excluded.type,
                  amount = excluded.amount,
                  serial_no = excluded.serial_no,
                  notes = excluded.notes,
                  updated_at = excluded.updated_at
                WHERE excluded.updated_at >= transactions.updated_at`,
          params: [
            String(item.id || crypto.randomUUID()),
            dateStr,
            timeStr,
            String(item.type || "SALE"),
            amt,
            Number(item.serial_no) || 0,
            String(item.notes || ""),
            String(item.created_at || item.updated_at || new Date().toISOString()),
            String(item.updated_at || new Date().toISOString()),
          ],
        });
      }
    }

    await this.executeTransaction(statements);
  }

  async reconcileServerSnapshot(
    serverRecords: TransactionRecord[],
    protectedInsertIds: Set<string>,
    protectedDeleteIds: Set<string>,
    isFullSnapshot: boolean
  ): Promise<void> {
    return this.serialize(() =>
      this._reconcileServerSnapshotUnsafe(serverRecords, protectedInsertIds, protectedDeleteIds, isFullSnapshot)
    );
  }

  private async _reconcileServerSnapshotUnsafe(
    serverRecords: TransactionRecord[],
    protectedInsertIds: Set<string>,
    protectedDeleteIds: Set<string>,
    isFullSnapshot: boolean
  ): Promise<void> {
    await this.init();
    const statements: DbTransactionStatement[] = [];
    const serverActiveIds = new Set<string>();
    const nowIso = new Date().toISOString();

    for (const item of serverRecords || []) {
      if (!item || !item.id) continue;
      const itemId = String(item.id).trim();
      if (!itemId) continue;

      // Never resurrect a record that has a pending local DELETE mutation,
      // and never overwrite a record that has a pending local INSERT/UPDATE mutation.
      if (protectedDeleteIds.has(itemId) || protectedInsertIds.has(itemId)) {
        if (!item.is_deleted) serverActiveIds.add(itemId);
        continue;
      }

      if (item.is_deleted) {
        statements.push({
          sql: `UPDATE transactions SET is_deleted = 1, updated_at = ? WHERE id = ?`,
          params: [item.updated_at || nowIso, itemId],
        });
      } else {
        const amt = Number(item.amount) || 0;
        const dateStr = normalizeDate(item.date, item.id);
        const timeStr = normalizeTime(item.time);
        if (amt <= 0 || !dateStr || dateStr.length !== 10) continue;

        serverActiveIds.add(itemId);
        statements.push({
          sql: `INSERT INTO transactions (id, date, time, type, amount, serial_no, notes, created_at, updated_at, is_deleted)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
                ON CONFLICT(id) DO UPDATE SET
                  date = excluded.date,
                  time = excluded.time,
                  type = excluded.type,
                  amount = excluded.amount,
                  serial_no = excluded.serial_no,
                  notes = excluded.notes,
                  updated_at = excluded.updated_at
                WHERE transactions.is_deleted = 0 AND excluded.updated_at >= transactions.updated_at`,
          params: [
            itemId,
            dateStr,
            timeStr,
            String(item.type || "SALE"),
            amt,
            Number(item.serial_no) || 0,
            String(item.notes || ""),
            String(item.created_at || item.updated_at || nowIso),
            String(item.updated_at || nowIso),
          ],
        });
      }
    }

    // Reconcile deletions by absence ("this id used to be active and isn't in the server
    // list anymore, so it must have been deleted") is only valid when serverRecords is a
    // COMPLETE snapshot of every active server record. On a delta sync, absence just means
    // "unchanged since last time" -- applying this to a delta would mark every record not
    // touched in this one sync cycle as deleted, wiping a shop's entire history down to
    // whatever happened to change in the last ~15 seconds. Real deletions on a delta sync
    // arrive as an explicit is_deleted:1 record instead (handled above).
    if (isFullSnapshot) {
      const localActive = await this.query<TransactionRecord>(
        `SELECT id FROM transactions WHERE is_deleted = 0`
      );
      for (const localRec of localActive) {
        const localId = String(localRec.id || "").trim();
        if (!localId) continue;
        if (!serverActiveIds.has(localId) && !protectedInsertIds.has(localId)) {
          statements.push({
            sql: `UPDATE transactions SET is_deleted = 1, updated_at = ? WHERE id = ?`,
            params: [nowIso, localId],
          });
        }
      }
    }

    if (statements.length > 0) {
      await this.executeTransaction(statements);
    }
  }

  async clearAllData(): Promise<void> {
    return this.serialize(() => this._clearAllDataUnsafe(false));
  }

  // Wipes literally everything, including transactions, due_entries, expense_entries (expenses,
  // opening stock, opening cash, receivables, cash out/return), and sync_outbox.
  async clearEverything(): Promise<void> {
    return this.serialize(() => this._clearAllDataUnsafe(false));
  }

  private async _clearAllDataUnsafe(keepCashSummary: boolean = false): Promise<void> {
    await this.init();
    if (!this.isFallbackMode && this.worker && this.dbId) {
      await this.post("exec", {
        sql: keepCashSummary
          ? `DELETE FROM transactions; DELETE FROM expense_entries WHERE NOT (${keepCashSummarySql("id")}); DELETE FROM sync_outbox WHERE payload NOT LIKE '%"kind":"DUE"%' AND NOT (${keepCashSummarySql("record_id")});`
          : `DELETE FROM transactions; DELETE FROM due_entries; DELETE FROM expense_entries; DELETE FROM sync_outbox;`,
      });
    }
    if (this.idb) {
      await new Promise<void>((resolve, reject) => {
        const tx = this.idb!.transaction(["transactions", "due_entries", "sync_outbox", "expense_entries"], "readwrite");
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.objectStore("transactions").clear();
        if (!keepCashSummary) {
          tx.objectStore("due_entries").clear();
          tx.objectStore("expense_entries").clear();
          tx.objectStore("sync_outbox").clear();
        } else {
          const ee = tx.objectStore("expense_entries");
          const eReq = ee.getAll();
          eReq.onsuccess = () => {
            for (const x of eReq.result as any[]) if (!isCashSummaryId(x.id)) ee.delete(x.id);
          };
          const ob = tx.objectStore("sync_outbox");
          const req = ob.getAll();
          req.onsuccess = () => {
            for (const m of req.result as any[]) if (!this.idbIsDueOutbox(m) && !isCashSummaryId(m.record_id)) ob.delete(m.mutation_id);
          };
        }
      });
    }
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("madhuban_last_sync_time");
      localStorage.removeItem("dsp_opening_stock");
    }
  }

  getTodayDateString(): string {
    try {
      const fmt = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Dhaka",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      return fmt.format(new Date());
    } catch {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
  }

  getTodayTimeString(): string {
    try {
      return new Date()
        .toLocaleTimeString("en-US", {
          timeZone: "Asia/Dhaka",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23",
        })
        .replace(/^24:/, "00:");
    } catch {
      const d = new Date();
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    }
  }
}

export const dbManager = new DatabaseManager();
