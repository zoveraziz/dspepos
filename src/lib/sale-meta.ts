import type { ExpenseRecord, TransactionRecord } from "./db/types";
import { isDueNote } from "./due-ledger";
import { toEnglishDigits } from "./i18n";

export interface SaleMeta {
  productName: string;
  costPrice: number | null;
  quantity: number;
}

export interface PurchaseMeta {
  supplier: string;
  productName: string;
  qty: number | null;
  unitCost: number | null;
  unitSalePrice: number | null;
  totalSalePrice: number | null;
}

export interface ProductCatalogEntry {
  key: string;
  name: string;
  avgUnitCost: number;
  exactUnitCost: number;
  lastUnitCost: number;
  lastUnitSalePrice: number | null;
  stockQty: number;
  totalPurchasedQty: number;
  totalSoldQty: number;
}

const PRODUCT_PREFIX = "পণ্য:";
const COST_PREFIX_RE = /^(?:ক্রয়|ক্রয়):/;
const UNIT_COST_PREFIX = "দর:";
const UNIT_SALE_PREFIX = "বিক্রয়দর:";
const UNIT_SALE_PREFIX_RE = /^(?:বিক্রয়দর|বিক্রয়দর):/;
const TOTAL_SALE_PREFIX = "মোটবিক্রয়:";
const TOTAL_SALE_PREFIX_RE = /^(?:মোটবিক্রয়|মোটবিক্রয়):/;
const QTY_PREFIX = "পিস:";
const SUPPLIER_PREFIX = "কোম্পানি:";
const MAX_PRODUCT_NAME_LENGTH = 80;

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function cleanProductName(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\|/g, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_PRODUCT_NAME_LENGTH);
}

export function parseCostPrice(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const normalized = toEnglishDigits(String(raw)).replace(/,/g, "").trim();
  if (!normalized) return null;
  const n = Number(normalized);
  if (!Number.isFinite(n) || n <= 0) return null;
  return round2(n);
}

export function parseQuantity(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const normalized = toEnglishDigits(String(raw)).replace(/,/g, "").trim();
  if (!normalized) return null;
  const n = Number(normalized);
  if (!Number.isFinite(n) || n <= 0) return null;
  return round2(n);
}

export function parseSaleMeta(notes: unknown): SaleMeta {
  if (!notes || typeof notes !== "string" || isDueNote(notes)) {
    return { productName: "", costPrice: null, quantity: 1 };
  }
  let productName = "";
  let costPrice: number | null = null;
  let quantity = 1;
  const segments = notes.split("|");
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    if (seg.startsWith(PRODUCT_PREFIX)) {
      productName = cleanProductName(seg.slice(PRODUCT_PREFIX.length));
    } else if (COST_PREFIX_RE.test(seg)) {
      costPrice = parseCostPrice(seg.replace(COST_PREFIX_RE, "").trim());
    } else if (seg.startsWith(QTY_PREFIX)) {
      quantity = parseQuantity(seg.slice(QTY_PREFIX.length).trim()) ?? 1;
    }
  }
  return { productName, costPrice, quantity };
}

export function buildSaleNote(
  serialNo: number,
  productName?: string,
  costPrice?: number | null,
  quantity?: number | null
): string {
  const clean = cleanProductName(productName);
  const cost = parseCostPrice(costPrice);
  const qty = parseQuantity(quantity);
  const qtySegment = qty !== null && qty !== 1 ? ` | ${QTY_PREFIX} ${qty}` : "";
  if (!clean && cost === null) return `কাস্টমার #${serialNo}${qtySegment}`;
  if (clean && cost !== null) return `${PRODUCT_PREFIX} ${clean}${qtySegment} | ক্রয়: ${cost}`;
  if (clean) return `${PRODUCT_PREFIX} ${clean}${qtySegment}`;
  return `কাস্টমার #${serialNo}${qtySegment} | ক্রয়: ${cost}`;
}

