import { isDueNote } from "./due-ledger";
import { toEnglishDigits } from "./i18n";

export interface SaleMeta {
  productName: string;
  costPrice: number | null;
}

const PRODUCT_PREFIX = "পণ্য:";
const COST_PREFIX_RE = /^(?:ক্রয়|ক্রয়):/;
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

export function parseSaleMeta(notes: unknown): SaleMeta {
  if (!notes || typeof notes !== "string" || isDueNote(notes)) {
    return { productName: "", costPrice: null };
  }
  let productName = "";
  let costPrice: number | null = null;
  const segments = notes.split("|");
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    if (seg.startsWith(PRODUCT_PREFIX)) {
      productName = cleanProductName(seg.slice(PRODUCT_PREFIX.length));
    } else if (COST_PREFIX_RE.test(seg)) {
      costPrice = parseCostPrice(seg.replace(COST_PREFIX_RE, "").trim());
    }
  }
  return { productName, costPrice };
}

export function buildSaleNote(
  serialNo: number,
  productName?: string,
  costPrice?: number | null
): string {
  const clean = cleanProductName(productName);
  const cost = parseCostPrice(costPrice);
  if (!clean && cost === null) return `কাস্টমার #${serialNo}`;
  if (clean && cost !== null) return `${PRODUCT_PREFIX} ${clean} | ক্রয়: ${cost}`;
  if (clean) return `${PRODUCT_PREFIX} ${clean}`;
  return `কাস্টমার #${serialNo} | ক্রয়: ${cost}`;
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
    const canEditProduct = Boolean(flags.counter_product_name || existing.productName);
    const canEditCost = Boolean(flags.counter_cost_price || existing.costPrice !== null);
    return { canEditProduct, canEditCost, canOpen: canEditProduct || canEditCost };
  }
  const canEditProduct = Boolean(flags.counter_product_name && !existing.productName);
  const canEditCost = Boolean(flags.counter_cost_price && existing.costPrice === null);
  return { canEditProduct, canEditCost, canOpen: canEditProduct || canEditCost };
}
