export interface FeatureFlags {
  purchase_tab: boolean;
  monthly_tab: boolean;
  addon_due_ledger: boolean;
  addon_expense: boolean;
  addon_multi_counter: boolean;
  counter_product_name: boolean;
  counter_cost_price: boolean;
  purchase_itemized: boolean;
  opening_stock_itemized: boolean;
  [key: string]: boolean;
}

/**
 * Default feature flag policy:
 * - Core existing tabs default to ON so existing shops work identically out of the box.
 * - All future / optional add-on modules default to OFF so pushing new code to `main`
 *   NEVER exposes paid/unpurchased menus to existing clients like Badshah.
 */
export const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
  purchase_tab: true,
  monthly_tab: true,
  addon_due_ledger: false,
  addon_expense: true, // দৈনিক খরচ is now part of the core app: ON for every shop, no switch
  addon_multi_counter: false,
  counter_product_name: false,
  counter_cost_price: false,
  purchase_itemized: false,
  opening_stock_itemized: false,
};

/**
 * Homepage cards beyond the three basics (আজকের বিক্রি / আজকের পণ্য ক্রয় / আজকের মোট খরচ):
 * শুরুর ক্যাশ + হ্যান্ড ক্যাশ, শুরুর স্টক MRP, বর্তমান অবশিষ্ট স্টক, আজকের বাকি বিক্রি, আজকের ক্যাশ.
 * They are only HIDDEN (all their numbers are still calculated). Set to true to show them again.
 */
export const SHOW_HOME_EXTRA_CARDS = false;
/** preview switch for testing: localStorage "dsp_show_home_extra_cards" = "1" */
export function showHomeExtraCards(): boolean {
  if (SHOW_HOME_EXTRA_CARDS) return true;
  try {
    return typeof window !== "undefined" && window.localStorage.getItem("dsp_show_home_extra_cards") === "1";
  } catch {
    return false;
  }
}

export interface FeatureDefinition {
  key: keyof FeatureFlags;
  icon: string;
  labelBn: string;
  labelEn: string;
  descBn: string;
  descEn: string;
  category: "core" | "addon";
  defaultOn: boolean;
}

export const FEATURE_DEFINITIONS: FeatureDefinition[] = [
  {
    key: "purchase_tab",
    icon: "📦",
    labelBn: "মাল ক্রয় এন্ট্রি মেনু",
    labelEn: "Purchase Entry Menu",
    descBn: "স্টক ও মালামাল ক্রয়ের ট্যাব চালু/বন্ধ করুন",
    descEn: "Show or hide the Purchase Entry tab",
    category: "core",
    defaultOn: true,
  },
  {
    key: "monthly_tab",
    icon: "📊",
    labelBn: "স্টক ও সামারি হিসাব মেনু",
    labelEn: "Stock & Summary Menu",
    descBn: "মাসিক খতিয়ান ও স্টক রিপোর্ট ট্যাব চালু/বন্ধ করুন",
    descEn: "Show or hide the Monthly Ledger & Stock tab",
    category: "core",
    defaultOn: true,
  },
  {
    key: "addon_due_ledger",
    icon: "📒",
    labelBn: "বাকি খাতা (অ্যাড-অন ১)",
    labelEn: "Due Ledger (Add-on 1)",
    descBn: "বাই-ডিফল্ট OFF — প্রিমিয়াম ক্লায়েন্টের জন্য ON রাখুন",
    descEn: "Default OFF — turn ON for clients who unlock Due Ledger",
    category: "addon",
    defaultOn: false,
  },
  {
    key: "addon_multi_counter",
    icon: "🖥️",
    labelBn: "মাল্টি-কাউন্টার (অ্যাড-অন ৩)",
    labelEn: "Multi-Counter (Add-on 3)",
    descBn: "বাই-ডিফল্ট OFF — একাধিক কাউন্টারের শোরুমে ON রাখুন",
    descEn: "Default OFF — turn ON for multi-counter showrooms",
    category: "addon",
    defaultOn: false,
  },
];

export const COUNTER_OPTION_DEFINITIONS: FeatureDefinition[] = [
  {
    key: "counter_product_name",
    icon: "🏷️",
    labelBn: "সেল কাউন্টারে পণ্যের নাম",
    labelEn: "Product Name on Counter",
    descBn: "বাই-ডিফল্ট OFF — ON করলে বিক্রির পাশে পণ্যের নাম লেখা ও পরে যোগ করা যাবে",
    descEn: "Default OFF — turn ON to show optional product name input on Quick Sales Counter",
    category: "core",
    defaultOn: false,
  },
  {
    key: "counter_cost_price",
    icon: "💵",
    labelBn: "সেল কাউন্টারে পণ্যের ক্রয়মূল্য",
    labelEn: "Cost Price on Counter",
    descBn: "বাই-ডিফল্ট OFF — ON করলে ক্রয়মূল্য লেখা যাবে এবং শুধু অ্যাডমিন লাভ দেখতে পারবেন",
    descEn: "Default OFF — turn ON to record purchase cost on sales; profit stays Admin-only",
    category: "core",
    defaultOn: false,
  },
  {
    key: "purchase_itemized",
    icon: "📦",
    labelBn: "পণ্যভিত্তিক মাল ক্রয় (অটো ক্রয়মূল্য)",
    labelEn: "Itemized Purchase & Auto Cost",
    descBn: "বাই-ডিফল্ট OFF — ON করলে মাল ক্রয়ে পণ্য, পিস ও দর দিয়ে সেলে অটো গড় ক্রয়মূল্য বসবে",
    descEn: "Default OFF — turn ON for itemized purchase entry & auto weighted-average cost on counter",
    category: "core",
    defaultOn: false,
  },
  {
    key: "opening_stock_itemized",
    icon: "📋",
    labelBn: "স্টক বিবরণ (মাস শুরুর স্টক তালিকা)",
    labelEn: "Itemized Opening Stock (MRP & Cost)",
    descBn: "বাই-ডিফল্ট OFF — ON করলে মাস শুরুর স্টকে এমআরপি ও ক্রয়মূল্য এবং পণ্যভিত্তিক স্টক বিবরণ দেখাবে",
    descEn: "Default OFF — turn ON for MRP & Cost split and itemized opening stock list",
    category: "core",
    defaultOn: false,
  },
];

export function normalizeFeatureFlags(raw?: Record<string, any> | null): FeatureFlags {
  const merged: FeatureFlags = { ...DEFAULT_FEATURE_FLAGS };
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "boolean") {
        merged[k] = v;
      } else if (typeof v === "string") {
        const up = v.trim().toUpperCase();
        if (up === "ON" || up === "TRUE" || up === "YES" || up === "1" || up === "চালু") {
          merged[k] = true;
        } else if (up === "OFF" || up === "FALSE" || up === "NO" || up === "0" || up === "বন্ধ") {
          merged[k] = false;
        }
      }
    }
  }
  // দৈনিক খরচ is always ON for every shop (nothing in settings / the Sheet can switch it off).
  merged.addon_expense = true;
  return merged;
}