export function buildPurchaseNote(
  supplier?: string,
  productName?: string,
  qty?: number | null,
  unitCost?: number | null,
  unitSalePrice?: number | null,
  totalSalePrice?: number | null
): string {
  const sup = cleanProductName(supplier);
  const prod = cleanProductName(productName);
  const q = parseQuantity(qty);
  const u = parseCostPrice(unitCost);
  const uSale = parseCostPrice(unitSalePrice);
  const tSale = parseCostPrice(totalSalePrice) ?? (q && uSale ? round2(q * uSale) : null);
  if (!prod && q === null && u === null && uSale === null) {
    return sup || "DSP পণ্য ক্রয়";
  }
  const parts: string[] = [];
  if (prod) parts.push(`${PRODUCT_PREFIX} ${prod}`);
  if (q !== null) parts.push(`${QTY_PREFIX} ${q}`);
  if (u !== null) parts.push(`${UNIT_COST_PREFIX} ${u}`);
  if (uSale !== null) parts.push(`${UNIT_SALE_PREFIX} ${uSale}`);
  if (tSale !== null) parts.push(`${TOTAL_SALE_PREFIX} ${tSale}`);
  if (sup) parts.push(`${SUPPLIER_PREFIX} ${sup}`);
  return parts.join(" | ");
}

export function parsePurchaseMeta(notes: unknown, totalAmount?: number): PurchaseMeta {
  if (!notes || typeof notes !== "string") {
    return { supplier: "", productName: "", qty: null, unitCost: null, unitSalePrice: null, totalSalePrice: null };
  }
  const trimmed = notes.trim();
  const segs = trimmed.split("|").map((s) => s.trim()).filter(Boolean);
  const hasStructured = segs.some(
    (seg) =>
      seg.startsWith(PRODUCT_PREFIX) ||
      seg.startsWith(QTY_PREFIX) ||
      seg.startsWith(UNIT_COST_PREFIX) ||
      UNIT_SALE_PREFIX_RE.test(seg) ||
      seg.startsWith("বিক্রয়দর:") ||
      seg.startsWith("বিক্রয়দর:") ||
      TOTAL_SALE_PREFIX_RE.test(seg) ||
      seg.startsWith("মোটবিক্রয়:") ||
      seg.startsWith("মোটবিক্রয়:") ||
      seg.startsWith(SUPPLIER_PREFIX)
  );
  if (!hasStructured) {
    return { supplier: trimmed, productName: "", qty: null, unitCost: null, unitSalePrice: null, totalSalePrice: null };
  }
  let supplier = "";
  let productName = "";
  let qty: number | null = null;
  let unitCost: number | null = null;
  let unitSalePrice: number | null = null;
  let totalSalePrice: number | null = null;
  for (const rawSeg of trimmed.split("|")) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    if (seg.startsWith(PRODUCT_PREFIX)) {
      productName = cleanProductName(seg.slice(PRODUCT_PREFIX.length));
    } else if (seg.startsWith(QTY_PREFIX)) {
      qty = parseQuantity(seg.slice(QTY_PREFIX.length).trim());
    } else if (seg.startsWith(UNIT_COST_PREFIX)) {
      unitCost = parseCostPrice(seg.slice(UNIT_COST_PREFIX.length).trim());
    } else if (UNIT_SALE_PREFIX_RE.test(seg)) {
      unitSalePrice = parseCostPrice(seg.replace(UNIT_SALE_PREFIX_RE, "").trim());
    } else if (TOTAL_SALE_PREFIX_RE.test(seg)) {
      totalSalePrice = parseCostPrice(seg.replace(TOTAL_SALE_PREFIX_RE, "").trim());
    } else if (seg.startsWith(SUPPLIER_PREFIX)) {
      supplier = cleanProductName(seg.slice(SUPPLIER_PREFIX.length));
    }
  }
  if (qty !== null && unitCost === null && totalAmount && totalAmount > 0) {
    unitCost = round2(totalAmount / qty);
  }
  if (qty !== null && unitSalePrice !== null && totalSalePrice === null) {
    totalSalePrice = round2(qty * unitSalePrice);
  }
  return { supplier, productName, qty, unitCost, unitSalePrice, totalSalePrice };
}

export function productCatalogKey(name: unknown): string {
  return cleanProductName(name).toLowerCase();
}

export interface OpeningStockItemView {
  id: string;
  date: string;
  time: string;
  productName: string;
  qty: number;
  totalCost: number;
  unitCost: number;
  unitSalePrice: number | null;
  totalMrp: number;
  supplier: string;
  raw: ExpenseRecord;
}

export interface OpeningStockSummary {
  items: OpeningStockItemView[];
  totalQty: number;
  totalCost: number;
  totalMrp: number;
}

export function summarizeOpeningStockItems(records: ExpenseRecord[]): OpeningStockSummary {
  let totalQty = 0;
  let totalCost = 0;
  let totalMrp = 0;
  const items: OpeningStockItemView[] = (records || []).map((rec) => {
    const pm = parsePurchaseMeta(rec.description, rec.amount);
    const qty = pm.qty && pm.qty > 0 ? pm.qty : 1;
    const rowCost = round2(Number(rec.amount) || 0);
    const unitCost = pm.unitCost !== null ? pm.unitCost : (qty > 0 ? round2(rowCost / qty) : 0);
    const unitSalePrice = pm.unitSalePrice;
    const totalSale =
      pm.totalSalePrice !== null
        ? pm.totalSalePrice
        : unitSalePrice !== null
          ? round2(qty * unitSalePrice)
          : 0;
    totalQty += qty;
    totalCost += rowCost;
    totalMrp += totalSale;
    return {
      id: rec.id,
      date: rec.date,
      time: rec.time,
      productName: pm.productName || rec.description,
      qty,
      totalCost: rowCost,
      unitCost,
      unitSalePrice,
      totalMrp: totalSale,
      supplier: pm.supplier,
      raw: rec,
    };
  });
  return {
    items,
    totalQty: round2(totalQty),
    totalCost: round2(totalCost),
    totalMrp: round2(totalMrp),
  };
}

export function buildProductCatalog(
  transactions: TransactionRecord[],
  openingStockItems: ExpenseRecord[] = []
): ProductCatalogEntry[] {
  const active = (transactions || []).filter((r) => !r.is_deleted);
  active.sort(
    (a, b) =>
      (a.date || "").localeCompare(b.date || "") ||
      (a.time || "").localeCompare(b.time || "") ||
      (a.created_at || "").localeCompare(b.created_at || "") ||
      String(a.id).localeCompare(String(b.id))
  );

  // If itemized opening stock entries span multiple months, start the catalog from the
  // latest month's physical opening stock checkpoint so prior months never double-count.
  const osMonths = (openingStockItems || [])
    .map((os) => String((os as { date?: unknown }).date || "").slice(0, 7))
    .filter((m) => /^\d{4}-\d{2}$/.test(m));
  const latestOsMonth = osMonths.length > 0 ? [...osMonths].sort().pop()! : "";
  const scopedOpeningItems = latestOsMonth
    ? (openingStockItems || []).filter((os) => {
        const m = String((os as { date?: unknown }).date || "").slice(0, 7);
        return !m || m === latestOsMonth;
      })
    : (openingStockItems || []);
  const scopedTx = latestOsMonth
    ? active.filter((r) => !r.date || r.date.slice(0, 7) >= latestOsMonth)
    : active;

  const sortedOpening = [...scopedOpeningItems].sort(
    (a, b) =>
      (a.created_at || "").localeCompare(b.created_at || "") ||
      String(a.id).localeCompare(String(b.id))
  );

  const map = new Map<
    string,
    {
      name: string;
      stockQty: number;
      stockValue: number;
      exactUnitCost: number;
      lastUnitCost: number;
      lastUnitSalePrice: number | null;
      totalPurchasedQty: number;
      totalSoldQty: number;
    }
  >();

  const applyPurchaseBatch = (rawNotes: unknown, totalAmount: number) => {
    const pm = parsePurchaseMeta(rawNotes, totalAmount);
    if (!pm.productName) return;
    if (pm.unitCost === null && !(totalAmount > 0)) return;
    const key = productCatalogKey(pm.productName);
    if (!key) return;

    const purchaseQty = pm.qty && pm.qty > 0 ? pm.qty : 1;
    const unitCost = pm.unitCost !== null ? pm.unitCost : round2(totalAmount / purchaseQty);
    const purchaseValue = totalAmount > 0 ? totalAmount : round2(purchaseQty * unitCost);

    const cur = map.get(key) || {
      name: pm.productName,
      stockQty: 0,
      stockValue: 0,
      exactUnitCost: 0,
      lastUnitCost: 0,
      lastUnitSalePrice: null,
      totalPurchasedQty: 0,
      totalSoldQty: 0,
    };
    cur.name = pm.productName;
    if (cur.stockQty <= 0) {
      cur.stockQty = purchaseQty;
      cur.stockValue = purchaseValue;
    } else {
      cur.stockQty = round2(cur.stockQty + purchaseQty);
      cur.stockValue = round2(cur.stockValue + purchaseValue);
    }
    cur.exactUnitCost = cur.stockQty > 0 ? cur.stockValue / cur.stockQty : unitCost;
    cur.lastUnitCost = unitCost;
    if (pm.unitSalePrice !== null) {
      cur.lastUnitSalePrice = pm.unitSalePrice;
    }
    cur.totalPurchasedQty = round2(cur.totalPurchasedQty + purchaseQty);
    map.set(key, cur);
  };

  for (const os of sortedOpening) {
    applyPurchaseBatch(os.description, os.amount);
  }

  for (const r of scopedTx) {
    if (r.type === "PURCHASE") {
      applyPurchaseBatch(r.notes, r.amount);
    } else if (r.type === "SALE" && !isDueNote(r.notes)) {
      const sm = parseSaleMeta(r.notes);
      if (!sm.productName) continue;
      const key = productCatalogKey(sm.productName);
      const cur = map.get(key);
      if (!cur) continue;
      const soldQty = sm.quantity > 0 ? sm.quantity : 1;
      cur.totalSoldQty = round2(cur.totalSoldQty + soldQty);
      if (cur.stockQty > 0) {
        const deduct = Math.min(cur.stockQty, soldQty);
        cur.stockQty = round2(cur.stockQty - deduct);
        cur.stockValue = cur.stockQty > 0 ? Math.max(0, cur.stockValue - deduct * cur.exactUnitCost) : 0;
        if (cur.stockQty > 0) {
          cur.exactUnitCost = cur.stockValue / cur.stockQty;
        }
      }
    }
  }

  return Array.from(map.entries())
    .map(([key, e]) => ({
      key,
      name: e.name,
      avgUnitCost: round2(e.exactUnitCost),
      exactUnitCost: e.exactUnitCost,
      lastUnitCost: e.lastUnitCost,
      lastUnitSalePrice: e.lastUnitSalePrice,
      stockQty: e.stockQty,
      totalPurchasedQty: e.totalPurchasedQty,
      totalSoldQty: e.totalSoldQty,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function lookupAutoCost(
  catalog: ProductCatalogEntry[],
  productName: string,
  qty: number = 1
): number | null {
  const key = productCatalogKey(productName);
  if (!key) return null;
  const entry = catalog.find((c) => c.key === key);
  if (!entry || !(entry.exactUnitCost > 0)) return null;
  const q = qty > 0 ? qty : 1;
  return round2(entry.exactUnitCost * q);
}

export function lookupAutoSalePrice(
  catalog: ProductCatalogEntry[],
  productName: string,
  qty: number = 1
): number | null {
  const key = productCatalogKey(productName);
  if (!key) return null;
  const entry = catalog.find((c) => c.key === key);
  if (!entry || entry.lastUnitSalePrice === null || !(entry.lastUnitSalePrice > 0)) return null;
  const q = qty > 0 ? qty : 1;
  return round2(entry.lastUnitSalePrice * q);
}

export function saleProfit(saleAmount: number, costPrice: number | null): number | null {
  if (costPrice === null || !Number.isFinite(costPrice) || costPrice <= 0) return null;
  return round2((Number(saleAmount) || 0) - costPrice);
}

export function canEditSaleMeta(
  role: "guest" | "manager" | "admin",
  existing: SaleMeta,
  flags: { counter_product_name?: boolean; counter_cost_price?: boolean }
): { canEditProduct: boolean; canEditCost: boolean; canOpen: boolean } {
  if (role === "guest") {
    return { canEditProduct: false, canEditCost: false, canOpen: false };
  }
  if (role === "admin") {
    const canEditProduct = Boolean(flags.counter_product_name);
    const canEditCost = Boolean(flags.counter_cost_price);
    return { canEditProduct, canEditCost, canOpen: canEditProduct || canEditCost };
  }
  const canEditProduct = Boolean(flags.counter_product_name && !existing.productName);
  const canEditCost = Boolean(flags.counter_cost_price && existing.costPrice === null);
  return { canEditProduct, canEditCost, canOpen: canEditProduct || canEditCost };
}
