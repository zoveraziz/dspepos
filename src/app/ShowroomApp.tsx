"use client";

import { buildDailyReport } from "@/lib/daily-report";
import { shouldReloadForBuild } from "@/lib/auto-update";
import { useEffect, useRef, useState } from "react";
import { dbManager } from "@/lib/db/db-client";
import { syncEngine } from "@/lib/sync/sync-engine";
import { printBridge, ReceiptPaperWidth } from "@/lib/print/print-bridge";
import { initPWA } from "@/lib/pwa/pwa-client";
import { TransactionRecord, DailySummaryRow, DueRecord, ExpenseRecord } from "@/lib/db/types";
import {
  FeatureFlags,
  DEFAULT_FEATURE_FLAGS,
  FEATURE_DEFINITIONS,
  COUNTER_OPTION_DEFINITIONS,
  normalizeFeatureFlags,
} from "@/lib/features";
import {
  parseSaleMeta,
  saleProfit,
  canEditSaleMeta,
  parseCostPrice,
  parseQuantity,
  buildPurchaseNote,
  parsePurchaseMeta,
  cleanProductName,
  summarizeOpeningStockItems,
  buildProductCatalog,
  lookupAutoCost,
  lookupAutoSalePrice,
  ProductCatalogEntry,
} from "@/lib/sale-meta";
import {
  UiLang,
  DigitMode,
  translations,
  formatCurrency,
  formatDigitString,
  formatCustomerCount,
  formatSpeed,
  formatLedgerDate,
  toEnglishDigits,
} from "@/lib/i18n";
import { escapeHtml } from "@/lib/sanitize";
import { cleanExpenseText, handCashFromData, entryKind, buildLoans, buildReceivables, buildCashPeople, CashPersonSummary, previousDateString, dayCashSummary } from "@/lib/expense";
import { cleanDueName, cleanDuePhone, displayDueCode, buildDueCustomers, formatCustomerStatementText, DueCustomerSummary, dueNameFromNote, isDueNote, paidTotal, remainingOf, normalizePaymentAt } from "@/lib/due-ledger";

interface ToastItem {
  id: number;
  message: string;
  kind: "success" | "error" | "info";
}

export default function ShowroomApp() {
  // Non-blocking status feedback -- replaces blocking alert() calls, which froze the
  // whole page (and, from the outside, looked exactly like a hung/unresponsive button)
  // until someone dismissed the native dialog.
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(0);
  const toastTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const lastDateRef = useRef<string>(dbManager.getTodayDateString());
  const [, setDayRolloverTick] = useState<number>(0);
  useEffect(() => {
    return () => {
      toastTimersRef.current.forEach(clearTimeout);
      toastTimersRef.current = [];
    };
  }, []);
  const showToast = (message: string, kind: ToastItem["kind"] = "info") => {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev, { id, message, kind }]);
    const timer = setTimeout(() => {
      toastTimersRef.current = toastTimersRef.current.filter((tRef) => tRef !== timer);
      if (typeof window !== "undefined") {
        setToasts((prev) => prev.filter((tItem) => tItem.id !== id));
      }
    }, kind === "error" ? 5000 : 3000);
    toastTimersRef.current.push(timer);
  };

  // Language & Digit Mode State (Unified: Bangla = Bengali digits, English = English digits)
  const [uiLang, setUiLang] = useState<UiLang>("bn");
  const digitMode: DigitMode = uiLang === "en" ? "en" : "bn";
  const uiLangRef = useRef<UiLang>(uiLang);
  const digitModeRef = useRef<DigitMode>(digitMode);
  uiLangRef.current = uiLang;
  digitModeRef.current = digitMode;
  const t = translations[uiLang];

  // Store / Showroom Profile (Custom branding for multiple shops)
  const [shopName, setShopName] = useState<string>("ডিজিটাল সার্ভিস পয়েন্ট");
  const [shopSubtitle, setShopSubtitle] = useState<string>("DSP ePOS");
  const [shopPhone, setShopPhone] = useState<string>("");
  const [profileSavedMsg, setProfileSavedMsg] = useState<boolean>(false);
  const [isPrefMenuOpen, setIsPrefMenuOpen] = useState<boolean>(false);
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState<boolean>(false);
  const [isPrinterConnected, setIsPrinterConnected] = useState<boolean>(false);
  const prefMenuRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const shopNameInputRef = useRef<HTMLInputElement>(null);
  const shopSubtitleInputRef = useRef<HTMLInputElement>(null);
  const shopPhoneInputRef = useRef<HTMLInputElement>(null);

  // Role-Based Access Control (Guest / Locked -> Manager / Admin Password Login)
  const [userRole, setUserRole] = useState<"guest" | "manager" | "admin">("guest");
  const [managerPin, setManagerPin] = useState<string>("1122");
  const [adminPin, setAdminPin] = useState<string>("7788");
  const [isAdminModalOpen, setIsAdminModalOpen] = useState<boolean>(false);
  const [loginModalRole, setLoginModalRole] = useState<"manager" | "admin">("manager");
  const [pinInput, setPinInput] = useState<string>("");
  // Phones/tablets: the password boxes use the on-screen number keypad instead of the
  // system keyboard (the box is read-only + inputMode "none"; desktops still type normally).
  const [isTouchDevice, setIsTouchDevice] = useState<boolean>(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(pointer: coarse) and (hover: none)");
    const update = () => setIsTouchDevice(mq.matches);
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, []);
  const [pinError, setPinError] = useState<string>("");
  const [pendingDeleteAction, setPendingDeleteAction] = useState<{
    type: "sale" | "purchase" | "clear_all" | "due" | "due_paid_all" | "expense";
    recordId?: string;
    summary: string;
  } | null>(null);
  const [deletePinInput, setDeletePinInput] = useState<string>("");
  const [deletePinError, setDeletePinError] = useState<string>("");
  const userRoleRef = useRef<"guest" | "manager" | "admin">(userRole);
  userRoleRef.current = userRole;
  // Smart Auto-Demo Mode: connected shops (with a Google Sheet endpoint) stay 100% locked
  // for guests; unconnected links automatically run a local-only, resettable Demo Mode.
  const [hasSheetEndpoint, setHasSheetEndpoint] = useState<boolean>(true);
  const isDemoMode = userRole === "guest" && !hasSheetEndpoint;
  const isEntryLocked = userRole === "guest" && hasSheetEndpoint;
  const isDemoModeRef = useRef<boolean>(isDemoMode);
  isDemoModeRef.current = isDemoMode;
  const isEntryLockedRef = useRef<boolean>(isEntryLocked);
  isEntryLockedRef.current = isEntryLocked;
  const currentOperatorLabel = () =>
    isDemoModeRef.current
      ? (uiLangRef.current === "en" ? "Demo" : "ডেমো")
      : userRoleRef.current === "admin"
        ? "অ্যাডমিন"
        : "ম্যানেজার";
  const markDemoDataIfActive = () => {
    if (!isDemoModeRef.current) return;
    try {
      localStorage.setItem("dsp_demo_data_dirty", "1");
    } catch {}
  };
  const pendingTabRef = useRef<"counter" | "due" | "expense" | "cash" | "monthly" | "purchase" | "sync" | null>(null);
  const managerPinInputRef = useRef<HTMLInputElement>(null);
  const adminPinInputRef = useRef<HTMLInputElement>(null);

  // Active Tab State (Explicit and reliable)
  const [activeTab, setActiveTab] = useState<"counter" | "due" | "expense" | "cash" | "monthly" | "purchase" | "sync">("counter");
  const [gasCopied, setGasCopied] = useState(false);

  // Due Ledger (বাকি খাতা) add-on
  const [dueEntries, setDueEntries] = useState<DueRecord[]>([]);
  const dueNameInputRef = useRef<HTMLInputElement>(null);
  const duePhoneInputRef = useRef<HTMLInputElement>(null);
  const dueAmountInputRef = useRef<HTMLInputElement>(null);
  const isSavingDueRef = useRef(false);
  // Daily Expense (দৈনিক খরচ) add-on
  const [expenseEntries, setExpenseEntries] = useState<ExpenseRecord[]>([]);
  const [dailySales, setDailySales] = useState<{ date: string; total: number }[]>([]);
  const expenseDescInputRef = useRef<HTMLInputElement>(null);
  const expenseAmountInputRef = useRef<HTMLInputElement>(null);
  const isSavingExpenseRef = useRef(false);
  // cash that leaves / returns to the drawer, and the day's opening cash
  const outAmountInputRef = useRef<HTMLInputElement>(null);
  const [repayLoanId, setRepayLoanId] = useState<string | null>(null);
  const repayAmountInputRef = useRef<HTMLInputElement>(null);
  const outNameInputRef = useRef<HTMLInputElement>(null);
  const [cashEntryType, setCashEntryType] = useState<"out" | "receivable">("out");
  const [cashViewMode, setCashViewMode] = useState<"out" | "receivable" | "entries">("out");
  const [cashSearchQuery, setCashSearchQuery] = useState("");
  const [cashNameQuery, setCashNameQuery] = useState("");
  const [selectedCashPersonCode, setSelectedCashPersonCode] = useState("");
  const [showCashSuggestions, setShowCashSuggestions] = useState(false);
  const [activeCashPerson, setActiveCashPerson] = useState<{ kind: "out" | "receivable"; code: string } | null>(null);
  const [cashPersonPayAmount, setCashPersonPayAmount] = useState("");
  const [cashPersonPaySaving, setCashPersonPaySaving] = useState(false);
  const prevCashPersonRemRef = useRef<number | null>(null);
  const openingInputRef = useRef<HTMLInputElement>(null);
  const isSavingCashRef = useRef(false);
  // Payment-received slip (opens when the manager taps "বাকি পাইলাম" / "রসিদ")
  const [dueSlipId, setDueSlipId] = useState<string | null>(null);
  const [dueSlipView, setDueSlipView] = useState<{ kind: "pay" } | { kind: "receipt"; idx: number }>({ kind: "pay" });
  const [duePayAmount, setDuePayAmount] = useState("");
  const [dueSlipPhone, setDueSlipPhone] = useState("");
  const [dueSlipSaving, setDueSlipSaving] = useState(false);
  const dueSlip = dueSlipId ? dueEntries.find((d) => d.id === dueSlipId) || null : null;
  const [dueViewMode, setDueViewMode] = useState<"customers" | "entries">("customers");
  const [dueSearchQuery, setDueSearchQuery] = useState("");
  const [dueNameQuery, setDueNameQuery] = useState("");
  const [selectedDueCustomerCode, setSelectedDueCustomerCode] = useState("");
  const [showDueSuggestions, setShowDueSuggestions] = useState(false);
  const [activeDueCustomerCode, setActiveDueCustomerCode] = useState<string | null>(null);
  const [customerPayAmount, setCustomerPayAmount] = useState("");
  const [customerPaySaving, setCustomerPaySaving] = useState(false);
  const [customerMsgPhone, setCustomerMsgPhone] = useState("");
  const [customerPhoneSaving, setCustomerPhoneSaving] = useState(false);
  const [previewSaleSlip, setPreviewSaleSlip] = useState<TransactionRecord | null>(null);
  const [receiptPaperWidth, setReceiptPaperWidth] = useState<ReceiptPaperWidth>("58mm");

  // Server-Verified Super Admin Lock (protects Apps Script URL & Setup Code; memory-only, auto-locks)
  const [superAdminUnlocked, setSuperAdminUnlocked] = useState<boolean>(false);
  const [superAdminGasCode, setSuperAdminGasCode] = useState<string>("");
  const [isSuperAdminModalOpen, setIsSuperAdminModalOpen] = useState<boolean>(false);
  const [superAdminPasswordInput, setSuperAdminPasswordInput] = useState<string>("");
  const [showSuperAdminPassword, setShowSuperAdminPassword] = useState<boolean>(false);
  const [superAdminError, setSuperAdminError] = useState<string>("");
  const [isSuperAdminVerifying, setIsSuperAdminVerifying] = useState<boolean>(false);

  // Modular Feature / Menu Flags (2-Way Synced with Google Sheet 'পাসওয়ার্ড_ও_সেটিংস' + Super Admin Switch)
  const [featureFlags, setFeatureFlags] = useState<FeatureFlags>(DEFAULT_FEATURE_FLAGS);
  const featureFlagsRef = useRef<FeatureFlags>(DEFAULT_FEATURE_FLAGS);
  featureFlagsRef.current = featureFlags;
  const [featureSavingCounts, setFeatureSavingCounts] = useState<Record<string, number>>({});
  const [featureSavedNotice, setFeatureSavedNotice] = useState<string>("");
  const [counterOptionSavedNotice, setCounterOptionSavedNotice] = useState<string>("");
  const featureSavedNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const counterOptionNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Quick Counter optional Product Name / Cost Price + post-sale "✏️" modal + Admin-only Profit + Catalog
  const [editingSaleMeta, setEditingSaleMeta] = useState<TransactionRecord | null>(null);
  const [editMetaProduct, setEditMetaProduct] = useState<string>("");
  const [editMetaQty, setEditMetaQty] = useState<string>("1");
  const [editMetaCost, setEditMetaCost] = useState<string>("");
  const [isSavingSaleMeta, setIsSavingSaleMeta] = useState<boolean>(false);
  const [todayAdminProfit, setTodayAdminProfit] = useState<{ total: number; count: number }>({ total: 0, count: 0 });
  const [monthlyAdminProfit, setMonthlyAdminProfit] = useState<{ total: number; count: number; showCol: boolean }>({ total: 0, count: 0, showCol: false });
  const monthlyOpeningMapRef = useRef<Record<string, { mrp: number; cost: number }>>({});
  const isDeletingOsItemRef = useRef<boolean>(false);
  const isSavingOpeningStockRef = useRef<boolean>(false);
  const lastSyncStatusRef = useRef<{ state: string; message: string }>({ state: "", message: "" });
  const prevCustomerRemRef = useRef<number | null>(null);
  const [productCatalog, setProductCatalog] = useState<ProductCatalogEntry[]>([]);
  const productCatalogRef = useRef<ProductCatalogEntry[]>([]);

  // Dynamic Hostname & Domain Detection (Adapts automatically when custom domain is connected)
  const [currentOrigin, setCurrentOrigin] = useState("https://dspepos.vercel.app");
  const [currentHostname, setCurrentHostname] = useState("dspepos.vercel.app");

  // PWA Standalone App & Install Prompt State
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState<any>(null);
  const [isStandaloneApp, setIsStandaloneApp] = useState(false);
  const [isInstallModalOpen, setIsInstallModalOpen] = useState(false);

  // Tab 2: Monthly Ledger Filters & Search State
  const [dateFilterPreset, setDateFilterPreset] = useState<"all" | "today" | "7days" | "month" | "custom">("all");
  const [customFromDate, setCustomFromDate] = useState<string>("");
  const [customToDate, setCustomToDate] = useState<string>("");
  const [ledgerSearch, setLedgerSearch] = useState<string>("");

  const lastAddedSaleIdRef = useRef<string | null>(null);
  // Guards against duplicate inserts from rapid double-submit: addSale()/addPurchase()
  // read-then-write local state, so two in-flight calls on this device could race.
  const isSavingSaleRef = useRef<boolean>(false);
  const isSavingPurchaseRef = useRef<boolean>(false);

  const dateFilterPresetRef = useRef<"all" | "today" | "7days" | "month" | "custom">("all");
  const customFromDateRef = useRef<string>("");
  const customToDateRef = useRef<string>("");
  const ledgerSearchRef = useRef<string>("");

  const rawMonthlySummariesRef = useRef<DailySummaryRow[]>([]);
  const filteredMonthlySummariesRef = useRef<DailySummaryRow[]>([]);

  // Month's Opening Stock (মাসের শুরুর স্টক)
  const [openingStock, setOpeningStock] = useState<number>(0);
  const [openingStockCost, setOpeningStockCost] = useState<number>(0);
  const openingStockCostRef = useRef<number>(0);
  const [monthlyKpiSplit, setMonthlyKpiSplit] = useState({
    purchaseMrp: 0,
    purchaseCost: 0,
    totalStockMrp: 0,
    totalStockCost: 0,
    saleMrp: 0,
    saleCost: 0,
    remainingMrp: 0,
    remainingCost: 0,
  });
  const [openingStockItems, setOpeningStockItems] = useState<ExpenseRecord[]>([]);
  const [showOpeningStockModal, setShowOpeningStockModal] = useState(false);
  const [osProductName, setOsProductName] = useState("");
  const [osQty, setOsQty] = useState("");
  const [osTotalCost, setOsTotalCost] = useState("");
  const [osUnitSalePrice, setOsUnitSalePrice] = useState("");
  const [osSupplier, setOsSupplier] = useState("");
  const [isSavingOsItem, setIsSavingOsItem] = useState(false);
  const openingStockRef = useRef<number>(0);
  const stockMigratingRef = useRef(false);
  const openingStockInputRef = useRef<HTMLInputElement>(null);
  const [openingStockSaved, setOpeningStockSaved] = useState(false);
  const [hasOpeningStockLocked, setHasOpeningStockLocked] = useState(false);
  // Option 1: strict permanent lock + confirmation popup before saving Opening Cash / Opening Stock
  const [pendingPermanentLock, setPendingPermanentLock] = useState<{
    kind: "opening_cash" | "opening_stock";
    amount: number;
  } | null>(null);
  const [isConfirmingPermanentLock, setIsConfirmingPermanentLock] = useState(false);

  // Monthly Table Footer Grand Totals
  const monthlyGrandTotalOpeningRef = useRef<HTMLTableCellElement>(null);
  const monthlyGrandTotalPurchaseRef = useRef<HTMLTableCellElement>(null);
  const monthlyGrandTotalStockAllRef = useRef<HTMLTableCellElement>(null);
  const monthlyGrandTotalSaleRef = useRef<HTMLTableCellElement>(null);
  const monthlyGrandTotalStockRef = useRef<HTMLTableCellElement>(null);
  const monthlyGrandTotalCustRef = useRef<HTMLTableCellElement>(null);
  const monthlyGrandTotalExpenseRef = useRef<HTMLTableCellElement>(null);
  const monthlyGrandTotalProfitRef = useRef<HTMLTableCellElement>(null);

  // DOM References (Zero React Re-render Engine for Sales & Calculations)
  const syncPillRef = useRef<HTMLDivElement>(null);
  const syncMsgRef = useRef<HTMLSpanElement>(null);
  const printerBtnRef = useRef<HTMLButtonElement>(null);

  // Quick Counter Inputs & Controls
  const saleAmountInputRef = useRef<HTMLInputElement>(null);
  const saleProductNameInputRef = useRef<HTMLInputElement>(null);
  const saleQtyInputRef = useRef<HTMLInputElement>(null);
  const saleCostPriceInputRef = useRef<HTMLInputElement>(null);
  const saleCostManualRef = useRef<boolean>(false);
  const saleAmountManualRef = useRef<boolean>(false);
  const autoPrintCheckboxRef = useRef<HTMLInputElement>(null);
  const purchaseAmountInputRef = useRef<HTMLInputElement>(null);
  const purchaseNotesInputRef = useRef<HTMLInputElement>(null);
  const purchaseProductNameInputRef = useRef<HTMLInputElement>(null);
  const purchaseQtyInputRef = useRef<HTMLInputElement>(null);
  const purchaseUnitCostInputRef = useRef<HTMLInputElement>(null);
  const purchaseUnitSaleInputRef = useRef<HTMLInputElement>(null);
  const purchaseTotalSaleInputRef = useRef<HTMLInputElement>(null);

  // Live Summary Badge Display Refs & State
  const [todaySalesKpi, setTodaySalesKpi] = useState<number>(0);
  const [todayPurchaseKpi, setTodayPurchaseKpi] = useState<number>(0);
  const liveCustomerCountRef = useRef<HTMLDivElement>(null);
  const tableTotalSaleRef = useRef<HTMLSpanElement>(null);

  // Monthly Overview Badge Display Refs
  const monthlyTotalPurchaseRef = useRef<HTMLDivElement>(null);
  const monthlyTotalStockRef = useRef<HTMLDivElement>(null);
  const monthlyTotalSaleRef = useRef<HTMLDivElement>(null);
  const monthlyRemainingStockRef = useRef<HTMLDivElement>(null);

  // Tables
  const todaySalesTableBodyRef = useRef<HTMLTableSectionElement>(null);
  const salesGrandQtyRef = useRef<HTMLTableCellElement>(null);
  const salesGrandCostRef = useRef<HTMLTableCellElement>(null);
  const salesGrandAmountRef = useRef<HTMLTableCellElement>(null);
  const salesGrandProfitRef = useRef<HTMLTableCellElement>(null);
  const monthlyTableBodyRef = useRef<HTMLTableSectionElement>(null);
  const purchasesTableBodyRef = useRef<HTMLTableSectionElement>(null);
  const purchaseGrandQtyRef = useRef<HTMLTableCellElement>(null);
  const purchaseGrandCostRef = useRef<HTMLTableCellElement>(null);
  const purchaseGrandSaleRef = useRef<HTMLTableCellElement>(null);
  const gasUrlInputRef = useRef<HTMLInputElement>(null);

  // In-memory cache for fast search & offline access
  const todaySalesCacheRef = useRef<TransactionRecord[]>([]);
  const todayPurchasesCacheRef = useRef<TransactionRecord[]>([]);

  // Dual Theme Engine (Strict 2-mode: Dark Mode & Light Mode)
  const [theme, setTheme] = useState<"dark" | "light">("dark");

  const applyAppTheme = (next: "dark" | "light") => {
    setTheme(next);
    document.documentElement.setAttribute("data-theme", next);
    if (next === "light") {
      document.documentElement.classList.remove("dark");
    } else {
      document.documentElement.classList.add("dark");
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute("content", next === "light" ? "#ffffff" : "#0b1120");
    }
    try {
      localStorage.setItem("dsp_epos_theme", next);
      localStorage.removeItem("dsp_last_dark_theme");
    } catch {}
  };

  useEffect(() => {
    try {
      const rawTheme = localStorage.getItem("dsp_epos_theme");
      const saved: "dark" | "light" = rawTheme === "light" ? "light" : "dark";
      applyAppTheme(saved);

      const savedLang = localStorage.getItem("dsp_ui_lang");
      if (savedLang === "bn" || savedLang === "en") {
        setUiLang(savedLang);
        uiLangRef.current = savedLang;
        digitModeRef.current = savedLang === "en" ? "en" : "bn";
      }

      const savedName = localStorage.getItem("dsp_shop_name");
      if (savedName) setShopName(savedName);
      const savedSub = localStorage.getItem("dsp_shop_subtitle");
      if (savedSub) setShopSubtitle(savedSub);
      const savedPhone = localStorage.getItem("dsp_shop_phone");
      if (savedPhone) setShopPhone(savedPhone);

      // Restore active tab-session login only (fresh app open always requires Manager or Admin password)
      const savedSessionRole = sessionStorage.getItem("dsp_session_role");
      if (savedSessionRole === "admin" || savedSessionRole === "manager") {
        setUserRole(savedSessionRole);
        userRoleRef.current = savedSessionRole;
      }
      setHasSheetEndpoint(syncEngine.hasEndpoint());
      const savedManagerPin = localStorage.getItem("dsp_manager_pin");
      if (savedManagerPin) {
        setManagerPin(savedManagerPin);
      }
      const savedPin = localStorage.getItem("dsp_admin_pin");
      if (savedPin) {
        setAdminPin(savedPin);
      }

      // Dynamic domain/host detection for custom domain support
      let handleBeforeInstall: ((e: Event) => void) | null = null;
      let handleAppInstalled: (() => void) | null = null;

      if (typeof window !== "undefined") {
        setCurrentOrigin(window.location.origin);
        setCurrentHostname(window.location.host);

        // Detect if running as standalone PWA app & listen for install prompt
        const isStandalone =
          window.matchMedia("(display-mode: standalone)").matches ||
          (window.navigator as any).standalone === true ||
          document.referrer.includes("android-app://");
        setIsStandaloneApp(isStandalone);

        handleBeforeInstall = (e: Event) => {
          e.preventDefault();
          setDeferredInstallPrompt(e);
        };

        handleAppInstalled = () => {
          setIsStandaloneApp(true);
          setDeferredInstallPrompt(null);
        };

        window.addEventListener("beforeinstallprompt", handleBeforeInstall);
        window.addEventListener("appinstalled", handleAppInstalled);
      }

      // Listen for live Manager & Admin password updates synced from Google Sheet ('পাসওয়ার্ড_ও_সেটিংস' tab)
      const handleAuthConfigUpdated = (e: Event) => {
        const detail = (e as CustomEvent).detail || {};
        if (detail.managerPin && String(detail.managerPin).length >= 4) {
          setManagerPin(detail.managerPin);
        }
        if (detail.adminPin && String(detail.adminPin).length >= 4) {
          setAdminPin(detail.adminPin);
        }
      };
      window.addEventListener("dsp-auth-config-updated", handleAuthConfigUpdated);

      try {
        const savedPaperWidth = localStorage.getItem("dsp_receipt_paper_width");
        if (savedPaperWidth === "58mm" || savedPaperWidth === "80mm") {
          setReceiptPaperWidth(savedPaperWidth);
        }
      } catch {}

      // Load saved Modular Feature Flags & subscribe to live remote updates from Google Sheet
      try {
        const savedFlagsRaw = localStorage.getItem("dsp_feature_flags");
        if (savedFlagsRaw) {
          setFeatureFlags(normalizeFeatureFlags(JSON.parse(savedFlagsRaw)));
        }
      } catch {}

      const handleFeatureFlagsUpdated = (e: Event) => {
        const detail = (e as CustomEvent).detail;
        if (detail && typeof detail === "object") {
          const normalized = normalizeFeatureFlags(detail);
          featureFlagsRef.current = normalized;
          setFeatureFlags(normalized);
        }
      };
      window.addEventListener("dsp-feature-flags-updated", handleFeatureFlagsUpdated);

      // Persistent Storage lock for zero-data-loss offline safety
      if (typeof navigator !== "undefined" && navigator.storage && navigator.storage.persist) {
        navigator.storage.persist().catch(() => {});
      }

      return () => {
        if (handleBeforeInstall) window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
        if (handleAppInstalled) window.removeEventListener("appinstalled", handleAppInstalled);
        window.removeEventListener("dsp-auth-config-updated", handleAuthConfigUpdated);
        window.removeEventListener("dsp-feature-flags-updated", handleFeatureFlagsUpdated);
      };
    } catch {}
  }, []);

  const toggleTheme = () => {
    applyAppTheme(theme === "light" ? "dark" : "light");
  };

  // PWA App Install Handler
  const handleInstallClick = async () => {
    if (deferredInstallPrompt) {
      try {
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === "accepted") {
          setIsStandaloneApp(true);
        }
        setDeferredInstallPrompt(null);
      } catch {
        setIsInstallModalOpen(true);
      }
    } else {
      setIsInstallModalOpen(true);
    }
  };

  const toggleUiLang = () => {
    const next = uiLang === "bn" ? "en" : "bn";
    setUiLang(next);
    uiLangRef.current = next;
    digitModeRef.current = next === "en" ? "en" : "bn";
    try {
      localStorage.setItem("dsp_ui_lang", next);
    } catch {}
  };

  const openLoginModal = (role: "manager" | "admin", pendingTab: "counter" | "due" | "expense" | "cash" | "monthly" | "purchase" | "sync" | null = null) => {
    pendingTabRef.current = pendingTab;
    setLoginModalRole(role);
    setPinError("");
    setPinInput("");
    setIsAdminModalOpen(true);
  };

  const handleRoleLogin = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const entered = pinInput.trim();
    if (!entered) {
      setPinError(uiLang === "en" ? "Please enter password / PIN." : "অনুগ্রহ করে পাসওয়ার্ড / পিন দিন।");
      return;
    }

    if (loginModalRole === "admin") {
      if (entered === adminPin.trim()) {
        setUserRole("admin");
        userRoleRef.current = "admin";
        try {
          sessionStorage.setItem("dsp_session_role", "admin");
        } catch {}
        setIsAdminModalOpen(false);
        setPinInput("");
        setPinError("");
        if (pendingTabRef.current) {
          setActiveTab(pendingTabRef.current);
          pendingTabRef.current = null;
        }
      } else {
        setPinError(uiLang === "en" ? "Incorrect Admin password!" : "ভুল অ্যাডমিন পাসওয়ার্ড!");
        setPinInput("");
      }
    } else {
      if (entered === managerPin.trim()) {
        setUserRole("manager");
        userRoleRef.current = "manager";
        try {
          sessionStorage.setItem("dsp_session_role", "manager");
        } catch {}
        setIsAdminModalOpen(false);
        setPinInput("");
        setPinError("");
        const targetTab = pendingTabRef.current || activeTab;
        if (pendingTabRef.current) {
          setActiveTab(pendingTabRef.current);
        }
        pendingTabRef.current = null;
        setTimeout(() => {
          if (targetTab === "counter") saleAmountInputRef.current?.focus();
          if (targetTab === "purchase") purchaseAmountInputRef.current?.focus();
        }, 80);
      } else {
        setPinError(uiLang === "en" ? "Incorrect Manager password!" : "ভুল ম্যানেজার পাসওয়ার্ড!");
        setPinInput("");
      }
    }
  };

  const handleLogout = () => {
    setUserRole("guest");
    userRoleRef.current = "guest";
    setPendingDeleteAction(null);
    setPendingPermanentLock(null);
    setDeletePinInput("");
    setDeletePinError("");
    setShowOpeningStockModal(false);
    setEditingSaleMeta(null);
    setDueSlipId(null);
    setActiveDueCustomerCode(null);
    setActiveCashPerson(null);
    setCashPersonPayAmount("");
    setCashSearchQuery("");
    setCashNameQuery("");
    setSelectedCashPersonCode("");
    setShowCashSuggestions(false);
    setRepayLoanId(null);
    setPreviewSaleSlip(null);
    setDiagText("");
    setDateFilterPreset("all");
    setCustomFromDate("");
    setCustomToDate("");
    setLedgerSearch("");
    if (saleAmountInputRef.current) saleAmountInputRef.current.value = "";
    if (saleProductNameInputRef.current) saleProductNameInputRef.current.value = "";
    if (saleQtyInputRef.current) saleQtyInputRef.current.value = "1";
    if (saleCostPriceInputRef.current) saleCostPriceInputRef.current.value = "";
    saleCostManualRef.current = false;
    saleAmountManualRef.current = false;
    if (purchaseAmountInputRef.current) purchaseAmountInputRef.current.value = "";
    if (purchaseNotesInputRef.current) purchaseNotesInputRef.current.value = "";
    try {
      sessionStorage.removeItem("dsp_session_role");
      localStorage.removeItem("dsp_user_role");
    } catch {}
    if (activeTab === "monthly" || activeTab === "sync") {
      setActiveTab("counter");
    }
  };

  const handleTabClick = (tab: "counter" | "due" | "expense" | "cash" | "monthly" | "purchase" | "sync") => {
    setIsMoreMenuOpen(false);
    setIsPrefMenuOpen(false);
    if (tab === "counter" || tab === "purchase" || tab === "due" || tab === "expense" || tab === "cash") {
      setActiveTab(tab);
      return;
    }
    if ((tab === "monthly" || tab === "sync") && (userRole === "admin" || userRole === "manager")) {
      setActiveTab(tab);
      return;
    }
    if (userRole === "admin") {
      setActiveTab(tab);
    } else {
      openLoginModal("admin", tab);
    }
  };

  useEffect(() => {
    userRoleRef.current = userRole;
    renderTodaySales(todaySalesCacheRef.current);
    renderTodayPurchases(todayPurchasesCacheRef.current);
    applyMonthlyFilterAndRender();
  }, [userRole]);

  useEffect(() => {
    featureFlagsRef.current = featureFlags;
    refreshAllData();
  }, [featureFlags]);

  useEffect(() => {
    uiLangRef.current = uiLang;
    digitModeRef.current = uiLang === "en" ? "en" : "bn";
    refreshAllData();
    applyMonthlyFilterAndRender();
  }, [uiLang]);

  // Click-outside listener for Header & Secondary Nav dropdown menus
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      if (prefMenuRef.current && !prefMenuRef.current.contains(target)) {
        setIsPrefMenuOpen(false);
      }
      if (moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setIsMoreMenuOpen(false);
      }
    };
    if (isPrefMenuOpen || isMoreMenuOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      document.addEventListener("touchstart", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("touchstart", handleClickOutside);
    };
  }, [isPrefMenuOpen, isMoreMenuOpen]);

  useEffect(() => {
    // Unregister stale service workers in dev
    if (typeof window !== "undefined" && "serviceWorker" in navigator) {
      navigator.serviceWorker.getRegistrations().then((registrations) => {
        for (let registration of registrations) {
          registration.update();
        }
      });
    }

    initPWA();
    dbManager.init().then(() => {
      refreshAllData();
      if (syncEngine.hasEndpoint()) {
        syncEngine.triggerSync();
      }
    });

    if (gasUrlInputRef.current) {
      gasUrlInputRef.current.value = syncEngine.getEndpointUrl();
    }

    const applySyncPillDom = (state: string, message?: string) => {
      const curLang = uiLangRef.current;
      if (syncPillRef.current) {
        syncPillRef.current.setAttribute("data-status", state);
        syncPillRef.current.title = message || state;
      }
      if (syncMsgRef.current) {
        if (state === "synced") {
          syncMsgRef.current.textContent = curLang === "en" ? "✓ Synced" : "✓ সিঙ্কড";
        } else if (state === "syncing") {
          syncMsgRef.current.textContent = curLang === "en" ? "⟳ Syncing..." : "⟳ সিঙ্ক হচ্ছে...";
        } else if (state === "offline") {
          syncMsgRef.current.textContent = curLang === "en" ? "⚡ Offline" : "⚡ অফলাইন";
        } else if (state === "error") {
          syncMsgRef.current.textContent = curLang === "en" ? "❌ Sync Error" : "❌ সিঙ্ক এরর";
        } else if (!syncEngine.hasEndpoint()) {
          syncMsgRef.current.textContent = curLang === "en" ? "⚙️ Set Sheet" : "⚙️ শিট সেট";
        } else {
          syncMsgRef.current.textContent = message || (curLang === "en" ? "⚡ Offline" : "⚡ অফলাইন");
        }
      }
    };

    // Direct DOM Sync Status Listener (Clean, non-jumping badges with hover tooltip)
    const handleSyncEvent = (e: any) => {
      const { state, message } = e.detail;
      lastSyncStatusRef.current = { state, message: message || "" };
      applySyncPillDom(state, message);
      if (state === "synced") {
        refreshAllData();
      } else if (state === "error" || state === "offline") {
        refreshSyncInfo(); // the pending count must show up even when the sync itself keeps failing
      }
      // A failed background sync used to be visible only as a small header pill most
      // cashiers never look at -- surface it as a toast too, since a silently-failing
      // sync is exactly the kind of thing that looks fine until "today's sales" is
      // suddenly missing.
      if (state === "error") {
        showToast(message || (uiLangRef.current === "en" ? "Sync failed" : "সিঙ্ক ব্যর্থ হয়েছে"), "error");
      }
    };

    window.addEventListener("madhuban-sync-event", handleSyncEvent);

    // A window left open for hours keeps running old code (and old settings in memory). Once a minute, and when it
    // comes back to the front, ask which build is live: if it is a newer one, reload — unless the user is typing.
    const checkBuild = async () => {
      const mine = process.env.NEXT_PUBLIC_BUILD_ID || "";
      if (!mine) return;
      try {
        const res = await fetch(`/api/version?t=${Date.now()}`, { cache: "no-store" });
        const latest = String((await res.json())?.build || "");
        const ae = document.activeElement as HTMLElement | null;
        const typing = !!ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable);
        const modalOpen = !!document.querySelector(".modal-backdrop");
        const done = sessionStorage.getItem("dsp_reloaded_for_build") || "";
        if (shouldReloadForBuild({ mine, latest, typing, modalOpen, alreadyReloadedFor: done })) {
          sessionStorage.setItem("dsp_reloaded_for_build", latest);
          window.location.reload();
        }
      } catch {}
    };
    const buildTimer = setInterval(checkBuild, 60000);
    const dayTimer = setInterval(() => {
      const currentDate = dbManager.getTodayDateString();
      if (currentDate !== lastDateRef.current) {
        lastDateRef.current = currentDate;
        setDayRolloverTick((n) => n + 1);
        refreshAllData();
      }
    }, 30000);
    const onBackToFront = () => {
      if (document.visibilityState === "visible") {
        const currentDate = dbManager.getTodayDateString();
        if (currentDate !== lastDateRef.current) {
          lastDateRef.current = currentDate;
          setDayRolloverTick((n) => n + 1);
          refreshAllData();
        }
        checkBuild();
      }
    };
    document.addEventListener("visibilitychange", onBackToFront);

    // Auto-focus the sale amount input on load only if logged in
    if (userRoleRef.current !== "guest") {
      saleAmountInputRef.current?.focus();
    }

    return () => {
      clearInterval(buildTimer);
      clearInterval(dayTimer);
      document.removeEventListener("visibilitychange", onBackToFront);
      window.removeEventListener("madhuban-sync-event", handleSyncEvent);
    };
  }, []);

  const lockSuperAdmin = () => {
    setSuperAdminUnlocked(false);
    setSuperAdminGasCode("");
    setSuperAdminPasswordInput("");
    setShowSuperAdminPassword(false);
    setSuperAdminError("");
    setIsSuperAdminModalOpen(false);
    setGasCopied(false);
  };

  // When active tab changes, refresh relevant DOM data, auto-focus, and auto-lock Super Admin
  useEffect(() => {
    refreshAllData();
    if (activeTab === "counter" && userRoleRef.current !== "guest") {
      setTimeout(() => saleAmountInputRef.current?.focus(), 50);
    }
    if (activeTab !== "sync") {
      lockSuperAdmin();
    }
  }, [activeTab]);

  // Auto-lock Super Admin immediately if user logs out or switches away from Admin role
  useEffect(() => {
    if (userRole !== "admin") {
      lockSuperAdmin();
    }
  }, [userRole]);

  useEffect(() => {
    if (!lastSyncStatusRef.current.state || !syncMsgRef.current) return;
    const { state, message } = lastSyncStatusRef.current;
    if (state === "synced") syncMsgRef.current.textContent = uiLang === "en" ? "✓ Synced" : "✓ সিঙ্কড";
    else if (state === "syncing") syncMsgRef.current.textContent = uiLang === "en" ? "⟳ Syncing..." : "⟳ সিঙ্ক হচ্ছে...";
    else if (state === "offline") syncMsgRef.current.textContent = uiLang === "en" ? "⚡ Offline" : "⚡ অফলাইন";
    else if (state === "error") syncMsgRef.current.textContent = uiLang === "en" ? "❌ Sync Error" : "❌ সিঙ্ক এরর";
    else if (!syncEngine.hasEndpoint()) syncMsgRef.current.textContent = uiLang === "en" ? "⚙️ Set Sheet" : "⚙️ শিট সেট";
    else syncMsgRef.current.textContent = message || (uiLang === "en" ? "⚡ Offline" : "⚡ অফলাইন");
  }, [uiLang]);

  useEffect(() => {
    if (!activeDueCustomerCode) {
      prevCustomerRemRef.current = null;
      return;
    }
    const c = buildDueCustomers(dueEntries).customers.find((x) => x.code === activeDueCustomerCode);
    if (c && prevCustomerRemRef.current !== null && prevCustomerRemRef.current !== c.remaining) {
      setCustomerPayAmount(c.remaining > 0 ? String(c.remaining) : "");
    }
    prevCustomerRemRef.current = c ? c.remaining : null;
  }, [activeDueCustomerCode, dueEntries]);

  useEffect(() => {
    if (!activeCashPerson) {
      prevCashPersonRemRef.current = null;
      return;
    }
    const entries =
      activeCashPerson.kind === "receivable"
        ? buildReceivables(expenseEntries)
        : buildLoans(expenseEntries.filter((x) => entryKind(x.id) === "OUT" || entryKind(x.id) === "RETURN")).loans;
    const p = buildCashPeople(entries, activeCashPerson.kind).people.find((x) => x.code === activeCashPerson.code);
    if (p && prevCashPersonRemRef.current !== null && prevCashPersonRemRef.current !== p.remaining) {
      setCashPersonPayAmount(p.remaining > 0 ? String(p.remaining) : "");
    }
    prevCashPersonRemRef.current = p ? p.remaining : null;
  }, [activeCashPerson, expenseEntries]);

  // If a currently active tab is disabled remotely or via Super Admin toggle, safely return to counter
  useEffect(() => {
    if (activeTab === "purchase" && !featureFlags.purchase_tab) {
      setActiveTab("counter");
    } else if (activeTab === "monthly" && !featureFlags.monthly_tab) {
      setActiveTab("counter");
    } else if (activeTab === "due" && !featureFlags.addon_due_ledger) {
      setActiveTab("counter");
    } else if ((activeTab === "expense" || activeTab === "cash") && !featureFlags.addon_expense) {
      setActiveTab("counter");
    }
  }, [activeTab, featureFlags]);

  // Refresh All Tables & KPI Badges (Direct DOM - 0ms React overhead)
  // Several refreshes can be in flight at once (a sync finishing, the user saving something, ...).
  // Each one reads EVERYTHING first and only then applies it in one go, and a refresh that was
  // overtaken by a newer one throws its (older) result away — so the numbers on screen (cash boxes
  // use sales + expenses + dues together) never mix two different moments and never jump back.
  // Is everything that was written actually reaching the Google Sheet? (shown on the খরচ / ক্যাশ সামারী pages)
  const [syncInfo, setSyncInfo] = useState<{ mode: "gas" | "sheets" | "none"; pending: number }>({ mode: "none", pending: 0 });
  const refreshSyncInfo = async () => {
    try {
      const pending = (await dbManager.getPendingMutations(1000)).length;
      setSyncInfo({ mode: syncEngine.getBackendMode(), pending });
    } catch {}
  };
  // "সমস্যা ধরার রিপোর্ট": a plain-text snapshot of the sync state to paste to whoever is helping (no PINs, only the
  // last 6 characters of the Sheet link).
  const [diagText, setDiagText] = useState("");
  const buildDiagnostics = async () => {
    const pending = await dbManager.getPendingMutations(1000);
    const byKind: Record<string, number> = {};
    for (const m of pending) {
      const k = String(m.record_id || "").split("-")[0] || "?";
      byKind[k] = (byKind[k] || 0) + 1;
    }
    const url = syncEngine.getEndpointUrl();
    const entries = await dbManager.getExpenseEntries();
    const today = dbManager.getTodayDateString();
    const lines = [
      `time: ${new Date().toISOString()} (Dhaka today ${today})`,
      `mode: ${syncEngine.getBackendMode()}  link-end: ${url ? "…" + url.slice(-6) : "(none)"}`,
      `online: ${typeof navigator !== "undefined" ? navigator.onLine : "?"}`,
      `waiting to be sent: ${pending.length} ${JSON.stringify(byKind)}`,
      `screen: আজকের ক্যাশ=${todayNet} আজকের হ্যান্ড ক্যাশ=${todayHandCash} খরচ=${todayExpenseTotal} বের=${outToday} ফেরত=${returnedToday} বিক্রি(আজ)=${dailySales.filter((x) => x.date === today).reduce((a, x) => a + x.total, 0)}`,
      `entries on this phone (${entries.length}):`,
      ...entries.slice(0, 40).map((e) => `  ${e.id.slice(0, 8)} ${e.date} ${e.time} ${e.amount} "${e.description.slice(0, 20)}"`),
      `sync diary:`,
      ...syncEngine.getDebugLog().map((l) => "  " + l),
    ];
    setDiagText(lines.join("\n"));
  };
  const refreshSeqRef = useRef(0);
  const refreshAllData = async () => {
    const seq = ++refreshSeqRef.current;
    try {
      // ---- read everything ----
      const sales = await dbManager.getTodaySales();
      const purchases = await dbManager.getTodayPurchases();
      const allTx = await dbManager.getAllActiveTransactions();
      const dues = await dbManager.getDueEntries();
      let expenseRows = await dbManager.getExpenseEntries();
      // ওপেনিং স্টক (Opening Stock) is permanent across months/years; only cleared on full system reset.
      let stockRow = expenseRows
        .filter((x) => entryKind(x.id) === "STOCK")
        .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
      if (!stockRow) {
        let legacy = 0;
        try {
          legacy = parseFloat(localStorage.getItem("dsp_opening_stock") || "0");
        } catch {}
        if (legacy > 0 && !stockMigratingRef.current) {
          // (refreshAllData can run several times at once: only one of them may do the move)
          stockMigratingRef.current = true;
          try {
            await dbManager.setOpeningStock(legacy);
            try {
              localStorage.removeItem("dsp_opening_stock");
            } catch {}
            expenseRows = await dbManager.getExpenseEntries();
            stockRow = expenseRows
              .filter((x) => entryKind(x.id) === "STOCK")
              .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
            syncEngine.triggerSync();
            // newer refreshes that started while we were moving the value saw "no stock yet": run one more
            setTimeout(() => refreshAllData(), 0);
          } finally {
            stockMigratingRef.current = false;
          }
        }
      }
      const allStockItems = expenseRows
        .filter((x) => entryKind(x.id) === "STOCK_ITEM")
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
      const stockItems = allStockItems;
      const osSummary = summarizeOpeningStockItems(stockItems);
      const useItemizedOpening = Boolean(featureFlagsRef.current.opening_stock_itemized);
      const stockValue = useItemizedOpening ? osSummary.totalMrp : (stockRow ? stockRow.amount : 0);
      const stockCostValue = useItemizedOpening ? osSummary.totalCost : 0;

      const todayMonth = dbManager.getTodayDateString().slice(0, 7);
      monthlyOpeningMapRef.current = {
        [todayMonth]: { mrp: stockValue, cost: stockCostValue },
      };

      const summaries = await dbManager.getDailySummaries(stockValue, stockCostValue);

      // a newer refresh has started meanwhile: its result is fresher, drop this one
      if (seq !== refreshSeqRef.current) return;
      refreshSyncInfo();

      // ---- apply everything together ----
      openingStockRef.current = stockValue;
      openingStockCostRef.current = stockCostValue;
      setOpeningStock(stockValue);
      setOpeningStockCost(stockCostValue);
      setOpeningStockItems(stockItems);
      setHasOpeningStockLocked(Boolean(stockRow && stockRow.amount > 0));
      setDueEntries(dues);
      setExpenseEntries(expenseRows);

      const catalog = buildProductCatalog(allTx, allStockItems);
      productCatalogRef.current = catalog;
      setProductCatalog(catalog);

      todaySalesCacheRef.current = sales;
      renderTodaySales(sales);
      todayPurchasesCacheRef.current = purchases;
      renderTodayPurchases(purchases);

      const todaySalesTotal = sales.reduce((acc, curr) => acc + curr.amount, 0);
      const todayPurchaseTotal = purchases.reduce((acc, curr) => acc + curr.amount, 0);

      const curDigits = digitModeRef.current;
      const curLang = uiLangRef.current;

      setTodaySalesKpi(Math.round((todaySalesTotal + Number.EPSILON) * 100) / 100);
      setTodayPurchaseKpi(Math.round((todayPurchaseTotal + Number.EPSILON) * 100) / 100);
      if (tableTotalSaleRef.current) tableTotalSaleRef.current.textContent = formatCurrency(todaySalesTotal, curDigits);
      if (liveCustomerCountRef.current) liveCustomerCountRef.current.textContent = formatCustomerCount(sales.length, curDigits, curLang);

      setDailySales(summaries.map((r) => ({ date: r.date, total: r.total_sale })));
      // each day's খরচ for the ledger's last column (a day with only expenses gets its own row; stock carries over)
      const expenseByDay = new Map<string, number>();
      for (const x of expenseRows) {
        if (entryKind(x.id) === "EXPENSE") expenseByDay.set(x.date, (expenseByDay.get(x.date) || 0) + x.amount);
      }
      for (const [d] of expenseByDay) {
        if (!summaries.some((r) => r.date === d)) {
          const earlier = summaries
            .filter((r) => r.date < d)
            .sort((a, b) => b.date.localeCompare(a.date))[0];
          const carry = earlier ? earlier.remaining_stock : stockValue;
          const carryMrp = earlier ? (earlier.remaining_stock_mrp ?? earlier.remaining_stock) : stockValue;
          const carryCost = earlier ? (earlier.remaining_stock_cost ?? 0) : stockCostValue;
          summaries.push({
            date: d,
            opening_stock: carry,
            total_purchase: 0,
            total_stock: carry,
            total_sale: 0,
            remaining_stock: carry,
            sales_count: 0,
            opening_stock_mrp: carryMrp,
            opening_stock_cost: carryCost,
            total_purchase_mrp: 0,
            total_stock_mrp: carryMrp,
            total_stock_cost: carryCost,
            total_sale_cost: 0,
            remaining_stock_mrp: carryMrp,
            remaining_stock_cost: carryCost,
          });
        }
      }
      summaries.sort((a, b) => b.date.localeCompare(a.date));
      summaries.forEach((r) => {
        r.total_expense = Math.round(((expenseByDay.get(r.date) || 0) + Number.EPSILON) * 100) / 100;
      });
      renderMonthlySummaries(summaries);
    } catch (e) {
      console.error("[ePOS] Failed to refresh data:", e);
    }
  };

  // Render Today's Sales Table
  const renderTodaySales = (sales: TransactionRecord[]) => {
    if (!todaySalesTableBodyRef.current) return;

    const curDigits = digitModeRef.current;
    const curLang = uiLangRef.current;
    const tCur = translations[curLang];
    const flagsCur = featureFlagsRef.current;
    const roleCur = userRoleRef.current;

    const showProductCol = Boolean(flagsCur.counter_product_name || flagsCur.purchase_itemized);
    const showQtyCol = Boolean(flagsCur.purchase_itemized);
    const showCostCol = Boolean(flagsCur.counter_cost_price || flagsCur.purchase_itemized);
    const showProfitCol = roleCur === "admin" && showCostCol;
    const isEnhanced = showProductCol || showCostCol;
    const colCount = isEnhanced
      ? 5 + (showQtyCol ? 1 : 0) + (showCostCol ? 1 : 0) + (showProfitCol ? 1 : 0)
      : 5;

    let todayProfitTotal = 0;
    let todayProfitCount = 0;
    sales.forEach((s) => {
      if (isDueNote(s.notes)) return;
      const meta = parseSaleMeta(s.notes);
      const p = saleProfit(s.amount, meta.costPrice);
      if (p !== null) {
        todayProfitTotal += p;
        todayProfitCount += 1;
      }
    });
    const roundedProfitTotal = Math.round((todayProfitTotal + Number.EPSILON) * 100) / 100;
    setTodayAdminProfit({
      total: roundedProfitTotal,
      count: todayProfitCount,
    });

    if (sales.length === 0) {
      todaySalesTableBodyRef.current.innerHTML = `
        <tr>
          <td colspan="${colCount}" class="text-center py-10 mobile-empty-cell">
            <div class="empty-state-box">
              <div class="empty-state-icon">☀️</div>
              <div class="empty-state-title">${tCur.emptySalesTitle}</div>
              <p class="empty-state-desc">${tCur.emptySalesDesc}</p>
            </div>
          </td>
        </tr>
      `;
      if (salesGrandQtyRef.current) salesGrandQtyRef.current.textContent = "—";
      if (salesGrandCostRef.current) salesGrandCostRef.current.textContent = "—";
      if (salesGrandAmountRef.current) salesGrandAmountRef.current.textContent = formatCurrency(0, curDigits);
      if (salesGrandProfitRef.current) {
        salesGrandProfitRef.current.textContent = "—";
        salesGrandProfitRef.current.className = "font-bold text-slate-400";
      }
      return;
    }

    const fragment = document.createDocumentFragment();
    const reversed = [...sales].reverse();

    const canDelete = roleCur === "admin";
    let sumQty = 0;
    let sumCost = 0;
    let hasCostTotal = false;
    let sumAmount = 0;

    reversed.forEach((s) => {
      const tr = document.createElement("tr");
      if (s.id === lastAddedSaleIdRef.current) {
        tr.classList.add("row-just-added");
      }
      const serialDisplay = formatDigitString(s.serial_no, curDigits);
      const timeDisplay = formatDigitString(s.time, curDigits);
      const dateDisplay = formatLedgerDate(s.date, curDigits);
      const due = isDueNote(s.notes);
      const meta = due ? { productName: "", costPrice: null, quantity: 1 } : parseSaleMeta(s.notes);
      const effectiveFlags = {
        counter_product_name: showProductCol,
        counter_cost_price: showCostCol,
      };
      const amountDisplay = formatCurrency(s.amount, curDigits);
      const perms = due ? { canOpen: false } : canEditSaleMeta(roleCur, meta, effectiveFlags);

      if (!due) {
        sumQty += meta.quantity;
        if (meta.costPrice !== null) {
          sumCost += meta.costPrice;
          hasCostTotal = true;
        }
      }
      sumAmount += s.amount || 0;

      const actionsHtml = `
        <td class="text-right" data-label="${escapeHtml(tCur.colAction)}">
          <div class="mobile-cell-actions">
            ${perms.canOpen ? `
              <button data-action="edit-meta" data-id="${escapeHtml(s.id)}" class="btn-table-action" title="${curLang === "en" ? "Add/Edit product & cost" : "পণ্যের নাম ও ক্রয়মূল্য লিখুন"}">
                ✏️
              </button>
            ` : ""}
            <button data-action="print" data-id="${escapeHtml(s.id)}" class="btn-table-action" title="${tCur.printSlipBtn}">
              🖨️ ${tCur.printSlipBtn}
            </button>
            ${canDelete ? `
              <button data-action="delete" data-id="${escapeHtml(s.id)}" class="btn-table-danger" title="${curLang === "en" ? "Delete" : "মুছুন"}">
                🗑️
              </button>
            ` : ""}
          </div>
        </td>
      `;

      if (isEnhanced) {
        const productColTitle = showProductCol ? (curLang === "en" ? "Product" : "পণ্যের নাম") : tCur.colDesc;
        let productCellHtml = "";
        if (due) {
          productCellHtml = `<td class="font-medium text-white" data-label="${escapeHtml(productColTitle)}">📒 ${escapeHtml(dueNameFromNote(s.notes))} (${curLang === "en" ? "Due" : "বাকি"})</td>`;
        } else if (meta.productName) {
          const qtyInline = !showQtyCol && meta.quantity > 1
            ? ` <span class="sale-chip-cost">×${formatDigitString(meta.quantity, curDigits)}</span>`
            : "";
          productCellHtml = `<td class="font-medium text-white" data-label="${escapeHtml(productColTitle)}">🏷️ ${escapeHtml(meta.productName)}${qtyInline}</td>`;
        } else {
          const qtyInline = !showQtyCol && meta.quantity > 1
            ? ` <span class="sale-chip-cost">×${formatDigitString(meta.quantity, curDigits)}</span>`
            : "";
          productCellHtml = `<td class="text-slate-400" data-label="${escapeHtml(productColTitle)}">${tCur.customerPrefix} #${serialDisplay}${qtyInline}</td>`;
        }

        const qtyCellHtml = showQtyCol
          ? `<td class="font-semibold text-slate-200" data-label="${curLang === "en" ? "Qty (pcs)" : "পরিমাণ (পিস)"}">${due ? "—" : `${formatDigitString(meta.quantity, curDigits)} ${curLang === "en" ? "pcs" : "পিস"}`}</td>`
          : "";

        const costCellHtml = showCostCol
          ? `<td class="font-bold text-amber-300" data-label="${curLang === "en" ? "Total Cost (৳)" : "মোট ক্রয় (৳)"}">${!due && meta.costPrice !== null ? formatCurrency(meta.costPrice, curDigits) : "—"}</td>`
          : "";

        let profitCellHtml = "";
        if (showProfitCol) {
          const p = !due ? saleProfit(s.amount, meta.costPrice) : null;
          if (p !== null) {
            const sign = p >= 0 ? "+" : "";
            const cls = p >= 0 ? "text-emerald-400" : "text-rose-400";
            profitCellHtml = `<td class="font-bold ${cls}" data-label="${curLang === "en" ? "Profit (৳)" : "লাভ (৳)"}" data-testid="sale-row-profit">${sign}${formatCurrency(p, curDigits)}</td>`;
          } else {
            profitCellHtml = `<td class="text-slate-500" data-label="${curLang === "en" ? "Profit (৳)" : "লাভ (৳)"}">—</td>`;
          }
        }

        tr.innerHTML = `
          <td class="font-bold text-amber-400" data-label="${escapeHtml(tCur.colSerial)}">#${serialDisplay}</td>
          <td class="text-slate-300" data-label="${curLang === "en" ? "Date & Time" : "তারিখ ও সময়"}">
            <div class="mobile-cell-stack">
              <div class="font-semibold text-slate-200">${dateDisplay}</div>
              <div class="text-xs text-slate-400">${timeDisplay}</div>
            </div>
          </td>
          ${productCellHtml}
          ${qtyCellHtml}
          ${costCellHtml}
          <td class="amount-sale" data-label="${escapeHtml(tCur.colSaleAmount)}">${amountDisplay}</td>
          ${profitCellHtml}
          ${actionsHtml}
        `;
      } else {
        const descHtml = due
          ? `📒 ${escapeHtml(dueNameFromNote(s.notes))} (${curLang === "en" ? "Due" : "বাকি"})`
          : `${tCur.customerPrefix} #${serialDisplay}`;

        tr.innerHTML = `
          <td class="font-bold text-amber-400" data-label="${escapeHtml(tCur.colSerial)}">#${serialDisplay}</td>
          <td class="text-slate-300" data-label="${escapeHtml(tCur.colTime)}">${timeDisplay}</td>
          <td class="font-medium text-white" data-label="${escapeHtml(tCur.colDesc)}">${descHtml}</td>
          <td class="amount-sale" data-label="${escapeHtml(tCur.colSaleAmount)}">${amountDisplay}</td>
          ${actionsHtml}
        `;
      }

      fragment.appendChild(tr);
    });

    todaySalesTableBodyRef.current.replaceChildren(fragment);

    if (salesGrandQtyRef.current) {
      salesGrandQtyRef.current.textContent =
        sumQty > 0 ? `${formatDigitString(Math.round((sumQty + Number.EPSILON) * 100) / 100, curDigits)} ${curLang === "en" ? "pcs" : "পিস"}` : "—";
    }
    if (salesGrandCostRef.current) {
      salesGrandCostRef.current.textContent = hasCostTotal
        ? formatCurrency(Math.round((sumCost + Number.EPSILON) * 100) / 100, curDigits)
        : "—";
    }
    if (salesGrandAmountRef.current) {
      salesGrandAmountRef.current.textContent = formatCurrency(Math.round((sumAmount + Number.EPSILON) * 100) / 100, curDigits);
    }
    if (salesGrandProfitRef.current) {
      if (todayProfitCount > 0) {
        const sign = roundedProfitTotal >= 0 ? "+" : "";
        salesGrandProfitRef.current.textContent = `${sign}${formatCurrency(roundedProfitTotal, curDigits)}`;
        salesGrandProfitRef.current.className = `font-bold ${roundedProfitTotal >= 0 ? "text-emerald-400" : "text-rose-400"}`;
      } else {
        salesGrandProfitRef.current.textContent = "—";
        salesGrandProfitRef.current.className = "font-bold text-slate-400";
      }
    }
  };

  // Effect to re-filter and re-render monthly summaries when filter states change
  useEffect(() => {
    dateFilterPresetRef.current = dateFilterPreset;
    customFromDateRef.current = customFromDate;
    customToDateRef.current = customToDate;
    ledgerSearchRef.current = ledgerSearch;
    applyMonthlyFilterAndRender();
  }, [dateFilterPreset, customFromDate, customToDate, ledgerSearch]);

  const applyMonthlyFilterAndRender = () => {
    const allRows = rawMonthlySummariesRef.current || [];

    const todayStr = dbManager.getTodayDateString();
    const parts = todayStr.split("-");
    const todayDateObj = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    const toDateStr = (d: Date) => {
      const year = d.getFullYear();
      const month = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${year}-${month}-${day}`;
    };

    const currentPreset = dateFilterPresetRef.current;
    const currentFrom = customFromDateRef.current;
    const currentTo = customToDateRef.current;
    const currentSearch = ledgerSearchRef.current;

    let filtered = allRows.slice();

    if (currentPreset === "today") {
      filtered = filtered.filter((r) => r.date === todayStr);
    } else if (currentPreset === "7days") {
      const sevenDaysAgo = new Date(todayDateObj.getTime() - 6 * 24 * 60 * 60 * 1000);
      const startStr = toDateStr(sevenDaysAgo);
      filtered = filtered.filter((r) => r.date >= startStr && r.date <= todayStr);
    } else if (currentPreset === "month") {
      const currentMonthPrefix = todayStr.substring(0, 7);
      filtered = filtered.filter((r) => r.date.startsWith(currentMonthPrefix));
    } else if (currentPreset === "custom") {
      if (currentFrom) {
        filtered = filtered.filter((r) => r.date >= currentFrom);
      }
      if (currentTo) {
        filtered = filtered.filter((r) => r.date <= currentTo);
      }
    }

    if (currentSearch.trim()) {
      const q = currentSearch.trim().toLowerCase();
      const qEn = toEnglishDigits(q);
      filtered = filtered.filter((r) => {
        const parts = r.date.split("-");
        const dmySlash = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : "";
        const dmyHyphen = parts.length === 3 ? `${parts[2]}-${parts[1]}-${parts[0]}` : "";
        return (
          r.date.includes(qEn) ||
          dmySlash.includes(qEn) ||
          dmyHyphen.includes(qEn) ||
          r.total_purchase.toString().includes(qEn) ||
          r.total_sale.toString().includes(qEn) ||
          r.remaining_stock.toString().includes(qEn) ||
          r.sales_count.toString().includes(qEn)
        );
      });
    }

    filteredMonthlySummariesRef.current = filtered;

    let totalFilteredPurchase = 0;
    let totalFilteredPurchaseMrp = 0;
    let totalFilteredSale = 0;
    let totalFilteredSaleCost = 0;
    let totalFilteredCust = 0;
    let totalFilteredExpense = 0;
    let totalFilteredProfit = 0;
    let totalFilteredProfitCount = 0;

    filtered.forEach((row) => {
      totalFilteredPurchase += row.total_purchase;
      totalFilteredPurchaseMrp += row.total_purchase_mrp ?? row.total_purchase;
      totalFilteredSale += row.total_sale;
      totalFilteredSaleCost += row.total_sale_cost ?? 0;
      totalFilteredCust += row.sales_count;
      totalFilteredExpense += row.total_expense || 0;
      totalFilteredProfit += row.total_profit || 0;
      totalFilteredProfitCount += row.profit_entries_count || 0;
    });

    const curDigits = digitModeRef.current;
    const curLang = uiLangRef.current;
    const tCur = translations[curLang];
    const costFeatureOn = Boolean(featureFlagsRef.current.counter_cost_price || featureFlagsRef.current.purchase_itemized);
    const useSplitMrp = Boolean(featureFlagsRef.current.opening_stock_itemized || featureFlagsRef.current.purchase_itemized);
    const showAdminProfit = userRoleRef.current === "admin" && costFeatureOn;
    setMonthlyAdminProfit({
      total: Math.round((totalFilteredProfit + Number.EPSILON) * 100) / 100,
      count: totalFilteredProfitCount,
      showCol: showAdminProfit,
    });

    if (monthlyTableBodyRef.current) {
      if (filtered.length === 0) {
        monthlyTableBodyRef.current.innerHTML = `
        <tr>
          <td colspan="${showAdminProfit ? 9 : 8}" class="text-center py-10 mobile-empty-cell">
            <div class="empty-state-box">
              <div class="empty-state-icon">📊</div>
              <div class="empty-state-title">${tCur.noLedgerData}</div>
              <p class="empty-state-desc">${curLang === "en" ? "Try selecting 'All Days' filter or a different date range." : "তারিখের ফিল্টারে 'সব দিন' নির্বাচন করুন বা অন্য তারিখ দিয়ে খুঁজুন।"}</p>
            </div>
          </td>
        </tr>
      `;
      } else {
        const profitColLabel = curLang === "en" ? "Profit (৳)" : "লাভ (টাকা ৳)";
        const fragment = document.createDocumentFragment();
        filtered.forEach((row) => {
          const tr = document.createElement("tr");
          const rowOpen = useSplitMrp ? (row.opening_stock_mrp ?? row.opening_stock ?? 0) : (row.opening_stock || 0);
          const rowPurch = useSplitMrp ? (row.total_purchase_mrp ?? row.total_purchase) : row.total_purchase;
          const rowTotalStock = useSplitMrp ? (row.total_stock_mrp ?? row.total_stock ?? 0) : (row.total_stock || 0);
          const rowSale = row.total_sale;
          const rowRem = useSplitMrp ? (row.remaining_stock_mrp ?? row.remaining_stock) : row.remaining_stock;
          const isPositive = rowRem >= 0;

          const dateStr = formatLedgerDate(row.date, curDigits);
          const openingStr = formatCurrency(rowOpen, curDigits);
          const purchaseStr = formatCurrency(rowPurch, curDigits);
          const totalStockStr = formatCurrency(rowTotalStock, curDigits);
          const saleStr = formatCurrency(rowSale, curDigits);
          const stockStr = formatCurrency(rowRem, curDigits);
          const custStr = formatCustomerCount(row.sales_count, curDigits, curLang);
          const expenseStr = formatCurrency(row.total_expense || 0, curDigits);
          const rowProfit = row.total_profit || 0;
          const hasProfit = (row.profit_entries_count || 0) > 0;
          const profitCellHtml = showAdminProfit
            ? `<td class="ledger-cell-profit ${hasProfit ? (rowProfit >= 0 ? "text-emerald-400" : "text-rose-400") : "text-slate-400"}" style="font-weight:700;" data-label="${escapeHtml(profitColLabel)}">${hasProfit ? formatCurrency(rowProfit, curDigits) : "—"}</td>`
            : "";

          tr.innerHTML = `
          <td class="ledger-cell-date" data-label="${escapeHtml(tCur.colDate)}">${dateStr}</td>
          <td class="ledger-cell-opening" data-label="${escapeHtml(tCur.colOpeningStock)}">${openingStr}</td>
          <td class="ledger-cell-purchase" data-label="${escapeHtml(tCur.colTotalPurchase)}">${purchaseStr}</td>
          <td class="ledger-cell-total-stock" data-label="${escapeHtml(tCur.colTotalStock)}">${totalStockStr}</td>
          <td class="ledger-cell-sale" data-label="${escapeHtml(tCur.colTotalSale)}">${saleStr}</td>
          <td class="${isPositive ? 'ledger-cell-stock-pos' : 'ledger-cell-stock-neg'}" data-label="${escapeHtml(tCur.colRemainingStock)}">
            ${stockStr}
          </td>
          <td class="ledger-cell-cust" data-label="${escapeHtml(tCur.colTotalCust)}">${custStr}</td>
          <td class="ledger-cell-expense" data-label="${escapeHtml(tCur.colExpense)}">${expenseStr}</td>
          ${profitCellHtml}
        `;
          fragment.appendChild(tr);
        });
        monthlyTableBodyRef.current.replaceChildren(fragment);
      }
    }

    const round2Val = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
    const legacyPeriodOpeningStock = filtered.length > 0
      ? (filtered[filtered.length - 1].opening_stock || 0)
      : openingStockRef.current;
    const periodOpeningMrp = filtered.length > 0
      ? (filtered[filtered.length - 1].opening_stock_mrp ?? openingStockRef.current)
      : openingStockRef.current;
    const periodOpeningCost = filtered.length > 0
      ? (filtered[filtered.length - 1].opening_stock_cost ?? openingStockCostRef.current)
      : openingStockCostRef.current;
    const periodTotalStockMrp = round2Val(periodOpeningMrp + totalFilteredPurchaseMrp);
    const periodTotalStockCost = round2Val(periodOpeningCost + totalFilteredPurchase);
    setMonthlyKpiSplit({
      purchaseMrp: round2Val(totalFilteredPurchaseMrp),
      purchaseCost: round2Val(totalFilteredPurchase),
      totalStockMrp: periodTotalStockMrp,
      totalStockCost: periodTotalStockCost,
      saleMrp: round2Val(totalFilteredSale),
      saleCost: round2Val(totalFilteredSaleCost),
      remainingMrp: round2Val(periodTotalStockMrp - totalFilteredSale),
      remainingCost: round2Val(periodTotalStockCost - totalFilteredSaleCost),
    });

    const periodOpeningStock = useSplitMrp ? periodOpeningMrp : legacyPeriodOpeningStock;
    const displayPurchase = round2Val(useSplitMrp ? totalFilteredPurchaseMrp : totalFilteredPurchase);
    const periodTotalStock = round2Val(periodOpeningStock + displayPurchase);
    const netBalance = round2Val(periodTotalStock - totalFilteredSale);

    if (monthlyTotalPurchaseRef.current) monthlyTotalPurchaseRef.current.textContent = formatCurrency(displayPurchase, curDigits);
    if (monthlyTotalStockRef.current) monthlyTotalStockRef.current.textContent = formatCurrency(periodTotalStock, curDigits);
    if (monthlyTotalSaleRef.current) monthlyTotalSaleRef.current.textContent = formatCurrency(totalFilteredSale, curDigits);
    if (monthlyRemainingStockRef.current) monthlyRemainingStockRef.current.textContent = formatCurrency(netBalance, curDigits);

    if (monthlyGrandTotalOpeningRef.current) monthlyGrandTotalOpeningRef.current.textContent = formatCurrency(periodOpeningStock, curDigits);
    if (monthlyGrandTotalPurchaseRef.current) monthlyGrandTotalPurchaseRef.current.textContent = formatCurrency(displayPurchase, curDigits);
    if (monthlyGrandTotalStockAllRef.current) monthlyGrandTotalStockAllRef.current.textContent = formatCurrency(periodTotalStock, curDigits);
    if (monthlyGrandTotalSaleRef.current) monthlyGrandTotalSaleRef.current.textContent = formatCurrency(totalFilteredSale, curDigits);
    if (monthlyGrandTotalStockRef.current) monthlyGrandTotalStockRef.current.textContent = formatCurrency(netBalance, curDigits);
    if (monthlyGrandTotalCustRef.current) monthlyGrandTotalCustRef.current.textContent = formatCustomerCount(totalFilteredCust, curDigits, curLang);
    if (monthlyGrandTotalExpenseRef.current) monthlyGrandTotalExpenseRef.current.textContent = formatCurrency(totalFilteredExpense, curDigits);
    if (monthlyGrandTotalProfitRef.current) monthlyGrandTotalProfitRef.current.textContent = formatCurrency(totalFilteredProfit, curDigits);
  };

  // Save Opening Stock (ওপেনিং স্টক — Admin only, strictly locked once saved via confirmation modal)
  const handleSaveOpeningStock = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (userRoleRef.current !== "admin" || isSavingOpeningStockRef.current) return;
    if (hasOpeningStockLocked || openingStockRef.current > 0) {
      showToast(
        uiLangRef.current === "en"
          ? "Opening Stock is permanently locked. Use Full Reset to clear all data."
          : "ওপেনিং স্টক স্থায়ীভাবে লক করা। বদলাতে 'সমস্ত ডাটা মুছে নতুন করে শুরু করুন' ব্যবহার করুন।",
        "error"
      );
      return;
    }
    const raw = openingStockInputRef.current?.value ?? "0";
    const parsed = parseFloat(toEnglishDigits(raw));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      showToast(
        uiLangRef.current === "en"
          ? "Please enter a valid Opening Stock amount."
          : "সঠিক ওপেনিং স্টকের পরিমাণ লিখুন।",
        "error"
      );
      openingStockInputRef.current?.focus();
      return;
    }
    setPendingPermanentLock({ kind: "opening_stock", amount: round2State(parsed) });
  };

  const handleConfirmPermanentLock = async () => {
    if (!pendingPermanentLock || isConfirmingPermanentLock) return;
    const { kind, amount } = pendingPermanentLock;
    setIsConfirmingPermanentLock(true);
    try {
      if (kind === "opening_cash") {
        if (userRoleRef.current !== "admin" && !isDemoModeRef.current) return;
        const rec = await dbManager.setOpeningCash(amount, currentOperatorLabel());
        if (!rec) return;
        markDemoDataIfActive();
        if (openingInputRef.current) openingInputRef.current.value = "";
        setPendingPermanentLock(null);
        await refreshAllData();
        showToast(
          uiLangRef.current === "en"
            ? `Opening cash locked: ${amount}`
            : `ওপেনিং নগদ ক্যাশ লক হয়েছে: ${amount} টাকা`,
          "success"
        );
        syncEngine.triggerSync();
      } else {
        if (userRoleRef.current !== "admin") return;
        const rec = await dbManager.setOpeningStock(amount, "অ্যাডমিন");
        if (!rec) return;
        if (openingStockInputRef.current) openingStockInputRef.current.value = "";
        setPendingPermanentLock(null);
        await refreshAllData();
        syncEngine.triggerSync();
        setOpeningStockSaved(true);
        setTimeout(() => setOpeningStockSaved(false), 2500);
        showToast(
          uiLangRef.current === "en"
            ? `Opening stock locked: ${amount}`
            : `ওপেনিং স্টক লক হয়েছে: ${amount} টাকা`,
          "success"
        );
      }
    } catch (err: any) {
      showToast("সেভ করতে সমস্যা হয়েছে: " + (err?.message || err), "error");
    } finally {
      setIsConfirmingPermanentLock(false);
    }
  };

  const handleAddOpeningStockItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (userRoleRef.current !== "admin" || isSavingOsItem) return;
    const prodName = cleanProductName(osProductName);
    const qty = parseQuantity(osQty);
    const totalCost = parseCostPrice(osTotalCost);
    const unitSale = parseCostPrice(osUnitSalePrice);
    if (!prodName || qty === null || totalCost === null || unitSale === null) {
      showToast(
        uiLang === "en"
          ? "Please enter product name, quantity, total cost, and unit MRP."
          : "অনুগ্রহ করে পণ্যের নাম, পরিমাণ, মোট ক্রয়মূল্য ও প্রতি পিস বিক্রয়মূল্য লিখুন।",
        "error"
      );
      return;
    }
    const unitCost = Math.round((totalCost / qty + Number.EPSILON) * 100) / 100;
    const totalSale = Math.round((qty * unitSale + Number.EPSILON) * 100) / 100;
    const note = buildPurchaseNote(osSupplier, prodName, qty, unitCost, unitSale, totalSale);
    setIsSavingOsItem(true);
    try {
      await dbManager.addOpeningStockItem(note, totalCost, "অ্যাডমিন");
      setOsProductName("");
      setOsQty("");
      setOsTotalCost("");
      setOsUnitSalePrice("");
      setOsSupplier("");
      await refreshAllData();
      syncEngine.triggerSync();
      showToast(uiLang === "en" ? "Added to opening stock" : "✓ শুরুর স্টকে পণ্য যুক্ত হয়েছে!", "success");
    } finally {
      setIsSavingOsItem(false);
    }
  };

  const handleDeleteOpeningStockItem = async (id: string) => {
    if (userRoleRef.current !== "admin" || isDeletingOsItemRef.current) return;
    isDeletingOsItemRef.current = true;
    try {
      await dbManager.deleteExpense(id);
      await refreshAllData();
      syncEngine.triggerSync();
      showToast(uiLang === "en" ? "Removed from opening stock" : "শুরুর স্টক থেকে পণ্য মুছে ফেলা হয়েছে।", "info");
    } finally {
      isDeletingOsItemRef.current = false;
    }
  };

  // Render Monthly Combined Table (শুরুর স্টক | ক্রয় | মোট স্টক | বিক্রি | অবশিষ্ট স্টক)
  const renderMonthlySummaries = (summaries: DailySummaryRow[]) => {
    rawMonthlySummariesRef.current = summaries;
    applyMonthlyFilterAndRender();
  };

  // Export Filtered Monthly Summaries as CSV for Excel (UTF-8 BOM encoded)
  const handleExportCSV = () => {
    const rows = filteredMonthlySummariesRef.current || [];
    const curLang = uiLangRef.current;
    if (rows.length === 0) {
      showToast(curLang === "en" ? "No records to export." : "ডাউনলোড করার মতো কোনো হিসাব নেই।", "info");
      return;
    }

    const useSplitMrp = Boolean(featureFlagsRef.current.opening_stock_itemized || featureFlagsRef.current.purchase_itemized);
    const includeProfit = userRoleRef.current === "admin" && Boolean(featureFlagsRef.current.counter_cost_price || featureFlagsRef.current.purchase_itemized);

    let totalPurch = 0;
    let totalSale = 0;
    let totalCust = 0;
    let totalExp = 0;
    let totalProfit = 0;

    const safeCsvCell = (val: string) => {
      const s = String(val ?? "");
      const guarded = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return `"${guarded.replace(/"/g, '""')}"`;
    };

    let csv = curLang === "en"
      ? `Date,Opening Stock (BDT),Purchases (BDT),Total Stock (BDT),Sales (BDT),Remaining Stock (BDT),Customer Count,Expenses (BDT)${includeProfit ? ",Profit (BDT)" : ""}\r\n`
      : `তারিখ,ওপেনিং স্টক (টাকা),পণ্য ক্রয় (টাকা),মোট স্টক (টাকা),পণ্য বিক্রি (টাকা),অবশিষ্ট স্টক (টাকা),মোট কাস্টমার সংখ্যা,খরচ (টাকা)${includeProfit ? ",লাভ (টাকা)" : ""}\r\n`;

    rows.forEach((r) => {
      const rOpen = useSplitMrp ? (r.opening_stock_mrp ?? r.opening_stock ?? 0) : (r.opening_stock || 0);
      const rPurch = useSplitMrp ? (r.total_purchase_mrp ?? r.total_purchase) : r.total_purchase;
      const rTotStock = useSplitMrp ? (r.total_stock_mrp ?? r.total_stock ?? 0) : (r.total_stock || 0);
      const rRem = useSplitMrp ? (r.remaining_stock_mrp ?? r.remaining_stock) : r.remaining_stock;
      totalPurch += rPurch;
      totalSale += r.total_sale;
      totalCust += r.sales_count;
      totalExp += r.total_expense || 0;
      totalProfit += r.total_profit || 0;
      csv += `${safeCsvCell(r.date)},${rOpen.toFixed(2)},${rPurch.toFixed(2)},${rTotStock.toFixed(2)},${r.total_sale.toFixed(2)},${rRem.toFixed(2)},${r.sales_count},${(r.total_expense || 0).toFixed(2)}${includeProfit ? `,${(r.total_profit || 0).toFixed(2)}` : ""}\r\n`;
    });

    const lastRow = rows[rows.length - 1];
    const periodOpen = lastRow ? (useSplitMrp ? (lastRow.opening_stock_mrp ?? lastRow.opening_stock ?? 0) : (lastRow.opening_stock || 0)) : 0;
    const periodTotStock = periodOpen + totalPurch;
    const netBal = periodTotStock - totalSale;
    const totalLabel = curLang === "en" ? "Grand Total Summary" : "মোট সর্বমোট হিসাব";
    csv += `${safeCsvCell(totalLabel)},${periodOpen.toFixed(2)},${totalPurch.toFixed(2)},${periodTotStock.toFixed(2)},${totalSale.toFixed(2)},${netBal.toFixed(2)},${totalCust},${totalExp.toFixed(2)}${includeProfit ? `,${totalProfit.toFixed(2)}` : ""}\r\n`;

    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const today = dbManager.getTodayDateString();
    a.href = url;
    a.download = `DSP_Ledger_${today}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // Print Filtered Ledger Report (A4 Printable)
  const handlePrintReport = () => {
    const rawRows = filteredMonthlySummariesRef.current || [];
    const useSplitMrp = Boolean(featureFlagsRef.current.opening_stock_itemized || featureFlagsRef.current.purchase_itemized);
    const rows = useSplitMrp
      ? rawRows.map((r) => ({
          ...r,
          opening_stock: r.opening_stock_mrp ?? r.opening_stock,
          total_purchase: r.total_purchase_mrp ?? r.total_purchase,
          total_stock: r.total_stock_mrp ?? r.total_stock,
          remaining_stock: r.remaining_stock_mrp ?? r.remaining_stock,
        }))
      : rawRows;
    let totalPurch = 0;
    let totalSale = 0;
    let totalCust = 0;
    let totalExp = 0;

    rows.forEach((r) => {
      totalPurch += r.total_purchase;
      totalSale += r.total_sale;
      totalCust += r.sales_count;
      totalExp += r.total_expense || 0;
    });

    const periodOpen = rows.length > 0 ? (rows[rows.length - 1].opening_stock || 0) : openingStockRef.current;
    const periodTotStock = periodOpen + totalPurch;
    const periodRemaining = periodTotStock - totalSale;

    const curLang = uiLangRef.current;
    let periodTitle = curLang === "en" ? "All Time" : "সব দিন";
    if (dateFilterPreset === "today") periodTitle = curLang === "en" ? "Today's Ledger" : "আজকের হিসাব";
    else if (dateFilterPreset === "7days") periodTitle = curLang === "en" ? "Last 7 Days Ledger" : "গত ৭ দিনের হিসাব";
    else if (dateFilterPreset === "month") periodTitle = curLang === "en" ? "This Month's Ledger" : "চলতি মাসের হিসাব";
    else if (dateFilterPreset === "custom") {
      periodTitle = `${customFromDate || (curLang === "en" ? "Start" : "শুরু")} - ${customToDate || (curLang === "en" ? "Today" : "আজ")}`;
    }

    printBridge.printLedgerReport(
      rows,
      periodTitle,
      {
        opening: periodOpen,
        purchase: totalPurch,
        totalStock: periodTotStock,
        sale: totalSale,
        stock: periodRemaining,
        customers: totalCust,
        expense: totalExp,
      },
      { shopName, subtitle: shopSubtitle, phone: shopPhone }
    );
  };

  // Render Today's Purchases
  const renderTodayPurchases = (purchases: TransactionRecord[]) => {
    if (!purchasesTableBodyRef.current) return;

    const curDigits = digitModeRef.current;
    const curLang = uiLangRef.current;
    const tCur = translations[curLang];
    const isItemized = Boolean(featureFlagsRef.current.purchase_itemized);

    if (purchases.length === 0) {
      purchasesTableBodyRef.current.innerHTML = `
        <tr>
          <td colspan="${isItemized ? 9 : 5}" class="text-center py-10 mobile-empty-cell">
            <div class="empty-state-box">
              <div class="empty-state-icon">📦</div>
              <div class="empty-state-title">${tCur.noPurchasesToday}</div>
              <p class="empty-state-desc">${curLang === "en" ? "Enter daily stock purchase above to maintain accurate inventory records." : "দোকানের নতুন পণ্য ক্রয়ের টাকা ও চালান ওপরে এন্ট্রি করুন, এটি স্বয়ংক্রিয়ভাবে স্টক শিটে যুক্ত হবে।"}</p>
            </div>
          </td>
        </tr>
      `;
      if (purchaseGrandQtyRef.current) purchaseGrandQtyRef.current.textContent = "—";
      if (purchaseGrandCostRef.current) purchaseGrandCostRef.current.textContent = formatCurrency(0, curDigits);
      if (purchaseGrandSaleRef.current) purchaseGrandSaleRef.current.textContent = "—";
      return;
    }

    const fragment = document.createDocumentFragment();
    const canDelete = userRoleRef.current === "admin";
    let sumQty = 0;
    let sumCost = 0;
    let sumSale = 0;
    let hasSaleTotal = false;

    const orderedPurchases = [...purchases].reverse();
    orderedPurchases.forEach((p, idx) => {
      const tr = document.createElement("tr");
      const serialNum = orderedPurchases.length - idx;
      const serialDisplay = formatDigitString(serialNum, curDigits);
      const dateDisplay = formatLedgerDate(p.date, curDigits);
      const timeDisplay = formatDigitString(p.time, curDigits);
      const amountDisplay = formatCurrency(p.amount, curDigits);
      const pm = parsePurchaseMeta(p.notes, p.amount);

      sumCost += p.amount || 0;

      if (isItemized) {
        const productDisplay = pm.productName
          ? `🏷️ ${escapeHtml(pm.productName)}`
          : escapeHtml(p.notes || tCur.defaultPurchaseNote);
        const qtyDisplay = pm.qty !== null ? `${formatDigitString(pm.qty, curDigits)} ${curLang === "en" ? "pcs" : "পিস"}` : "—";
        const unitCostDisplay = pm.unitCost !== null ? formatCurrency(pm.unitCost, curDigits) : "—";
        const unitSaleDisplay = pm.unitSalePrice !== null ? formatCurrency(pm.unitSalePrice, curDigits) : "—";
        const totalSaleDisplay = pm.totalSalePrice !== null ? formatCurrency(pm.totalSalePrice, curDigits) : "—";
        const supplierDisplay = pm.supplier ? escapeHtml(pm.supplier) : "—";

        sumQty += pm.qty || 0;
        if (pm.totalSalePrice !== null) {
          sumSale += pm.totalSalePrice;
          hasSaleTotal = true;
        }

        tr.innerHTML = `
          <td class="text-slate-300" data-label="${curLang === "en" ? "Date & Time" : "তারিখ ও সময়"}">
            <div class="mobile-cell-stack">
              <div class="font-semibold text-slate-200">${dateDisplay}</div>
              <div class="text-xs text-slate-400">${timeDisplay}</div>
            </div>
          </td>
          <td class="font-medium text-white" data-label="${curLang === "en" ? "Product" : "পণ্যের নাম"}">${productDisplay}</td>
          <td class="font-semibold text-slate-200" data-label="${curLang === "en" ? "Qty (pcs)" : "পরিমাণ (পিস)"}">${qtyDisplay}</td>
          <td class="font-bold text-amber-300" data-label="${curLang === "en" ? "Unit Cost (৳)" : "প্রতি পিস ক্রয় (৳)"}">${unitCostDisplay}</td>
          <td class="amount-purchase" data-label="${curLang === "en" ? "Total Cost (৳)" : "মোট ক্রয় (৳)"}">${amountDisplay}</td>
          <td class="font-bold text-emerald-300" data-label="${curLang === "en" ? "Unit Sale (৳)" : "প্রতি পিস বিক্রয় (৳)"}">${unitSaleDisplay}</td>
          <td class="font-bold text-emerald-400" data-label="${curLang === "en" ? "Total Sale (৳)" : "মোট বিক্রয় (৳)"}">${totalSaleDisplay}</td>
          <td class="text-slate-300" data-label="${curLang === "en" ? "Company" : "কোম্পানির নাম"}">${supplierDisplay}</td>
          <td class="text-right" data-label="${escapeHtml(tCur.colAction)}">
            <div class="mobile-cell-actions">
              ${canDelete ? `
                <button data-action="delete" data-id="${escapeHtml(p.id)}" class="btn-table-danger" title="${curLang === "en" ? "Delete" : "মুছুন"}">🗑️</button>
              ` : `<span style="font-size: 0.78rem; color: var(--text-muted); opacity: 0.7;" title="${curLang === "en" ? "Only Admin can delete" : "কেবল অ্যাডমিন মুছতে পারবেন"}">🔒</span>`}
            </div>
          </td>
        `;
      } else {
        const cleanDesc = pm.productName
          ? escapeHtml(pm.supplier || tCur.defaultPurchaseNote)
          : escapeHtml(p.notes || tCur.defaultPurchaseNote);

        tr.innerHTML = `
          <td class="font-bold text-blue-400" data-label="${escapeHtml(tCur.colSerial)}">#${serialDisplay}</td>
          <td class="text-slate-300" data-label="${curLang === "en" ? "Date & Time" : "তারিখ ও সময়"}">
            <div class="mobile-cell-stack">
              <div class="font-semibold text-slate-200">${dateDisplay}</div>
              <div class="text-xs text-slate-400">${timeDisplay}</div>
            </div>
          </td>
          <td class="font-medium text-white" data-label="${escapeHtml(tCur.colDesc)}">${cleanDesc}</td>
          <td class="amount-purchase" data-label="${curLang === "en" ? "Amount (৳)" : "টাকার পরিমাণ (৳)"}">${amountDisplay}</td>
          <td class="text-right" data-label="${escapeHtml(tCur.colAction)}">
            <div class="mobile-cell-actions">
              ${canDelete ? `
                <button data-action="delete" data-id="${escapeHtml(p.id)}" class="btn-table-danger" title="${curLang === "en" ? "Delete" : "মুছুন"}">🗑️</button>
              ` : `<span style="font-size: 0.78rem; color: var(--text-muted); opacity: 0.7;" title="${curLang === "en" ? "Only Admin can delete" : "কেবল অ্যাডমিন মুছতে পারবেন"}">🔒</span>`}
            </div>
          </td>
        `;
      }
      fragment.appendChild(tr);
    });
    purchasesTableBodyRef.current.replaceChildren(fragment);

    if (purchaseGrandQtyRef.current) {
      purchaseGrandQtyRef.current.textContent =
        sumQty > 0 ? `${formatDigitString(Math.round((sumQty + Number.EPSILON) * 100) / 100, curDigits)} ${curLang === "en" ? "pcs" : "পিস"}` : "—";
    }
    if (purchaseGrandCostRef.current) {
      purchaseGrandCostRef.current.textContent = formatCurrency(sumCost, curDigits);
    }
    if (purchaseGrandSaleRef.current) {
      purchaseGrandSaleRef.current.textContent = hasSaleTotal ? formatCurrency(sumSale, curDigits) : "—";
    }
  };

  // Synthesized Apple / Square style tactile cash register audio & haptic chime
  const playCashChime = () => {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      // Crisp two-tone chime (C6 ~ 1046Hz smoothly transitioning into E6 ~ 1318Hz)
      osc.frequency.setValueAtTime(1046.5, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(1318.5, ctx.currentTime + 0.08);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.25);
    } catch {}
    try {
      if (typeof navigator !== "undefined" && navigator.vibrate) {
        navigator.vibrate(35);
      }
    } catch {}
  };

  // One-Click WhatsApp Daily Closing Report Generator (full summary: sales, baki, expenses, cash, drawer)
  const handleShareWhatsApp = async () => {
    try {
      const todaySales = await dbManager.getTodaySales();
      const todayPurchases = await dbManager.getTodayPurchases();
      const summaries = await dbManager.getDailySummaries(
        openingStockRef.current,
        openingStockCostRef.current
      );
      const useSplitMrp = Boolean(featureFlagsRef.current.opening_stock_itemized || featureFlagsRef.current.purchase_itemized);
      const remainingStock =
        summaries.length > 0
          ? (useSplitMrp ? (summaries[0].remaining_stock_mrp ?? summaries[0].remaining_stock) : summaries[0].remaining_stock)
          : openingStockRef.current;
      const dueOn = !!featureFlags.addon_due_ledger;
      const expenseOn = !!featureFlags.addon_expense;

      const msg = buildDailyReport({
        shopName,
        shopSubtitle,
        today: dbManager.getTodayDateString(),
        digits: digitModeRef.current,
        lang: uiLangRef.current,
        sales: todaySales,
        purchases: todayPurchases,
        remainingStock,
        openingStock: openingStockRef.current,
        salesByDate: summaries.map((r) => ({ date: r.date, total: r.total_sale })),
        dueOn,
        expenseOn,
        dues: dueOn ? await dbManager.getDueEntries() : [],
        expenses: expenseOn ? await dbManager.getExpenseEntries() : [],
      });

      const waUrl = `https://api.whatsapp.com/send?text=${encodeURIComponent(msg)}`;
      window.open(waUrl, "_blank");
    } catch (e: any) {
      showToast("হোয়াটসঅ্যাপে শেয়ার করতে সমস্যা হয়েছে: " + e.message, "error");
    }
  };

  // Handle Quick Sale Entry (Requires Manager or Admin login on connected shops; allowed in local Demo Mode)
  const handleQuickSaleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    if (!saleAmountInputRef.current) return;
    if (isSavingSaleRef.current) return;

    const val = parseFloat(toEnglishDigits(saleAmountInputRef.current.value));
    if (!val || val <= 0) {
      saleAmountInputRef.current.focus();
      return;
    }

    const allowProduct = Boolean(featureFlagsRef.current.counter_product_name || featureFlagsRef.current.purchase_itemized);
    const allowCost = Boolean(featureFlagsRef.current.counter_cost_price || featureFlagsRef.current.purchase_itemized);
    const productName = allowProduct ? (saleProductNameInputRef.current?.value || "") : "";
    const qty = allowProduct ? (parseQuantity(saleQtyInputRef.current?.value) ?? 1) : 1;
    let costPrice = allowCost ? parseCostPrice(saleCostPriceInputRef.current?.value) : null;
    if (allowCost && costPrice === null && productName) {
      costPrice = lookupAutoCost(productCatalogRef.current, productName, qty);
    }

    isSavingSaleRef.current = true;
    try {
      const record = await dbManager.addSale(
        val,
        currentOperatorLabel(),
        undefined,
        { productName, costPrice, quantity: qty }
      );
      markDemoDataIfActive();
      lastAddedSaleIdRef.current = record.id;
      playCashChime();

      saleAmountInputRef.current.value = "";
      if (saleProductNameInputRef.current) saleProductNameInputRef.current.value = "";
      if (saleQtyInputRef.current) saleQtyInputRef.current.value = "1";
      if (saleCostPriceInputRef.current) saleCostPriceInputRef.current.value = "";
      saleCostManualRef.current = false;
      saleAmountManualRef.current = false;
      saleAmountInputRef.current.focus();

      await refreshAllData();

      setTimeout(() => {
        if (lastAddedSaleIdRef.current === record.id) {
          lastAddedSaleIdRef.current = null;
        }
      }, 2000);

      if (autoPrintCheckboxRef.current?.checked) {
        if (printBridge.isHardwareConnected()) {
          await printBridge.printSlip(record, { shopName, subtitle: shopSubtitle, phone: shopPhone, paperWidth: receiptPaperWidth });
        } else {
          setPreviewSaleSlip(record);
          await printBridge.printSlip(record, { shopName, subtitle: shopSubtitle, phone: shopPhone, paperWidth: receiptPaperWidth });
        }
      }

      syncEngine.triggerSync();
    } catch (err: any) {
      showToast("বিক্রি সেভ করতে সমস্যা হয়েছে: " + err.message, "error");
    } finally {
      isSavingSaleRef.current = false;
    }
  };

  // Daily expense (দৈনিক খরচ): description + amount. Never touches sales, purchases or stock.
  const handleExpenseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    if (!featureFlags.addon_expense) return;
    if (!expenseDescInputRef.current || !expenseAmountInputRef.current) return;
    if (isSavingExpenseRef.current) return;

    const desc = cleanExpenseText(expenseDescInputRef.current.value);
    const val = parseFloat(expenseAmountInputRef.current.value);
    if (!desc) {
      showToast(uiLang === "en" ? "Please enter the expense description." : "খরচের বিবরণ লিখুন।", "error");
      expenseDescInputRef.current.focus();
      return;
    }
    if (!val || val <= 0) {
      showToast(uiLang === "en" ? "Please enter a valid amount." : "সঠিক টাকার পরিমাণ লিখুন।", "error");
      expenseAmountInputRef.current.focus();
      return;
    }

    isSavingExpenseRef.current = true;
    try {
      const rec = await dbManager.addExpense(desc, val, currentOperatorLabel());
      if (!rec) {
        showToast(uiLang === "en" ? "Could not save the expense." : "খরচ সেভ করা যায়নি।", "error");
        return;
      }
      markDemoDataIfActive();
      expenseDescInputRef.current.value = "";
      expenseAmountInputRef.current.value = "";
      expenseDescInputRef.current.focus();
      await refreshAllData();
      showToast(uiLang === "en" ? `Expense saved: ${desc} — ${val}` : `খরচ সেভ হয়েছে: ${desc} — ${val} টাকা`, "success");
      syncEngine.triggerSync();
    } catch (err: any) {
      showToast("খরচ সেভ করতে সমস্যা হয়েছে: " + err.message, "error");
    } finally {
      isSavingExpenseRef.current = false;
    }
  };

  // ক্যাশ সামারী: record either "ক্যাশ থেকে নেওয়া" (OUT-) or "পাওনা ক্যাশ" (RCV-).
  // Both Manager and Admin can add; only Admin can delete once saved.
  const handleCashMoveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    if (!featureFlags.addon_expense) return;
    if (!outNameInputRef.current || !outAmountInputRef.current) return;
    if (isSavingCashRef.current) return;
    const who = cleanExpenseText(outNameInputRef.current.value);
    const val = parseFloat(toEnglishDigits(outAmountInputRef.current.value));
    if (!who) {
      showToast(uiLang === "en" ? "Please write the name." : "নাম লিখুন।", "error");
      outNameInputRef.current.focus();
      return;
    }
    if (!val || val <= 0) {
      showToast(uiLang === "en" ? "Please enter a valid amount." : "সঠিক টাকার পরিমাণ লিখুন।", "error");
      outAmountInputRef.current.focus();
      return;
    }
    isSavingCashRef.current = true;
    try {
      const by = currentOperatorLabel();
      const rec =
        cashEntryType === "receivable"
          ? await dbManager.addReceivable(who, val, by, selectedCashPersonCode)
          : await dbManager.addLoanOut(who, "", val, by, selectedCashPersonCode);
      if (!rec) {
        showToast(uiLang === "en" ? "Could not save." : "সেভ করা যায়নি।", "error");
        return;
      }
      markDemoDataIfActive();
      outNameInputRef.current.value = "";
      outAmountInputRef.current.value = "";
      setCashNameQuery("");
      setSelectedCashPersonCode("");
      setShowCashSuggestions(false);
      if (cashViewMode !== "entries") {
        setCashViewMode(cashEntryType);
      }
      await refreshAllData();
      showToast(
        cashEntryType === "receivable"
          ? uiLang === "en"
            ? `Recorded receivable: ${who} owes ${val}.`
            : `লেখা হয়েছে: ${who}-এর কাছে ${val} টাকা পাওনা ক্যাশ।`
          : uiLang === "en"
            ? `Recorded: ${val} taken by ${who}.`
            : `লেখা হয়েছে: ${who} ${val} টাকা নিয়েছেন।`,
        "success"
      );
      syncEngine.triggerSync();
    } catch (err: any) {
      showToast("সেভ করতে সমস্যা হয়েছে: " + err.message, "error");
    } finally {
      isSavingCashRef.current = false;
    }
  };

  const openCashPersonModal = (person: CashPersonSummary) => {
    setCashPersonPayAmount(person.remaining > 0 ? String(person.remaining) : "");
    prevCashPersonRemRef.current = person.remaining;
    setActiveCashPerson({ kind: person.kind, code: person.code });
  };

  const handleCashPersonPaySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    if (!activeCashPersonSummary || cashPersonPaySaving) return;
    const amt = parseFloat(toEnglishDigits(cashPersonPayAmount));
    if (!amt || amt <= 0) {
      showToast(uiLang === "en" ? "Enter the amount received." : "কত টাকা পেয়েছেন তা লিখুন।", "error");
      return;
    }
    if (amt > activeCashPersonSummary.remaining + 0.001) {
      showToast(
        uiLang === "en"
          ? `Cannot exceed remaining balance (${formatCurrency(activeCashPersonSummary.remaining, digitModeRef.current)}).`
          : `বাকি পাওনার (${formatCurrency(activeCashPersonSummary.remaining, digitModeRef.current)}) বেশি হতে পারবে না।`,
        "error"
      );
      return;
    }
    setCashPersonPaySaving(true);
    try {
      const by = currentOperatorLabel();
      const ids = activeCashPersonSummary.entries.map((x) => x.id);
      const updated =
        activeCashPersonSummary.kind === "receivable"
          ? await dbManager.addPersonReceivablePayment(ids, amt, by)
          : await dbManager.addPersonLoanRepayment(ids, amt, by);
      if (!updated) {
        showToast(uiLang === "en" ? "Could not save payment." : "পেমেন্ট সেভ করা যায়নি।", "error");
        return;
      }
      markDemoDataIfActive();
      playCashChime();
      await refreshAllData();
      const newRem = Math.max(0, round2State(activeCashPersonSummary.remaining - amt));
      setCashPersonPayAmount(newRem > 0 ? String(newRem) : "");
      syncEngine.triggerSync();
      showToast(
        uiLang === "en"
          ? `Received ${amt} from ${activeCashPersonSummary.name}.`
          : `${activeCashPersonSummary.name}-এর কাছ থেকে ${amt} টাকা পাওয়া গেছে।`,
        "success"
      );
    } catch (err: any) {
      showToast("সেভ করতে সমস্যা হয়েছে: " + err.message, "error");
    } finally {
      setCashPersonPaySaving(false);
    }
  };

  // "টাকা পাইছি": money given back against one cash-out entry (partial is fine, never above what is owed).
  const handleRepaySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    if (!repayLoanId || !repayAmountInputRef.current || isSavingCashRef.current) return;
    const isRecv = repayLoanId.startsWith("RCV-");
    const loan = (isRecv ? buildReceivables(expenseEntries) : buildLoans(expenseEntries).loans).find((l) => l.id === repayLoanId);
    if (!loan) {
      setRepayLoanId(null);
      return;
    }
    const val = parseFloat(toEnglishDigits(repayAmountInputRef.current.value));
    if (!val || val <= 0) {
      showToast(uiLang === "en" ? "Please enter a valid amount." : "সঠিক টাকার পরিমাণ লিখুন।", "error");
      repayAmountInputRef.current.focus();
      return;
    }
    if (val > loan.remaining + 0.0001) {
      showToast(
        uiLang === "en"
          ? `Cannot be more than the amount still owed (${formatCurrency(loan.remaining, digitModeRef.current)}).`
          : `বাকি পাওনার (${formatCurrency(loan.remaining, digitModeRef.current)}) বেশি হতে পারবে না।`,
        "error"
      );
      repayAmountInputRef.current.focus();
      return;
    }
    isSavingCashRef.current = true;
    try {
      const by = currentOperatorLabel();
      const rec = isRecv ? await dbManager.addReceivablePayment(loan.id, val, by) : await dbManager.addRepayment(loan.id, val, by);
      if (!rec) {
        showToast(uiLang === "en" ? "Could not save." : "সেভ করা যায়নি।", "error");
        return;
      }
      markDemoDataIfActive();
      setRepayLoanId(null);
      await refreshAllData();
      showToast(uiLang === "en" ? `Received ${val} from ${loan.name || loan.detail}.` : `${loan.name || loan.detail}-এর কাছ থেকে ${val} টাকা পাওয়া গেছে।`, "success");
      syncEngine.triggerSync();
    } catch (err: any) {
      showToast("সেভ করতে সমস্যা হয়েছে: " + err.message, "error");
    } finally {
      isSavingCashRef.current = false;
    }
  };

  const handleOpeningSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isEntryLockedRef.current) {
      openLoginModal("admin");
      return;
    }
    if (userRoleRef.current !== "admin" && !isDemoModeRef.current) {
      showToast(
        uiLangRef.current === "en"
          ? "Only Admin can set Opening Cash."
          : "ওপেনিং নগদ ক্যাশ শুধুমাত্র অ্যাডমিন সেট করতে পারবেন।",
        "error"
      );
      return;
    }
    if (!featureFlags.addon_expense || !openingInputRef.current || isSavingCashRef.current) return;
    if (openingId) {
      showToast(
        uiLangRef.current === "en"
          ? "Opening Cash is permanently locked. Use Full Reset to clear all data."
          : "ওপেনিং নগদ ক্যাশ স্থায়ীভাবে লক করা। বদলাতে 'সমস্ত ডাটা মুছে নতুন করে শুরু করুন' ব্যবহার করুন।",
        "error"
      );
      return;
    }
    const val = parseFloat(toEnglishDigits(openingInputRef.current.value));
    if (!val || val <= 0) {
      showToast(uiLang === "en" ? "Please enter a valid amount." : "সঠিক টাকার পরিমাণ লিখুন।", "error");
      openingInputRef.current.focus();
      return;
    }
    setPendingPermanentLock({ kind: "opening_cash", amount: round2State(val) });
  };

  // Standalone due entry (বাকি খাতা): creates a Due Ledger record with a 4-digit ID and
  // optional mobile number WITHOUT adding a duplicate sale to সেলস কাউন্টার.
  const handleDueSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    if (!featureFlags.addon_due_ledger) return;
    if (!dueNameInputRef.current || !dueAmountInputRef.current) return;
    if (isSavingDueRef.current) return;

    const name = cleanDueName(dueNameInputRef.current.value);
    const phone = cleanDuePhone(duePhoneInputRef.current?.value || "");
    const val = parseFloat(dueAmountInputRef.current.value);
    if (!name) {
      showToast(uiLang === "en" ? "Please enter the customer's name." : "ক্রেতার নাম লিখুন।", "error");
      dueNameInputRef.current.focus();
      return;
    }
    if (!val || val <= 0) {
      dueAmountInputRef.current.focus();
      return;
    }

    isSavingDueRef.current = true;
    try {
      const dueRec = await dbManager.addDue(
        name,
        val,
        currentOperatorLabel(),
        phone,
        selectedDueCustomerCode
      );
      if (!dueRec) {
        showToast(uiLang === "en" ? "Could not save due." : "বাকি সেভ করা যায়নি।", "error");
        return;
      }
      markDemoDataIfActive();
      playCashChime();
      dueNameInputRef.current.value = "";
      if (duePhoneInputRef.current) duePhoneInputRef.current.value = "";
      dueAmountInputRef.current.value = "";
      setDueNameQuery("");
      setSelectedDueCustomerCode("");
      setShowDueSuggestions(false);
      dueNameInputRef.current.focus();
      await refreshAllData();
      const codeDisp = formatDigitString(displayDueCode(dueRec), digitModeRef.current);
      showToast(
        uiLang === "en"
          ? `Due saved (#${codeDisp}): ${name} — ${val}`
          : `বাকি সেভ হয়েছে (#${codeDisp}): ${name} — ${val} টাকা`,
        "success"
      );
      syncEngine.triggerSync();
    } catch (err: any) {
      showToast("বাকি সেভ করতে সমস্যা হয়েছে: " + err.message, "error");
    } finally {
      isSavingDueRef.current = false;
    }
  };

  const openDueSlip = (d: DueRecord, view: { kind: "pay" } | { kind: "receipt"; idx: number }) => {
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    setDueSlipPhone(d.phone || "");
    setDuePayAmount(view.kind === "pay" ? String(remainingOf(d.amount, d.payments)) : "");
    setDueSlipView(view);
    setDueSlipId(d.id);
  };

  // Manager or Admin confirms the customer paid (part of) the due: records a payment (NOT a new sale).
  const handleConfirmDuePaid = async () => {
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    if (!dueSlip || dueSlipSaving) return;
    const amt = parseFloat(duePayAmount);
    const remaining = remainingOf(dueSlip.amount, dueSlip.payments);
    if (!amt || amt <= 0) {
      showToast(uiLang === "en" ? "Enter the amount received." : "কত টাকা পেয়েছেন তা লিখুন।", "error");
      return;
    }
    if (amt > remaining + 0.001) {
      showToast(
        uiLang === "en" ? `Cannot be more than the remaining due (${remaining}).` : `বাকি আছে মাত্র ${remaining} টাকা — এর বেশি নেওয়া যাবে না।`,
        "error"
      );
      return;
    }
    setDueSlipSaving(true);
    try {
      const updated = await dbManager.addDuePayment(dueSlip.id, amt);
      if (!updated) {
        showToast(uiLang === "en" ? "Could not save the payment." : "পেমেন্ট সেভ করা যায়নি।", "error");
        return;
      }
      markDemoDataIfActive();
      await refreshAllData();
      setDueSlipView({ kind: "receipt", idx: updated.payments.length - 1 });
      syncEngine.triggerSync();
      showToast(uiLang === "en" ? "Payment recorded." : "পেমেন্ট সেভ হয়েছে।", "success");
    } catch (err: any) {
      showToast("সেভ করতে সমস্যা হয়েছে: " + err.message, "error");
    } finally {
      setDueSlipSaving(false);
    }
  };

  // Everything one payment receipt shows (used by the on-screen slip, WhatsApp and print).
  const dueReceiptInfo = (d: DueRecord, idx: number) => {
    const pay = d.payments[idx];
    if (!pay) return null;
    const paidSoFar = Math.round(d.payments.slice(0, idx + 1).reduce((x, p) => x + p.amount, 0) * 100) / 100;
    return {
      name: d.name,
      dueDate: d.date,
      total: d.amount,
      amount: pay.amount,
      paidAt: pay.at,
      paidSoFar,
      remaining: Math.max(0, Math.round((d.amount - paidSoFar) * 100) / 100),
    };
  };

  const dueSlipText = (info: NonNullable<ReturnType<typeof dueReceiptInfo>>) =>
    [
      `🏪 *${shopName}*${shopSubtitle ? ` (${shopSubtitle})` : ""}`,
      shopPhone ? `📞 ${shopPhone}` : "",
      `🧾 *বাকি পরিশোধ রসিদ*`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `👤 ক্রেতা: ${info.name}`,
      `📅 বাকির তারিখ: ${info.dueDate}`,
      `💳 মোট বাকি ছিল: ৳${info.total.toFixed(2)}`,
      `✅ এবার পরিশোধ: ৳${info.amount.toFixed(2)} (${info.paidAt})`,
      `📊 এ পর্যন্ত পরিশোধ: ৳${info.paidSoFar.toFixed(2)}`,
      info.remaining > 0 ? `⏳ এখনো বাকি: ৳${info.remaining.toFixed(2)}` : `🎉 সম্পূর্ণ বাকি পরিশোধিত`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `ধন্যবাদ! আবার আসবেন।`,
    ]
      .filter(Boolean)
      .join("\n");

  const handleDueSlipWhatsApp = (info: NonNullable<ReturnType<typeof dueReceiptInfo>>) => {
    // Optional customer number → opens that chat directly; otherwise WhatsApp lets the
    // manager pick the contact. Bangladeshi numbers: 01XXXXXXXXX → 8801XXXXXXXXX.
    let digits = dueSlipPhone.replace(/\D/g, "");
    if (digits.startsWith("00")) digits = digits.slice(2);
    if (digits.startsWith("0")) digits = "88" + digits;
    const text = encodeURIComponent(dueSlipText(info));
    const url =
      digits.length >= 11
        ? `https://wa.me/${digits}?text=${text}`
        : `https://api.whatsapp.com/send?text=${text}`;
    window.open(url, "_blank");
  };

  const openDueCustomerModal = (c: DueCustomerSummary, focusPay = false) => {
    if (focusPay && isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    setCustomerMsgPhone(c.phone || "");
    setCustomerPayAmount(c.remaining > 0 ? String(c.remaining) : "");
    setActiveDueCustomerCode(c.code);
    if (focusPay) {
      setTimeout(() => {
        const el = document.querySelector<HTMLInputElement>('[data-testid="customer-due-pay-input"]');
        el?.focus();
      }, 60);
    }
  };

  const formatWaDigits = (rawPhone: string) => {
    let digits = toEnglishDigits(rawPhone).replace(/\D/g, "");
    if (digits.startsWith("00")) digits = digits.slice(2);
    if (digits.startsWith("0")) digits = "88" + digits;
    return digits;
  };

  const getCustomerStatementBody = (c: DueCustomerSummary) =>
    formatCustomerStatementText(
      c,
      { shopName, subtitle: shopSubtitle, phone: shopPhone },
      uiLang === "en" ? "en" : "bn"
    );

  const handleCustomerStatementWhatsApp = (c: DueCustomerSummary, overridePhone?: string) => {
    const digits = formatWaDigits(overridePhone ?? c.phone ?? "");
    const text = encodeURIComponent(getCustomerStatementBody(c));
    const url =
      digits.length >= 11
        ? `https://wa.me/${digits}?text=${text}`
        : `https://api.whatsapp.com/send?text=${text}`;
    window.open(url, "_blank");
  };

  const handleCustomerPhoneSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    if (!activeDueCustomer || customerPhoneSaving) return;
    setCustomerPhoneSaving(true);
    try {
      const updated = await dbManager.updateCustomerDuePhone(
        activeDueCustomer.entries.map((d) => d.id),
        customerMsgPhone
      );
      if (!updated) {
        showToast(uiLang === "en" ? "Could not save mobile number." : "মোবাইল নাম্বার সেভ করা যায়নি।", "error");
        return;
      }
      markDemoDataIfActive();
      await refreshAllData();
      setCustomerMsgPhone(updated[0]?.phone || "");
      syncEngine.triggerSync();
      showToast(
        updated[0]?.phone
          ? uiLang === "en"
            ? "Mobile number saved!"
            : "মোবাইল নাম্বার সেভ হয়েছে!"
          : uiLang === "en"
            ? "Mobile number cleared!"
            : "মোবাইল নাম্বার মুছে ফেলা হয়েছে!",
        "success"
      );
    } catch (err: any) {
      showToast("সেভ করতে সমস্যা হয়েছে: " + err.message, "error");
    } finally {
      setCustomerPhoneSaving(false);
    }
  };

  const handleCustomerStatementPrint = (c: DueCustomerSummary) => {
    printBridge.printCustomerDueStatement(c, { shopName, subtitle: shopSubtitle, phone: shopPhone, paperWidth: receiptPaperWidth });
  };

  const handleCustomerPaySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    if (!activeDueCustomer || customerPaySaving) return;
    const amt = parseFloat(customerPayAmount);
    if (!amt || amt <= 0) {
      showToast(uiLang === "en" ? "Enter the amount received." : "কত টাকা পেয়েছেন তা লিখুন।", "error");
      return;
    }
    if (amt > activeDueCustomer.remaining + 0.001) {
      showToast(
        uiLang === "en"
          ? `Cannot exceed remaining balance (${activeDueCustomer.remaining}).`
          : `বর্তমান পাওনা ${activeDueCustomer.remaining} টাকা — এর বেশি নেওয়া যাবে না।`,
        "error"
      );
      return;
    }
    setCustomerPaySaving(true);
    try {
      const updated = await dbManager.addCustomerDuePayment(
        activeDueCustomer.entries.map((d) => d.id),
        amt
      );
      if (!updated) {
        showToast(uiLang === "en" ? "Could not save payment." : "পেমেন্ট সেভ করা যায়নি।", "error");
        return;
      }
      markDemoDataIfActive();
      playCashChime();
      await refreshAllData();
      const newRem = Math.max(0, Math.round((activeDueCustomer.remaining - amt) * 100) / 100);
      setCustomerPayAmount(newRem > 0 ? String(newRem) : "");
      syncEngine.triggerSync();
      showToast(uiLang === "en" ? "Payment recorded." : "টাকা জমা সেভ হয়েছে।", "success");
    } catch (err: any) {
      showToast("সেভ করতে সমস্যা হয়েছে: " + err.message, "error");
    } finally {
      setCustomerPaySaving(false);
    }
  };

  const handleDueSlipPrint = (info: NonNullable<ReturnType<typeof dueReceiptInfo>>) => {
    printBridge.printDueReceipt(info, { shopName, subtitle: shopSubtitle, phone: shopPhone, paperWidth: receiptPaperWidth });
  };

  const autoFillCounterCost = (force = false) => {
    const prod = saleProductNameInputRef.current?.value || "";
    const qty = parseQuantity(saleQtyInputRef.current?.value) ?? 1;
    const auto = lookupAutoCost(productCatalogRef.current, prod, qty);
    if (saleCostPriceInputRef.current && (force || !saleCostManualRef.current)) {
      saleCostPriceInputRef.current.value = auto !== null ? String(auto) : "";
    }
    const autoSale = lookupAutoSalePrice(productCatalogRef.current, prod, qty);
    if (autoSale !== null && saleAmountInputRef.current && !saleAmountManualRef.current) {
      saleAmountInputRef.current.value = String(autoSale);
    } else if (autoSale === null && saleAmountInputRef.current && !saleAmountManualRef.current && !prod.trim()) {
      saleAmountInputRef.current.value = "";
    }
  };

  const recalcPurchaseDerivedFields = () => {
    const q = parseQuantity(purchaseQtyInputRef.current?.value);
    const totalCost = parseCostPrice(purchaseAmountInputRef.current?.value);
    if (purchaseUnitCostInputRef.current) {
      purchaseUnitCostInputRef.current.value =
        q && totalCost ? String(Math.round((totalCost / q + Number.EPSILON) * 100) / 100) : "";
    }
    const uSale = parseCostPrice(purchaseUnitSaleInputRef.current?.value);
    if (purchaseTotalSaleInputRef.current) {
      purchaseTotalSaleInputRef.current.value =
        q && uSale ? String(Math.round((q * uSale + Number.EPSILON) * 100) / 100) : "";
    }
  };

  // Handle Quick Purchase Entry (Requires Manager or Admin login on connected shops; allowed in local Demo Mode)
  const handlePurchaseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    if (!purchaseAmountInputRef.current) return;
    if (isSavingPurchaseRef.current) return;

    const isItemized = Boolean(featureFlagsRef.current.purchase_itemized);
    const prodName = isItemized ? (purchaseProductNameInputRef.current?.value || "") : "";
    const qty = isItemized ? parseQuantity(purchaseQtyInputRef.current?.value) : null;
    const supplierText = purchaseNotesInputRef.current?.value || "";
    const amt = parseFloat(toEnglishDigits(purchaseAmountInputRef.current.value));

    if (!amt || amt <= 0) {
      purchaseAmountInputRef.current.focus();
      showToast(
        uiLang === "en" ? "Please enter a valid purchase amount." : "অনুগ্রহ করে সঠিক ক্রয়ের টাকার পরিমাণ লিখুন।",
        "error"
      );
      return;
    }

    const derivedUnitCost =
      qty && qty > 0
        ? Math.round((amt / qty + Number.EPSILON) * 100) / 100
        : isItemized
        ? parseCostPrice(purchaseUnitCostInputRef.current?.value)
        : null;
    const unitSale = isItemized ? parseCostPrice(purchaseUnitSaleInputRef.current?.value) : null;
    const totalSale = qty && unitSale ? Math.round((qty * unitSale + Number.EPSILON) * 100) / 100 : null;
    const finalNotes = isItemized
      ? buildPurchaseNote(supplierText, prodName, qty, derivedUnitCost, unitSale, totalSale)
      : supplierText;

    isSavingPurchaseRef.current = true;
    try {
      await dbManager.addPurchase(
        amt,
        finalNotes,
        currentOperatorLabel()
      );
      markDemoDataIfActive();
      if (purchaseAmountInputRef.current) purchaseAmountInputRef.current.value = "";
      if (purchaseNotesInputRef.current) purchaseNotesInputRef.current.value = "";
      if (purchaseProductNameInputRef.current) purchaseProductNameInputRef.current.value = "";
      if (purchaseQtyInputRef.current) purchaseQtyInputRef.current.value = "";
      if (purchaseUnitCostInputRef.current) purchaseUnitCostInputRef.current.value = "";
      if (purchaseUnitSaleInputRef.current) purchaseUnitSaleInputRef.current.value = "";
      if (purchaseTotalSaleInputRef.current) purchaseTotalSaleInputRef.current.value = "";

      await refreshAllData();
      syncEngine.triggerSync();
      showToast(
        uiLang === "en" ? "Today's purchase added successfully!" : "আজকের পণ্য ক্রয় সফলভাবে যুক্ত হয়েছে!",
        "success"
      );
    } catch (err: any) {
      showToast("ক্রয় সেভ করতে সমস্যা হয়েছে: " + err.message, "error");
    } finally {
      isSavingPurchaseRef.current = false;
    }
  };

  const addQuickAmount = (amt: number) => {
    if (isEntryLockedRef.current) {
      openLoginModal("manager");
      return;
    }
    if (!saleAmountInputRef.current) return;
    const current = parseFloat(saleAmountInputRef.current.value) || 0;
    saleAmountInputRef.current.value = String(current + amt);
    saleAmountInputRef.current.focus();
  };

  const handleTableClick = async (e: React.MouseEvent) => {
    const target = (e.target as HTMLElement).closest("[data-action]") as HTMLElement;
    if (!target) return;

    const action = target.getAttribute("data-action");
    const recordId = target.getAttribute("data-id");
    if (!recordId) return;

    const record = todaySalesCacheRef.current.find((r) => r.id === recordId);

    if (action === "print" && record) {
      if (printBridge.isHardwareConnected()) {
        await printBridge.printSlip(record, { shopName, subtitle: shopSubtitle, phone: shopPhone, paperWidth: receiptPaperWidth });
        showToast(uiLang === "en" ? "✓ Receipt sent to thermal printer!" : "✓ থার্মাল প্রিন্টারে রসিদ পাঠানো হয়েছে!", "success");
      } else {
        setPreviewSaleSlip(record);
      }
    } else if (action === "edit-meta" && record && !isDueNote(record.notes)) {
      const existing = parseSaleMeta(record.notes);
      const effectiveFlags = {
        counter_product_name: Boolean(featureFlagsRef.current.counter_product_name || featureFlagsRef.current.purchase_itemized),
        counter_cost_price: Boolean(featureFlagsRef.current.counter_cost_price || featureFlagsRef.current.purchase_itemized),
      };
      const perms = canEditSaleMeta(userRoleRef.current, existing, effectiveFlags);
      if (!perms.canOpen) return;
      setEditMetaProduct(existing.productName);
      setEditMetaQty(String(existing.quantity || 1));
      setEditMetaCost(existing.costPrice !== null ? String(existing.costPrice) : "");
      setEditingSaleMeta(record);
    } else if (action === "delete") {
      if (userRoleRef.current !== "admin") {
        showToast(uiLang === "en" ? "Delete is restricted to Admin. Please unlock Admin mode." : "বিক্রি মোছার অনুমতি কেবল অ্যাডমিন/মালিকের রয়েছে। অনুগ্রহ করে অ্যাডমিন মোডে লগইন করুন।", "error");
        return;
      }
      const serialDisplay = record ? formatDigitString(record.serial_no, digitModeRef.current) : "";
      const amtDisplay = record ? formatCurrency(record.amount, digitModeRef.current) : "";
      const summary = record
        ? (uiLang === "en" ? `Sale: Customer #${serialDisplay} (${amtDisplay})` : `বিক্রি এন্ট্রি: কাস্টমার #${serialDisplay} (${amtDisplay})`)
        : (uiLang === "en" ? "Selected sale entry" : "নির্বাচিত বিক্রির এন্ট্রি");
      setDeletePinInput("");
      setDeletePinError("");
      setPendingDeleteAction({ type: "sale", recordId, summary });
    }
  };

  const handlePurchaseTableClick = async (e: React.MouseEvent) => {
    const target = (e.target as HTMLElement).closest("[data-action]") as HTMLElement;
    if (!target) return;

    const action = target.getAttribute("data-action");
    const recordId = target.getAttribute("data-id");
    if (!recordId) return;

    if (action === "delete") {
      if (userRoleRef.current !== "admin") {
        showToast(uiLang === "en" ? "Delete is restricted to Admin. Please unlock Admin mode." : "পণ্য ক্রয় মোছার অনুমতি কেবল অ্যাডমিন/মালিকের রয়েছে।", "error");
        return;
      }
      const pRecord = todayPurchasesCacheRef.current.find((r) => r.id === recordId);
      const amtDisplay = pRecord ? formatCurrency(pRecord.amount, digitModeRef.current) : "";
      const noteText = pRecord?.notes || translations[uiLang].defaultPurchaseNote;
      const summary = pRecord
        ? (uiLang === "en" ? `Purchase: ${noteText} (${amtDisplay})` : `পণ্য ক্রয় এন্ট্রি: ${noteText} (${amtDisplay})`)
        : (uiLang === "en" ? "Selected purchase entry" : "নির্বাচিত পণ্য ক্রয়ের এন্ট্রি");
      setDeletePinInput("");
      setDeletePinError("");
      setPendingDeleteAction({ type: "purchase", recordId, summary });
    }
  };

  const handleConfirmDeleteWithPassword = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!pendingDeleteAction) return;

    if (userRoleRef.current !== "admin") {
      setDeletePinError(uiLang === "en" ? "Admin mode required!" : "কেবল অ্যাডমিন ডিলিট করতে পারবেন!");
      return;
    }

    if (!deletePinInput.trim()) {
      setDeletePinError(uiLang === "en" ? "Please enter Admin password to delete." : "ডিলিট করতে অ্যাডমিন পাসওয়ার্ড দিন।");
      return;
    }

    if (deletePinInput.trim() !== adminPin.trim()) {
      setDeletePinError(uiLang === "en" ? "Incorrect Admin password! Delete denied." : "ভুল অ্যাডমিন পাসওয়ার্ড! পাসওয়ার্ড ছাড়া ডিলিট করা যাবে না।");
      setDeletePinInput("");
      return;
    }

    const actionToRun = pendingDeleteAction;
    setPendingDeleteAction(null);
    setPendingPermanentLock(null);
    setDeletePinInput("");
    setDeletePinError("");

    try {
      if (actionToRun.type === "clear_all") {
        const cleared = await syncEngine.clearRemoteAndLocalData(adminPin);
        if (!cleared) {
          showToast(
            uiLang === "en"
              ? "Could not clear the Google Sheet (wrong password or network error). Local data was left untouched."
              : "গুগল শিট থেকে ডাটা মুছে ফেলা যায়নি (ভুল পাসওয়ার্ড বা নেটওয়ার্ক সমস্যা)। লোকাল ডাটা অক্ষত রাখা হয়েছে।", "error"
          );
          return;
        }
        todaySalesCacheRef.current = [];
        todayPurchasesCacheRef.current = [];
        setTodaySalesKpi(0);
        setTodayPurchaseKpi(0);
        setOpeningStock(0);
        setOpeningStockCost(0);
        setOpeningStockItems([]);
        setHasOpeningStockLocked(false);
        setPendingPermanentLock(null);
        setShowOpeningStockModal(false);
        openingStockRef.current = 0;
        openingStockCostRef.current = 0;
        if (openingStockInputRef.current) openingStockInputRef.current.value = "";
        try {
          localStorage.removeItem("dsp_opening_stock");
        } catch {}
        await refreshAllData();
        showToast(
          uiLang === "en"
            ? "All sales, purchases, expenses & Sheet data cleared! System reset cleanly."
            : "✓ সমস্ত ডাটা ও ওপেনিং স্টক সফলভাবে মুছে ফেলা হয়েছে! সিস্টেম এখন একদম নতুন ও ফ্রেশ।",
          "success"
        );
      } else if (actionToRun.type === "expense" && actionToRun.recordId) {
        const k = entryKind(actionToRun.recordId);
        if (k === "OPENING" || k === "STOCK") {
          showToast(
            uiLang === "en"
              ? "Opening Cash & Opening Stock are permanently locked. Use Full Reset to clear all data."
              : "ওপেনিং নগদ ক্যাশ ও ওপেনিং স্টক স্থায়ীভাবে লক করা। শুধুমাত্র সম্পূর্ণ রিসেটে মুছে ফেলা যাবে।",
            "error"
          );
          return;
        }
        await dbManager.deleteExpense(actionToRun.recordId);
        await refreshAllData();
        syncEngine.triggerSync();
        showToast(uiLang === "en" ? "Expense deleted." : "খরচের এন্ট্রি মুছে ফেলা হয়েছে।", "success");
      } else if (actionToRun.type === "due" && actionToRun.recordId) {
        await dbManager.deleteDue(actionToRun.recordId);
        await refreshAllData();
        syncEngine.triggerSync();
        showToast(uiLang === "en" ? "Due deleted." : "বাকির এন্ট্রি মুছে ফেলা হয়েছে।", "success");
      } else if (actionToRun.type === "due_paid_all") {
        const todayD = dbManager.getTodayDateString();
        const yesterdayD = previousDateString(todayD);
        const openingRows = await dbManager.getExpenseEntries();
        const activeOpening = openingRows
          .filter((x) => entryKind(x.id) === "OPENING")
          .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
        const openingSinceDate = activeOpening?.date || "";
        const allPaid = (await dbManager.getDueEntries()).filter((d) => remainingOf(d.amount, d.payments) <= 0);
        // Protect dues with payments from today/yesterday AND any earlier-date due paid on/after
        // the active Opening Cash date so cumulative handCash never shifts when clearing settled dues.
        const safeToDelete = allPaid.filter((d) => {
          const touchesRecent = d.payments.some((p) => {
            const pd = normalizePaymentAt(p.at).slice(0, 10);
            return pd === todayD || pd === yesterdayD;
          });
          if (touchesRecent) return false;
          if (openingSinceDate && d.date < openingSinceDate) {
            const paidAfterOpening = d.payments.some((p) => normalizePaymentAt(p.at).slice(0, 10) >= openingSinceDate);
            if (paidAfterOpening) return false;
          }
          return true;
        });
        for (const d of safeToDelete) await dbManager.deleteDue(d.id);
        await refreshAllData();
        syncEngine.triggerSync();
        const kept = allPaid.length - safeToDelete.length;
        if (kept > 0 && safeToDelete.length === 0) {
          showToast(
            uiLang === "en"
              ? `Kept ${kept} recently-paid dues (today/yesterday) to protect Cash Summary.`
              : `আজ বা গতকাল পরিশোধিত ${kept}টি বাকি ক্যাশ সামারীর হিসাব ঠিক রাখতে রাখা হয়েছে।`,
            "info"
          );
        } else {
          showToast(
            uiLang === "en"
              ? `${safeToDelete.length} older settled dues deleted.${kept > 0 ? ` (${kept} from today/yesterday kept)` : ""}`
              : `${safeToDelete.length} টি পরিশোধিত বাকি মুছে ফেলা হয়েছে।${kept > 0 ? ` (আজ/গতকালের ${kept}টি ক্যাশ হিসাবের জন্য রাখা হয়েছে)` : ""}`,
            "success"
          );
        }
      } else if (actionToRun.recordId) {
        await dbManager.deleteTransaction(actionToRun.recordId);
        await refreshAllData();
        syncEngine.triggerSync();
      }
    } catch (err: any) {
      showToast("ডিলিট করতে সমস্যা হয়েছে: " + err.message, "error");
    }
  };

  const handleConnectPrinter = async () => {
    const ok = await printBridge.connectHardwarePrinter();
    setIsPrinterConnected(ok);
  };

  const handleSaveShopProfile = (e?: React.MouseEvent | React.FormEvent) => {
    if (e) e.preventDefault();
    if (userRoleRef.current !== "admin") return;
    if (shopNameInputRef.current) {
      const name = shopNameInputRef.current.value.trim() || "ডিজিটাল সার্ভিস পয়েন্ট";
      setShopName(name);
      localStorage.setItem("dsp_shop_name", name);
    }
    if (shopSubtitleInputRef.current) {
      const sub = shopSubtitleInputRef.current.value.trim() || "DSP ePOS";
      setShopSubtitle(sub);
      localStorage.setItem("dsp_shop_subtitle", sub);
    }
    if (shopPhoneInputRef.current) {
      const phone = shopPhoneInputRef.current.value.trim();
      setShopPhone(phone);
      localStorage.setItem("dsp_shop_phone", phone);
    }
    let nextManagerPin = managerPin;
    let nextAdminPin = adminPin;
    let passwordChanged = false;
    if (managerPinInputRef.current) {
      const mPin = managerPinInputRef.current.value.trim();
      if (mPin.length >= 4) {
        setManagerPin(mPin);
        nextManagerPin = mPin;
        passwordChanged = true;
        localStorage.setItem("dsp_manager_pin", mPin);
        managerPinInputRef.current.value = "";
      } else if (mPin.length > 0) {
        showToast(uiLang === "en" ? "Manager password must be at least 4 characters." : "ম্যানেজার পাসওয়ার্ড অন্তত ৪ অক্ষরের হতে হবে।", "error");
        return;
      }
    }
    if (adminPinInputRef.current) {
      const pin = adminPinInputRef.current.value.trim();
      if (pin.length >= 4) {
        setAdminPin(pin);
        nextAdminPin = pin;
        passwordChanged = true;
        localStorage.setItem("dsp_admin_pin", pin);
        adminPinInputRef.current.value = "";
      } else if (pin.length > 0) {
        showToast(uiLang === "en" ? "Admin password must be at least 4 characters." : "অ্যাডমিন পাসওয়ার্ড অন্তত ৪ অক্ষরের হতে হবে।", "error");
        return;
      }
    }
    if (passwordChanged && syncEngine.hasEndpoint()) {
      syncEngine.updateRemotePasswords(nextManagerPin, nextAdminPin, adminPin);
    }
    setProfileSavedMsg(true);
    setTimeout(() => setProfileSavedMsg(false), 3000);
  };

  const handleSuperAdminUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    const pwd = superAdminPasswordInput.trim();
    if (!pwd) {
      setSuperAdminError(uiLang === "en" ? "Please enter Super Admin password." : "সুপার অ্যাডমিন পাসওয়ার্ড দিন।");
      return;
    }
    setIsSuperAdminVerifying(true);
    setSuperAdminError("");
    try {
      const res = await fetch("/api/super-admin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pwd }),
      });
      const data = await res.json();
      if (!res.ok || !data?.unlocked) {
        setSuperAdminError(
          uiLang === "en"
            ? "Incorrect Super Admin password!"
            : (data?.error || "ভুল সুপার অ্যাডমিন পাসওয়ার্ড!")
        );
        setSuperAdminPasswordInput("");
        return;
      }
      setSuperAdminGasCode(typeof data.gasCode === "string" ? data.gasCode : "");
      setSuperAdminUnlocked(true);
      setSuperAdminPasswordInput("");
      setShowSuperAdminPassword(false);
      setSuperAdminError("");
      setIsSuperAdminModalOpen(false);
    } catch {
      setSuperAdminError(
        uiLang === "en"
          ? "Network error! Please check internet connection and try again."
          : "ইন্টারনেট সংযোগের সমস্যা! অনুগ্রহ করে আবার চেষ্টা করুন।"
      );
    } finally {
      setIsSuperAdminVerifying(false);
    }
  };

  const handleDemoReset = async () => {
    if (!isDemoModeRef.current) return;
    try {
      await dbManager.clearAllData();
      try {
        localStorage.removeItem("dsp_demo_data_dirty");
      } catch {}
      setActiveDueCustomerCode(null);
      setActiveCashPerson(null);
      setRepayLoanId(null);
      setDueSlipId(null);
      setPendingPermanentLock(null);
      setHasOpeningStockLocked(false);
      setSelectedDueCustomerCode("");
      setSelectedCashPersonCode("");
      await refreshAllData();
      showToast(
        uiLangRef.current === "en"
          ? "Demo data cleared! You can try fresh entries."
          : "ডেমো ডাটা রিসেট হয়েছে! এখন নতুন করে চেষ্টা করতে পারেন।",
        "success"
      );
    } catch (err: any) {
      showToast("ডেমো রিসেট করতে সমস্যা হয়েছে: " + (err?.message || err), "error");
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!superAdminUnlocked) {
      showToast(uiLang === "en" ? "Super Admin unlock required!" : "গুগল শিট লিংক পরিবর্তনের জন্য সুপার অ্যাডমিন আনলক প্রয়োজন!", "error");
      return;
    }
    if (gasUrlInputRef.current) {
      const url = gasUrlInputRef.current.value.trim();
      // Wipe any local Demo Mode entries before connecting a real shop Google Sheet
      if (url) {
        let hasDirtyDemo = false;
        try {
          hasDirtyDemo = localStorage.getItem("dsp_demo_data_dirty") === "1";
        } catch {}
        if (hasDirtyDemo) {
          await dbManager.clearAllData();
          try {
            localStorage.removeItem("dsp_demo_data_dirty");
          } catch {}
          await refreshAllData();
        }
      }
      syncEngine.setEndpointUrl(url);
      setHasSheetEndpoint(syncEngine.hasEndpoint());
    }
    showToast(uiLang === "en" ? "Link saved, testing connection..." : "লিংক সেভ হয়েছে, সংযোগ পরীক্ষা করা হচ্ছে...", "info");
    syncEngine.triggerSync().then((ok) => {
      showToast(
        ok
          ? (uiLang === "en" ? "\u2713 Connected and synced!" : "\u2713 \u09b8\u0982\u09af\u09cb\u0997 \u09b8\u09ab\u09b2, \u09b8\u09bf\u0982\u0995 \u09b9\u09af\u09bc\u09c7\u099b\u09c7!")
          : (uiLang === "en" ? "Could not reach this sheet. Check the link and sharing permission." : "এই শিটে সংযোগ করা যায়নি। লিংক ও শেয়ারিং পারমিশন চেক করুন।"),
        ok ? "success" : "error"
      );
    });
  };

  const handleCopyGasCode = async () => {
    if (!superAdminUnlocked || !superAdminGasCode) {
      showToast(uiLang === "en" ? "Super Admin unlock required!" : "কোড কপি করতে সুপার অ্যাডমিন আনলক করুন।", "error");
      return;
    }
    try {
      await navigator.clipboard.writeText(superAdminGasCode);
      setGasCopied(true);
      setTimeout(() => setGasCopied(false), 3000);
      showToast("✓ গুগল অ্যাপস স্ক্রিপ্ট কোডটি ক্লিপবোর্ডে কপি হয়েছে! আপনার শিটের Apps Script এডিটরে পেস্ট করে সেভ করুন।", "success");
    } catch {
      showToast("কোড কপি করতে সমস্যা হয়েছে। অনুগ্রহ করে ব্রাউজার পারমিশন দিন।", "error");
    }
  };

  const toggleFeatureSwitch = async (
    key: keyof FeatureFlags,
    opts: {
      adminPinOverride?: string;
      setNotice: (msg: string) => void;
      timerRef: { current: ReturnType<typeof setTimeout> | null };
      syncedMsg: string;
      offlineMsg: string;
      localOnlyMsg: string;
    }
  ) => {
    const k = String(key);
    const nextFlags = normalizeFeatureFlags({
      ...featureFlagsRef.current,
      [key]: !featureFlagsRef.current[key],
    });
    featureFlagsRef.current = nextFlags;
    setFeatureFlags(nextFlags);
    setFeatureSavingCounts((prev) => ({ ...prev, [k]: (prev[k] || 0) + 1 }));
    opts.setNotice("");
    try {
      localStorage.setItem("dsp_feature_flags", JSON.stringify(nextFlags));
    } catch {}
    try {
      if (syncEngine.hasEndpoint()) {
        const synced = await syncEngine.updateRemoteFeatureFlags(nextFlags, opts.adminPinOverride);
        opts.setNotice(synced ? opts.syncedMsg : opts.offlineMsg);
      } else {
        opts.setNotice(opts.localOnlyMsg);
      }
      if (opts.timerRef.current) clearTimeout(opts.timerRef.current);
      opts.timerRef.current = setTimeout(() => {
        if (typeof window !== "undefined") opts.setNotice("");
      }, 4000);
    } finally {
      setFeatureSavingCounts((prev) => {
        const next = Math.max(0, (prev[k] || 1) - 1);
        if (next === 0) {
          const copy = { ...prev };
          delete copy[k];
          return copy;
        }
        return { ...prev, [k]: next };
      });
    }
  };

  const handleToggleFeatureFlag = async (key: keyof FeatureFlags) => {
    if (!superAdminUnlocked) return;
    await toggleFeatureSwitch(key, {
      setNotice: setFeatureSavedNotice,
      timerRef: featureSavedNoticeTimerRef,
      syncedMsg: uiLang === "en" ? "✓ Synced to client Google Sheet (updates all devices in 5s)" : "✓ ক্লায়েন্টের গুগল শিটে সেভ হয়েছে (৫ সেকেন্ডে সব ডিভাইসে আপডেট হবে)",
      offlineMsg: uiLang === "en" ? "✓ Saved on this device (will sync when online)" : "✓ এই ডিভাইসে সেভ হয়েছে (অনলাইনে গেলে শিটে সিঙ্ক হবে)",
      localOnlyMsg: uiLang === "en" ? "✓ Saved on this device (connect Google Sheet for remote sync)" : "✓ এই ডিভাইসে সেভ হয়েছে (রিমোট সিঙ্কের জন্য গুগল শিট যুক্ত করুন)",
    });
  };

  const handleSaveSaleMeta = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingSaleMeta || userRoleRef.current === "guest" || isSavingSaleMeta) return;
    setIsSavingSaleMeta(true);
    try {
      const role: "admin" | "manager" = userRoleRef.current === "admin" ? "admin" : "manager";
      const updated = await dbManager.updateSaleMeta(
        editingSaleMeta.id,
        {
          productName: editMetaProduct,
          costPrice: parseCostPrice(editMetaCost),
          quantity: parseQuantity(editMetaQty) ?? 1,
        },
        role
      );
      setEditingSaleMeta(null);
      if (updated) {
        await refreshAllData();
        syncEngine.triggerSync();
        showToast(uiLang === "en" ? "Product & cost updated." : "পণ্যের তথ্য আপডেট হয়েছে।", "success");
      }
    } catch (err: any) {
      showToast((uiLang === "en" ? "Update failed: " : "আপডেট করতে সমস্যা হয়েছে: ") + err.message, "error");
    } finally {
      setIsSavingSaleMeta(false);
    }
  };

  const handleToggleAdminCounterOption = async (key: keyof FeatureFlags) => {
    if (userRoleRef.current !== "admin") return;
    await toggleFeatureSwitch(key, {
      adminPinOverride: adminPin,
      setNotice: setCounterOptionSavedNotice,
      timerRef: counterOptionNoticeTimerRef,
      syncedMsg: uiLang === "en" ? "✓ Saved & synced to all devices" : "✓ সেভ ও গুগল শিটে সিঙ্ক হয়েছে (সব ডিভাইসে আপডেট হবে)",
      offlineMsg: uiLang === "en" ? "✓ Saved on this device (syncs when online)" : "✓ এই ডিভাইসে সেভ হয়েছে (অনলাইনে গেলে শিটে সিঙ্ক হবে)",
      localOnlyMsg: uiLang === "en" ? "✓ Saved on this device" : "✓ এই ডিভাইসে সেভ হয়েছে",
    });
  };

  const handleForceUpdate = async () => {
    if (userRoleRef.current !== "admin") return;
    try {
      if ("serviceWorker" in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        for (const reg of regs) {
          await reg.unregister();
        }
      }
      if ("caches" in window) {
        const keys = await caches.keys();
        for (const key of keys) {
          await caches.delete(key);
        }
      }
      localStorage.removeItem("madhuban_last_sync_time");
      sessionStorage.removeItem("dsp_session_role");
      window.location.href = window.location.origin + "/?v=" + Date.now();
    } catch {
      window.location.reload();
    }
  };

  const handleClearAllData = async () => {
    if (userRoleRef.current !== "admin") {
      showToast(uiLang === "en" ? "Only Admin can reset system data." : "সমস্ত ডাটা মোছার অনুমতি কেবল অ্যাডমিনের রয়েছে।", "error");
      return;
    }
    setDeletePinInput("");
    setDeletePinError("");
    setPendingDeleteAction({
      type: "clear_all",
      summary: uiLang === "en"
        ? "ALL sales, purchases, expenses, Due Ledger, Cash Summary (opening cash, receivables, cash out), opening stock & Google Sheet data will be permanently deleted. (Shop info, passwords & settings stay safe.)"
        : "সমস্ত বিক্রি, পণ্য ক্রয়, দৈনিক খরচ, বাকি খাতা, ক্যাশ সামারী (ওপেনিং ক্যাশ, পাওনা, বের হওয়া টাকা), ওপেনিং স্টক ও গুগল শিটের সব ডাটা স্থায়ীভাবে মুছে যাবে। (দোকানের নাম, পাসওয়ার্ড ও সেটিংস সুরক্ষিত থাকবে।)",
    });
  };


  // ---- Daily Expense add-on numbers (render-time, from state) ----
  const round2State = (n: number) => {
    const r = Math.round((n + Number.EPSILON) * 100) / 100;
    return Object.is(r, -0) ? 0 : r;
  };
  const expenseToday = dbManager.getTodayDateString();
  const todayExpenses = expenseEntries.filter((x) => x.date === expenseToday && entryKind(x.id) === "EXPENSE");
  const todayExpenseTotal = round2State(todayExpenses.reduce((sum, x) => sum + x.amount, 0));
  // cash that left / came back to the drawer (every day, newest first, kept as a list)
  const cashMoves = expenseEntries.filter((x) => entryKind(x.id) === "OUT" || entryKind(x.id) === "RETURN");
  const sumKind = (kind: "OUT" | "RETURN", onlyToday: boolean) =>
    round2State(
      cashMoves
        .filter((x) => entryKind(x.id) === kind && (!onlyToday || x.date === expenseToday))
        .reduce((sum, x) => sum + x.amount, 0)
    );
  const outToday = sumKind("OUT", true);
  const returnedToday = sumKind("RETURN", true);
  const stillOutside = round2State(sumKind("OUT", false) - sumKind("RETURN", false));
  const loanLedger = buildLoans(cashMoves);
  const receivables = buildReceivables(expenseEntries);
  const outPeopleLedger = buildCashPeople(loanLedger.loans, "out");
  const recvPeopleLedger = buildCashPeople(receivables, "receivable");
  const outPeople = outPeopleLedger.people;
  const recvPeople = recvPeopleLedger.people;
  const outCodeByEntryId = outPeopleLedger.codeByEntryId;
  const recvCodeByEntryId = recvPeopleLedger.codeByEntryId;
  const activeCashPersonSummary = activeCashPerson
    ? (activeCashPerson.kind === "receivable" ? recvPeople : outPeople).find((p) => p.code === activeCashPerson.code) || null
    : null;
  const activeCashPeopleForForm = cashEntryType === "receivable" ? recvPeople : outPeople;
  const normalizedCashNameQuery = toEnglishDigits(cashNameQuery).trim().toLowerCase();
  const cashNameSuggestions =
    normalizedCashNameQuery && !selectedCashPersonCode
      ? activeCashPeopleForForm
          .filter(
            (p) =>
              p.name.toLowerCase().includes(normalizedCashNameQuery) ||
              p.code.includes(normalizedCashNameQuery)
          )
          .slice(0, 5)
      : [];
  const normalizedCashSearch = toEnglishDigits(cashSearchQuery).trim().toLowerCase();
  const filteredOutPeople = normalizedCashSearch
    ? outPeople.filter(
        (p) => p.name.toLowerCase().includes(normalizedCashSearch) || p.code.includes(normalizedCashSearch)
      )
    : outPeople;
  const filteredRecvPeople = normalizedCashSearch
    ? recvPeople.filter(
        (p) => p.name.toLowerCase().includes(normalizedCashSearch) || p.code.includes(normalizedCashSearch)
      )
    : recvPeople;
  const dueOn = featureFlags.addon_due_ledger;
  const dueGrouping = buildDueCustomers(dueEntries);
  const dueCustomers = dueGrouping.customers;
  const dueCodeByEntryId = dueGrouping.codeByEntryId;
  const totalPermanentDue = Math.round(
    (dueEntries.reduce((sum, d) => sum + remainingOf(d.amount, d.payments), 0) + Number.EPSILON) * 100
  ) / 100;
  const activeDueCustomer = activeDueCustomerCode
    ? dueCustomers.find((c) => c.code === activeDueCustomerCode) || null
    : null;
  const normalizedDueNameQuery = toEnglishDigits(dueNameQuery).trim().toLowerCase();
  const dueFormSuggestions =
    normalizedDueNameQuery && !selectedDueCustomerCode
      ? dueCustomers
          .filter(
            (c) =>
              c.name.toLowerCase().includes(normalizedDueNameQuery) ||
              c.code.includes(normalizedDueNameQuery) ||
              toEnglishDigits(c.phone).includes(normalizedDueNameQuery)
          )
          .slice(0, 5)
      : [];
  const normalizedDueSearch = toEnglishDigits(dueSearchQuery).trim().toLowerCase();
  const filteredDueCustomers = normalizedDueSearch
    ? dueCustomers.filter(
        (c) =>
          c.name.toLowerCase().includes(normalizedDueSearch) ||
          c.code.includes(normalizedDueSearch) ||
          toEnglishDigits(c.phone).includes(normalizedDueSearch)
      )
    : dueCustomers;
  const filteredDueEntries = normalizedDueSearch
    ? dueEntries.filter((d) => {
        const code = displayDueCode(d, dueCodeByEntryId);
        return (
          d.name.toLowerCase().includes(normalizedDueSearch) ||
          code.includes(normalizedDueSearch) ||
          toEnglishDigits(d.phone || "").includes(normalizedDueSearch)
        );
      })
    : dueEntries;
  // Permanent opening cash & receivable cash (never reset at midnight)
  const { openingCash: openingAmount, openingId, receivableRemaining } = handCashFromData({
    entries: expenseEntries,
    salesByDate: dailySales,
    dues: dueOn ? dueEntries : [],
    dueOn: !!dueOn,
  });
  const receivablePaid = round2State(receivables.reduce((sum, r) => sum + r.paid, 0));
  const effectiveOpeningCash = round2State(openingAmount + receivablePaid);
  const combinedCashRows = [
    ...loanLedger.loans.map((l) => ({ ...l, rowType: "out" as const, entryCode: outCodeByEntryId.get(l.id) || "" })),
    ...receivables.map((r) => ({ ...r, rowType: "receivable" as const, entryCode: recvCodeByEntryId.get(r.id) || "" })),
  ].sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));
  const filteredCombinedCashRows = normalizedCashSearch
    ? combinedCashRows.filter(
        (r) =>
          (r.name || "").toLowerCase().includes(normalizedCashSearch) ||
          (r.detail || "").toLowerCase().includes(normalizedCashSearch) ||
          r.entryCode.includes(normalizedCashSearch)
      )
    : combinedCashRows;
  // ক্যাশ সামারী page:
  //   1. আজকের ক্যাশ = ওপেনিং নগদ ক্যাশ + অবশিষ্ট পাওনা ক্যাশ + আজকের বিক্রি − আজকের খরচ
  //   2. আজকের হ্যান্ড ক্যাশ = আজকের ক্যাশ − অবশিষ্ট পাওনা ক্যাশ − বাকি বিক্রি + বাকি উত্তোলন − আজ বের হয়েছে + আজ ফেরত এসেছে
  //   3 & 4. ক্লোজিং / ওপেনিং ক্যাশ ও হ্যান্ড ক্যাশ = গতদিনের ক্লোজিং ক্যাশ ও হ্যান্ড ক্যাশ
  const todaySummary = dayCashSummary({
    date: expenseToday,
    entries: expenseEntries,
    salesByDate: dailySales,
    dues: dueOn ? dueEntries : [],
    dueOn: !!dueOn,
  });
  const todayNet = todaySummary.cash;
  const todayHandCash = todaySummary.handCash;
  const todayReceivableCollected = todaySummary.receivableCollected;
  const prevDate = previousDateString(expenseToday);
  const prevDaySummary = dayCashSummary({
    date: prevDate,
    entries: expenseEntries,
    salesByDate: dailySales,
    dues: dueOn ? dueEntries : [],
    dueOn: !!dueOn,
  });
  const syncBanner = (
    <div data-testid="sync-banner">
      {syncInfo.mode === "gas" && (
        <div className="login-lock-banner" style={{ padding: "0.6rem 0.9rem" }} data-testid="sync-banner-gas">
          <div className="login-lock-text">
            <span>⚠️</span>
            <span>
              {uiLang === "en"
                ? "This shop uses an Apps Script link: expenses, Cash Summary and opening cash are NOT sent to the Google Sheet. Put the Sheet ID in the Sync tab."
                : "এই দোকান অ্যাপস স্ক্রিপ্ট (GAS) লিংকে আছে: খরচ, ক্যাশ সামারী ও শুরুর ক্যাশ গুগল শিটে যাবে না। সিঙ্ক ট্যাবে শিটের আইডি (Sheet ID) বসান।"}
            </span>
          </div>
        </div>
      )}
      {syncInfo.mode === "none" && (
        <div className="login-lock-banner" style={{ padding: "0.6rem 0.9rem" }} data-testid="sync-banner-none">
          <div className="login-lock-text">
            <span>⚙️</span>
            <span>{uiLang === "en" ? "No Google Sheet is connected: nothing here is sent to a Sheet." : "কোনো গুগল শিট সংযুক্ত নেই: এখানকার কিছুই শিটে যাচ্ছে না।"}</span>
          </div>
        </div>
      )}
      {syncInfo.mode === "sheets" && syncInfo.pending > 0 && (
        <div className="text-amber-300 text-sm" data-testid="sync-banner-pending">
          ⏳ {uiLang === "en" ? `${syncInfo.pending} entries have not reached the Google Sheet yet (they go when the sync succeeds)` : `${syncInfo.pending} টি এন্ট্রি এখনো গুগল শিটে যায়নি (সিঙ্ক হলে চলে যাবে)`}
        </div>
      )}
      {syncInfo.mode === "sheets" && syncInfo.pending === 0 && (
        <div className="text-emerald-300 text-sm" data-testid="sync-banner-ok">
          ✓ {uiLang === "en" ? "Everything has reached the Google Sheet" : "সব এন্ট্রি গুগল শিটে পৌঁছে গেছে"}
        </div>
      )}
    </div>
  );
  return (
    <div className="flex flex-col min-h-screen bg-slate-950 text-slate-100">
      <div className="toast-stack" role="status" aria-live="polite">
        {toasts.map((tItem) => (
          <div key={tItem.id} className={`toast-item toast-${tItem.kind}`}>
            {tItem.message}
          </div>
        ))}
      </div>
      {/* HEADER */}
      <header className="app-header">
        <div className="header-inner">
          <div className="header-brand">
            <span className="brand-logo-wrap" title="Digital Service Point — DSP ePOS">
              <img src="/dsp-logo-mark.png" alt="DSP Logo" className="brand-logo-img" />
            </span>
            <div className="header-brand-text">
              <h1 className="header-brand-name">{shopName}</h1>
              {shopSubtitle && (
                <span className="header-brand-subtitle">{shopSubtitle}</span>
              )}
            </div>
          </div>

          {/* Right Controls: Sync Pill + Unified Menu Dropdown (Account, 2 Themes, Language, Digits, Device) */}
          <div className="header-actions">
            <div
              ref={syncPillRef}
              className="sync-status-pill cursor-pointer"
              data-status={syncEngine.hasEndpoint() ? "idle" : "offline"}
              title={
                syncEngine.hasEndpoint()
                  ? (uiLang === "en" ? "Google Sheet sync status" : "গুগল শিট সিঙ্ক স্ট্যাটাস")
                  : (uiLang === "en" ? "Set up Google Sheet" : "গুগল শিট সেট করুন")
              }
              onClick={() => handleTabClick("sync")}
            >
              <span className="inline-block w-2 h-2 rounded-full bg-current flex-shrink-0"></span>
              <span ref={syncMsgRef} className="truncate">
                {syncEngine.hasEndpoint()
                  ? (uiLang === "en" ? "⚡ Offline" : "⚡ অফলাইন")
                  : (uiLang === "en" ? "⚙️ Set Sheet" : "⚙️ শিট সেট")}
              </span>
            </div>

            <div ref={prefMenuRef} className="pref-dropdown-container">
              <button
                type="button"
                data-testid="header-menu-btn"
                onClick={() => setIsPrefMenuOpen(!isPrefMenuOpen)}
                className="btn-header-pill cursor-pointer"
                style={{
                  borderColor: isPrefMenuOpen ? "#3b82f6" : undefined,
                  background: isPrefMenuOpen ? "rgba(59, 130, 246, 0.14)" : undefined,
                  color: isPrefMenuOpen ? "#60a5fa" : undefined,
                }}
                title={uiLang === "en" ? "Account, Theme & App Settings" : "অ্যাকাউন্ট, থিম ও সেটিংস মেনু"}
              >
                <span>
                  {userRole === "admin" ? "👑" : userRole === "manager" ? "👤" : "🔒"}{" "}
                  {userRole === "admin"
                    ? (uiLang === "en" ? "Admin" : "অ্যাডমিন")
                    : userRole === "manager"
                      ? (uiLang === "en" ? "Manager" : "ম্যানেজার")
                      : (uiLang === "en" ? "Menu" : "মেনু")}{" "}
                  ▾
                </span>
              </button>

              {isPrefMenuOpen && (
                <div className="pref-dropdown-menu" data-testid="header-menu-dropdown">
                  <div className="pref-dropdown-header">
                    <span>⚙️ {uiLang === "en" ? "Account & Settings" : "অ্যাকাউন্ট ও সেটিংস"}</span>
                    <button
                      type="button"
                      onClick={() => setIsPrefMenuOpen(false)}
                      className="pref-close-btn"
                    >
                      ✕
                    </button>
                  </div>

                  {/* Account / Role Login & Logout */}
                  <div className="pref-item">
                    <span className="pref-item-label">🔐 {uiLang === "en" ? "Account & Role" : "লগইন ও অ্যাকাউন্ট"}</span>
                    <div className="header-menu-role-row">
                      <button
                        type="button"
                        onClick={() => {
                          setIsPrefMenuOpen(false);
                          if (userRole !== "manager") openLoginModal("manager");
                        }}
                        className={`header-role-tab ${userRole === "manager" ? "active-manager" : ""}`}
                      >
                        <span>👤</span>
                        <span>{uiLang === "en" ? "Manager" : "ম্যানেজার"}</span>
                        {userRole === "manager" && <span style={{ fontSize: "10px" }}>✓</span>}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setIsPrefMenuOpen(false);
                          if (userRole !== "admin") openLoginModal("admin");
                        }}
                        className={`header-role-tab ${userRole === "admin" ? "active-admin" : ""}`}
                      >
                        <span>👑</span>
                        <span>{uiLang === "en" ? "Admin" : "অ্যাডমিন"}</span>
                        {userRole === "admin" && <span style={{ fontSize: "10px" }}>✓</span>}
                      </button>
                    </div>
                    {userRole !== "guest" ? (
                      <button
                        type="button"
                        onClick={() => {
                          setIsPrefMenuOpen(false);
                          handleLogout();
                        }}
                        className="header-role-logout w-full justify-center"
                      >
                        <span>🚪</span>
                        <span>{uiLang === "en" ? "Logout" : "লগআউট"}</span>
                      </button>
                    ) : isDemoMode ? (
                      <span className="header-role-status-locked w-full justify-center" data-testid="header-demo-status">
                        🧪 {uiLang === "en" ? "Demo Mode — login for real shop" : "ডেমো মোড — আসল দোকানের জন্য লগইন করুন"}
                      </span>
                    ) : (
                      <span className="header-role-status-locked w-full justify-center">
                        🔒 {uiLang === "en" ? "Locked — login to enter data" : "লক — এন্ট্রি করতে লগইন করুন"}
                      </span>
                    )}
                  </div>

                  {/* Theme Mode (Strictly 2 Formal Modes: Dark & Light) */}
                  <div className="pref-item">
                    <span className="pref-item-label">🎨 {uiLang === "en" ? "Theme Mode" : "থিম মোড"}</span>
                    <div className="pref-pill-group">
                      <button
                        type="button"
                        data-testid="theme-opt-dark"
                        onClick={() => {
                          applyAppTheme("dark");
                          setIsPrefMenuOpen(false);
                        }}
                        className={`pref-pill-option ${theme !== "light" ? "active" : ""}`}
                      >
                        🌙 {uiLang === "en" ? "Dark" : "ডার্ক মোড"}
                      </button>
                      <button
                        type="button"
                        data-testid="theme-opt-light"
                        onClick={() => {
                          applyAppTheme("light");
                          setIsPrefMenuOpen(false);
                        }}
                        className={`pref-pill-option ${theme === "light" ? "active" : ""}`}
                      >
                        ☀️ {uiLang === "en" ? "Light" : "লাইট মোড"}
                      </button>
                    </div>
                  </div>

                  {/* UI Language (Unified: Bangla switches all text & numbers to বাংলা, English switches all to English) */}
                  <div className="pref-item">
                    <span className="pref-item-label">🌐 {uiLang === "en" ? "Language" : "ভাষা"}</span>
                    <div className="pref-pill-group">
                      <button
                        type="button"
                        data-testid="lang-opt-bn"
                        onClick={() => {
                          setUiLang("bn");
                          try {
                            localStorage.setItem("dsp_ui_lang", "bn");
                          } catch {}
                          uiLangRef.current = "bn";
                          digitModeRef.current = "bn";
                          setIsPrefMenuOpen(false);
                        }}
                        className={`pref-pill-option ${uiLang === "bn" ? "active" : ""}`}
                      >
                        বাংলা
                      </button>
                      <button
                        type="button"
                        data-testid="lang-opt-en"
                        onClick={() => {
                          setUiLang("en");
                          try {
                            localStorage.setItem("dsp_ui_lang", "en");
                          } catch {}
                          uiLangRef.current = "en";
                          digitModeRef.current = "en";
                          setIsPrefMenuOpen(false);
                        }}
                        className={`pref-pill-option ${uiLang === "en" ? "active" : ""}`}
                      >
                        English
                      </button>
                    </div>
                  </div>

                  {/* Hardware Printer */}
                  <div className="pref-item" style={{ borderTop: "1px solid var(--border-color)", paddingTop: "0.6rem" }}>
                    <button
                      type="button"
                      onClick={() => {
                        handleConnectPrinter();
                        setIsPrefMenuOpen(false);
                      }}
                      className="pref-printer-btn"
                      style={isPrinterConnected ? { borderColor: "#10b981", color: "#34d399", background: "rgba(16,185,129,0.12)" } : undefined}
                    >
                      <span>{isPrinterConnected ? "🟢" : "🔌"}</span>
                      <span>
                        {isPrinterConnected
                          ? (uiLang === "en" ? "Printer Connected" : "প্রিন্টার সংযুক্ত আছে")
                          : (uiLang === "en" ? "Connect Hardware Printer" : "ক্যাশ কাউন্টারে প্রিন্টার যুক্ত করুন")}
                      </span>
                    </button>
                  </div>

                  {/* PWA App Install on Mobile / POS */}
                  <div className="pref-item">
                    <button
                      type="button"
                      onClick={() => {
                        setIsPrefMenuOpen(false);
                        handleInstallClick();
                      }}
                      className="pref-printer-btn"
                      style={{ borderColor: "#3b82f6", color: "#60a5fa", background: "rgba(59,130,246,0.1)" }}
                    >
                      <span>📲</span>
                      <span>
                        {isStandaloneApp
                          ? (uiLang === "en" ? "✓ App Installed" : "✓ অ্যাপ ইনস্টলড")
                          : (uiLang === "en" ? "Install App on Phone/POS" : "মোবাইল/মেশিনে অ্যাপ ইনস্টল")}
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* NAVIGATION TABS: 3 Primary Tabs (Counter, Expense, Purchase) + Secondary Dropdown */}
      {(() => {
        const secondaryMeta: Record<string, { icon: string; labelBn: string; labelEn: string }> = {
          cash: { icon: "👛", labelBn: "ক্যাশ", labelEn: "Cash" },
          monthly: { icon: "📊", labelBn: t.tabMonthlyShort, labelEn: t.tabMonthlyShort },
          sync: { icon: "⚙️", labelBn: t.tabSyncShort, labelEn: t.tabSyncShort },
        };
        const activeSec = secondaryMeta[activeTab];
        const isSecondaryTab = Boolean(activeSec);
        return (
          <nav className="tab-nav">
            <div className="tab-nav-inner">
              <button
                type="button"
                onClick={() => handleTabClick("counter")}
                className={`tab-btn ${activeTab === "counter" ? "tab-btn-active" : ""}`}
              >
                <span className="tab-icon">⚡</span>
                <span className="desktop-only">{t.tabCounter}</span>
                <span className="mobile-only">{t.tabCounterShort}</span>
              </button>
              {featureFlags.addon_expense && (
                <button
                  type="button"
                  onClick={() => handleTabClick("expense")}
                  className={`tab-btn ${activeTab === "expense" ? "tab-btn-active" : ""}`}
                >
                  <span className="tab-icon">💸</span>
                  <span className="desktop-only">{uiLang === "en" ? "Daily Expense" : "দৈনিক খরচ"}</span>
                  <span className="mobile-only">{uiLang === "en" ? "Expense" : "খরচ"}</span>
                </button>
              )}
              {featureFlags.purchase_tab && (
                <button
                  type="button"
                  onClick={() => handleTabClick("purchase")}
                  className={`tab-btn ${activeTab === "purchase" ? "tab-btn-active" : ""}`}
                >
                  <span className="tab-icon">📦</span>
                  <span className="desktop-only">{t.tabPurchase}</span>
                  <span className="mobile-only">{t.tabPurchaseShort}</span>
                </button>
              )}
              {featureFlags.addon_due_ledger && (
                <button
                  type="button"
                  onClick={() => handleTabClick("due")}
                  className={`tab-btn ${activeTab === "due" ? "tab-btn-active" : ""}`}
                >
                  <span className="tab-icon">📒</span>
                  <span className="desktop-only">{uiLang === "en" ? "Due Ledger" : "বাকি খাতা"}</span>
                  <span className="mobile-only">{uiLang === "en" ? "Due" : "বাকি"}</span>
                </button>
              )}

              <div ref={moreMenuRef} className="tab-more-wrap">
                <button
                  type="button"
                  data-testid="nav-more-btn"
                  onClick={() => setIsMoreMenuOpen((v) => !v)}
                  className={`tab-more-trigger ${isSecondaryTab ? "tab-btn-active" : ""}`}
                >
                  <span className="tab-icon">{activeSec ? activeSec.icon : "📂"}</span>
                  <span>
                    {activeSec
                      ? (uiLang === "en" ? activeSec.labelEn : activeSec.labelBn)
                      : (uiLang === "en" ? "More" : "আরও")}{" "}
                    ▾
                  </span>
                </button>

                <div
                  data-testid="nav-more-menu"
                  data-open={isMoreMenuOpen ? "true" : "false"}
                  aria-hidden={!isMoreMenuOpen}
                  className={`tab-more-menu ${isMoreMenuOpen ? "tab-more-menu-open" : ""}`}
                >
                  {featureFlags.addon_expense && (
                    <button
                      type="button"
                      onClick={() => handleTabClick("cash")}
                      className={`tab-btn tab-more-item ${activeTab === "cash" ? "tab-btn-active" : ""}`}
                    >
                      <span className="tab-icon">👛</span>
                      <span>{uiLang === "en" ? "Cash Summary" : "ক্যাশ সামারী"}</span>
                    </button>
                  )}
                  {featureFlags.monthly_tab && (
                    <button
                      type="button"
                      onClick={() => handleTabClick("monthly")}
                      className={`tab-btn tab-more-item ${activeTab === "monthly" ? "tab-btn-active" : ""}`}
                      title={userRole === "guest" ? (uiLang === "en" ? "Locked (Manager or Admin password required)" : "লক করা (অ্যাডমিন বা ম্যানেজার পাসওয়ার্ড প্রয়োজন)") : ""}
                    >
                      <span className="tab-icon">📊</span>
                      <span>{t.tabMonthly}</span>
                      {userRole === "guest" && <span className="tab-lock-icon">🔒</span>}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleTabClick("sync")}
                    className={`tab-btn tab-more-item ${activeTab === "sync" ? "tab-btn-active" : ""}`}
                    title={userRole === "guest" ? (uiLang === "en" ? "Locked (Manager or Admin password required)" : "লক করা (অ্যাডমিন বা ম্যানেজার পাসওয়ার্ড প্রয়োজন)") : ""}
                  >
                    <span className="tab-icon">⚙️</span>
                    <span>{t.tabSync}</span>
                    {userRole === "guest" && <span className="tab-lock-icon">🔒</span>}
                  </button>
                </div>
              </div>
            </div>
          </nav>
        );
      })()}

      {/* TAB CONTENT PANELS */}
      <main className="app-main-content">
        {isDemoMode && (
          <div className="demo-mode-banner" data-testid="demo-mode-banner" role="status">
            <div className="demo-mode-banner-text">
              <span>🧪</span>
              <span>
                {uiLang === "en"
                  ? "Demo Mode — All entries stay only on this device and are never uploaded anywhere."
                  : "ডেমো মোড — আপনার সব এন্ট্রি শুধু এই ডিভাইসেই থাকবে, কোথাও সেভ বা সিঙ্ক হবে না।"}
              </span>
            </div>
            <button
              type="button"
              data-testid="demo-reset-btn"
              onClick={handleDemoReset}
              className="demo-reset-btn"
            >
              🔄 {uiLang === "en" ? "Demo Reset" : "ডেমো রিসেট"}
            </button>
          </div>
        )}
        {/* TAB 1: MANAGER RAPID SALES COUNTER */}
        {activeTab === "counter" && (
          <div className="space-y-6 w-full">
            {/* Modern Sales Entry Hero Card */}
            <div className="pos-hero-card">
              <div className="pos-hero-header">
                <div className="pos-hero-title">
                  <span>⚡ {t.counterCardTitle}</span>
                </div>
                <label className="pos-checkbox-label">
                  <input
                    ref={autoPrintCheckboxRef}
                    type="checkbox"
                    disabled={isEntryLocked}
                  />
                  <span>{t.counterAutoPrint}</span>
                </label>
              </div>

              {isEntryLocked && (
                <div className="login-lock-banner" style={{ padding: "0.6rem 0.9rem", marginBottom: "0.85rem" }}>
                  <div className="login-lock-text">
                    <span>🔒</span>
                    <span>
                      {uiLang === "en"
                        ? "Counter locked — login via 'Manager' or 'Admin' tab above to enter sales."
                        : "হিসাবের ঘর লক করা — এন্ট্রি করতে ওপরে '👤 ম্যানেজার' বা '👑 অ্যাডমিন' ট্যাবে লগইন করুন।"}
                    </span>
                  </div>
                </div>
              )}

              <form onSubmit={handleQuickSaleSubmit} className="space-y-2.5">
                <div className="pos-input-container">
                  <div className="pos-input-wrapper">
                    <span className="pos-currency-symbol">৳</span>
                    <input
                      ref={saleAmountInputRef}
                      type="number"
                      step="any"
                      min="0.01"
                      disabled={isEntryLocked}
                      readOnly={isEntryLocked}
                      onChange={(e) => {
                        saleAmountManualRef.current = Boolean(e.target.value);
                      }}
                      placeholder={isEntryLocked ? (uiLang === "en" ? "🔒 Login required to enter amount" : "🔒 ডিজিট বসাতে আগে লগইন করুন") : t.counterPlaceholder}
                      className="pos-amount-input"
                      required
                      autoComplete="off"
                    />
                  </div>
                  {(featureFlags.counter_product_name || featureFlags.counter_cost_price || featureFlags.purchase_itemized) && (
                    <div className="pos-meta-inputs">
                      {(featureFlags.counter_product_name || featureFlags.purchase_itemized) && (
                        <input
                          ref={saleProductNameInputRef}
                          data-testid="sale-product-name-input"
                          type="text"
                          maxLength={80}
                          list="dsp-product-catalog-list"
                          disabled={isEntryLocked}
                          readOnly={isEntryLocked}
                          onChange={() => {
                            saleCostManualRef.current = false;
                            saleAmountManualRef.current = false;
                            autoFillCounterCost(true);
                          }}
                          placeholder={uiLang === "en" ? "Product name (optional)" : "পণ্যের নাম (ঐচ্ছিক)"}
                          className="pos-meta-input"
                          autoComplete="off"
                        />
                      )}
                      {(featureFlags.purchase_itemized || featureFlags.counter_product_name) && (
                        <input
                          ref={saleQtyInputRef}
                          data-testid="sale-qty-input"
                          type="number"
                          step="any"
                          min="1"
                          defaultValue="1"
                          disabled={isEntryLocked}
                          readOnly={isEntryLocked}
                          onChange={() => autoFillCounterCost(true)}
                          placeholder={uiLang === "en" ? "Qty" : "পিস"}
                          title={uiLang === "en" ? "Quantity (pieces)" : "পরিমাণ (পিস)"}
                          className="pos-meta-input pos-meta-input-qty"
                          autoComplete="off"
                        />
                      )}
                      {(featureFlags.counter_cost_price || featureFlags.purchase_itemized) && (
                        <input
                          ref={saleCostPriceInputRef}
                          data-testid="sale-cost-price-input"
                          type="number"
                          step="any"
                          min="0"
                          disabled={isEntryLocked}
                          readOnly={isEntryLocked}
                          onChange={() => {
                            saleCostManualRef.current = true;
                          }}
                          placeholder={uiLang === "en" ? "Cost price ৳ (optional)" : "ক্রয়মূল্য ৳ (ঐচ্ছিক)"}
                          className="pos-meta-input pos-meta-input-cost"
                          autoComplete="off"
                        />
                      )}
                    </div>
                  )}
                  <button
                    type="submit"
                    disabled={isEntryLocked}
                    className="pos-submit-button"
                  >
                    <span>{isEntryLocked ? "🔒" : "✓"} {t.counterAddBtn}</span>
                    <kbd className="pos-key-badge">Enter ↵</kbd>
                  </button>
                </div>
              </form>
            </div>

            {/* Today's Sales Table */}
            {(() => {
              const salesShowProductCol = Boolean(featureFlags.counter_product_name || featureFlags.purchase_itemized);
              const salesShowQtyCol = Boolean(featureFlags.purchase_itemized);
              const salesShowCostCol = Boolean(featureFlags.counter_cost_price || featureFlags.purchase_itemized);
              const salesShowProfitCol = userRole === "admin" && salesShowCostCol;
              const salesIsEnhanced = salesShowProductCol || salesShowCostCol;
              return (
                <div className="table-card">
                  <div className="table-header">
                    <div>
                      <h2 className="table-title">{t.tableSalesTitle}</h2>
                    </div>
                    {userRole === "admin" && salesShowCostCol && (
                      <div className="admin-profit-pill" data-testid="counter-admin-today-profit">
                        <span>📈 {uiLang === "en" ? "Today's Profit (Admin)" : "আজকের মোট লাভ"}:</span>
                        <b>{formatCurrency(todayAdminProfit.total, digitMode)}</b>
                      </div>
                    )}
                  </div>

                  <div className="table-wrapper">
                    <table className="data-table mobile-card-table" data-testid="today-sales-table" onClick={handleTableClick}>
                      <thead>
                        {salesIsEnhanced ? (
                          <tr>
                            <th>{t.colSerial}</th>
                            <th>{uiLang === "en" ? "Date & Time" : "তারিখ ও সময়"}</th>
                            <th>{salesShowProductCol ? (uiLang === "en" ? "Product" : "পণ্যের নাম") : t.colDesc}</th>
                            {salesShowQtyCol && <th>{uiLang === "en" ? "Qty (pcs)" : "পরিমাণ (পিস)"}</th>}
                            {salesShowCostCol && <th>{uiLang === "en" ? "Total Cost (৳)" : "মোট ক্রয় (৳)"}</th>}
                            <th>{t.colSaleAmount}</th>
                            {salesShowProfitCol && <th>{uiLang === "en" ? "Profit (৳)" : "লাভ (৳)"}</th>}
                            <th className="text-right">{t.colAction}</th>
                          </tr>
                        ) : (
                          <tr>
                            <th>{t.colSerial}</th>
                            <th>{t.colTime}</th>
                            <th>{t.colDesc}</th>
                            <th>{t.colSaleAmount}</th>
                            <th className="text-right">{t.colAction}</th>
                          </tr>
                        )}
                      </thead>
                      <tbody ref={todaySalesTableBodyRef}>
                        {/* Populated directly without React VDOM re-renders */}
                      </tbody>
                      <tfoot>
                        {salesIsEnhanced ? (
                          <tr className="ledger-footer-total">
                            <td colSpan={3} className="text-white font-bold mobile-hide-empty">{t.grandTotalLabel}</td>
                            {salesShowQtyCol && (
                              <td ref={salesGrandQtyRef} data-label={uiLang === "en" ? "Total Qty" : "সর্বমোট পিস"} className="font-bold text-slate-200">—</td>
                            )}
                            {salesShowCostCol && (
                              <td ref={salesGrandCostRef} data-label={uiLang === "en" ? "Total Cost (৳)" : "সর্বমোট ক্রয় (৳)"} className="font-bold text-amber-300">—</td>
                            )}
                            <td ref={salesGrandAmountRef} data-label={uiLang === "en" ? "Total Sale (৳)" : "সর্বমোট বিক্রি (৳)"} className="font-bold text-emerald-400">{formatCurrency(0, digitMode)}</td>
                            {salesShowProfitCol && (
                              <td ref={salesGrandProfitRef} data-label={uiLang === "en" ? "Total Profit (৳)" : "সর্বমোট লাভ (৳)"} className="font-bold text-slate-400">—</td>
                            )}
                            <td className="mobile-hide-empty" />
                          </tr>
                        ) : (
                          <tr className="ledger-footer-total">
                            <td colSpan={3} className="text-white font-bold mobile-hide-empty">{t.grandTotalLabel}</td>
                            <td ref={salesGrandAmountRef} data-label={uiLang === "en" ? "Total Sale (৳)" : "সর্বমোট বিক্রি (৳)"} className="font-bold text-emerald-400">{formatCurrency(0, digitMode)}</td>
                            <td className="mobile-hide-empty" />
                          </tr>
                        )}
                      </tfoot>
                    </table>
                  </div>
                </div>
              );
            })()}
          </div>
        )}

        {/* DUE LEDGER (বাকি খাতা) — add-on, only reachable when its feature flag is ON */}
        {activeTab === "due" && featureFlags.addon_due_ledger && (
          <div className="space-y-6 w-full">
            <div className="table-card p-6 border-2 border-amber-500/40">
              <h2 className="table-title mb-3">📒 {uiLang === "en" ? "Due Ledger (Credit Sale)" : "বাকি খাতা (বাকিতে বিক্রি)"}</h2>

              {isEntryLocked && (
                <div className="login-lock-banner" style={{ padding: "0.6rem 0.9rem", marginBottom: "0.9rem" }}>
                  <div className="login-lock-text">
                    <span>🔒</span>
                    <span>
                      {uiLang === "en"
                        ? "Locked — login via 'Manager' or 'Admin' tab above to enter dues."
                        : "লক করা — বাকি এন্ট্রি করতে ওপরে '👤 ম্যানেজার' বা '👑 অ্যাডমিন' ট্যাবে লগইন করুন।"}
                    </span>
                  </div>
                </div>
              )}

              <form onSubmit={handleDueSubmit} className="space-y-4">
                <div className="form-group" style={{ position: "relative" }}>
                  <label>{uiLang === "en" ? "Customer name" : "ক্রেতার নাম"}</label>
                  <input
                    ref={dueNameInputRef}
                    data-testid="due-name-input"
                    disabled={isEntryLocked}
                    readOnly={isEntryLocked}
                    maxLength={60}
                    placeholder={uiLang === "en" ? "e.g. Mr. Karim (or pick existing customer)" : "যেমন: করিম সাহেব (আগের ক্রেতা হলে নাম লিখলেই আসবে)"}
                    className="form-input"
                    required
                    autoComplete="off"
                    onFocus={() => setShowDueSuggestions(true)}
                    onBlur={() => setTimeout(() => setShowDueSuggestions(false), 150)}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDueNameQuery(val);
                      setShowDueSuggestions(true);
                      if (selectedDueCustomerCode) {
                        setSelectedDueCustomerCode("");
                      }
                    }}
                  />
                  {selectedDueCustomerCode && (
                    <div className="due-selected-customer-pill" data-testid="due-selected-customer-badge">
                      <span>
                        ✓ {uiLang === "en" ? "Existing customer" : "পুরোনো ক্রেতা"} ·{" "}
                        {uiLang === "en" ? "ID" : "আইডি"} #{formatDigitString(selectedDueCustomerCode, digitMode)}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedDueCustomerCode("");
                          if (dueNameInputRef.current) dueNameInputRef.current.value = "";
                          if (duePhoneInputRef.current) duePhoneInputRef.current.value = "";
                          setDueNameQuery("");
                        }}
                        className="due-selected-clear-btn"
                        aria-label="Clear selected customer"
                      >
                        ✕
                      </button>
                    </div>
                  )}
                  {showDueSuggestions && dueFormSuggestions.length > 0 && (
                    <div className="due-suggestions-list" data-testid="due-suggestions-list">
                      {dueFormSuggestions.map((c) => (
                        <button
                          key={c.code}
                          type="button"
                          data-testid="due-customer-suggestion"
                          className="due-suggestion-item"
                          onMouseDown={(ev) => {
                            ev.preventDefault();
                            if (dueNameInputRef.current) dueNameInputRef.current.value = c.name;
                            if (duePhoneInputRef.current) duePhoneInputRef.current.value = c.phone || "";
                            setDueNameQuery(c.name);
                            setSelectedDueCustomerCode(c.code);
                            setShowDueSuggestions(false);
                            dueAmountInputRef.current?.focus();
                          }}
                        >
                          <span className="due-suggestion-main">
                            <span className="due-id-chip">#{formatDigitString(c.code, digitMode)}</span>
                            <strong>{c.name}</strong>
                            {c.phone && <span className="due-suggestion-phone">{formatDigitString(c.phone, digitMode)}</span>}
                          </span>
                          <span className="due-suggestion-rem">
                            {uiLang === "en" ? "Due" : "পাওনা"}: {formatCurrency(c.remaining, digitMode)}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="form-group">
                  <label>{uiLang === "en" ? "Mobile number" : "মোবাইল নাম্বার"}</label>
                  <input
                    ref={duePhoneInputRef}
                    data-testid="due-phone-input"
                    type="tel"
                    maxLength={20}
                    disabled={isEntryLocked}
                    readOnly={isEntryLocked}
                    placeholder={uiLang === "en" ? "e.g. 017XXXXXXXX" : "যেমন: 017XXXXXXXX"}
                    className="form-input"
                    autoComplete="off"
                  />
                </div>
                <div className="form-group">
                  <label>{uiLang === "en" ? "Amount (৳)" : "টাকার পরিমাণ (৳)"}</label>
                  <input
                    ref={dueAmountInputRef}
                    data-testid="due-amount-input"
                    type="number"
                    step="any"
                    min="0.01"
                    disabled={isEntryLocked}
                    readOnly={isEntryLocked}
                    placeholder="500"
                    className="form-input text-lg font-bold text-amber-400"
                    required
                    autoComplete="off"
                  />
                </div>
                <button
                  type="submit"
                  disabled={isEntryLocked}
                  className="btn-primary w-full justify-center py-3 text-base cursor-pointer"
                >
                  {isEntryLocked ? "🔒 " : ""}{uiLang === "en" ? "Save Due" : "বাকি সেভ করুন"}
                </button>
              </form>
            </div>

            <div className="table-card">
              <div className="table-header">
                <h3 className="table-title">{uiLang === "en" ? "Due list" : "বাকির তালিকা"}</h3>
                {userRole === "admin" && dueEntries.some((d) => remainingOf(d.amount, d.payments) <= 0) && (
                  <button
                    type="button"
                    className="btn-table-danger"
                    onClick={() => {
                      setDeletePinInput("");
                      setDeletePinError("");
                      setPendingDeleteAction({
                        type: "due_paid_all",
                        summary:
                          uiLang === "en"
                            ? "Delete ALL fully-paid dues (unpaid ones stay)"
                            : "সম্পূর্ণ পরিশোধিত সব বাকি মুছুন (যেগুলো এখনো বাকি আছে সেগুলো থাকবে)",
                      });
                    }}
                  >
                    🗑️ {uiLang === "en" ? "Delete paid dues" : "পরিশোধিতগুলো মুছুন"}
                  </button>
                )}
                <div className="table-header-total">
                  <span className="table-header-total-label">{uiLang === "en" ? "Total due" : "মোট বাকি"}</span>
                  <span className="table-header-total-amount">
                    {formatCurrency(
                      dueEntries.reduce((sum, d) => sum + remainingOf(d.amount, d.payments), 0),
                      digitMode
                    )}
                  </span>
                </div>
              </div>

              <div className="due-toolbar">
                <div className="due-view-tabs" role="tablist">
                  <button
                    type="button"
                    data-testid="due-view-customers"
                    className={`due-view-tab ${dueViewMode === "customers" ? "due-view-tab-active" : ""}`}
                    onClick={() => setDueViewMode("customers")}
                  >
                    👥 {uiLang === "en" ? "Customer Summary" : "কাস্টমার তালিকা"} ({formatDigitString(dueCustomers.length, digitMode)})
                  </button>
                  <button
                    type="button"
                    data-testid="due-view-entries"
                    className={`due-view-tab ${dueViewMode === "entries" ? "due-view-tab-active" : ""}`}
                    onClick={() => setDueViewMode("entries")}
                  >
                    📋 {uiLang === "en" ? "Date-wise Entries" : "তারিখভিত্তিক তালিকা"} ({formatDigitString(dueEntries.length, digitMode)})
                  </button>
                </div>
                <div className="due-search-wrap">
                  <input
                    type="search"
                    data-testid="due-search-input"
                    value={dueSearchQuery}
                    onChange={(e) => setDueSearchQuery(e.target.value)}
                    placeholder={uiLang === "en" ? "Search name, mobile or ID..." : "🔍 নাম, মোবাইল বা আইডি দিয়ে খুঁজুন..."}
                    className="form-input due-search-input"
                    autoComplete="off"
                  />
                </div>
              </div>

              <div className="table-wrapper">
                {dueViewMode === "customers" ? (
                  <table className="data-table mobile-card-table" data-testid="due-customer-table">
                    <thead>
                      <tr>
                        <th>{uiLang === "en" ? "ID" : "আইডি নং"}</th>
                        <th>{uiLang === "en" ? "Customer" : "ক্রেতা"}</th>
                        <th>{uiLang === "en" ? "Mobile" : "মোবাইল নাম্বার"}</th>
                        <th>{uiLang === "en" ? "Total Due" : "মোট বাকি"}</th>
                        <th>{uiLang === "en" ? "Paid" : "মোট পরিশোধ"}</th>
                        <th>{uiLang === "en" ? "Remaining" : "অবশিষ্ট পাওনা"}</th>
                        <th className="text-right">{t.colAction}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredDueCustomers.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="text-center py-8 text-slate-400 mobile-empty-cell">
                            {dueEntries.length === 0
                              ? (uiLang === "en" ? "No dues yet." : "এখনো কোনো বাকি নেই।")
                              : (uiLang === "en" ? "No matching customer found." : "কোনো ক্রেতা খুঁজে পাওয়া যায়নি।")}
                          </td>
                        </tr>
                      ) : (
                        filteredDueCustomers.map((c) => (
                          <tr key={c.code} data-due-customer-code={c.code}>
                            <td className="font-mono font-bold text-amber-300" data-testid="due-customer-code" data-label={uiLang === "en" ? "ID" : "আইডি নং"}>
                              {formatDigitString(c.code, digitMode)}
                            </td>
                            <td data-label={uiLang === "en" ? "Customer" : "ক্রেতা"}>
                              <button
                                type="button"
                                data-testid="due-customer-name-btn"
                                onClick={() => openDueCustomerModal(c)}
                                className="due-customer-name-btn"
                              >
                                <span>{c.name}</span>
                                <span className="due-entry-count-badge">
                                  {formatDigitString(c.entryCount, digitMode)} {uiLang === "en" ? "entries" : "বার"}
                                </span>
                              </button>
                            </td>
                            <td className="text-slate-300 font-mono" data-testid="due-customer-phone" data-label={uiLang === "en" ? "Mobile" : "মোবাইল নাম্বার"}>
                              {c.phone ? formatDigitString(c.phone, digitMode) : "—"}
                            </td>
                            <td className="amount-sale" data-label={uiLang === "en" ? "Total Due" : "মোট বাকি"}>{formatCurrency(c.totalDue, digitMode)}</td>
                            <td className="text-emerald-400" data-label={uiLang === "en" ? "Paid" : "মোট পরিশোধ"}>{formatCurrency(c.totalPaid, digitMode)}</td>
                            <td className="font-bold text-amber-400" data-label={uiLang === "en" ? "Remaining" : "অবশিষ্ট পাওনা"}>
                              {c.remaining > 0
                                ? formatCurrency(c.remaining, digitMode)
                                : `✔ ${uiLang === "en" ? "Cleared" : "পরিশোধ"}`}
                            </td>
                            <td className="text-right due-customer-action-cell" data-label={t.colAction}>
                              <div className="mobile-cell-actions due-customer-actions">
                                <button
                                  type="button"
                                  data-testid="due-customer-detail-btn"
                                  onClick={() => openDueCustomerModal(c)}
                                  className="btn-table-action"
                                >
                                  👁️ {uiLang === "en" ? "History" : "বিস্তারিত"}
                                </button>
                                {c.remaining > 0 && (
                                  <button
                                    type="button"
                                    data-testid="due-customer-pay-btn"
                                    onClick={() => openDueCustomerModal(c, true)}
                                    className="btn-table-action"
                                  >
                                    ✅ {uiLang === "en" ? "Pay" : "জমা নিন"}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  data-testid="due-customer-msg-btn"
                                  onClick={() => handleCustomerStatementWhatsApp(c)}
                                  className="btn-table-action"
                                >
                                  💬 {uiLang === "en" ? "Message" : "মেসেজ"}
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                ) : (
                <table className="data-table mobile-card-table" data-testid="due-table">
                  <thead>
                    <tr>
                      <th>{uiLang === "en" ? "ID" : "আইডি নং"}</th>
                      <th>{uiLang === "en" ? "Date" : "তারিখ"}</th>
                      <th>{t.colTime}</th>
                      <th>{uiLang === "en" ? "Customer" : "ক্রেতা"}</th>
                      <th>{uiLang === "en" ? "Mobile" : "মোবাইল নাম্বার"}</th>
                      <th>{uiLang === "en" ? "Due (৳)" : "বাকি (৳)"}</th>
                      <th>{uiLang === "en" ? "Paid (৳)" : "পরিশোধ (৳)"}</th>
                      <th>{uiLang === "en" ? "Remaining (৳)" : "অবশিষ্ট (৳)"}</th>
                      <th className="text-right">{t.colAction}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredDueEntries.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="text-center py-8 text-slate-400 mobile-empty-cell">
                          {dueEntries.length === 0
                            ? (uiLang === "en" ? "No dues yet." : "এখনো কোনো বাকি নেই।")
                            : (uiLang === "en" ? "No matching entries found." : "কোনো এন্ট্রি খুঁজে পাওয়া যায়নি।")}
                        </td>
                      </tr>
                    ) : (
                      filteredDueEntries.map((d) => {
                        const rowCode = displayDueCode(d, dueCodeByEntryId);
                        const custGroup = dueCustomers.find((c) => c.code === rowCode);
                        return (
                        <tr key={d.id}>
                          <td className="font-mono font-bold text-amber-300" data-testid="due-row-code" data-label={uiLang === "en" ? "ID" : "আইডি নং"}>
                            {formatDigitString(rowCode, digitMode)}
                          </td>
                          <td className="text-slate-300" data-label={uiLang === "en" ? "Date" : "তারিখ"}>{formatDigitString(d.date, digitMode)}</td>
                          <td className="text-slate-300" data-label={t.colTime}>{formatDigitString(d.time, digitMode)}</td>
                          <td className="font-medium text-white" data-label={uiLang === "en" ? "Customer" : "ক্রেতা"}>
                            {custGroup ? (
                              <button type="button" onClick={() => openDueCustomerModal(custGroup)} className="due-customer-name-btn">
                                {d.name}
                              </button>
                            ) : (
                              d.name
                            )}
                          </td>
                          <td className="text-slate-300 font-mono" data-testid="due-row-phone" data-label={uiLang === "en" ? "Mobile" : "মোবাইল নাম্বার"}>
                            {d.phone ? formatDigitString(d.phone, digitMode) : "—"}
                          </td>
                          <td className="amount-sale" data-label={uiLang === "en" ? "Due (৳)" : "বাকি (৳)"}>{formatCurrency(d.amount, digitMode)}</td>
                          <td className="text-emerald-400" data-label={uiLang === "en" ? "Paid (৳)" : "পরিশোধ (৳)"}>{formatCurrency(paidTotal(d.payments), digitMode)}</td>
                          <td className="font-bold text-amber-400" data-label={uiLang === "en" ? "Remaining (৳)" : "অবশিষ্ট (৳)"}>
                            {remainingOf(d.amount, d.payments) > 0
                              ? formatCurrency(remainingOf(d.amount, d.payments), digitMode)
                              : `✔ ${uiLang === "en" ? "Cleared" : "পরিশোধ"}`}
                          </td>
                          <td className="text-right" data-label={t.colAction}>
                            <div className="mobile-cell-actions">
                              {remainingOf(d.amount, d.payments) > 0 && (
                                <button type="button" onClick={() => openDueSlip(d, { kind: "pay" })} className="btn-table-action">
                                  ✅ {uiLang === "en" ? "Received" : "বাকি পাইলাম"}
                                </button>
                              )}
                              {d.payments.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => openDueSlip(d, { kind: "receipt", idx: d.payments.length - 1 })}
                                  className="btn-table-action"
                                >
                                  🧾 {uiLang === "en" ? "Slip" : "রসিদ"}
                                </button>
                              )}
                              {userRole === "admin" && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDeletePinInput("");
                                    setDeletePinError("");
                                    setPendingDeleteAction({
                                      type: "due",
                                      recordId: d.id,
                                      summary:
                                        uiLang === "en"
                                          ? `Delete due: ${d.name} (${formatCurrency(d.amount, digitModeRef.current)}). The sale entry is not affected.`
                                          : `বাকি মুছুন: ${d.name} (${formatCurrency(d.amount, digitModeRef.current)})। বিক্রির এন্ট্রি অপরিবর্তিত থাকবে।`,
                                    });
                                  }}
                                  className="btn-table-danger"
                                  title={uiLang === "en" ? "Delete (Admin)" : "মুছুন (অ্যাডমিন)"}
                                >
                                  🗑️
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: STOCK & SUMMARY LEDGER */}
        {activeTab === "monthly" && (
          <div className="space-y-6 w-full">
            {userRole !== "admin" && (
              <div className="login-lock-banner" data-testid="monthly-readonly-banner" style={{ padding: "0.65rem 0.9rem" }}>
                <div className="login-lock-text">
                  <span>👁️</span>
                  <span>
                    {uiLang === "en"
                      ? "View-only mode — Stock & Summary Ledger is read-only for Manager (no clicks or edits allowed)."
                      : "ভিউ-অনলি মোড — স্টক ও সামারি হিসাব শুধু দেখা যাবে, কোনো পরিবর্তন বা ক্লিক শুধুমাত্র অ্যাডমিন করতে পারবেন।"}
                  </span>
                </div>
              </div>
            )}
            <div className={`monthly-kpi-grid ${dueOn ? "monthly-kpi-grid-6" : ""}`} data-testid="monthly-kpi-grid">
              {/* Box 1: মাস শুরুর স্টক (Admin sets & saves; Manager sees read-only MRP amount only) */}
              <div className="monthly-kpi-card monthly-kpi-card-indigo" data-testid="monthly-opening-stock-card">
                <div className="monthly-kpi-title">🏁 {t.openingStockTitle}</div>
                {featureFlags.opening_stock_itemized ? (
                  userRole === "admin" ? (
                    <div className="opening-stock-split">
                      <div className="opening-stock-split-row">
                        <span className="opening-stock-split-label">
                          {uiLang === "en" ? "MRP Value:" : "এমআরপি মূল্যে:"}
                        </span>
                        <span className="opening-stock-split-val-mrp" data-testid="opening-stock-mrp-value">
                          {formatCurrency(openingStock, digitMode)}
                        </span>
                      </div>
                      <div className="opening-stock-split-row">
                        <span className="opening-stock-split-label">
                          {uiLang === "en" ? "Cost Value:" : "ক্রয়মূল্যে:"}
                        </span>
                        <span className="opening-stock-split-val-cost" data-testid="opening-stock-cost-value">
                          {formatCurrency(openingStockCost, digitMode)}
                        </span>
                      </div>
                      <button
                        type="button"
                        data-testid="opening-stock-details-btn"
                        onClick={() => setShowOpeningStockModal(true)}
                        className="btn-opening-stock-details cursor-pointer"
                      >
                        <span>📋 {uiLang === "en" ? "Stock Details" : "স্টক বিবরণ"}</span>
                        {openingStockItems.length > 0 && (
                          <span className="opening-stock-count-pill">
                            {formatDigitString(openingStockItems.length, digitMode)}
                          </span>
                        )}
                      </button>
                    </div>
                  ) : (
                    <div className="monthly-kpi-val monthly-kpi-val-indigo" data-testid="monthly-opening-stock-value">
                      {formatCurrency(openingStock, digitMode)}
                    </div>
                  )
                ) : userRole === "admin" && !hasOpeningStockLocked && openingStock <= 0 ? (
                  <form onSubmit={handleSaveOpeningStock} className="opening-stock-inline-form">
                    <div className="opening-stock-inline-wrap">
                      <span className="opening-stock-currency">৳</span>
                      <input
                        ref={openingStockInputRef}
                        type="number"
                        step="any"
                        min="0.01"
                        placeholder="0"
                        className="opening-stock-input"
                        aria-label={t.openingStockTitle}
                      />
                    </div>
                    <button type="submit" className="btn-opening-inline-save cursor-pointer">
                      {uiLang === "en" ? "Save" : "সেভ"}
                    </button>
                  </form>
                ) : (
                  <div className="flex items-center justify-between gap-2 flex-nowrap" data-testid="opening-stock-row" style={{ flexWrap: "nowrap" }}>
                    <div className="monthly-kpi-val monthly-kpi-val-indigo" data-testid="monthly-opening-stock-value" style={{ whiteSpace: "nowrap", minWidth: 0 }}>
                      {formatCurrency(openingStock, digitMode)}
                    </div>
                    {(hasOpeningStockLocked || openingStock > 0) && (
                      <span
                        data-testid="opening-stock-locked-badge"
                        className="permanent-lock-badge"
                        title={
                          uiLang === "en"
                            ? "Permanently locked (only cleared on full reset)"
                            : "স্থায়ীভাবে লক করা (শুধু সম্পূর্ণ রিসেটে মুছবে)"
                        }
                      >
                        🔒
                      </span>
                    )}
                  </div>
                )}
              </div>

              {[
                {
                  cardCls: "monthly-kpi-card-blue",
                  title: `📦 ${t.monthlyPurchaseTitle}`,
                  colorCls: "text-blue-400",
                  legacyRef: monthlyTotalPurchaseRef,
                  mrpTestId: "monthly-purchase-mrp-value",
                  costTestId: "monthly-purchase-cost-value",
                  mrpVal: monthlyKpiSplit.purchaseMrp,
                  costVal: monthlyKpiSplit.purchaseCost,
                },
                {
                  cardCls: "monthly-kpi-card-purple",
                  title: `📈 ${t.monthlyTotalStockTitle}`,
                  colorCls: "text-purple-400",
                  legacyRef: monthlyTotalStockRef,
                  mrpTestId: "monthly-total-stock-mrp-value",
                  costTestId: "monthly-total-stock-cost-value",
                  mrpVal: monthlyKpiSplit.totalStockMrp,
                  costVal: monthlyKpiSplit.totalStockCost,
                },
                {
                  cardCls: "monthly-kpi-card-emerald",
                  title: `💰 ${t.monthlySaleTitle}`,
                  colorCls: "text-emerald-400",
                  legacyRef: monthlyTotalSaleRef,
                  mrpTestId: "monthly-sale-mrp-value",
                  costTestId: "monthly-sale-cost-value",
                  mrpVal: monthlyKpiSplit.saleMrp,
                  costVal: monthlyKpiSplit.saleCost,
                },
                {
                  cardCls: "monthly-kpi-card-amber",
                  title: `📊 ${t.monthlyStockTitle}`,
                  colorCls: "text-amber-400",
                  legacyRef: monthlyRemainingStockRef,
                  mrpTestId: "monthly-remaining-mrp-value",
                  costTestId: "monthly-remaining-cost-value",
                  mrpVal: monthlyKpiSplit.remainingMrp,
                  costVal: monthlyKpiSplit.remainingCost,
                },
              ].map((kpi) => (
                <div key={kpi.mrpTestId} className={`monthly-kpi-card ${kpi.cardCls}`}>
                  <div className="monthly-kpi-title">{kpi.title}</div>
                  {featureFlags.opening_stock_itemized ? (
                    userRole === "admin" ? (
                      <div className="opening-stock-split">
                        <div className="opening-stock-split-row">
                          <span className="opening-stock-split-label">
                            {uiLang === "en" ? "MRP Value:" : "এমআরপি মূল্যে:"}
                          </span>
                          <span className="opening-stock-split-val-mrp" data-testid={kpi.mrpTestId}>
                            {formatCurrency(kpi.mrpVal, digitMode)}
                          </span>
                        </div>
                        <div className="opening-stock-split-row">
                          <span className="opening-stock-split-label">
                            {uiLang === "en" ? "Cost Value:" : "ক্রয়মূল্যে:"}
                          </span>
                          <span className="opening-stock-split-val-cost" data-testid={kpi.costTestId}>
                            {formatCurrency(kpi.costVal, digitMode)}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className={`monthly-kpi-val ${kpi.colorCls}`} data-testid={kpi.mrpTestId}>
                        {formatCurrency(kpi.mrpVal, digitMode)}
                      </div>
                    )
                  ) : (
                    <div ref={kpi.legacyRef} className={`monthly-kpi-val ${kpi.colorCls}`}>
                      {formatCurrency(0, digitMode)}
                    </div>
                  )}
                </div>
              ))}
              {dueOn && (
                <div className="monthly-kpi-card monthly-kpi-card-amber" data-testid="monthly-due-ledger-card">
                  <div className="monthly-kpi-title">📒 {uiLang === "en" ? "Due Ledger" : "বাকি খাতা"}</div>
                  <div className="monthly-kpi-val text-amber-400" data-testid="monthly-due-ledger-value">
                    {formatCurrency(totalPermanentDue, digitMode)}
                  </div>
                </div>
              )}
            </div>

            <div className="table-card">
              <div className="table-header">
                <div>
                  <h2 className="table-title">{t.ledgerTitle}</h2>
                  <p className="table-subtitle">{t.ledgerSubtitle}</p>
                </div>
                {userRole === "admin" && (
                  <button
                    type="button"
                    onClick={() => refreshAllData()}
                    className="btn-secondary text-xs cursor-pointer"
                  >
                    🔄 {uiLang === "en" ? "Refresh" : "রিফ্রেশ হিসাব"}
                  </button>
                )}
              </div>

              {/* Toolbar: Filter Pills, Date Picker, Live Search, Excel/CSV Export & A4 Print (Admin only) */}
              {userRole === "admin" && (
              <div className="ledger-toolbar">
                <div className="ledger-filter-group">
                  <span className="text-xs text-slate-400 font-bold mr-1">{uiLang === "en" ? "Filter:" : "ফিল্টার:"}</span>
                  <button
                    type="button"
                    onClick={() => setDateFilterPreset("all")}
                    className={`filter-pill ${dateFilterPreset === "all" ? "filter-pill-active" : ""}`}
                  >
                    {t.filterAll}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDateFilterPreset("today")}
                    className={`filter-pill ${dateFilterPreset === "today" ? "filter-pill-active" : ""}`}
                  >
                    {t.filterToday}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDateFilterPreset("7days")}
                    className={`filter-pill ${dateFilterPreset === "7days" ? "filter-pill-active" : ""}`}
                  >
                    {t.filter7Days}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDateFilterPreset("month")}
                    className={`filter-pill ${dateFilterPreset === "month" ? "filter-pill-active" : ""}`}
                  >
                    {t.filterMonth}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDateFilterPreset("custom")}
                    className={`filter-pill ${dateFilterPreset === "custom" ? "filter-pill-active" : ""}`}
                  >
                    {t.filterCustom}
                  </button>

                  {dateFilterPreset === "custom" && (
                    <div className="ledger-custom-date">
                      <span>{uiLang === "en" ? "From:" : "হতে:"}</span>
                      <input
                        type="date"
                        value={customFromDate}
                        onChange={(e) => setCustomFromDate(e.target.value)}
                        className="ledger-date-input"
                      />
                      <span>{uiLang === "en" ? "To:" : "পর্যন্ত:"}</span>
                      <input
                        type="date"
                        value={customToDate}
                        onChange={(e) => setCustomToDate(e.target.value)}
                        className="ledger-date-input"
                      />
                    </div>
                  )}

                  <input
                    type="text"
                    value={ledgerSearch}
                    onChange={(e) => setLedgerSearch(e.target.value)}
                    placeholder={t.searchPlaceholder}
                    className="ledger-date-input ml-1"
                    style={{ minWidth: "210px" }}
                  />
                </div>

                <div className="ledger-actions-group">
                  <button
                    type="button"
                    onClick={handleExportCSV}
                    className="btn-export-excel"
                    title={uiLang === "en" ? "Download as Excel / CSV" : "মাইক্রোসফট এক্সেলে খতিয়ান ডাউনলোড করুন (বাংলা ফন্ট সাপোর্ট সহ)"}
                  >
                    📥 {t.exportExcel}
                  </button>
                  <button
                    type="button"
                    onClick={handlePrintReport}
                    className="btn-export-print"
                    title={uiLang === "en" ? "Print or Save as A4 PDF" : "পুরো খতিয়ান বিবরণী A4 পেপারে প্রিন্ট বা PDF সেভ করুন"}
                  >
                    🖨️ {t.exportPrint}
                  </button>
                </div>
              </div>
              )}

              <div className="table-wrapper">
                {userRole === "admin" && (featureFlags.counter_cost_price || featureFlags.purchase_itemized) && (
                  <div className="monthly-admin-profit-bar" data-testid="monthly-admin-profit-box">
                    <span>📈 {uiLang === "en" ? "Total Profit (Admin Only)" : "মোট লাভ (শুধুমাত্র অ্যাডমিন)"}:</span>
                    <b>{formatCurrency(monthlyAdminProfit.total, digitMode)}</b>
                  </div>
                )}
                <table className="data-table mobile-card-table" data-testid="monthly-ledger-table">
                  <thead>
                    <tr>
                      <th>{t.colDate}</th>
                      <th>{t.colOpeningStock}</th>
                      <th>{t.colTotalPurchase}</th>
                      <th>{t.colTotalStock}</th>
                      <th>{t.colTotalSale}</th>
                      <th>{t.colRemainingStock}</th>
                      <th>{t.colTotalCust}</th>
                      <th>{t.colExpense}</th>
                      {monthlyAdminProfit.showCol && <th>{uiLang === "en" ? "Profit (৳)" : "লাভ (টাকা ৳)"}</th>}
                    </tr>
                  </thead>
                  <tbody ref={monthlyTableBodyRef}>
                    {/* Daily Combined Rows */}
                  </tbody>
                  <tfoot>
                    <tr className="ledger-footer-total">
                      <td className="text-white font-bold mobile-card-foot-title">{t.grandTotalLabel}</td>
                      <td ref={monthlyGrandTotalOpeningRef} data-label={t.colOpeningStock} className="font-bold text-slate-300">{formatCurrency(0, digitMode)}</td>
                      <td ref={monthlyGrandTotalPurchaseRef} data-label={t.colTotalPurchase} className="font-bold text-blue-400">{formatCurrency(0, digitMode)}</td>
                      <td ref={monthlyGrandTotalStockAllRef} data-label={t.colTotalStock} className="font-bold text-purple-400">{formatCurrency(0, digitMode)}</td>
                      <td ref={monthlyGrandTotalSaleRef} data-label={t.colTotalSale} className="font-bold text-emerald-400">{formatCurrency(0, digitMode)}</td>
                      <td ref={monthlyGrandTotalStockRef} data-label={t.colRemainingStock} className="font-bold text-amber-400">{formatCurrency(0, digitMode)}</td>
                      <td ref={monthlyGrandTotalCustRef} data-label={t.colTotalCust} className="font-bold text-slate-300">{formatCustomerCount(0, digitMode, uiLang)}</td>
                      <td ref={monthlyGrandTotalExpenseRef} data-label={t.colExpense} className="font-bold text-orange-400">{formatCurrency(0, digitMode)}</td>
                      {monthlyAdminProfit.showCol && (
                        <td ref={monthlyGrandTotalProfitRef} data-label={uiLang === "en" ? "Profit (৳)" : "লাভ (টাকা ৳)"} className="font-bold text-emerald-400">{formatCurrency(monthlyAdminProfit.total, digitMode)}</td>
                      )}
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: OWNER DAILY PURCHASE DESK */}
        {activeTab === "purchase" && (
          <div className="space-y-6 w-full">
            <div className="table-card p-6 border-2 border-blue-500/40">
              <h2 className="table-title mb-3">📦 {t.purchaseCardTitle}</h2>

              {isEntryLocked && (
                <div className="login-lock-banner" style={{ padding: "0.6rem 0.9rem", marginBottom: "0.9rem" }}>
                  <div className="login-lock-text">
                    <span>🔒</span>
                    <span>
                      {uiLang === "en"
                        ? "Purchase entry locked — login via 'Manager' or 'Admin' tab above."
                        : "পণ্য ক্রয়ের ঘর লক করা — এন্ট্রি করতে ওপরে '👤 ম্যানেজার' বা '👑 অ্যাডমিন' ট্যাবে লগইন করুন।"}
                    </span>
                  </div>
                </div>
              )}

              <form onSubmit={handlePurchaseSubmit} className="space-y-4">
                {featureFlags.purchase_itemized ? (
                  <>
                    <div className="purchase-itemized-grid">
                      <div className="form-group">
                        <label>{uiLang === "en" ? "Product Name" : "পণ্যের নাম"}</label>
                        <input
                          ref={purchaseProductNameInputRef}
                          data-testid="purchase-product-name-input"
                          type="text"
                          maxLength={80}
                          list="dsp-product-catalog-list"
                          disabled={isEntryLocked}
                          readOnly={isEntryLocked}
                          placeholder={uiLang === "en" ? "e.g. Bombay Chips" : "যেমন: বোম্বে চিপস"}
                          className="form-input"
                          autoComplete="off"
                        />
                      </div>
                      <div className="form-group">
                        <label>{uiLang === "en" ? "Quantity (Pieces)" : "পরিমাণ (কত পিস)"}</label>
                        <input
                          ref={purchaseQtyInputRef}
                          data-testid="purchase-qty-input"
                          type="number"
                          step="any"
                          min="0"
                          disabled={isEntryLocked}
                          readOnly={isEntryLocked}
                          onChange={recalcPurchaseDerivedFields}
                          placeholder={uiLang === "en" ? "e.g. 48" : "যেমন: ৪৮"}
                          className="form-input"
                          autoComplete="off"
                        />
                      </div>
                    </div>

                    <div className="purchase-itemized-grid">
                      <div className="form-group">
                        <label>{t.purchaseAmountLabel}</label>
                        <input
                          ref={purchaseAmountInputRef}
                          type="number"
                          step="any"
                          min="0.01"
                          disabled={isEntryLocked}
                          readOnly={isEntryLocked}
                          onChange={recalcPurchaseDerivedFields}
                          placeholder={isEntryLocked ? (uiLang === "en" ? "🔒 Login required to enter amount" : "🔒 ডিজিট বসাতে আগে লগইন করুন") : t.purchaseAmountPlaceholder}
                          className="form-input text-lg font-bold text-blue-400"
                          required
                        />
                      </div>
                      <div className="form-group">
                        <label>{uiLang === "en" ? "Unit Cost Price (৳) — Auto" : "প্রতি পিসের ক্রয়মূল্য (৳) — অটো হিসাব"}</label>
                        <input
                          ref={purchaseUnitCostInputRef}
                          data-testid="purchase-unit-cost-input"
                          type="text"
                          readOnly
                          tabIndex={-1}
                          placeholder={uiLang === "en" ? "Auto-calculated" : "মোট টাকা ÷ পিস (অটো বসবে)"}
                          className="form-input form-input-readonly-auto text-amber-300 font-bold"
                          autoComplete="off"
                        />
                      </div>
                    </div>

                    <div className="purchase-itemized-grid">
                      <div className="form-group">
                        <label>{uiLang === "en" ? "Unit Selling Price (৳)" : "প্রতি পিসের বিক্রয়মূল্য (৳)"}</label>
                        <input
                          ref={purchaseUnitSaleInputRef}
                          data-testid="purchase-unit-sale-input"
                          type="number"
                          step="any"
                          min="0"
                          disabled={isEntryLocked}
                          readOnly={isEntryLocked}
                          onChange={recalcPurchaseDerivedFields}
                          placeholder={uiLang === "en" ? "e.g. 15" : "যেমন: ১৫"}
                          className="form-input text-emerald-300 font-bold"
                          autoComplete="off"
                        />
                      </div>
                      <div className="form-group">
                        <label>{uiLang === "en" ? "Total Selling Price (৳) — Auto" : "মোট বিক্রয়মূল্য (৳) — অটো হিসাব"}</label>
                        <input
                          ref={purchaseTotalSaleInputRef}
                          data-testid="purchase-total-sale-input"
                          type="text"
                          readOnly
                          tabIndex={-1}
                          placeholder={uiLang === "en" ? "Auto-calculated" : "পিস × বিক্রয়দর (অটো বসবে)"}
                          className="form-input form-input-readonly-auto text-emerald-400 font-bold"
                          autoComplete="off"
                        />
                      </div>
                    </div>

                    <div className="form-group">
                      <label>{uiLang === "en" ? "Company / Supplier Name (Optional)" : "কোম্পানি বা সাপ্লায়ারের নাম (ঐচ্ছিক)"}</label>
                      <input
                        ref={purchaseNotesInputRef}
                        disabled={isEntryLocked}
                        readOnly={isEntryLocked}
                        placeholder={isEntryLocked ? (uiLang === "en" ? "🔒 Login required" : "🔒 আগে লগইন করুন") : (uiLang === "en" ? "e.g. Bombay Sweets Co." : "যেমন: বোম্বে সুইটস কোম্পানি")}
                        className="form-input"
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <div className="form-group">
                      <label>{t.purchaseAmountLabel}</label>
                      <input
                        ref={purchaseAmountInputRef}
                        type="number"
                        step="any"
                        min="0.01"
                        disabled={isEntryLocked}
                        readOnly={isEntryLocked}
                        placeholder={isEntryLocked ? (uiLang === "en" ? "🔒 Login required to enter amount" : "🔒 ডিজিট বসাতে আগে লগইন করুন") : t.purchaseAmountPlaceholder}
                        className="form-input text-lg font-bold text-blue-400"
                        required
                      />
                    </div>

                    <div className="form-group">
                      <label>{t.purchaseNotesLabel}</label>
                      <input
                        ref={purchaseNotesInputRef}
                        disabled={isEntryLocked}
                        readOnly={isEntryLocked}
                        placeholder={isEntryLocked ? (uiLang === "en" ? "🔒 Login required" : "🔒 আগে লগইন করুন") : t.purchaseNotesPlaceholder}
                        className="form-input"
                      />
                    </div>
                  </>
                )}

                <button
                  type="submit"
                  disabled={isEntryLocked}
                  className="btn-primary w-full justify-center py-3 text-base cursor-pointer"
                >
                  {isEntryLocked ? "🔒 " : ""}{t.purchaseAddBtn}
                </button>
              </form>
            </div>

            <div className="table-card">
              <div className="table-header">
                <h3 className="table-title">{t.purchaseTableTitle}</h3>
              </div>
              <div className="table-wrapper">
                <table className="data-table mobile-card-table" data-testid="purchases-table" onClick={handlePurchaseTableClick}>
                  <thead>
                    {featureFlags.purchase_itemized ? (
                      <tr>
                        <th>{uiLang === "en" ? "Date & Time" : "তারিখ ও সময়"}</th>
                        <th>{uiLang === "en" ? "Product" : "পণ্যের নাম"}</th>
                        <th>{uiLang === "en" ? "Qty (pcs)" : "পরিমাণ (পিস)"}</th>
                        <th>{uiLang === "en" ? "Unit Cost (৳)" : "প্রতি পিস ক্রয় (৳)"}</th>
                        <th>{uiLang === "en" ? "Total Cost (৳)" : "মোট ক্রয় (৳)"}</th>
                        <th>{uiLang === "en" ? "Unit Sale (৳)" : "প্রতি পিস বিক্রয় (৳)"}</th>
                        <th>{uiLang === "en" ? "Total Sale (৳)" : "মোট বিক্রয় (৳)"}</th>
                        <th>{uiLang === "en" ? "Company" : "কোম্পানির নাম"}</th>
                        <th className="text-right">{t.colAction}</th>
                      </tr>
                    ) : (
                      <tr>
                        <th>{t.colSerial}</th>
                        <th>{uiLang === "en" ? "Date & Time" : "তারিখ ও সময়"}</th>
                        <th>{t.colDesc}</th>
                        <th>{uiLang === "en" ? "Amount (৳)" : "টাকার পরিমাণ (৳)"}</th>
                        <th className="text-right">{t.colAction}</th>
                      </tr>
                    )}
                  </thead>
                  <tbody ref={purchasesTableBodyRef}>
                    {/* Rendered purchases */}
                  </tbody>
                  <tfoot>
                    {featureFlags.purchase_itemized ? (
                      <tr className="ledger-footer-total">
                        <td colSpan={2} className="text-white font-bold mobile-hide-empty">{t.grandTotalLabel}</td>
                        <td ref={purchaseGrandQtyRef} data-label={uiLang === "en" ? "Total Qty" : "সর্বমোট পিস"} className="font-bold text-slate-200">—</td>
                        <td className="mobile-hide-empty">—</td>
                        <td ref={purchaseGrandCostRef} data-label={uiLang === "en" ? "Total Cost (৳)" : "সর্বমোট ক্রয় (৳)"} className="font-bold text-blue-400">{formatCurrency(0, digitMode)}</td>
                        <td className="mobile-hide-empty">—</td>
                        <td ref={purchaseGrandSaleRef} data-label={uiLang === "en" ? "Total Sale (৳)" : "সর্বমোট বিক্রয় (৳)"} className="font-bold text-emerald-400">—</td>
                        <td colSpan={2} className="mobile-hide-empty"></td>
                      </tr>
                    ) : (
                      <tr className="ledger-footer-total">
                        <td colSpan={3} className="text-white font-bold mobile-hide-empty">{t.grandTotalLabel}</td>
                        <td ref={purchaseGrandCostRef} data-label={uiLang === "en" ? "Total Purchase (৳)" : "সর্বমোট ক্রয় (৳)"} className="font-bold text-blue-400">{formatCurrency(0, digitMode)}</td>
                        <td className="mobile-hide-empty" />
                      </tr>
                    )}
                  </tfoot>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* DAILY EXPENSE (দৈনিক খরচ) — only for shops with the add-on */}
        {activeTab === "expense" && featureFlags.addon_expense && (
          <div className="space-y-6 w-full">
            {syncBanner}
            {/* দৈনিক খরচ: today's expenses (cash samari / opening cash live on their own page: ক্যাশ সামারী) */}
            <div className="table-card p-6 border-2 border-orange-500/40">
              <h2 className="table-title mb-1">💸 {uiLang === "en" ? "Daily Expense" : "দৈনিক খরচ"}</h2>
              <div className="mb-4" data-testid="expense-today-total">
                <span className="text-slate-400 text-sm">{uiLang === "en" ? "Today's total expense" : "আজকের মোট খরচ"}: </span>
                <span className="text-2xl font-bold text-orange-400">{formatCurrency(todayExpenseTotal, digitMode)}</span>
              </div>

              {isEntryLocked && (
                <div className="login-lock-banner" style={{ padding: "0.6rem 0.9rem", marginBottom: "0.9rem" }}>
                  <div className="login-lock-text">
                    <span>🔒</span>
                    <span>
                      {uiLang === "en"
                        ? "Expense entry locked — login via 'Manager' or 'Admin' tab above."
                        : "খরচের ঘর লক করা — এন্ট্রি করতে ওপরে '👤 ম্যানেজার' বা '👑 অ্যাডমিন' ট্যাবে লগইন করুন।"}
                    </span>
                  </div>
                </div>
              )}

              <form onSubmit={handleExpenseSubmit} data-testid="expense-form" className="space-y-4">
                <div className="form-group">
                  <label>{uiLang === "en" ? "Expense description" : "খরচের বিবরণ"}</label>
                  <input
                    ref={expenseDescInputRef}
                    maxLength={120}
                    disabled={isEntryLocked}
                    readOnly={isEntryLocked}
                    placeholder={isEntryLocked ? (uiLang === "en" ? "🔒 Login required" : "🔒 আগে লগইন করুন") : (uiLang === "en" ? "e.g. Shop rent, tea & snacks" : "যেমন: দোকান ভাড়া, চা-নাস্তা")}
                    className="form-input"
                    required
                  />
                </div>
                <div className="form-group">
                  <label>{uiLang === "en" ? "Amount (৳)" : "টাকার পরিমাণ (৳)"}</label>
                  <input
                    ref={expenseAmountInputRef}
                    type="number"
                    step="any"
                    min="0.01"
                    disabled={isEntryLocked}
                    readOnly={isEntryLocked}
                    placeholder={isEntryLocked ? (uiLang === "en" ? "🔒 Login required" : "🔒 আগে লগইন করুন") : (uiLang === "en" ? "Amount" : "টাকা")}
                    className="form-input text-lg font-bold text-orange-400"
                    required
                  />
                </div>
                <button type="submit" disabled={isEntryLocked} className="btn-primary w-full justify-center py-3 text-base cursor-pointer">
                  {isEntryLocked ? "🔒 " : ""}{uiLang === "en" ? "+ Add expense" : "+ খরচ যুক্ত করুন"}
                </button>
              </form>
            </div>

            <div className="table-card">
              <div className="table-header">
                <h3 className="table-title">{uiLang === "en" ? "Today's expenses" : "আজকের খরচের তালিকা"}</h3>
              </div>
              <div className="table-wrapper">
                <table className="data-table mobile-card-table" data-testid="expense-table">
                  <thead>
                    <tr>
                      <th>{uiLang === "en" ? "Description" : "খরচের বিবরণ"}</th>
                      <th>{uiLang === "en" ? "Amount (৳)" : "টাকা (৳)"}</th>
                      {/* the delete column exists only for the admin (managers cannot delete) */}
                      {userRole === "admin" && <th className="text-right">{t.colAction}</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {todayExpenses.length === 0 ? (
                      <tr>
                        <td colSpan={userRole === "admin" ? 3 : 2} className="text-center py-8 text-slate-400 mobile-empty-cell">
                          {uiLang === "en" ? "No expenses today." : "আজ এখনো কোনো খরচ নেই।"}
                        </td>
                      </tr>
                    ) : (
                      todayExpenses.map((x) => (
                        <tr key={x.id}>
                          <td className="font-medium text-white" data-label={uiLang === "en" ? "Description" : "খরচের বিবরণ"}>{x.description}</td>
                          <td className="font-bold text-orange-400" data-label={uiLang === "en" ? "Amount (৳)" : "টাকা (৳)"}>{formatCurrency(x.amount, digitMode)}</td>
                          {userRole === "admin" && (
                          <td className="text-right" data-label={t.colAction}>
                            <div className="mobile-cell-actions">
                              <button
                                type="button"
                                onClick={() => {
                                  setDeletePinInput("");
                                  setDeletePinError("");
                                  setPendingDeleteAction({
                                    type: "expense",
                                    recordId: x.id,
                                    summary:
                                      uiLang === "en"
                                        ? `Delete expense: ${x.description} (${formatCurrency(x.amount, digitModeRef.current)}).`
                                        : `খরচ মুছুন: ${x.description} (${formatCurrency(x.amount, digitModeRef.current)})।`,
                                  });
                                }}
                                className="btn-table-danger"
                                title={uiLang === "en" ? "Delete (Admin)" : "মুছুন (অ্যাডমিন)"}
                              >
                                🗑️
                              </button>
                            </div>
                          </td>
                          )}
                        </tr>
                      ))
                    )}
                  </tbody>
                  <tfoot>
                    <tr className="ledger-footer-total">
                      <td className="text-white font-bold mobile-hide-empty">{uiLang === "en" ? "Today's Total Expense:" : "আজকের মোট খরচ:"}</td>
                      <td data-label={uiLang === "en" ? "Today's Total Expense" : "আজকের মোট খরচ"} className="font-bold text-orange-400">{formatCurrency(todayExpenseTotal, digitMode)}</td>
                      {userRole === "admin" && <td className="mobile-hide-empty" />}
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ক্যাশ সামারী (own page): cash taken out + শুরুর ক্যাশ with পাওনা — permanent, never reset */}
        {activeTab === "cash" && featureFlags.addon_expense && (
          <div className="space-y-6 w-full">
            {syncBanner}
            {/* ক্যাশ সামারী — cash that left the drawer (NOT an expense) and what came back */}
            <div className="table-card p-6 border-2 border-teal-500/40">
              <h2 className="table-title mb-3">👛 {uiLang === "en" ? "Cash Summary" : "ক্যাশ সামারী"}</h2>
              {isEntryLocked && (
                <div className="login-lock-banner" style={{ padding: "0.6rem 0.9rem", marginBottom: "0.9rem" }}>
                  <div className="login-lock-text">
                    <span>🔒</span>
                    <span>
                      {uiLang === "en"
                        ? "Cash entry locked — login via 'Manager' or 'Admin' tab above."
                        : "ক্যাশ এন্ট্রি লক করা — এন্ট্রি করতে ওপরে '👤 ম্যানেজার' বা '👑 অ্যাডমিন' ট্যাবে লগইন করুন।"}
                    </span>
                  </div>
                </div>
              )}
              {/* Row 1: Today's Sales | Today's Purchases | Today's Total Expense | Today's Due Sales (when Due Ledger ON) */}
              <div className={`kpi-grid ${dueOn ? "" : "kpi-grid-3"} cash-overview-grid mb-4`} data-testid="cash-daily-overview-boxes">
                <div className="kpi-card kpi-card-emerald" data-testid="kpi-today-sales">
                  <div className="kpi-label">{t.kpiSales}</div>
                  <div className="kpi-value kpi-value-emerald">{formatCurrency(todaySalesKpi, digitMode)}</div>
                </div>
                <div className="kpi-card kpi-card-blue" data-testid="kpi-today-purchase">
                  <div className="kpi-label">{t.kpiPurchase}</div>
                  <div className="kpi-value kpi-value-blue">{formatCurrency(todayPurchaseKpi, digitMode)}</div>
                </div>
                <div className="kpi-card kpi-card-orange" data-testid="kpi-today-expense">
                  <div className="kpi-label">{uiLang === "en" ? "Today's Expense" : "আজকের খরচ"}</div>
                  <div className="kpi-value kpi-value-orange">{formatCurrency(todayExpenseTotal, digitMode)}</div>
                </div>
                {dueOn && (
                  <div className="kpi-card kpi-card-amber" data-testid="kpi-today-due-sales">
                    <div className="kpi-label">
                      <span className="desktop-only">{uiLang === "en" ? "Today's Due Sales" : "আজকের বাকি বিক্রি"}</span>
                      <span className="mobile-only">{uiLang === "en" ? "Due Sales" : "আজকের বাকি"}</span>
                    </div>
                    <div className="kpi-value kpi-value-amber" data-testid="today-due-sales-value">
                      {formatCurrency(todaySummary.creditSales, digitMode)}
                    </div>
                  </div>
                )}
              </div>

              {/* Row 2: 4 Equal Cards — Today's Cash | Today's Hand Cash | Closing/Opening Cash | Closing/Opening Hand Cash */}
              <div className="kpi-grid cash-today-grid mb-4" data-testid="today-cash-boxes">
                <div className="kpi-card kpi-card-teal cash-today-card-accent" data-testid="today-cash-box">
                  <div className="kpi-label">{uiLang === "en" ? "Today's Cash" : "আজকের ক্যাশ"}</div>
                  <div className="kpi-value kpi-value-teal" data-testid="today-cash-value">
                    {formatCurrency(todayNet, digitMode)}
                  </div>
                </div>
                <div className="kpi-card kpi-card-amber cash-today-card-accent" data-testid="today-hand-cash-box">
                  <div className="kpi-label">{uiLang === "en" ? "Today's Hand Cash" : "আজকের হ্যান্ড ক্যাশ"}</div>
                  <div className="kpi-value kpi-value-amber" data-testid="today-hand-cash-value">
                    {formatCurrency(todayHandCash, digitMode)}
                  </div>
                </div>
                <div className="kpi-card kpi-card-purple cash-closing-card-accent" data-testid="closing-opening-cash-box">
                  <div className="kpi-label">{uiLang === "en" ? "Prev. Day Cash" : "গতদিনের ক্যাশ"}</div>
                  <div className="kpi-value kpi-value-teal" data-testid="closing-cash-value">
                    {formatCurrency(prevDaySummary.cash, digitMode)}
                  </div>
                </div>
                <div className="kpi-card kpi-card-purple cash-closing-card-accent" data-testid="closing-opening-hand-cash-box">
                  <div className="kpi-label">{uiLang === "en" ? "Prev. Hand Cash" : "গতদিনের হ্যান্ড ক্যাশ"}</div>
                  <div className="kpi-value kpi-value-amber" data-testid="closing-hand-cash-value">
                    {formatCurrency(prevDaySummary.handCash, digitMode)}
                  </div>
                </div>
              </div>
              {/* Row 3: 2 Equal Cards — Opening Cash (Permanent) | Receivable Cash (Permanent) */}
              <div className="kpi-grid cash-opening-grid mb-4" data-testid="opening-receivable-boxes">
                <div className="kpi-card kpi-card-amber" data-testid="opening-cash-input">
                  <div className="kpi-label">
                    🏦{" "}
                    <span className="desktop-only">{uiLang === "en" ? "Opening Cash" : "ওপেনিং নগদ ক্যাশ"}</span>
                    <span className="mobile-only">{uiLang === "en" ? "Opening Cash" : "শুরুর ক্যাশ"}</span>
                  </div>
                  {!openingId && (userRole === "admin" || isDemoMode) ? (
                    <form onSubmit={handleOpeningSubmit} data-testid="opening-form" className="cash-opening-form">
                      <input
                        ref={openingInputRef}
                        type="number"
                        step="any"
                        min="0.01"
                        placeholder={uiLang === "en" ? "Enter amount" : "টাকা লিখুন"}
                        className="form-input cash-opening-input"
                        autoComplete="off"
                      />
                      <button type="submit" className="btn-table-action cursor-pointer cash-opening-save-btn">
                        {uiLang === "en" ? "Save" : "সেট করুন"}
                      </button>
                    </form>
                  ) : (
                    <div className="flex items-center justify-between gap-2 flex-nowrap" data-testid="opening-cash-row" style={{ flexWrap: "nowrap" }}>
                      <div className="kpi-value kpi-value-amber" data-testid="opening-cash-view" style={{ whiteSpace: "nowrap", minWidth: 0 }}>
                        {formatCurrency(effectiveOpeningCash, digitMode)}
                      </div>
                      {openingId && (
                        <span
                          data-testid="opening-cash-locked-badge"
                          className="permanent-lock-badge"
                          title={
                            uiLang === "en"
                              ? "Permanently locked (only cleared on full reset)"
                              : "স্থায়ীভাবে লক করা (শুধু সম্পূর্ণ রিসেটে মুছবে)"
                          }
                        >
                          🔒
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <div className="kpi-card kpi-card-rose" data-testid="receivable-cash-box">
                  <div className="kpi-label">
                    💰{" "}
                    <span className="desktop-only">{uiLang === "en" ? "Receivable Cash" : "পাওনা ক্যাশ"}</span>
                    <span className="mobile-only">{uiLang === "en" ? "Receivable" : "শুরুর পাওনা"}</span>
                  </div>
                  <div className="kpi-value kpi-value-rose" data-testid="receivable-cash-value">
                    {formatCurrency(receivableRemaining, digitMode)}
                  </div>
                </div>
              </div>

              <div className="cash-summary-meta-strip" data-testid="cash-move-totals">
                <span className="cash-summary-meta-item"><span className="text-slate-400 text-sm">{uiLang === "en" ? "Out today" : "আজ বের হয়েছে"}: </span><b className="text-teal-300">{formatCurrency(outToday, digitMode)}</b></span>
                <span className="cash-summary-meta-item"><span className="text-slate-400 text-sm">{uiLang === "en" ? "Received back today" : "আজ ফেরত এসেছে"}: </span><b className="text-teal-300">{formatCurrency(returnedToday, digitMode)}</b></span>
                <span className="cash-summary-meta-item">
                  <span className="text-slate-400 text-sm">
                    <span className="desktop-only">{uiLang === "en" ? "Still to receive (all days)" : "এখনো পাওনা (সব দিনের)"}</span>
                    <span className="mobile-only">{uiLang === "en" ? "Still outside" : "বাইরে পাওনা"}</span>:{" "}
                  </span>
                  <b className="text-amber-300">{formatCurrency(stillOutside, digitMode)}</b>
                </span>
                {dueOn && (
                  <span className="cash-summary-meta-item" data-testid="today-due-collected-item">
                    <span className="text-slate-400 text-sm">{uiLang === "en" ? "Due collected today" : "বাকি উত্তোলন"}: </span>
                    <b className="text-emerald-300" data-testid="today-due-collected-value">{formatCurrency(todaySummary.collected, digitMode)}</b>
                  </span>
                )}
                <span className="cash-summary-meta-item" data-testid="today-receivable-collected-item">
                  <span className="text-slate-400 text-sm">
                    <span className="desktop-only">{uiLang === "en" ? "Receivable collected" : "পাওনা ক্যাশ উত্তোলন"}</span>
                    <span className="mobile-only">{uiLang === "en" ? "Recv. collected" : "পাওনা উত্তোলন"}</span>:{" "}
                  </span>
                  <b className="text-emerald-300" data-testid="today-receivable-collected-value">{formatCurrency(todayReceivableCollected, digitMode)}</b>
                </span>
              </div>
              <form onSubmit={handleCashMoveSubmit} data-testid="cash-move-form" className="space-y-4">
                <div className="cash-type-selector" data-testid="cash-type-selector" role="radiogroup" aria-label={uiLang === "en" ? "Entry type" : "এন্ট্রির ধরন"}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={cashEntryType === "out"}
                    data-testid="cash-type-out"
                    disabled={isEntryLocked}
                    onClick={() => {
                      setCashEntryType("out");
                      setSelectedCashPersonCode("");
                      setShowCashSuggestions(false);
                    }}
                    className={`cash-type-option ${cashEntryType === "out" ? "active active-out" : ""}`}
                  >
                    <span className="cash-type-check" aria-hidden="true">{cashEntryType === "out" ? "✓" : ""}</span>
                    <span>{uiLang === "en" ? "Cash Taken Out" : "ক্যাশ থেকে নেওয়া"}</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={cashEntryType === "receivable"}
                    data-testid="cash-type-receivable"
                    disabled={isEntryLocked}
                    onClick={() => {
                      setCashEntryType("receivable");
                      setSelectedCashPersonCode("");
                      setShowCashSuggestions(false);
                    }}
                    className={`cash-type-option ${cashEntryType === "receivable" ? "active active-recv" : ""}`}
                  >
                    <span className="cash-type-check" aria-hidden="true">{cashEntryType === "receivable" ? "✓" : ""}</span>
                    <span>{uiLang === "en" ? "Receivable Cash" : "পাওনা ক্যাশ"}</span>
                  </button>
                </div>
                <div className="form-group" style={{ position: "relative" }}>
                  <label>{cashEntryType === "receivable" ? (uiLang === "en" ? "Name (who owes)" : "কার কাছে পাওনা (নাম)") : (uiLang === "en" ? "Who took it" : "কে নিয়েছেন (নাম)")}</label>
                  <input
                    ref={outNameInputRef}
                    data-testid="cash-name-input"
                    maxLength={40}
                    disabled={isEntryLocked}
                    readOnly={isEntryLocked}
                    placeholder={
                      cashEntryType === "receivable"
                        ? (uiLang === "en" ? "e.g. Karim Uddin (or pick existing)" : "যেমন: করিম উদ্দিন (আগের নাম লিখলেই আসবে)")
                        : (uiLang === "en" ? "e.g. Owner (or pick existing)" : "যেমন: মালিক (আগের নাম লিখলেই আসবে)")
                    }
                    className="form-input"
                    autoComplete="off"
                    onFocus={() => setShowCashSuggestions(true)}
                    onBlur={() => setTimeout(() => setShowCashSuggestions(false), 150)}
                    onChange={(e) => {
                      setCashNameQuery(e.target.value);
                      setShowCashSuggestions(true);
                      if (selectedCashPersonCode) {
                        setSelectedCashPersonCode("");
                      }
                    }}
                  />
                  {selectedCashPersonCode && (
                    <div className="due-selected-customer-pill" data-testid="cash-selected-person-badge">
                      <span>
                        ✓ {uiLang === "en" ? "Existing person" : "আগের ব্যক্তি"} ·{" "}
                        {uiLang === "en" ? "ID" : "আইডি"} #{formatDigitString(selectedCashPersonCode, digitMode)}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedCashPersonCode("");
                          if (outNameInputRef.current) outNameInputRef.current.value = "";
                          setCashNameQuery("");
                        }}
                        className="due-selected-clear-btn"
                        aria-label="Clear selected person"
                      >
                        ✕
                      </button>
                    </div>
                  )}
                  {showCashSuggestions && cashNameSuggestions.length > 0 && (
                    <div className="due-suggestions-list" data-testid="cash-suggestions-list">
                      {cashNameSuggestions.map((p) => (
                        <button
                          key={`${p.kind}-${p.code}`}
                          type="button"
                          data-testid="cash-person-suggestion"
                          className="due-suggestion-item"
                          onMouseDown={(ev) => {
                            ev.preventDefault();
                            if (outNameInputRef.current) outNameInputRef.current.value = p.name;
                            setCashNameQuery(p.name);
                            setSelectedCashPersonCode(p.code);
                            setShowCashSuggestions(false);
                            outAmountInputRef.current?.focus();
                          }}
                        >
                          <span className="due-suggestion-main">
                            <span className={p.kind === "out" ? "due-id-chip cash-id-chip-teal" : "due-id-chip"}>
                              #{formatDigitString(p.code, digitMode)}
                            </span>
                            <strong>{p.name}</strong>
                          </span>
                          <span className="due-suggestion-rem">
                            {p.remaining > 0
                              ? `${uiLang === "en" ? "Due" : "বাকি"}: ${formatCurrency(p.remaining, digitMode)}`
                              : (uiLang === "en" ? "Settled" : "পরিশোধিত")}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="form-group">
                  <label>{uiLang === "en" ? "Amount (৳)" : "টাকার পরিমাণ (৳)"}</label>
                  <input
                    ref={outAmountInputRef}
                    type="number"
                    step="any"
                    min="0.01"
                    disabled={isEntryLocked}
                    readOnly={isEntryLocked}
                    className={`form-input text-lg font-bold ${cashEntryType === "receivable" ? "text-amber-400" : "text-teal-400"}`}
                  />
                </div>
                <button type="submit" disabled={isEntryLocked} className="btn-primary w-full justify-center py-3 text-base cursor-pointer">
                  {isEntryLocked ? "🔒 " : ""}{uiLang === "en" ? "+ Save" : "+ সেভ করুন"}
                </button>
              </form>
            </div>

            <div className="table-card">
              <div className="table-header">
                <h3 className="table-title">{uiLang === "en" ? "Cash Summary — People & Entries" : "ক্যাশ সামারী তালিকা — ব্যক্তিভিত্তিক ও তারিখভিত্তিক"}</h3>
              </div>
              <div className="due-toolbar" data-testid="cash-toolbar">
                <div className="due-view-tabs">
                  <button
                    type="button"
                    data-testid="cash-view-out"
                    onClick={() => setCashViewMode("out")}
                    className={`due-view-tab ${cashViewMode === "out" ? "due-view-tab-teal-active" : ""}`}
                  >
                    📤 {uiLang === "en" ? "Cash Taken Out" : "ক্যাশ থেকে নেওয়া"} ({formatDigitString(outPeople.length, digitMode)})
                  </button>
                  <button
                    type="button"
                    data-testid="cash-view-receivable"
                    onClick={() => setCashViewMode("receivable")}
                    className={`due-view-tab ${cashViewMode === "receivable" ? "due-view-tab-active" : ""}`}
                  >
                    💰 {uiLang === "en" ? "Receivable Cash" : "পাওনা ক্যাশ"} ({formatDigitString(recvPeople.length, digitMode)})
                  </button>
                  <button
                    type="button"
                    data-testid="cash-view-entries"
                    onClick={() => setCashViewMode("entries")}
                    className={`due-view-tab ${cashViewMode === "entries" ? "due-view-tab-active" : ""}`}
                  >
                    📋 {uiLang === "en" ? "All Entries" : "তারিখভিত্তিক সব এন্ট্রি"} ({formatDigitString(combinedCashRows.length, digitMode)})
                  </button>
                </div>
                <div className="due-search-wrap">
                  <input
                    type="text"
                    data-testid="cash-search-input"
                    value={cashSearchQuery}
                    onChange={(e) => setCashSearchQuery(e.target.value)}
                    placeholder={uiLang === "en" ? "Search name or 4-digit ID..." : "নাম বা ৪ সংখ্যার আইডি দিয়ে খুঁজুন..."}
                    className="form-input due-search-input"
                    autoComplete="off"
                  />
                </div>
              </div>
              <div className="table-wrapper">
                {cashViewMode !== "entries" ? (() => {
                  const isRecvTab = cashViewMode === "receivable";
                  const rows = isRecvTab ? filteredRecvPeople : filteredOutPeople;
                  return (
                    <table className="data-table mobile-card-table" data-testid="cash-person-table">
                      <thead>
                        <tr>
                          <th>{uiLang === "en" ? "ID" : "আইডি নং"}</th>
                          <th>{uiLang === "en" ? "Name" : "নাম"}</th>
                          <th>{isRecvTab ? (uiLang === "en" ? "Total Receivable" : "মোট পাওনা") : (uiLang === "en" ? "Total Taken" : "মোট নিয়েছেন")}</th>
                          <th>{uiLang === "en" ? "Total Repaid" : "মোট পরিশোধ"}</th>
                          <th>{uiLang === "en" ? "Outstanding Balance" : "অবশিষ্ট পাওনা"}</th>
                          <th className="text-right">{uiLang === "en" ? "Action" : "অ্যাকশন"}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="text-center py-8 text-slate-400 mobile-empty-cell">
                              {normalizedCashSearch
                                ? (uiLang === "en" ? "No matching person found." : "এই নাম বা আইডিতে কাউকে পাওয়া যায়নি।")
                                : (uiLang === "en" ? "Nothing recorded." : "কিছু লেখা হয়নি।")}
                            </td>
                          </tr>
                        ) : (
                          rows.map((p) => (
                            <tr key={`${p.kind}-${p.code}`} data-cash-person-code={p.code} data-cash-person-kind={p.kind}>
                              <td data-label={uiLang === "en" ? "ID" : "আইডি নং"}>
                                <span className={isRecvTab ? "due-id-chip" : "due-id-chip cash-id-chip-teal"}>
                                  #{formatDigitString(p.code, digitMode)}
                                </span>
                              </td>
                              <td data-label={uiLang === "en" ? "Name" : "নাম"}>
                                <button
                                  type="button"
                                  data-testid="cash-person-name-btn"
                                  onClick={() => openCashPersonModal(p)}
                                  className="due-customer-name-btn"
                                >
                                  <span>{p.name}</span>
                                  <span className="due-entry-count-badge">
                                    {formatDigitString(p.entryCount, digitMode)} {uiLang === "en" ? (p.entryCount === 1 ? "time" : "times") : "বার"}
                                  </span>
                                </button>
                              </td>
                              <td className={`font-bold ${isRecvTab ? "text-amber-300" : "text-teal-300"}`} data-label={isRecvTab ? (uiLang === "en" ? "Total Receivable" : "মোট পাওনা") : (uiLang === "en" ? "Total Taken" : "মোট নিয়েছেন")}>
                                {formatCurrency(p.totalTaken, digitMode)}
                              </td>
                              <td className="font-bold text-emerald-300" data-label={uiLang === "en" ? "Total Repaid" : "মোট পরিশোধ"}>
                                {formatCurrency(p.totalPaid, digitMode)}
                              </td>
                              <td className={`font-bold ${p.remaining > 0 ? "text-amber-300" : "text-emerald-300"}`} data-label={uiLang === "en" ? "Outstanding Balance" : "অবশিষ্ট পাওনা"}>
                                {p.remaining > 0 ? formatCurrency(p.remaining, digitMode) : (uiLang === "en" ? "Settled" : "পরিশোধিত")}
                              </td>
                              <td className="text-right" data-label={uiLang === "en" ? "Action" : "অ্যাকশন"}>
                                <div className="mobile-cell-actions cash-person-actions">
                                  <button
                                    type="button"
                                    data-testid="cash-person-detail-btn"
                                    onClick={() => openCashPersonModal(p)}
                                    className="btn-table-action cursor-pointer"
                                  >
                                    👁️ {uiLang === "en" ? "Details" : "বিস্তারিত"}
                                  </button>
                                  {p.remaining > 0 && (
                                    <button
                                      type="button"
                                      data-testid="cash-person-pay-btn"
                                      onClick={() => {
                                        if (isEntryLocked) {
                                          openLoginModal("manager");
                                          return;
                                        }
                                        openCashPersonModal(p);
                                      }}
                                      className="btn-table-action cursor-pointer"
                                    >
                                      💵 {uiLang === "en" ? "Received money" : "টাকা পাইছি"}
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  );
                })() : (
                  <table className="data-table mobile-card-table" data-testid="cash-move-table">
                    <thead>
                      <tr>
                        <th>{uiLang === "en" ? "Date" : "তারিখ"}</th>
                        <th>{uiLang === "en" ? "ID" : "আইডি নং"}</th>
                        <th>{uiLang === "en" ? "Name" : "নাম"}</th>
                        <th>{uiLang === "en" ? "Cash Taken Out" : "ক্যাশ থেকে নেওয়া"}</th>
                        <th>{uiLang === "en" ? "Receivable Cash" : "পাওনা ক্যাশ"}</th>
                        <th>{uiLang === "en" ? "Amount Repaid" : "পরিশোধিত টাকার পরিমাণ"}</th>
                        <th>{uiLang === "en" ? "Outstanding Balance" : "অবশিষ্ট পাওনা"}</th>
                        <th className="text-right">{uiLang === "en" ? "Action" : "অ্যাকশন"}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredCombinedCashRows.length === 0 && (normalizedCashSearch || loanLedger.legacyReturns.length === 0) ? (
                        <tr>
                          <td colSpan={8} className="text-center py-8 text-slate-400 mobile-empty-cell">
                            {normalizedCashSearch
                              ? (uiLang === "en" ? "No matching entry found." : "এই নাম বা আইডিতে কোনো এন্ট্রি পাওয়া যায়নি।")
                              : (uiLang === "en" ? "Nothing recorded." : "কিছু লেখা হয়নি।")}
                          </td>
                        </tr>
                      ) : (
                        <>
                          {filteredCombinedCashRows.map((l) => {
                            const isRecv = l.rowType === "receivable";
                            return (
                              <tr key={l.id} data-loan-id={isRecv ? undefined : l.id} data-recv-id={isRecv ? l.id : undefined}>
                                <td className="text-slate-300" data-label={uiLang === "en" ? "Date" : "তারিখ"}>{formatDigitString(l.date, digitMode)}</td>
                                <td data-testid="cash-row-code" data-label={uiLang === "en" ? "ID" : "আইডি নং"}>
                                  <span className={isRecv ? "due-id-chip" : "due-id-chip cash-id-chip-teal"}>
                                    #{formatDigitString(l.entryCode, digitMode)}
                                  </span>
                                </td>
                                <td className="font-medium text-white" data-label={uiLang === "en" ? "Name" : "নাম"}>{l.name || l.detail || "—"}</td>
                                <td className={isRecv ? "text-slate-400" : "font-bold text-teal-300"} data-label={uiLang === "en" ? "Cash Taken Out" : "ক্যাশ থেকে নেওয়া"}>
                                  {isRecv ? "—" : formatCurrency(l.amount, digitMode)}
                                </td>
                                <td className={isRecv ? "font-bold text-amber-300" : "text-slate-400"} data-label={uiLang === "en" ? "Receivable Cash" : "পাওনা ক্যাশ"}>
                                  {isRecv ? formatCurrency(l.amount, digitMode) : "—"}
                                </td>
                                <td data-label={uiLang === "en" ? "Amount Repaid" : "পরিশোধিত টাকার পরিমাণ"}>
                                  <div className="mobile-cell-stack">
                                    <div className="font-bold text-emerald-300">{formatCurrency(l.paid, digitMode)}</div>
                                    {l.payments.map((p) => (
                                      <div key={p.id} className="table-sub-note">
                                        {formatDigitString(p.date, digitMode)} · {formatCurrency(p.amount, digitMode)}
                                      </div>
                                    ))}
                                  </div>
                                </td>
                                <td className={`font-bold ${l.remaining > 0 ? "text-amber-300" : "text-emerald-300"}`} data-label={uiLang === "en" ? "Outstanding Balance" : "অবশিষ্ট পাওনা"}>
                                  {l.remaining > 0 ? formatCurrency(l.remaining, digitMode) : (uiLang === "en" ? "Settled" : "পরিশোধিত")}
                                </td>
                                <td className="text-right" data-label={uiLang === "en" ? "Action" : "অ্যাকশন"}>
                                  <div className="mobile-cell-actions">
                                    {l.remaining > 0 && (
                                      <button
                                        type="button"
                                        data-testid={isRecv ? "recv-repay-btn" : "repay-btn"}
                                        onClick={() => {
                                          if (isEntryLocked) {
                                            openLoginModal("manager");
                                            return;
                                          }
                                          setRepayLoanId(l.id);
                                        }}
                                        className="btn-table-action cursor-pointer"
                                      >
                                        💵 {uiLang === "en" ? "Received money" : "টাকা পাইছি"}
                                      </button>
                                    )}
                                    {userRole === "admin" && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setDeletePinInput("");
                                          setDeletePinError("");
                                          setPendingDeleteAction({
                                            type: "expense",
                                            recordId: l.id,
                                            summary: isRecv
                                              ? uiLang === "en"
                                                ? `Delete this receivable (and its payments): ${l.name} (${formatCurrency(l.amount, digitModeRef.current)}).`
                                                : `এই পাওনা (ও এর পরিশোধগুলো) মুছুন: ${l.name} (${formatCurrency(l.amount, digitModeRef.current)})।`
                                              : uiLang === "en"
                                                ? `Delete this entry (and its repayments): ${l.name} ${l.detail} (${formatCurrency(l.amount, digitModeRef.current)}).`
                                                : `এই এন্ট্রি (ও এর পরিশোধগুলো) মুছুন: ${l.name} ${l.detail} (${formatCurrency(l.amount, digitModeRef.current)})।`,
                                          });
                                        }}
                                        className="btn-table-danger"
                                        title={uiLang === "en" ? "Delete (Admin)" : "মুছুন (অ্যাডমিন)"}
                                      >
                                        🗑️
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                          {!normalizedCashSearch && loanLedger.legacyReturns.map((x) => (
                            <tr key={x.id}>
                              <td className="text-slate-300" data-label={uiLang === "en" ? "Date" : "তারিখ"}>{formatDigitString(x.date, digitMode)}</td>
                              <td className="text-slate-400" data-label={uiLang === "en" ? "ID" : "আইডি নং"}>—</td>
                              <td className="text-slate-400" data-label={uiLang === "en" ? "Name" : "নাম"}>—</td>
                              <td className="text-slate-400" data-label={uiLang === "en" ? "Cash Taken Out" : "ক্যাশ থেকে নেওয়া"}>—</td>
                              <td className="text-slate-400" data-label={uiLang === "en" ? "Receivable Cash" : "পাওনা ক্যাশ"}>—</td>
                              <td data-label={uiLang === "en" ? "Amount Repaid" : "পরিশোধিত টাকার পরিমাণ"}>
                                <div className="mobile-cell-stack">
                                  <div className="font-bold text-emerald-300">{formatCurrency(x.amount, digitMode)}</div>
                                  <div className="table-sub-note">{formatDigitString(x.date, digitMode)}</div>
                                </div>
                              </td>
                              <td className="text-slate-400" data-label={uiLang === "en" ? "Outstanding Balance" : "অবশিষ্ট পাওনা"}>—</td>
                              <td className="text-right" data-label={uiLang === "en" ? "Action" : "অ্যাকশন"}>
                                <div className="mobile-cell-actions">
                                  {userRole === "admin" && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setDeletePinInput("");
                                        setDeletePinError("");
                                        setPendingDeleteAction({
                                          type: "expense",
                                          recordId: x.id,
                                          summary: uiLang === "en" ? `Delete this entry: ${x.description}.` : `এই এন্ট্রি মুছুন: ${x.description}।`,
                                        });
                                      }}
                                      className="btn-table-danger"
                                      title={uiLang === "en" ? "Delete (Admin)" : "মুছুন (অ্যাডমিন)"}
                                    >
                                      🗑️
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          ))}
                        </>
                      )}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: GOOGLE SHEETS SYNC SETTINGS */}
        {activeTab === "sync" && (
          <div className="sync-page-container">
            {/* Problem report: one tap, then copy and send (Admin only) */}
            {userRole === "admin" && (
            <div className="sync-card" data-testid="diag-card">
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" className="btn-table-action cursor-pointer" data-testid="diag-btn" onClick={buildDiagnostics}>
                  🔎 {uiLang === "en" ? "Problem report" : "সমস্যা ধরার রিপোর্ট"}
                </button>
                {diagText && (
                  <button
                    type="button"
                    className="btn-table-action cursor-pointer"
                    onClick={() => {
                      try {
                        navigator.clipboard?.writeText(diagText);
                        showToast(uiLang === "en" ? "Copied" : "কপি হয়েছে", "success");
                      } catch {}
                    }}
                  >
                    📋 {uiLang === "en" ? "Copy" : "কপি করুন"}
                  </button>
                )}
              </div>
              {diagText && (
                <textarea
                  readOnly
                  data-testid="diag-text"
                  value={diagText}
                  rows={14}
                  className="form-input mt-3"
                  style={{ fontFamily: "monospace", fontSize: "0.72rem", width: "100%" }}
                />
              )}
            </div>
            )}

            {/* CARD 1: Google Sheets 2-Way Live Sync Config */}
            <div className="sync-card sync-card-emerald">
              <div className="sync-card-header">
                <div className="sync-header-left">
                  <div className="sync-card-icon sync-card-icon-emerald">
                    📊
                  </div>
                  <div>
                    <h2 className="sync-card-title">
                      {t.syncCard1Title}
                      <span className="sync-badge sync-badge-emerald">
                        {t.syncCard1Badge}
                      </span>
                    </h2>
                    <p className="sync-card-desc">
                      {t.syncCard1Desc}
                    </p>
                  </div>
                </div>
              </div>

              {userRole === "admin" ? (
                <div>

                {/* Shop / Showroom Profile (Name, Subtitle, Phone for Print Receipts, and PIN) */}
                <div className="shop-profile-box">
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "1rem" }}>
                    <div className="form-group">
                      <label style={{ fontWeight: 600, color: "var(--text-main)", fontSize: "0.85rem" }}>
                        🏪 {uiLang === "en" ? "Shop / Showroom Name" : "দোকান বা শোরুমের নাম"}
                      </label>
                      <input
                        ref={shopNameInputRef}
                        type="text"
                        defaultValue={shopName}
                        placeholder={uiLang === "en" ? "e.g. Badsha Sweets" : "যেমন: বাদশাহ এন্টারপ্রাইজ"}
                        className="sync-input-field"
                      />
                    </div>
                    <div className="form-group">
                      <label style={{ fontWeight: 600, color: "var(--text-main)", fontSize: "0.85rem" }}>
                        🏷️ {uiLang === "en" ? "Subtitle / Branch" : "উপ-শিরোনাম বা শাখা (স্লিপের জন্য)"}
                      </label>
                      <input
                        ref={shopSubtitleInputRef}
                        type="text"
                        defaultValue={shopSubtitle}
                        placeholder={uiLang === "en" ? "e.g. DSP ePOS / Main Branch" : "যেমন: DSP ePOS বা শাখা: চকবাজার"}
                        className="sync-input-field"
                      />
                    </div>
                    <div className="form-group">
                      <label style={{ fontWeight: 600, color: "var(--text-main)", fontSize: "0.85rem" }}>
                        📞 {uiLang === "en" ? "Contact Number / Address" : "মোবাইল নম্বর / ঠিকানা (রসিদের জন্য)"}
                      </label>
                      <input
                        ref={shopPhoneInputRef}
                        type="text"
                        defaultValue={shopPhone}
                        placeholder={uiLang === "en" ? "e.g. +88017XXXXXXXX" : "যেমন: মোবাইল: ০১৭১২-XXXXXX"}
                        className="sync-input-field"
                      />
                    </div>
                    <div className="form-group">
                      <label style={{ fontWeight: 600, color: "var(--text-main)", fontSize: "0.85rem" }}>
                        👤 {uiLang === "en" ? "New Manager Password (Optional)" : "ম্যানেজার পাসওয়ার্ড পরিবর্তন (ঐচ্ছিক)"}
                      </label>
                      <input
                        ref={managerPinInputRef}
                        type="password"
                        maxLength={16}
                        defaultValue=""
                        autoComplete="new-password"
                        placeholder={uiLang === "en" ? "Leave blank to keep current" : "বদলাতে চাইলে নতুন পাসওয়ার্ড লিখুন"}
                        className="sync-input-field"
                      />
                    </div>
                    <div className="form-group">
                      <label style={{ fontWeight: 600, color: "var(--text-main)", fontSize: "0.85rem" }}>
                        🔐 {uiLang === "en" ? "New Admin Password (Optional)" : "অ্যাডমিন পাসওয়ার্ড পরিবর্তন (ঐচ্ছিক)"}
                      </label>
                      <input
                        ref={adminPinInputRef}
                        type="password"
                        maxLength={16}
                        defaultValue=""
                        autoComplete="new-password"
                        placeholder={uiLang === "en" ? "Leave blank to keep current" : "বদলাতে চাইলে নতুন পাসওয়ার্ড লিখুন"}
                        className="sync-input-field"
                      />
                    </div>
                  </div>

                  {/* Dedicated Save Button right below PIN & Profile Inputs */}
                  <div className="sync-tip-amber">
                    💡 {uiLang === "en"
                      ? "Google Sheet Password Control: Changing cell B3 (Manager) or B4 (Admin) in the 'পাসওয়ার্ড_ও_সেটিংস' tab of your Google Sheet will automatically update passwords on all devices within 5 seconds!"
                      : "গুগল শিট থেকে পাসওয়ার্ড নিয়ন্ত্রণ: আপনার গুগল শিটের 'পাসওয়ার্ড_ও_সেটিংস' ট্যাবের B3 (ম্যানেজার) এবং B4 (অ্যাডমিন) ঘরে নতুন পাসওয়ার্ড লিখলেই ৫ সেকেন্ডের মধ্যে সব মোবাইল ও পিসিতে পাসওয়ার্ড অটোমেটিক বদলে যাবে!"}
                  </div>
                  <div style={{ marginTop: "0.85rem", paddingTop: "0.85rem", borderTop: "1px solid rgba(255, 255, 255, 0.08)", display: "flex", alignItems: "center", gap: "0.75rem", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      onClick={handleSaveShopProfile}
                      className="btn-save-profile cursor-pointer"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "0.5rem",
                        background: "linear-gradient(135deg, #10b981 0%, #059669 100%)",
                        color: "#ffffff",
                        fontWeight: 700,
                        fontSize: "0.92rem",
                        padding: "0.6rem 1.4rem",
                        borderRadius: "8px",
                        border: "none",
                        boxShadow: "0 2px 8px rgba(16, 185, 129, 0.35)",
                      }}
                    >
                      <span>💾</span> {uiLang === "en" ? "Save Shop Info & PIN" : "দোকানের তথ্য ও পিন সেভ করুন"}
                    </button>
                    {profileSavedMsg && (
                      <span style={{ color: "#34d399", fontWeight: 700, fontSize: "0.9rem", display: "inline-flex", alignItems: "center", gap: "0.35rem" }}>
                        ✓ {uiLang === "en" ? "Shop info & PIN saved successfully!" : "দোকানের তথ্য ও পিন সফলভাবে সেভ হয়েছে!"}
                      </span>
                    )}
                  </div>
                </div>

                {/* Shop Admin Cloud Sync Status Bar (Does not expose Apps Script URL) */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: "0.85rem",
                    padding: "0.85rem 1rem",
                    borderRadius: "10px",
                    backgroundColor: syncEngine.hasEndpoint() ? "rgba(16, 185, 129, 0.09)" : "rgba(245, 158, 11, 0.09)",
                    border: syncEngine.hasEndpoint() ? "1px solid rgba(16, 185, 129, 0.35)" : "1px solid rgba(245, 158, 11, 0.35)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "0.6rem" }}>
                    <span style={{ fontSize: "1.15rem" }}>{syncEngine.hasEndpoint() ? "✅" : "⏳"}</span>
                    <div>
                      <div style={{ fontWeight: 700, fontSize: "0.9rem", color: syncEngine.hasEndpoint() ? "#34d399" : "#fbbf24" }}>
                        {syncEngine.hasEndpoint()
                          ? (uiLang === "en" ? "Google Sheet Cloud Sync Connected" : "গুগল শিট ক্লাউড সিঙ্ক সংযুক্ত আছে")
                          : (uiLang === "en" ? "Google Sheet Sync Pending Setup" : "গুগল শিট সিঙ্ক সেটআপ বাকি আছে")}
                      </div>
                      <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: "2px" }}>
                        {syncEngine.hasEndpoint()
                          ? (uiLang === "en" ? "Your shop records automatically sync every 5 seconds." : "আপনার দোকানের সব হিসাব প্রতি ৫ সেকেন্ডে স্বয়ংক্রিয়ভাবে গুগল শিটে ব্যাকআপ হচ্ছে।")
                          : (uiLang === "en" ? "Super Admin setup is required to link a Google Sheet." : "গুগল শিট যুক্ত করতে সুপার অ্যাডমিন সেটআপ প্রয়োজন।")}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => syncEngine.triggerSync()}
                    className="btn-sync-now"
                  >
                    <span>🔄</span> {t.syncNowBtn}
                  </button>
                </div>
              </div>
              ) : (
                <div>
                  <div className="login-lock-banner" data-testid="sync-readonly-banner" style={{ padding: "0.65rem 0.9rem", marginBottom: "1rem" }}>
                    <div className="login-lock-text">
                      <span>👁️</span>
                      <span>
                        {uiLang === "en"
                          ? "View-only mode — only Admin can change shop profile, passwords, sync settings, or reset system data."
                          : "ভিউ-অনলি মোড — দোকানের তথ্য, পাসওয়ার্ড, সিঙ্ক কনফিগারেশন ও রিসেট শুধুমাত্র অ্যাডমিন পরিবর্তন করতে পারবেন।"}
                      </span>
                    </div>
                  </div>

                  <div className="shop-profile-box" data-testid="sync-readonly-profile">
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "1rem" }}>
                      <div>
                        <div style={{ fontWeight: 600, color: "var(--text-muted)", fontSize: "0.8rem" }}>
                          🏪 {uiLang === "en" ? "Shop / Showroom Name" : "দোকান বা শোরুমের নাম"}
                        </div>
                        <div style={{ fontWeight: 700, color: "var(--text-main)", fontSize: "0.95rem", marginTop: "0.25rem" }}>
                          {shopName}
                        </div>
                      </div>
                      <div>
                        <div style={{ fontWeight: 600, color: "var(--text-muted)", fontSize: "0.8rem" }}>
                          🏷️ {uiLang === "en" ? "Subtitle / Branch" : "উপ-শিরোনাম বা শাখা"}
                        </div>
                        <div style={{ fontWeight: 700, color: "var(--text-main)", fontSize: "0.95rem", marginTop: "0.25rem" }}>
                          {shopSubtitle || "—"}
                        </div>
                      </div>
                      <div>
                        <div style={{ fontWeight: 600, color: "var(--text-muted)", fontSize: "0.8rem" }}>
                          📞 {uiLang === "en" ? "Contact Number / Address" : "মোবাইল নম্বর / ঠিকানা"}
                        </div>
                        <div style={{ fontWeight: 700, color: "var(--text-main)", fontSize: "0.95rem", marginTop: "0.25rem" }}>
                          {shopPhone || "—"}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "0.6rem",
                      padding: "0.85rem 1rem",
                      borderRadius: "10px",
                      backgroundColor: syncEngine.hasEndpoint() ? "rgba(16, 185, 129, 0.09)" : "rgba(245, 158, 11, 0.09)",
                      border: syncEngine.hasEndpoint() ? "1px solid rgba(16, 185, 129, 0.35)" : "1px solid rgba(245, 158, 11, 0.35)",
                    }}
                  >
                    <span style={{ fontSize: "1.15rem" }}>{syncEngine.hasEndpoint() ? "✅" : "⏳"}</span>
                    <div>
                      <div style={{ fontWeight: 700, fontSize: "0.9rem", color: syncEngine.hasEndpoint() ? "#34d399" : "#fbbf24" }}>
                        {syncEngine.hasEndpoint()
                          ? (uiLang === "en" ? "Google Sheet Cloud Sync Connected" : "গুগল শিট ক্লাউড সিঙ্ক সংযুক্ত আছে")
                          : (uiLang === "en" ? "Google Sheet Sync Pending Setup" : "গুগল শিট সিঙ্ক সেটআপ বাকি আছে")}
                      </div>
                      <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: "2px" }}>
                        {syncEngine.hasEndpoint()
                          ? (uiLang === "en" ? "Your shop records automatically sync every 5 seconds." : "আপনার দোকানের সব হিসাব প্রতি ৫ সেকেন্ডে স্বয়ংক্রিয়ভাবে গুগল শিটে ব্যাকআপ হচ্ছে।")
                          : (uiLang === "en" ? "Super Admin setup is required to link a Google Sheet." : "গুগল শিট যুক্ত করতে সুপার অ্যাডমিন সেটআপ প্রয়োজন।")}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* ADMIN-ONLY: Sales Counter Options (Product Name & Cost Price) + Super Admin & Reset */}
            {userRole === "admin" && (
              <>
            <div className="sync-card" data-testid="counter-options-card" style={{ borderColor: "rgba(16, 185, 129, 0.45)" }}>
              <div className="sync-card-header" style={{ borderBottom: "1px solid var(--border-color)", paddingBottom: "0.85rem" }}>
                <div className="sync-header-left">
                  <div
                    className="sync-card-icon"
                    style={{
                      background: "rgba(16, 185, 129, 0.16)",
                      color: "#34d399",
                      border: "1px solid rgba(16, 185, 129, 0.35)",
                    }}
                  >
                    ⚡
                  </div>
                  <div>
                    <h3 className="sync-card-title" style={{ color: "#34d399" }}>
                      {uiLang === "en" ? "Admin Options Control (Due Ledger & Counter)" : "অ্যাডমিন অপশন কন্ট্রোল (বাকি খাতা ও কাউন্টার)"}
                    </h3>
                    <p className="sync-card-desc">
                      {uiLang === "en"
                        ? "Turn Due Ledger, Product Name, Cost Price, Itemized Purchase & Opening Stock ON/OFF. Profit is always visible to Admin only."
                        : "প্রয়োজন অনুযায়ী বাকি খাতা এবং কাউন্টার/ক্রয়/স্টক অপশনগুলো চালু বা বন্ধ করুন। লাভের হিসাব শুধু অ্যাডমিন দেখতে পারবেন।"}
                    </p>
                  </div>
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "0.75rem", marginTop: "0.9rem" }}>
                {COUNTER_OPTION_DEFINITIONS.map((feat) => {
                  const isEnabled = Boolean(featureFlags[feat.key]);
                  const isSaving = (featureSavingCounts[String(feat.key)] || 0) > 0;
                  return (
                    <div
                      key={String(feat.key)}
                      className={`module-control-row ${isEnabled ? "module-control-row-on" : ""}`}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", flexWrap: "wrap" }}>
                          <span>{feat.icon}</span>
                          <span style={{ fontWeight: 700, fontSize: "0.88rem", color: "var(--text-main)" }}>
                            {uiLang === "en" ? feat.labelEn : feat.labelBn}
                          </span>
                        </div>
                        <p style={{ fontSize: "0.74rem", color: "var(--text-muted)", marginTop: "3px", lineHeight: 1.35 }}>
                          {uiLang === "en" ? feat.descEn : feat.descBn}
                        </p>
                      </div>

                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => handleToggleAdminCounterOption(feat.key)}
                        data-testid={`toggle-${String(feat.key).replace(/_/g, "-")}`}
                        data-feature-toggle={String(feat.key)}
                        data-feature-state={isEnabled ? "ON" : "OFF"}
                        className="cursor-pointer"
                        style={{
                          flexShrink: 0,
                          minWidth: "66px",
                          padding: "0.42rem 0.75rem",
                          borderRadius: "999px",
                          border: isEnabled ? "1px solid #10b981" : "1px solid rgba(148, 163, 184, 0.4)",
                          backgroundColor: isEnabled ? "#10b981" : "rgba(51, 65, 85, 0.7)",
                          color: "#ffffff",
                          fontWeight: 800,
                          fontSize: "0.78rem",
                          letterSpacing: "0.04em",
                          opacity: isSaving ? 0.65 : 1,
                          transition: "all 0.15s ease",
                        }}
                      >
                        {isSaving ? "..." : (isEnabled ? "ON ✓" : "OFF")}
                      </button>
                    </div>
                  );
                })}
              </div>

              {counterOptionSavedNotice && (
                <div style={{ marginTop: "0.75rem", fontSize: "0.84rem", fontWeight: 700, color: "#34d399" }}>
                  {counterOptionSavedNotice}
                </div>
              )}
            </div>

            {/* SUPER ADMIN PROTECTED SECTION: Apps Script Endpoint & Code Setup */}
            {!superAdminUnlocked ? (
              <div className="sync-card" style={{ borderColor: "rgba(99, 102, 241, 0.38)" }}>
                <div className="sync-row-layout">
                  <div className="sync-header-left">
                    <div
                      className="sync-card-icon"
                      style={{
                        background: "rgba(99, 102, 241, 0.16)",
                        color: "#818cf8",
                        border: "1px solid rgba(99, 102, 241, 0.35)",
                      }}
                    >
                      🛡️
                    </div>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
                        <h3 style={{ fontSize: "1.02rem", fontWeight: 700, color: "#a5b4fc" }}>
                          {uiLang === "en" ? "Developer & Google Sheet Sync Configuration" : "সিস্টেম ও গুগল শিট সিঙ্ক কনফিগারেশন"}
                        </h3>
                        <span
                          className="sync-badge"
                          style={{
                            background: "rgba(99, 102, 241, 0.16)",
                            color: "#c7d2fe",
                            border: "1px solid rgba(99, 102, 241, 0.4)",
                          }}
                        >
                          🔒 {uiLang === "en" ? "Super Admin Locked" : "সুপার অ্যাডমিন লকড"}
                        </span>
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setSuperAdminPasswordInput("");
                      setSuperAdminError("");
                      setShowSuperAdminPassword(false);
                      setIsSuperAdminModalOpen(true);
                    }}
                    className="btn-sync-submit cursor-pointer"
                    style={{
                      background: "linear-gradient(135deg, #4f46e5 0%, #6366f1 100%)",
                      boxShadow: "0 4px 12px rgba(79, 70, 229, 0.35)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    <span>🔓</span> {uiLang === "en" ? "Super Admin Unlock" : "সুপার অ্যাডমিন আনলক"}
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* UNLOCKED CARD A: Apps Script Endpoint Config */}
                <div className="sync-card" style={{ borderColor: "rgba(16, 185, 129, 0.55)" }}>
                  <div className="sync-card-header" style={{ borderBottom: "1px solid var(--border-color)", paddingBottom: "1rem" }}>
                    <div className="sync-header-left">
                      <div
                        className="sync-card-icon"
                        style={{
                          background: "rgba(16, 185, 129, 0.18)",
                          color: "#34d399",
                          border: "1px solid rgba(16, 185, 129, 0.4)",
                        }}
                      >
                        🔓
                      </div>
                      <div>
                        <h3 className="sync-card-title" style={{ color: "#34d399" }}>
                          {uiLang === "en" ? "Super Admin Mode Unlocked" : "সুপার অ্যাডমিন মোড চালু আছে"}
                          <span className="sync-badge sync-badge-emerald">
                            {uiLang === "en" ? "Auto-Locks on Exit" : "অটো-লক সুরক্ষিত"}
                          </span>
                        </h3>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={lockSuperAdmin}
                      className="btn-danger-action cursor-pointer"
                      style={{ whiteSpace: "nowrap" }}
                    >
                      <span>🔒</span> {uiLang === "en" ? "Lock Now" : "এখনই লক করুন"}
                    </button>
                  </div>

                  <form onSubmit={handleSaveSettings} style={{ marginTop: "1rem" }}>
                    <div className="form-group">
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                        <label style={{ fontWeight: 600, color: "var(--text-main)" }}>
                          🔗 {t.gasUrlLabel}
                        </label>
                        <span style={{ fontSize: "11px", color: "var(--text-muted)", fontFamily: "monospace" }}>
                          {t.gasEndpointLabel}
                        </span>
                      </div>
                      <input
                        ref={gasUrlInputRef}
                        type="text"
                        defaultValue={syncEngine.getEndpointUrl()}
                        placeholder={t.gasUrlPlaceholder}
                        className="sync-input-field"
                        required
                      />
                      {process.env.NEXT_PUBLIC_SHEETS_SERVICE_ACCOUNT_EMAIL && (
                        <p style={{ fontSize: "11px", color: "var(--text-muted)", marginTop: "4px" }}>
                          📧{" "}
                          <code style={{ userSelect: "all" }}>
                            {process.env.NEXT_PUBLIC_SHEETS_SERVICE_ACCOUNT_EMAIL}
                          </code>
                        </p>
                      )}
                    </div>

                    <div className="sync-button-group">
                      <button type="submit" className="btn-sync-submit">
                        <span>💾</span> {t.saveAndTestSyncBtn}
                      </button>
                      <button
                        type="button"
                        onClick={() => syncEngine.triggerSync()}
                        className="btn-sync-now"
                      >
                        <span>🔄</span> {t.syncNowBtn}
                      </button>
                    </div>
                  </form>
                </div>

                {/* UNLOCKED CARD B: Modular Feature / Menu Control (2-Way Synced with Client Google Sheet) */}
                <div className="sync-card" style={{ borderColor: "rgba(56, 189, 248, 0.45)" }}>
                  <div className="sync-card-header" style={{ borderBottom: "1px solid var(--border-color)", paddingBottom: "1rem" }}>
                    <div className="sync-header-left">
                      <div
                        className="sync-card-icon"
                        style={{
                          background: "rgba(56, 189, 248, 0.16)",
                          color: "#38bdf8",
                          border: "1px solid rgba(56, 189, 248, 0.35)",
                        }}
                      >
                        🎛️
                      </div>
                      <div>
                        <h3 className="sync-card-title" style={{ color: "#38bdf8" }}>
                          {uiLang === "en" ? "Menu & Add-on Module Control" : "মেনু ও মডিউল রিমোট কন্ট্রোল"}
                          <span
                            className="sync-badge"
                            style={{
                              background: "rgba(56, 189, 248, 0.14)",
                              color: "#7dd3fc",
                              border: "1px solid rgba(56, 189, 248, 0.35)",
                            }}
                          >
                            {uiLang === "en" ? "2-Way Sheet Sync" : "দোকান + গুগল শিট কন্ট্রোল"}
                          </span>
                        </h3>
                        <p className="sync-card-desc">
                          {uiLang === "en"
                            ? "Turn menus ON/OFF per client here or remotely from the client's Google Sheet ('পাসওয়ার্ড_ও_সেটিংস' tab)."
                            : "ক্লায়েন্টের প্রয়োজন অনুযায়ী এখানে সুইচ ON/OFF করুন—অথবা ঘরে বসে ক্লায়েন্টের গুগল শিটের 'পাসওয়ার্ড_ও_সেটিংস' ট্যাবে ON/OFF লিখলেই ৫ সেকেন্ডে আপডেট হবে।"}
                        </p>
                      </div>
                    </div>
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "0.75rem", marginTop: "1rem" }}>
                    {FEATURE_DEFINITIONS.map((feat) => {
                      const isEnabled = Boolean(featureFlags[feat.key]);
                      const isSaving = (featureSavingCounts[String(feat.key)] || 0) > 0;
                      return (
                        <div
                          key={String(feat.key)}
                          className={`module-control-row ${isEnabled ? "module-control-row-on" : ""}`}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", flexWrap: "wrap" }}>
                              <span>{feat.icon}</span>
                              <span style={{ fontWeight: 700, fontSize: "0.88rem", color: "var(--text-main)" }}>
                                {uiLang === "en" ? feat.labelEn : feat.labelBn}
                              </span>
                            </div>
                            <p style={{ fontSize: "0.74rem", color: "var(--text-muted)", marginTop: "3px", lineHeight: 1.35 }}>
                              {uiLang === "en" ? feat.descEn : feat.descBn}
                            </p>
                          </div>

                          <button
                            type="button"
                            disabled={isSaving}
                            onClick={() => handleToggleFeatureFlag(feat.key)}
                            data-feature-toggle={String(feat.key)}
                            data-feature-state={isEnabled ? "ON" : "OFF"}
                            className="cursor-pointer"
                            style={{
                              flexShrink: 0,
                              minWidth: "66px",
                              padding: "0.42rem 0.75rem",
                              borderRadius: "999px",
                              border: isEnabled ? "1px solid #10b981" : "1px solid rgba(148, 163, 184, 0.4)",
                              backgroundColor: isEnabled ? "#10b981" : "rgba(51, 65, 85, 0.7)",
                              color: "#ffffff",
                              fontWeight: 800,
                              fontSize: "0.78rem",
                              letterSpacing: "0.04em",
                              opacity: isSaving ? 0.65 : 1,
                              transition: "all 0.15s ease",
                            }}
                          >
                            {isSaving ? "..." : (isEnabled ? "ON ✓" : "OFF")}
                          </button>
                        </div>
                      );
                    })}
                  </div>

                  {featureSavedNotice && (
                    <div style={{ marginTop: "0.85rem", fontSize: "0.84rem", fontWeight: 700, color: "#34d399" }}>
                      {featureSavedNotice}
                    </div>
                  )}

                  <div className="sync-tip-blue">
                    💡 {uiLang === "en"
                      ? "Default-OFF Rule: New add-on modules stay OFF by default on all existing shops until you turn them ON here or in the client's Google Sheet."
                      : "ডিফল্ট-OFF সুরক্ষা: ভবিষ্যতে যত নতুন অ্যাড-অন মডিউল যুক্ত করা হবে, সবগুলোই পুরোনো ক্লায়েন্টদের জন্য বাই-ডিফল্ট OFF থাকবে—আপনি এখানে বা তাদের গুগল শিটে ON না করা পর্যন্ত কেউ দেখতে পাবে না।"}
                  </div>
                </div>

            {/* CARD 3: Version Update & Cache Refresh */}
            <div className="sync-card sync-card-amber">
              <div className="sync-row-layout">
                <div className="sync-header-left">
                  <div className="sync-card-icon sync-card-icon-amber">
                    ⚡
                  </div>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
                      <h3 style={{ fontSize: "1.05rem", fontWeight: 700, color: "#fbbf24" }}>
                        {t.syncCard3Title}
                      </h3>
                      <span className="sync-badge sync-badge-amber">
                        v2.9.11
                      </span>
                    </div>
                    <p className="sync-card-desc" style={{ maxWidth: "560px", marginTop: "4px" }}>
                      {t.syncCard3Desc}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleForceUpdate}
                  className="btn-warning-action"
                >
                  <span>🔄</span> {t.forceUpdateBtn}
                </button>
              </div>
            </div>
              </>
            )}

            {/* CARD 4: System Fresh Reset Danger Zone */}
            <div className="sync-card sync-card-danger">
              <div className="sync-row-layout">
                <div className="sync-header-left">
                  <div className="sync-card-icon sync-card-icon-red">
                    ⚠️
                  </div>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
                      <h3 style={{ fontSize: "1.05rem", fontWeight: 700, color: "#f87171" }}>
                        {t.syncCard4Title}
                      </h3>
                      <span className="sync-badge sync-badge-red">
                        {t.syncCard4Badge}
                      </span>
                    </div>
                    <p className="sync-card-desc" style={{ maxWidth: "560px", marginTop: "4px" }}>
                      {t.syncCard4Desc}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleClearAllData}
                  className="btn-danger-action"
                >
                  <span>🗑️</span> {t.resetBtn}
                </button>
              </div>
            </div>
              </>
            )}
          </div>
        )}
      </main>

      {/* GLOBAL FOOTER (Proprietor & Support by Digital Service Point) */}
      <footer className="app-footer">
        <div className="footer-inner">
          <div className="footer-brand">
            <span className="footer-logo-wrap" title="Digital Service Point">
              <img src="/dsp-logo-full.png" alt="Digital Service Point Logo" className="footer-logo-img" />
            </span>
            <div>
              <p className="footer-title">
                {t.proprietorTitle}
              </p>
              <p className="footer-subtitle">
                {t.proprietorDesc}
              </p>
            </div>
          </div>
          <div className="footer-links">
            <button
              type="button"
              onClick={handleInstallClick}
              className={`footer-link-pill footer-link-install cursor-pointer ${isStandaloneApp ? "installed" : ""}`}
              title={uiLang === "en" ? "Install as App on Mobile or POS Machine" : "মোবাইল বা পিওএস মেশিনে অ্যাপ হিসেবে ইনস্টল করুন"}
            >
              <span>📲</span>
              <span>{isStandaloneApp ? (uiLang === "en" ? "App Installed" : "অ্যাপ ইনস্টলড") : (uiLang === "en" ? "Install App" : "অ্যাপ ইনস্টল")}</span>
            </button>
            <button
              type="button"
              data-testid="whatsapp-summary-btn"
              onClick={handleShareWhatsApp}
              className="footer-link-pill footer-link-whatsapp cursor-pointer"
              aria-label={uiLang === "en" ? "Send today's summary on WhatsApp" : "আজকের হিসাব হোয়াটসঅ্যাপে পাঠান"}
              title={uiLang === "en" ? "Send today's summary on WhatsApp" : "আজকের হিসাব হোয়াটসঅ্যাপে পাঠান"}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2c-1.5 0-2.9-.4-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.200 8.200 0 1 1 12 20.200zm4.500-6.100c-.2-.1-1.500-.7-1.700-.8-.2-.1-.4-.1-.6.1-.2.2-.7.8-.8 1-.1.2-.3.2-.5.1-.8-.4-1.600-.9-2.200-1.600-.6-.6-1-1.300-1.200-1.600-.1-.2 0-.4.1-.5l.4-.4c.1-.1.1-.3.2-.4.1-.1 0-.3 0-.4l-.8-1.800c-.2-.5-.4-.4-.6-.4h-.5c-.2 0-.4.1-.7.3-.2.3-.9.9-.9 2.200s.9 2.500 1 2.700c.1.2 1.800 2.800 4.400 3.900 1.600.7 2.200.7 3 .6.500-.1 1.500-.6 1.700-1.200.2-.6.2-1.100.2-1.200-.1-.1-.2-.2-.5-.3z" />
              </svg>
            </button>
            <a
              href={`https://api.whatsapp.com/send?text=${encodeURIComponent(
                uiLang === "en"
                  ? "Hello Digital Service Point, I need assistance with the DSP ePOS software."
                : "আসসালামু আলাইকুম ডিজিটাল সার্ভিস পয়েন্ট, আমার DSP ePOS সফটওয়্যার সংক্রান্ত বিষয়ে সহযোগিতা প্রয়োজন।"
              )}`}
              target="_blank"
              rel="noopener noreferrer"
              className="footer-link-pill footer-link-whatsapp"
              title={uiLang === "en" ? "Contact Support on WhatsApp" : "হোয়াটসঅ্যাপে সরাসরি যোগাযোগ ও সহায়তা"}
            >
              <span>💬</span>
              <span>{t.supportHelplineBtn}</span>
            </a>
          </div>
        </div>
      </footer>

      {/* PWA APP INSTALL GUIDE MODAL */}
      {isInstallModalOpen && (
        <div className="modal-backdrop" onClick={() => setIsInstallModalOpen(false)}>
          <div className="modal-card" style={{ maxWidth: "480px" }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                <span style={{ fontSize: "1.5rem" }}>📲</span>
                <div>
                  <h3 style={{ fontSize: "1.1rem", fontWeight: 700, color: "#fff" }}>
                    {t.installGuideTitle}
                  </h3>
                  <p style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                    {uiLang === "en"
                      ? "Use DSP ePOS as a standalone mobile app on any smartphone or POS terminal"
                      : "যেকোনো অ্যান্ড্রয়েড, আইফোন বা সানমি পিওএস মেশিনে ফুলস্ক্রিন মোবাইল অ্যাপ হিসেবে চালান"}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsInstallModalOpen(false)}
                className="modal-close-btn"
              >
                ✕
              </button>
            </div>

            <div style={{ marginTop: "1rem" }}>
              {isStandaloneApp ? (
                <div style={{ background: "rgba(16, 185, 129, 0.15)", border: "1px solid #10b981", borderRadius: "10px", padding: "1rem", color: "#34d399", textAlign: "center" }}>
                  <p style={{ fontWeight: 700, fontSize: "1rem" }}>✓ {uiLang === "en" ? "App is already installed!" : "অ্যাপটি ইতিমধ্যে আপনার ডিভাইসে ইনস্টল করা আছে!"}</p>
                  <p style={{ fontSize: "0.82rem", marginTop: "0.4rem", color: "var(--text-main)" }}>
                    {uiLang === "en"
                      ? "You can launch DSP ePOS directly from your home screen or app drawer in full-screen mobile view."
                      : "আপনি মোবাইলের হোম স্ক্রিন বা অ্যাপ লিস্ট থেকে সরাসরি DSP ePOS ফুলস্ক্রিন মোবাইল অ্যাপ আকারে ওপেন করতে পারেন।"}
                  </p>
                </div>
              ) : (
                <div className="install-guide-steps">
                  {deferredInstallPrompt && (
                    <button
                      type="button"
                      onClick={handleInstallClick}
                      className="btn-primary"
                      style={{ width: "100%", padding: "0.75rem", backgroundColor: "#2563eb", fontWeight: 700, marginBottom: "0.5rem" }}
                    >
                      📲 {uiLang === "en" ? "Click Here to Install Now" : "এখনই ১-ক্লিকে ইনস্টল করুন"}
                    </button>
                  )}

                  {/* Android & POS terminal instructions */}
                  <div className="install-guide-card">
                    <h4>📱 {uiLang === "en" ? "Android Phone & Handheld POS Terminal (SUNMI / Smart POS):" : "অ্যান্ড্রয়েড ফোন ও পিওএস মেশিন (SUNMI / স্মার্ট পিওএস):"}</h4>
                    <ol>
                      <li>{uiLang === "en" ? "Tap the 3-dot (⋮) menu at the top or bottom of Chrome/Browser." : "ব্রাউজারের ওপরে বা নিচে থাকা ৩-ডট (⋮) মেনুতে ট্যাপ করুন।"}</li>
                      <li>{uiLang === "en" ? "Select \"Install app\" or \"Add to Home screen\"." : "\"Install app\" বা \"Add to Home screen\" (হোম স্ক্রিনে যোগ করুন) চাপুন।"}</li>
                      <li>{uiLang === "en" ? "Confirm \"Install\". The DSP ePOS icon will appear on your home screen and open in standalone mobile view." : "\"Install\" চাপুন। সাথে সাথে আপনার স্ক্রিনে অ্যাপ আইকন তৈরি হবে এবং ফুলস্ক্রিন মোবাইল ভিউতে ওপেন হবে।"}</li>
                    </ol>
                  </div>

                  {/* iPhone instructions */}
                  <div className="install-guide-card">
                    <h4>🍎 {uiLang === "en" ? "iPhone & iPad (Safari):" : "আইফোন ও আইপ্যাড (Safari ব্রাউজার):"}</h4>
                    <ol>
                      <li>{uiLang === "en" ? "Tap the Share (⬆️) button at the bottom of Safari." : "সাফারির নিচে থাকা শেয়ার (⬆️ Share) বাটনে ট্যাপ করুন।"}</li>
                      <li>{uiLang === "en" ? "Scroll down and tap \"Add to Home Screen\"." : "নিচে স্ক্রল করে \"Add to Home Screen\" চাপুন।"}</li>
                      <li>{uiLang === "en" ? "Tap \"Add\" in the top right corner." : "ওপরে ডানপাশে \"Add\" চাপলেই অ্যাপ ইনস্টল হয়ে যাবে।"}</li>
                    </ol>
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={() => setIsInstallModalOpen(false)}
                className="btn-secondary"
                style={{ width: "100%", padding: "0.65rem", marginTop: "0.5rem" }}
              >
                {uiLang === "en" ? "Close" : "বুঝেছি / বন্ধ করুন"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SUPER ADMIN UNLOCK MODAL (Server-Verified) */}
      {isSuperAdminModalOpen && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!isSuperAdminVerifying) {
              setIsSuperAdminModalOpen(false);
              setSuperAdminPasswordInput("");
              setSuperAdminError("");
              setShowSuperAdminPassword(false);
            }
          }}
        >
          <div
            className="modal-card"
            style={{ maxWidth: "430px", borderColor: "rgba(99, 102, 241, 0.55)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: "0.55rem" }}>
                <span style={{ fontSize: "1.5rem" }}>🛡️</span>
                <div>
                  <h3 style={{ fontSize: "1.08rem", fontWeight: 700, color: "#a5b4fc" }}>
                    {uiLang === "en" ? "Super Admin Unlock" : "সুপার অ্যাডমিন আনলক"}
                  </h3>
                </div>
              </div>
              <button
                type="button"
                disabled={isSuperAdminVerifying}
                onClick={() => {
                  setIsSuperAdminModalOpen(false);
                  setSuperAdminPasswordInput("");
                  setSuperAdminError("");
                  setShowSuperAdminPassword(false);
                }}
                className="modal-close-btn"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSuperAdminUnlock} style={{ marginTop: "1.1rem" }}>
              <div style={{ position: "relative", marginBottom: "0.75rem" }}>
                <input
                  type={showSuperAdminPassword ? "text" : "password"}
                  autoFocus
                  autoComplete="off"
                  value={superAdminPasswordInput}
                  onChange={(e) => {
                    setSuperAdminPasswordInput(e.target.value);
                    setSuperAdminError("");
                  }}
                  placeholder={uiLang === "en" ? "Enter Super Admin password" : "সুপার অ্যাডমিন পাসওয়ার্ড লিখুন"}
                  className="sync-input-field"
                  style={{
                    paddingRight: "2.8rem",
                    borderColor: superAdminError ? "#ef4444" : "rgba(99, 102, 241, 0.5)",
                    fontSize: "0.95rem",
                  }}
                  disabled={isSuperAdminVerifying}
                />
                <button
                  type="button"
                  onClick={() => setShowSuperAdminPassword((prev) => !prev)}
                  title={showSuperAdminPassword ? "লুকান" : "দেখুন"}
                  style={{
                    position: "absolute",
                    right: "0.65rem",
                    top: "50%",
                    transform: "translateY(-50%)",
                    background: "transparent",
                    border: "none",
                    color: "var(--text-muted)",
                    cursor: "pointer",
                    fontSize: "1rem",
                    padding: "0.2rem",
                  }}
                >
                  {showSuperAdminPassword ? "🙈" : "👁️"}
                </button>
              </div>

              {superAdminError && (
                <p style={{ color: "#f87171", fontSize: "0.84rem", marginBottom: "0.8rem", fontWeight: 600 }}>
                  ⚠️ {superAdminError}
                </p>
              )}

              <div style={{ display: "flex", gap: "0.6rem", marginTop: "0.5rem" }}>
                <button
                  type="submit"
                  disabled={isSuperAdminVerifying}
                  className="btn-primary cursor-pointer"
                  style={{
                    flex: 1,
                    padding: "0.7rem",
                    background: "linear-gradient(135deg, #4f46e5 0%, #6366f1 100%)",
                    fontWeight: 700,
                    opacity: isSuperAdminVerifying ? 0.7 : 1,
                  }}
                >
                  {isSuperAdminVerifying
                    ? (uiLang === "en" ? "⏳ Verifying..." : "⏳ যাচাই করা হচ্ছে...")
                    : (uiLang === "en" ? "🔓 Unlock Config" : "🔓 আনলক করুন")}
                </button>
                <button
                  type="button"
                  disabled={isSuperAdminVerifying}
                  onClick={() => {
                    setIsSuperAdminModalOpen(false);
                    setSuperAdminPasswordInput("");
                    setSuperAdminError("");
                    setShowSuperAdminPassword(false);
                  }}
                  className="btn-secondary cursor-pointer"
                  style={{ padding: "0.7rem 1rem" }}
                >
                  {uiLang === "en" ? "Cancel" : "বাতিল"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* DUE PAYMENT SLIP: enter the amount received, then share the receipt on WhatsApp / print */}
      {/* "টাকা পাইছি" — money received back against one cash-out entry */}
      {repayLoanId && (() => {
        const loan = (repayLoanId.startsWith("RCV-") ? buildReceivables(expenseEntries) : buildLoans(expenseEntries).loans).find((l) => l.id === repayLoanId);
        if (!loan) return null;
        return (
          <div className="modal-backdrop" onClick={() => setRepayLoanId(null)}>
            <div className="modal-card" data-testid="repay-modal" style={{ borderColor: "rgba(20, 184, 166, 0.55)" }} onClick={(e) => e.stopPropagation()}>
              <div className="modal-header">
                <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                  <span style={{ fontSize: "1.5rem" }}>💵</span>
                  <h3 style={{ fontSize: "1.08rem", fontWeight: 700 }}>{uiLang === "en" ? "Received money" : "টাকা পাইছি"}</h3>
                </div>
                <button type="button" onClick={() => setRepayLoanId(null)} className="modal-close-btn">✕</button>
              </div>
              <div style={{ marginTop: "0.9rem", lineHeight: 1.8, fontSize: "0.92rem" }}>
                <div>👤 {uiLang === "en" ? "Who" : "কে নিয়েছেন"}: <b>{loan.name || loan.detail || "—"}</b></div>
                {loan.name && loan.detail && <div>📝 {loan.detail}</div>}
                <div>📅 {uiLang === "en" ? "Date taken" : "কবে নিয়েছেন"}: {loan.date}</div>
                <div>💳 {uiLang === "en" ? "Taken" : "নিয়েছেন"}: {formatCurrency(loan.amount, digitMode)}</div>
                <div>📊 {uiLang === "en" ? "Paid so far" : "এ পর্যন্ত পরিশোধ"}: {formatCurrency(loan.paid, digitMode)}</div>
                <div style={{ fontWeight: 800, color: "#fbbf24" }}>
                  {uiLang === "en" ? "Still owed" : "বাকি পাওনা"}: {formatCurrency(loan.remaining, digitMode)}
                </div>
              </div>
              <form onSubmit={handleRepaySubmit} className="space-y-3" style={{ marginTop: "0.9rem" }}>
                <div className="form-group">
                  <label>{uiLang === "en" ? "Amount received today (৳)" : "আজ কত টাকা পেলেন (৳)"}</label>
                  <input
                    ref={repayAmountInputRef}
                    type="number"
                    step="any"
                    min="0.01"
                    max={loan.remaining}
                    autoFocus
                    className="form-input text-lg font-bold text-teal-400"
                  />
                </div>
                <div style={{ display: "flex", gap: "0.75rem" }}>
                  <button type="button" onClick={() => setRepayLoanId(null)} className="btn-secondary" style={{ flex: 1, padding: "0.65rem" }}>
                    {uiLang === "en" ? "Cancel" : "বাতিল"}
                  </button>
                  <button type="submit" className="btn-primary cursor-pointer" style={{ flex: 1, padding: "0.65rem" }}>
                    ✅ {uiLang === "en" ? "Yes, received" : "হ্যাঁ, পেয়েছি"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        );
      })()}

      {dueSlip && (() => {
        const payments = dueSlip.payments;
        const remaining = remainingOf(dueSlip.amount, dueSlip.payments);
        const info = dueSlipView.kind === "receipt" ? dueReceiptInfo(dueSlip, dueSlipView.idx) : null;
        const closeSlip = () => setDueSlipId(null);
        return (
          <div className="modal-backdrop" onClick={closeSlip}>
            <div className="modal-card" style={{ borderColor: "rgba(16, 185, 129, 0.55)" }} onClick={(e) => e.stopPropagation()}>
              <div className="modal-header">
                <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                  <span style={{ fontSize: "1.5rem" }}>🧾</span>
                  <h3 style={{ fontSize: "1.08rem", fontWeight: 700 }}>
                    {info ? (uiLang === "en" ? "Payment Receipt" : "বাকি পরিশোধ রসিদ") : (uiLang === "en" ? "Receive Due Payment" : "বাকি টাকা গ্রহণ")}
                  </h3>
                </div>
                <button type="button" onClick={closeSlip} className="modal-close-btn">✕</button>
              </div>

              <div
                style={{
                  marginTop: "0.9rem",
                  padding: "0.9rem",
                  borderRadius: "8px",
                  border: "1px dashed rgba(148, 163, 184, 0.5)",
                  lineHeight: 1.8,
                  fontSize: "0.92rem",
                }}
              >
                <div style={{ fontWeight: 700, textAlign: "center" }}>{shopName}</div>
                <div>👤 {uiLang === "en" ? "Customer" : "ক্রেতা"}: <b>{dueSlip.name}</b></div>
                <div>📅 {uiLang === "en" ? "Due date" : "বাকির তারিখ"}: {dueSlip.date}</div>
                <div>💳 {uiLang === "en" ? "Total due" : "মোট বাকি"}: {formatCurrency(dueSlip.amount, digitMode)}</div>
                {info ? (
                  <>
                    <div>✅ {uiLang === "en" ? "Paid now" : "এবার পরিশোধ"}: <b>{formatCurrency(info.amount, digitMode)}</b> ({info.paidAt})</div>
                    <div>📊 {uiLang === "en" ? "Paid so far" : "এ পর্যন্ত পরিশোধ"}: {formatCurrency(info.paidSoFar, digitMode)}</div>
                    <div style={{ textAlign: "center", fontSize: "1.3rem", fontWeight: 800, color: info.remaining > 0 ? "#fbbf24" : "#34d399" }}>
                      {info.remaining > 0
                        ? `${uiLang === "en" ? "Still due" : "এখনো বাকি"}: ${formatCurrency(info.remaining, digitMode)}`
                        : `🎉 ${uiLang === "en" ? "Fully paid" : "সম্পূর্ণ পরিশোধিত"}`}
                    </div>
                  </>
                ) : (
                  <div style={{ textAlign: "center", fontSize: "1.3rem", fontWeight: 800, color: "#fbbf24" }}>
                    {uiLang === "en" ? "Remaining" : "অবশিষ্ট বাকি"}: {formatCurrency(remaining, digitMode)}
                  </div>
                )}
              </div>

              {!info ? (
                <div style={{ marginTop: "1rem" }} className="space-y-3">
                  <div className="form-group">
                    <label>{uiLang === "en" ? "Amount received now (৳)" : "এখন কত টাকা পেলেন (৳)"}</label>
                    <input
                      type="number"
                      step="any"
                      min="0.01"
                      max={remaining}
                      value={duePayAmount}
                      onChange={(e) => setDuePayAmount(e.target.value)}
                      className="form-input text-lg font-bold text-emerald-400"
                      autoComplete="off"
                    />
                    <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: "0.3rem" }}>
                      {uiLang === "en"
                        ? "Full or part payment is fine. Confirm only after you have actually received the money."
                        : "পুরো বা আংশিক — যা পেয়েছেন তা লিখুন। টাকা হাতে পাওয়ার পরই নিশ্চিত করুন।"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleConfirmDuePaid}
                    disabled={dueSlipSaving}
                    className="btn-primary w-full justify-center py-3 text-base cursor-pointer"
                  >
                    ✅ {uiLang === "en" ? "Yes, money received" : "হ্যাঁ, টাকা পেয়েছি"}
                  </button>
                </div>
              ) : (
                <div style={{ marginTop: "1rem" }} className="space-y-3">
                  <div className="form-group">
                    <label>{uiLang === "en" ? "Customer's WhatsApp number (optional)" : "ক্রেতার হোয়াটসঅ্যাপ নম্বর (ঐচ্ছিক)"}</label>
                    <input
                      type="tel"
                      inputMode="numeric"
                      value={dueSlipPhone}
                      onChange={(e) => setDueSlipPhone(e.target.value)}
                      placeholder="01XXXXXXXXX"
                      className="form-input"
                      autoComplete="off"
                    />
                  </div>
                  <button type="button" onClick={() => handleDueSlipWhatsApp(info)} className="btn-share-whatsapp w-full justify-center py-3 cursor-pointer">
                    📲 {uiLang === "en" ? "Send on WhatsApp" : "হোয়াটসঅ্যাপে পাঠান"}
                  </button>
                  <button type="button" onClick={() => handleDueSlipPrint(info)} className="btn-table-action w-full justify-center py-2 cursor-pointer">
                    🖨️ {uiLang === "en" ? "Print slip" : "রসিদ প্রিন্ট"}
                  </button>
                  {remaining > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setDuePayAmount(String(remaining));
                        setDueSlipView({ kind: "pay" });
                      }}
                      className="btn-table-action w-full justify-center py-2 cursor-pointer"
                    >
                      ➕ {uiLang === "en" ? "Receive another payment" : "আরেকটি পেমেন্ট নিন"}
                    </button>
                  )}
                </div>
              )}

              {payments.length > 0 && (
                <div style={{ marginTop: "1rem", fontSize: "0.82rem" }}>
                  <div style={{ color: "var(--text-muted)", marginBottom: "0.3rem" }}>
                    {uiLang === "en" ? "Payment history" : "পরিশোধের ইতিহাস"}
                  </div>
                  {payments.map((pm, i) => (
                    <div key={i} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "0.2rem 0" }}>
                      <span>{formatCurrency(pm.amount, digitMode)} · {pm.at}</span>
                      <button type="button" className="btn-table-action" onClick={() => setDueSlipView({ kind: "receipt", idx: i })}>
                        🧾
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* CUSTOMER DUE STATEMENT MODAL (date-wise timeline, FIFO payment, WhatsApp/SMS/Copy/Print) */}
      {activeDueCustomer && (() => {
        const cust = activeDueCustomer;
        const closeCustModal = () => setActiveDueCustomerCode(null);
        return (
          <div className="modal-backdrop" onClick={closeCustModal}>
            <div
              className="modal-card due-customer-modal-card"
              data-testid="due-customer-modal"
              style={{ borderColor: "rgba(245, 158, 11, 0.55)", maxWidth: "560px", width: "95%" }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-header">
                <div style={{ display: "flex", alignItems: "center", gap: "0.55rem", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "1.45rem" }}>👤</span>
                  <div>
                    <h3 style={{ fontSize: "1.08rem", fontWeight: 700, display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" }}>
                      <span>{cust.name}</span>
                      <span className="due-id-chip">#{formatDigitString(cust.code, digitMode)}</span>
                    </h3>
                    {cust.phone && (
                      <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", fontFamily: "monospace" }}>
                        📱 {formatDigitString(cust.phone, digitMode)}
                      </div>
                    )}
                  </div>
                </div>
                <button type="button" onClick={closeCustModal} className="modal-close-btn">✕</button>
              </div>

              <div className="due-statement-kpis">
                <div className="due-statement-kpi">
                  <div className="due-statement-kpi-label">{uiLang === "en" ? "Total Due" : "মোট বাকি"}</div>
                  <div className="due-statement-kpi-val text-slate-200">{formatCurrency(cust.totalDue, digitMode)}</div>
                </div>
                <div className="due-statement-kpi">
                  <div className="due-statement-kpi-label">{uiLang === "en" ? "Total Paid" : "মোট পরিশোধ"}</div>
                  <div className="due-statement-kpi-val text-emerald-400">{formatCurrency(cust.totalPaid, digitMode)}</div>
                </div>
                <div className="due-statement-kpi">
                  <div className="due-statement-kpi-label">{uiLang === "en" ? "Balance Due" : "বর্তমান পাওনা"}</div>
                  <div className="due-statement-kpi-val text-amber-400">
                    {cust.remaining > 0 ? formatCurrency(cust.remaining, digitMode) : `✔ ${uiLang === "en" ? "Cleared" : "পরিশোধ"}`}
                  </div>
                </div>
              </div>

              {cust.remaining > 0 && !isEntryLocked && (
                <form onSubmit={handleCustomerPaySubmit} data-testid="customer-due-pay-form" className="due-statement-pay-form">
                  <label style={{ fontSize: "0.84rem", fontWeight: 600, color: "var(--text-main)" }}>
                    💵 {uiLang === "en" ? "Receive payment (৳)" : "টাকা জমা নিন (৳)"}
                  </label>
                  <div style={{ display: "flex", gap: "0.5rem", marginTop: "0.35rem" }}>
                    <input
                      type="number"
                      step="any"
                      min="0.01"
                      max={cust.remaining}
                      data-testid="customer-due-pay-input"
                      value={customerPayAmount}
                      onChange={(e) => setCustomerPayAmount(e.target.value)}
                      placeholder={String(cust.remaining)}
                      className="form-input text-base font-bold text-emerald-400"
                      style={{ flex: 1 }}
                      autoComplete="off"
                    />
                    <button
                      type="submit"
                      disabled={customerPaySaving}
                      className="btn-primary cursor-pointer"
                      style={{ whiteSpace: "nowrap", padding: "0.55rem 0.95rem" }}
                    >
                      ✅ {uiLang === "en" ? "Receive" : "জমা নিন"}
                    </button>
                  </div>
                </form>
              )}

              <div className="due-timeline-section">
                <div style={{ fontSize: "0.84rem", fontWeight: 700, color: "var(--text-muted)", marginBottom: "0.45rem" }}>
                  📅 {uiLang === "en" ? "Date-wise History" : "তারিখভিত্তিক সব লেনদেনের বিবরণ"}
                </div>
                <div className="due-timeline-list" data-testid="customer-ledger-timeline">
                  {cust.timeline.map((item, idx) => (
                    <div key={`${item.kind}-${item.dueId}-${idx}`} className="due-timeline-row">
                      <div className="due-timeline-left">
                        <span className={item.kind === "DUE" ? "due-timeline-tag-due" : "due-timeline-tag-pay"}>
                          {item.kind === "DUE"
                            ? (uiLang === "en" ? "Due" : "বাকি")
                            : (uiLang === "en" ? "Paid" : "জমা")}
                        </span>
                        <span className="due-timeline-date">
                          {formatDigitString(item.date, digitMode)}
                          {item.time ? ` · ${formatDigitString(item.time, digitMode)}` : ""}
                        </span>
                      </div>
                      <div className="due-timeline-right">
                        <span className={item.kind === "DUE" ? "font-bold text-amber-300" : "font-bold text-emerald-400"}>
                          {item.kind === "DUE" ? "+" : "−"} {formatCurrency(item.amount, digitMode)}
                        </span>
                        {item.kind === "DUE" && userRole === "admin" && (
                          <button
                            type="button"
                            className="btn-table-danger"
                            style={{ padding: "0.18rem 0.4rem", fontSize: "0.75rem" }}
                            title={uiLang === "en" ? "Delete entry (Admin)" : "এই এন্ট্রি মুছুন (অ্যাডমিন)"}
                            onClick={() => {
                              setDeletePinInput("");
                              setDeletePinError("");
                              setPendingDeleteAction({
                                type: "due",
                                recordId: item.dueId,
                                summary:
                                  uiLang === "en"
                                    ? `Delete due entry: ${cust.name} (${formatCurrency(item.amount, digitModeRef.current)}).`
                                    : `বাকি এন্ট্রি মুছুন: ${cust.name} (${formatCurrency(item.amount, digitModeRef.current)})।`,
                              });
                            }}
                          >
                            🗑️
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="due-statement-actions" data-testid="customer-statement-actions">
                <form
                  onSubmit={handleCustomerPhoneSave}
                  data-testid="customer-phone-form"
                  className="form-group due-phone-edit-form"
                  style={{ marginBottom: "0.55rem" }}
                >
                  <label style={{ fontSize: "0.8rem" }}>
                    📱 {uiLang === "en" ? "Customer mobile number" : "কাস্টমারের মোবাইল নাম্বার"}
                  </label>
                  <div className="due-phone-edit-row">
                    <input
                      type="tel"
                      inputMode="numeric"
                      data-testid="customer-statement-phone"
                      value={customerMsgPhone}
                      disabled={isEntryLocked}
                      readOnly={isEntryLocked}
                      onChange={(e) => setCustomerMsgPhone(e.target.value)}
                      placeholder="017XXXXXXXX"
                      className="form-input"
                      autoComplete="off"
                    />
                    {!isEntryLocked && (
                      <button
                        type="submit"
                        data-testid="customer-phone-save-btn"
                        disabled={customerPhoneSaving}
                        className="btn-primary due-phone-save-btn cursor-pointer"
                      >
                        💾 {customerPhoneSaving ? "..." : uiLang === "en" ? "Save" : "সেভ"}
                      </button>
                    )}
                  </div>
                </form>
                <div className="due-statement-btn-grid">
                  <button
                    type="button"
                    data-testid="customer-statement-wa-btn"
                    onClick={() => handleCustomerStatementWhatsApp(cust, customerMsgPhone)}
                    className="btn-share-whatsapp cursor-pointer"
                  >
                    💬 {uiLang === "en" ? "WhatsApp" : "হোয়াটসঅ্যাপে পাঠান"}
                  </button>
                  <button
                    type="button"
                    data-testid="customer-statement-print-btn"
                    onClick={() => handleCustomerStatementPrint(cust)}
                    className="btn-table-action cursor-pointer"
                  >
                    🖨️ {uiLang === "en" ? "Print" : "প্রিন্ট"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* CASH SUMMARY PERSON DETAIL & FIFO PAYMENT MODAL */}
      {activeCashPersonSummary && (() => {
        const person = activeCashPersonSummary;
        const isRecvPerson = person.kind === "receivable";
        const closeCashModal = () => setActiveCashPerson(null);
        return (
          <div className="modal-backdrop" onClick={closeCashModal}>
            <div
              className="modal-card due-customer-modal-card"
              data-testid="cash-person-modal"
              style={{
                borderColor: isRecvPerson ? "rgba(245, 158, 11, 0.55)" : "rgba(20, 184, 166, 0.55)",
                maxWidth: "560px",
                width: "95%",
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-header">
                <div style={{ display: "flex", alignItems: "center", gap: "0.55rem", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "1.45rem" }}>{isRecvPerson ? "💰" : "📤"}</span>
                  <div>
                    <h3 style={{ fontSize: "1.08rem", fontWeight: 700, display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" }}>
                      <span>{person.name}</span>
                      <span className={isRecvPerson ? "due-id-chip" : "due-id-chip cash-id-chip-teal"}>
                        #{formatDigitString(person.code, digitMode)}
                      </span>
                    </h3>
                    <div style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                      {isRecvPerson
                        ? (uiLang === "en" ? "Receivable Cash" : "পাওনা ক্যাশ")
                        : (uiLang === "en" ? "Cash Taken Out" : "ক্যাশ থেকে নেওয়া")}
                      {" · "}
                      {formatDigitString(person.entryCount, digitMode)} {uiLang === "en" ? (person.entryCount === 1 ? "entry" : "entries") : "বার"}
                    </div>
                  </div>
                </div>
                <button type="button" onClick={closeCashModal} className="modal-close-btn">✕</button>
              </div>

              <div className="due-statement-kpis">
                <div className="due-statement-kpi">
                  <div className="due-statement-kpi-label">
                    {isRecvPerson
                      ? (uiLang === "en" ? "Total Receivable" : "মোট পাওনা")
                      : (uiLang === "en" ? "Total Taken" : "মোট নিয়েছেন")}
                  </div>
                  <div className={`due-statement-kpi-val ${isRecvPerson ? "text-amber-300" : "text-teal-300"}`}>
                    {formatCurrency(person.totalTaken, digitMode)}
                  </div>
                </div>
                <div className="due-statement-kpi">
                  <div className="due-statement-kpi-label">{uiLang === "en" ? "Total Repaid" : "মোট পরিশোধ"}</div>
                  <div className="due-statement-kpi-val text-emerald-400">{formatCurrency(person.totalPaid, digitMode)}</div>
                </div>
                <div className="due-statement-kpi">
                  <div className="due-statement-kpi-label">{uiLang === "en" ? "Outstanding" : "অবশিষ্ট পাওনা"}</div>
                  <div className={`due-statement-kpi-val ${person.remaining > 0 ? "text-amber-400" : "text-emerald-400"}`}>
                    {person.remaining > 0 ? formatCurrency(person.remaining, digitMode) : `✔ ${uiLang === "en" ? "Settled" : "পরিশোধিত"}`}
                  </div>
                </div>
              </div>

              {person.remaining > 0 && !isEntryLocked && (
                <form onSubmit={handleCashPersonPaySubmit} data-testid="cash-person-pay-form" className="due-statement-pay-form">
                  <label style={{ fontSize: "0.84rem", fontWeight: 600, color: "var(--text-main)" }}>
                    💵 {uiLang === "en" ? "Received money (৳)" : "টাকা পাইছি / জমা নিন (৳)"}
                  </label>
                  <div style={{ display: "flex", gap: "0.5rem", marginTop: "0.35rem" }}>
                    <input
                      type="number"
                      step="any"
                      min="0.01"
                      max={person.remaining}
                      data-testid="cash-person-pay-input"
                      value={cashPersonPayAmount}
                      onChange={(e) => setCashPersonPayAmount(e.target.value)}
                      placeholder={String(person.remaining)}
                      className="form-input text-base font-bold text-emerald-400"
                      style={{ flex: 1 }}
                      autoComplete="off"
                    />
                    <button
                      type="submit"
                      disabled={cashPersonPaySaving}
                      className="btn-primary cursor-pointer"
                      style={{ whiteSpace: "nowrap", padding: "0.55rem 0.95rem" }}
                    >
                      ✅ {uiLang === "en" ? "Save" : "জমা দিন"}
                    </button>
                  </div>
                </form>
              )}

              <div className="due-timeline-section">
                <div style={{ fontSize: "0.84rem", fontWeight: 700, color: "var(--text-muted)", marginBottom: "0.45rem" }}>
                  📅 {uiLang === "en" ? "Date-wise History" : "তারিখভিত্তিক সব লেনদেনের বিবরণ"}
                </div>
                <div className="due-timeline-list" data-testid="cash-person-timeline">
                  {person.timeline.map((item, idx) => (
                    <div key={`${item.kind}-${item.paymentId || item.entryId}-${idx}`} className="due-timeline-row">
                      <div className="due-timeline-left">
                        <span
                          className={
                            item.kind === "PAYMENT"
                              ? "due-timeline-tag-pay"
                              : isRecvPerson
                                ? "due-timeline-tag-due"
                                : "cash-timeline-tag-out"
                          }
                        >
                          {item.kind === "PAYMENT"
                            ? (uiLang === "en" ? "Paid" : "জমা")
                            : isRecvPerson
                              ? (uiLang === "en" ? "Receivable" : "পাওনা")
                              : (uiLang === "en" ? "Taken" : "নিয়েছেন")}
                        </span>
                        <span className="due-timeline-date">
                          {formatDigitString(item.date, digitMode)}
                          {item.time ? ` · ${formatDigitString(item.time, digitMode)}` : ""}
                          {item.detail ? ` · ${item.detail}` : ""}
                        </span>
                      </div>
                      <div className="due-timeline-right">
                        <span
                          className={
                            item.kind === "PAYMENT"
                              ? "font-bold text-emerald-400"
                              : isRecvPerson
                                ? "font-bold text-amber-300"
                                : "font-bold text-teal-300"
                          }
                        >
                          {item.kind === "PAYMENT" ? "−" : "+"} {formatCurrency(item.amount, digitMode)}
                        </span>
                        {item.kind === "TAKEN" && userRole === "admin" && (
                          <button
                            type="button"
                            data-testid="cash-person-delete-entry"
                            className="btn-table-danger"
                            style={{ padding: "0.18rem 0.4rem", fontSize: "0.75rem" }}
                            title={uiLang === "en" ? "Delete entry (Admin)" : "এই এন্ট্রি মুছুন (অ্যাডমিন)"}
                            onClick={() => {
                              setDeletePinInput("");
                              setDeletePinError("");
                              setPendingDeleteAction({
                                type: "expense",
                                recordId: item.entryId,
                                summary: isRecvPerson
                                  ? uiLang === "en"
                                    ? `Delete this receivable (and its payments): ${person.name} (${formatCurrency(item.amount, digitModeRef.current)}).`
                                    : `এই পাওনা (ও এর পরিশোধগুলো) মুছুন: ${person.name} (${formatCurrency(item.amount, digitModeRef.current)})।`
                                  : uiLang === "en"
                                    ? `Delete this entry (and its repayments): ${person.name} (${formatCurrency(item.amount, digitModeRef.current)}).`
                                    : `এই এন্ট্রি (ও এর পরিশোধগুলো) মুছুন: ${person.name} (${formatCurrency(item.amount, digitModeRef.current)})।`,
                              });
                            }}
                          >
                            🗑️
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* SALE PRODUCT NAME & COST PRICE MODAL (Post-sale fill-once for Manager; always editable for Admin) */}
      {editingSaleMeta && (() => {
        const existing = parseSaleMeta(editingSaleMeta.notes);
        const effectiveFlags = {
          counter_product_name: Boolean(featureFlags.counter_product_name || featureFlags.purchase_itemized),
          counter_cost_price: Boolean(featureFlags.counter_cost_price || featureFlags.purchase_itemized),
        };
        const perms = canEditSaleMeta(userRole, existing, effectiveFlags);
        const liveCost = parseCostPrice(editMetaCost);
        const liveProfit = saleProfit(editingSaleMeta.amount, liveCost);
        return (
          <div className="modal-backdrop" onClick={() => setEditingSaleMeta(null)}>
            <div className="modal-card" data-testid="sale-meta-modal" style={{ borderColor: "rgba(16, 185, 129, 0.5)" }} onClick={(e) => e.stopPropagation()}>
              <div className="modal-header">
                <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                  <span style={{ fontSize: "1.4rem" }}>✏️</span>
                  <div>
                    <h3 style={{ fontSize: "1.05rem", fontWeight: 700 }}>
                      {uiLang === "en" ? "Product & Cost Details" : "পণ্যের নাম ও ক্রয়মূল্য"}
                    </h3>
                    <p style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                      {t.customerPrefix} #{formatDigitString(editingSaleMeta.serial_no, digitMode)} · {uiLang === "en" ? "Sale" : "বিক্রি"}:{" "}
                      <b>{formatCurrency(editingSaleMeta.amount, digitMode)}</b>
                    </p>
                  </div>
                </div>
                <button type="button" onClick={() => setEditingSaleMeta(null)} className="modal-close-btn">✕</button>
              </div>

              <form onSubmit={handleSaveSaleMeta} className="space-y-3" style={{ marginTop: "0.95rem" }}>
                {(effectiveFlags.counter_product_name || existing.productName) && (
                  <div className="form-group">
                    <label>{uiLang === "en" ? "Product Name" : "পণ্যের নাম"}</label>
                    {perms.canEditProduct ? (
                      <input
                        data-testid="edit-meta-product-input"
                        type="text"
                        maxLength={80}
                        list="dsp-product-catalog-list"
                        value={editMetaProduct}
                        onChange={(e) => {
                          const nextProd = e.target.value;
                          setEditMetaProduct(nextProd);
                          if (perms.canEditCost) {
                            const nextQty = parseQuantity(editMetaQty) ?? 1;
                            const auto = lookupAutoCost(productCatalog, nextProd, nextQty);
                            if (auto !== null) setEditMetaCost(String(auto));
                          }
                        }}
                        placeholder={uiLang === "en" ? "e.g. Roshmalai 1kg" : "যেমন: রসমালাই ১ কেজি"}
                        className="form-input"
                        autoComplete="off"
                      />
                    ) : (
                      <div className="form-input" style={{ opacity: 0.75, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <span>{existing.productName || "—"}</span>
                        <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                          🔒 {uiLang === "en" ? "Admin only" : "শুধু অ্যাডমিন বদলাতে পারবেন"}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {(featureFlags.purchase_itemized || existing.quantity > 1) && (
                  <div className="form-group">
                    <label>{uiLang === "en" ? "Quantity (Pieces)" : "পরিমাণ (পিস)"}</label>
                    {userRole === "admin" || (!existing.productName && existing.quantity <= 1) ? (
                      <input
                        data-testid="edit-meta-qty-input"
                        type="number"
                        step="any"
                        min="0.01"
                        value={editMetaQty}
                        onChange={(e) => {
                          const nextQtyStr = e.target.value;
                          setEditMetaQty(nextQtyStr);
                          if (perms.canEditCost) {
                            const nextQty = parseQuantity(nextQtyStr) ?? 1;
                            const auto = lookupAutoCost(productCatalog, editMetaProduct, nextQty);
                            if (auto !== null) setEditMetaCost(String(auto));
                          }
                        }}
                        className="form-input"
                        autoComplete="off"
                      />
                    ) : (
                      <div className="form-input" style={{ opacity: 0.75, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <span>{formatDigitString(existing.quantity, digitMode)}</span>
                        <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                          🔒 {uiLang === "en" ? "Admin only" : "শুধু অ্যাডমিন বদলাতে পারবেন"}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {(effectiveFlags.counter_cost_price || existing.costPrice !== null) && (
                  <div className="form-group">
                    <label>{uiLang === "en" ? "Cost Price (৳)" : "পণ্যের ক্রয়মূল্য (৳)"}</label>
                    {perms.canEditCost ? (
                      <input
                        data-testid="edit-meta-cost-input"
                        type="number"
                        step="any"
                        min="0"
                        value={editMetaCost}
                        onChange={(e) => setEditMetaCost(e.target.value)}
                        placeholder="0"
                        className="form-input text-lg font-bold text-amber-400"
                        autoComplete="off"
                      />
                    ) : (
                      <div className="form-input" style={{ opacity: 0.75, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <span>{existing.costPrice !== null ? formatCurrency(existing.costPrice, digitMode) : "—"}</span>
                        <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                          🔒 {uiLang === "en" ? "Admin only" : "শুধু অ্যাডমিন বদলাতে পারবেন"}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {userRole === "admin" && liveProfit !== null && (
                  <div
                    data-testid="edit-meta-profit-preview"
                    style={{
                      padding: "0.6rem 0.85rem",
                      borderRadius: "8px",
                      backgroundColor: liveProfit >= 0 ? "rgba(16, 185, 129, 0.12)" : "rgba(239, 68, 68, 0.12)",
                      border: liveProfit >= 0 ? "1px solid rgba(16, 185, 129, 0.35)" : "1px solid rgba(239, 68, 68, 0.35)",
                      color: liveProfit >= 0 ? "#34d399" : "#f87171",
                      fontWeight: 700,
                      fontSize: "0.9rem",
                      display: "flex",
                      justifyContent: "space-between",
                    }}
                  >
                    <span>📈 {uiLang === "en" ? "Profit (Admin only):" : "লাভ (শুধু অ্যাডমিন):"}</span>
                    <span>{liveProfit >= 0 ? "+" : ""}{formatCurrency(liveProfit, digitMode)}</span>
                  </div>
                )}

                <div style={{ display: "flex", gap: "0.75rem", marginTop: "0.5rem" }}>
                  <button type="button" onClick={() => setEditingSaleMeta(null)} className="btn-secondary" style={{ flex: 1, padding: "0.65rem" }}>
                    {uiLang === "en" ? "Cancel" : "বাতিল"}
                  </button>
                  <button type="submit" disabled={isSavingSaleMeta} className="btn-primary cursor-pointer" style={{ flex: 1, padding: "0.65rem" }}>
                    💾 {isSavingSaleMeta ? "..." : (uiLang === "en" ? "Save" : "সেভ করুন")}
                  </button>
                </div>
              </form>
            </div>
          </div>
        );
      })()}

      {/* ITEMIZED OPENING STOCK MODAL (স্টক বিবরণ — Admin only) */}
      {showOpeningStockModal && userRole === "admin" && (() => {
        const osSummary = summarizeOpeningStockItems(openingStockItems);
        const qtyNum = parseQuantity(osQty);
        const totalCostNum = parseCostPrice(osTotalCost);
        const unitSaleNum = parseCostPrice(osUnitSalePrice);
        const computedUnitCost =
          qtyNum && totalCostNum ? Math.round((totalCostNum / qtyNum + Number.EPSILON) * 100) / 100 : null;
        const computedTotalSale =
          qtyNum && unitSaleNum ? Math.round((qtyNum * unitSaleNum + Number.EPSILON) * 100) / 100 : null;

        return (
          <div className="modal-backdrop" onClick={() => setShowOpeningStockModal(false)}>
            <div
              className="modal-card opening-stock-modal-card"
              data-testid="opening-stock-modal"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-header">
                <div style={{ display: "flex", alignItems: "center", gap: "0.6rem" }}>
                  <span style={{ fontSize: "1.45rem" }}>📋</span>
                  <div>
                    <h3 style={{ fontSize: "1.1rem", fontWeight: 700 }}>
                      {uiLang === "en" ? "Opening Stock Details" : "ওপেনিং স্টক বিবরণ"}
                    </h3>
                    <p style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                      {uiLang === "en"
                        ? "List existing shop stock once; totals auto-fill Opening Stock MRP & Cost and Counter prices."
                        : "মাসের শুরুতে থাকা সব পণ্যের তালিকা দিন — মোট এমআরপি ও ক্রয়মূল্য অটো বসে যাবে।"}
                    </p>
                  </div>
                </div>
                <button type="button" onClick={() => setShowOpeningStockModal(false)} className="modal-close-btn">✕</button>
              </div>

              <div className="opening-stock-summary-strip">
                <div className="opening-stock-summary-pill">
                  <span>{uiLang === "en" ? "Total Qty" : "মোট পরিমাণ"}:</span>
                  <b>{formatDigitString(osSummary.totalQty, digitMode)} {uiLang === "en" ? "pcs" : "পিস"}</b>
                </div>
                <div className="opening-stock-summary-pill opening-stock-summary-pill-cost">
                  <span>{uiLang === "en" ? "Total Cost" : "মোট ক্রয়মূল্য"}:</span>
                  <b>{formatCurrency(osSummary.totalCost, digitMode)}</b>
                </div>
                <div className="opening-stock-summary-pill opening-stock-summary-pill-mrp">
                  <span>{uiLang === "en" ? "Total MRP" : "মোট এমআরপি"}:</span>
                  <b>{formatCurrency(osSummary.totalMrp, digitMode)}</b>
                </div>
              </div>

              <form onSubmit={handleAddOpeningStockItem} data-testid="opening-stock-form" className="opening-stock-form-grid">
                <div className="form-group">
                  <label>{uiLang === "en" ? "Product Name" : "পণ্যের নাম"} *</label>
                  <input
                    data-testid="os-product-name-input"
                    type="text"
                    maxLength={80}
                    list="dsp-product-catalog-list"
                    value={osProductName}
                    onChange={(e) => setOsProductName(e.target.value)}
                    placeholder={uiLang === "en" ? "e.g. Bombay Chips" : "যেমন: বোম্বে চিপস"}
                    className="form-input"
                    required
                    autoComplete="off"
                  />
                </div>

                <div className="form-group">
                  <label>{uiLang === "en" ? "Qty (pcs)" : "পরিমাণ (পিস)"} *</label>
                  <input
                    data-testid="os-qty-input"
                    type="number"
                    step="any"
                    min="0.01"
                    value={osQty}
                    onChange={(e) => setOsQty(e.target.value)}
                    placeholder="20"
                    className="form-input"
                    required
                    autoComplete="off"
                  />
                </div>

                <div className="form-group">
                  <label>{uiLang === "en" ? "Total Cost (৳)" : "মোট ক্রয়মূল্য (৳)"} *</label>
                  <input
                    data-testid="os-total-cost-input"
                    type="number"
                    step="any"
                    min="0.01"
                    value={osTotalCost}
                    onChange={(e) => setOsTotalCost(e.target.value)}
                    placeholder="200"
                    className="form-input"
                    required
                    autoComplete="off"
                  />
                </div>

                <div className="form-group">
                  <label>{uiLang === "en" ? "Unit Cost (Auto)" : "প্রতি পিস ক্রয় (অটো)"}</label>
                  <input
                    data-testid="os-unit-cost-input"
                    type="text"
                    readOnly
                    value={computedUnitCost !== null ? String(computedUnitCost) : ""}
                    placeholder="—"
                    className="form-input form-input-readonly"
                  />
                </div>

                <div className="form-group">
                  <label>{uiLang === "en" ? "Unit MRP (৳)" : "প্রতি পিস বিক্রয় (৳)"} *</label>
                  <input
                    data-testid="os-unit-sale-input"
                    type="number"
                    step="any"
                    min="0.01"
                    value={osUnitSalePrice}
                    onChange={(e) => setOsUnitSalePrice(e.target.value)}
                    placeholder="15"
                    className="form-input"
                    required
                    autoComplete="off"
                  />
                </div>

                <div className="form-group">
                  <label>{uiLang === "en" ? "Total MRP (Auto)" : "মোট এমআরপি (অটো)"}</label>
                  <input
                    data-testid="os-total-sale-input"
                    type="text"
                    readOnly
                    value={computedTotalSale !== null ? String(computedTotalSale) : ""}
                    placeholder="—"
                    className="form-input form-input-readonly"
                  />
                </div>

                <div className="form-group">
                  <label>{uiLang === "en" ? "Company / Supplier" : "কোম্পানির নাম"}</label>
                  <input
                    data-testid="os-supplier-input"
                    type="text"
                    maxLength={80}
                    value={osSupplier}
                    onChange={(e) => setOsSupplier(e.target.value)}
                    placeholder={uiLang === "en" ? "e.g. Pran" : "যেমন: প্রাণ"}
                    className="form-input"
                    autoComplete="off"
                  />
                </div>

                <div className="form-group" style={{ display: "flex", alignItems: "flex-end" }}>
                  <button
                    type="submit"
                    data-testid="os-submit-btn"
                    disabled={isSavingOsItem}
                    className="btn-primary w-full cursor-pointer"
                    style={{ height: "42px" }}
                  >
                    ➕ {isSavingOsItem ? "..." : (uiLang === "en" ? "Add to Stock" : "স্টকে যোগ করুন")}
                  </button>
                </div>
              </form>

              <div className="table-wrapper" style={{ maxHeight: "42vh", overflowY: "auto", marginTop: "0.9rem" }}>
                <table className="data-table mobile-card-table" data-testid="opening-stock-table">
                  <thead>
                    <tr>
                      <th>{t.colSerial}</th>
                      <th>{uiLang === "en" ? "Product" : "পণ্যের নাম"}</th>
                      <th>{uiLang === "en" ? "Qty (pcs)" : "পরিমাণ (পিস)"}</th>
                      <th>{uiLang === "en" ? "Unit Cost" : "প্রতি পিস ক্রয়"}</th>
                      <th>{uiLang === "en" ? "Total Cost" : "মোট ক্রয় (৳)"}</th>
                      <th>{uiLang === "en" ? "Unit MRP" : "প্রতি পিস বিক্রয়"}</th>
                      <th>{uiLang === "en" ? "Total MRP" : "মোট এমআরপি (৳)"}</th>
                      <th>{uiLang === "en" ? "Company" : "কোম্পানির নাম"}</th>
                      <th className="text-right">{t.colAction}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {osSummary.items.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="text-center py-6 text-slate-400 mobile-empty-cell">
                          {uiLang === "en"
                            ? "No opening stock items added yet."
                            : "এখনো শুরুর স্টকে কোনো পণ্য যোগ করা হয়নি।"}
                        </td>
                      </tr>
                    ) : (
                      osSummary.items.map((item, idx) => (
                        <tr key={item.id}>
                          <td className="font-bold text-amber-400" data-label={t.colSerial}>#{formatDigitString(idx + 1, digitMode)}</td>
                          <td className="font-medium text-white" data-label={uiLang === "en" ? "Product" : "পণ্যের নাম"}>🏷️ {item.productName}</td>
                          <td className="font-semibold text-slate-200" data-label={uiLang === "en" ? "Qty (pcs)" : "পরিমাণ (পিস)"}>
                            {formatDigitString(item.qty, digitMode)} {uiLang === "en" ? "pcs" : "পিস"}
                          </td>
                          <td className="font-bold text-amber-300" data-label={uiLang === "en" ? "Unit Cost" : "প্রতি পিস ক্রয়"}>{formatCurrency(item.unitCost, digitMode)}</td>
                          <td className="font-bold text-blue-400" data-label={uiLang === "en" ? "Total Cost" : "মোট ক্রয় (৳)"}>{formatCurrency(item.totalCost, digitMode)}</td>
                          <td className="font-bold text-emerald-300" data-label={uiLang === "en" ? "Unit MRP" : "প্রতি পিস বিক্রয়"}>
                            {item.unitSalePrice !== null ? formatCurrency(item.unitSalePrice, digitMode) : "—"}
                          </td>
                          <td className="font-bold text-emerald-400" data-label={uiLang === "en" ? "Total MRP" : "মোট এমআরপি (৳)"}>{formatCurrency(item.totalMrp, digitMode)}</td>
                          <td className="text-slate-300" data-label={uiLang === "en" ? "Company" : "কোম্পানির নাম"}>{item.supplier || "—"}</td>
                          <td className="text-right" data-label={t.colAction}>
                            <div className="mobile-cell-actions">
                              <button
                                type="button"
                                data-action="delete-os-item"
                                data-id={item.id}
                                onClick={() => handleDeleteOpeningStockItem(item.id)}
                                className="btn-table-danger cursor-pointer"
                                title={uiLang === "en" ? "Delete" : "মুছুন"}
                              >
                                🗑️
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                  {osSummary.items.length > 0 && (
                    <tfoot>
                      <tr className="ledger-footer-total">
                        <td colSpan={2} className="text-white font-bold mobile-card-foot-title">{t.grandTotalLabel}</td>
                        <td data-label={uiLang === "en" ? "Total Qty" : "সর্বমোট পিস"} className="font-bold text-slate-200">
                          {formatDigitString(osSummary.totalQty, digitMode)} {uiLang === "en" ? "pcs" : "পিস"}
                        </td>
                        <td className="mobile-hide-empty">—</td>
                        <td data-label={uiLang === "en" ? "Total Cost" : "সর্বমোট ক্রয় (৳)"} className="font-bold text-blue-400">{formatCurrency(osSummary.totalCost, digitMode)}</td>
                        <td className="mobile-hide-empty">—</td>
                        <td data-label={uiLang === "en" ? "Total MRP" : "সর্বমোট এমআরপি (৳)"} className="font-bold text-emerald-400">{formatCurrency(osSummary.totalMrp, digitMode)}</td>
                        <td colSpan={2} className="mobile-hide-empty" />
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            </div>
          </div>
        );
      })()}

      {/* PERMANENT LOCK CONFIRMATION MODAL (Opening Cash & Opening Stock) */}
      {pendingPermanentLock && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!isConfirmingPermanentLock) setPendingPermanentLock(null);
          }}
        >
          <div
            className="modal-card"
            data-testid="permanent-lock-confirm-modal"
            style={{ borderColor: "rgba(245, 158, 11, 0.55)", maxWidth: "440px", width: "94%" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: "0.55rem" }}>
                <span style={{ fontSize: "1.45rem" }}>🔒</span>
                <div>
                  <h3 style={{ fontSize: "1.06rem", fontWeight: 700, color: "#fbbf24" }}>
                    {uiLang === "en" ? "Confirm Permanent Lock" : "স্থায়ীভাবে লক নিশ্চিত করুন"}
                  </h3>
                  <p style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                    {pendingPermanentLock.kind === "opening_cash"
                      ? (uiLang === "en" ? "Opening Cash" : "ওপেনিং নগদ ক্যাশ")
                      : (uiLang === "en" ? "Opening Stock" : "ওপেনিং স্টক")}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={isConfirmingPermanentLock}
                onClick={() => setPendingPermanentLock(null)}
                className="modal-close-btn"
              >
                ✕
              </button>
            </div>

            <div
              style={{
                marginTop: "0.95rem",
                padding: "0.85rem 1rem",
                borderRadius: "10px",
                backgroundColor: "rgba(245, 158, 11, 0.1)",
                border: "1px solid rgba(245, 158, 11, 0.35)",
                textAlign: "center",
              }}
            >
              <div style={{ fontSize: "0.82rem", color: "var(--text-muted)", marginBottom: "0.25rem" }}>
                {pendingPermanentLock.kind === "opening_cash"
                  ? (uiLang === "en" ? "Amount to lock as Opening Cash:" : "ওপেনিং নগদ ক্যাশ হিসেবে সেভ হচ্ছে:")
                  : (uiLang === "en" ? "Amount to lock as Opening Stock:" : "ওপেনিং স্টক হিসেবে সেভ হচ্ছে:")}
              </div>
              <div style={{ fontSize: "1.5rem", fontWeight: 800, color: "#fbbf24" }}>
                {formatCurrency(pendingPermanentLock.amount, digitMode)}
              </div>
            </div>

            <p style={{ marginTop: "0.85rem", fontSize: "0.86rem", lineHeight: 1.55, color: "var(--text-main)", textAlign: "center" }}>
              {uiLang === "en"
                ? "Once saved, neither Admin nor Manager can edit or delete this amount. It can only be cleared by 'Delete all data & start fresh'. Are you sure?"
                : "একবার সেভ করলে অ্যাডমিন বা ম্যানেজার কেউই আর এটি পরিবর্তন বা ডিলিট করতে পারবেন না। শুধুমাত্র 'সমস্ত ডাটা মুছে নতুন করে শুরু করুন' ক্লিক করলেই রিসেট হবে। আপনি কি নিশ্চিত?"}
            </p>

            <div style={{ display: "flex", gap: "0.75rem", marginTop: "1.15rem" }}>
              <button
                type="button"
                data-testid="permanent-lock-cancel-btn"
                disabled={isConfirmingPermanentLock}
                onClick={() => setPendingPermanentLock(null)}
                className="btn-secondary"
                style={{ flex: 1, padding: "0.65rem" }}
              >
                {uiLang === "en" ? "Cancel" : "বাতিল"}
              </button>
              <button
                type="button"
                data-testid="permanent-lock-confirm-btn"
                disabled={isConfirmingPermanentLock}
                onClick={handleConfirmPermanentLock}
                className="btn-primary"
                style={{ flex: 1, padding: "0.65rem", fontWeight: 700, justifyContent: "center" }}
              >
                🔒 {isConfirmingPermanentLock
                  ? (uiLang === "en" ? "Saving..." : "সেভ হচ্ছে...")
                  : (uiLang === "en" ? "Confirm & Lock" : "নিশ্চিত ও লক করুন")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DELETE CONFIRMATION WITH ADMIN PASSWORD MODAL */}
      {pendingDeleteAction && (
        <div
          className="modal-backdrop"
          onClick={() => {
            setPendingDeleteAction(null);
            setDeletePinInput("");
            setDeletePinError("");
          }}
        >
          <div className="modal-card" style={{ borderColor: "rgba(239, 68, 68, 0.55)" }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                <span style={{ fontSize: "1.5rem" }}>🗑️</span>
                <div>
                  <h3 style={{ fontSize: "1.08rem", fontWeight: 700, color: "#f87171" }}>
                    {uiLang === "en" ? "Admin Password Required to Delete" : "ডিলিট করতে অ্যাডমিন পাসওয়ার্ড দিন"}
                  </h3>
                  <p style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                    {uiLang === "en"
                      ? "Nothing can be deleted without entering the Admin password"
                      : "অ্যাডমিন পাসওয়ার্ড ছাড়া কোনো হিসাব ডিলিট করা যাবে না"}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPendingDeleteAction(null);
                  setDeletePinInput("");
                  setDeletePinError("");
                }}
                className="modal-close-btn"
              >
                ✕
              </button>
            </div>

            <div
              style={{
                marginTop: "0.9rem",
                padding: "0.7rem 0.9rem",
                borderRadius: "8px",
                backgroundColor: "rgba(239, 68, 68, 0.12)",
                border: "1px solid rgba(239, 68, 68, 0.35)",
                color: "#fca5a5",
                fontSize: "0.85rem",
                fontWeight: 600,
                textAlign: "center",
              }}
            >
              ⚠️ {pendingDeleteAction.summary}
            </div>

            <form onSubmit={handleConfirmDeleteWithPassword} style={{ marginTop: "1rem" }}>
              <div style={{ textAlign: "center", marginBottom: "0.9rem" }}>
                <input
                  type="password"
                  maxLength={16}
                  autoFocus={!isTouchDevice}
                  readOnly={isTouchDevice}
                  inputMode={isTouchDevice ? "none" : undefined}
                  value={deletePinInput}
                  onChange={(e) => {
                    setDeletePinInput(e.target.value);
                    setDeletePinError("");
                  }}
                  placeholder={uiLang === "en" ? "Admin Password" : "অ্যাডমিন পাসওয়ার্ড"}
                  className="pin-display-input"
                  style={{ borderColor: "#ef4444", color: "#f87171", fontSize: "1.5rem", letterSpacing: "0.3rem" }}
                />
                {deletePinError && (
                  <p style={{ color: "#f87171", fontSize: "0.84rem", marginTop: "0.5rem", fontWeight: 600 }}>
                    ⚠️ {deletePinError}
                  </p>
                )}
              </div>

              {/* Touch Keypad for POS / Mobile */}
              <div className="pin-keypad-grid">
                {["1", "2", "3", "4", "5", "6", "7", "8", "9", "C", "0", "⌫"].map((btn) => (
                  <button
                    key={btn}
                    type="button"
                    onClick={() => {
                      if (btn === "C") {
                        setDeletePinInput("");
                        setDeletePinError("");
                      } else if (btn === "⌫") {
                        setDeletePinInput((prev) => prev.slice(0, -1));
                      } else {
                        if (deletePinInput.length < 16) {
                          setDeletePinInput((prev) => prev + btn);
                          setDeletePinError("");
                        }
                      }
                    }}
                    className="pin-key-btn"
                  >
                    {btn}
                  </button>
                ))}
              </div>

              <div style={{ display: "flex", gap: "0.75rem", marginTop: "1.15rem" }}>
                <button
                  type="button"
                  onClick={() => {
                    setPendingDeleteAction(null);
                    setDeletePinInput("");
                    setDeletePinError("");
                  }}
                  className="btn-secondary"
                  style={{ flex: 1, padding: "0.65rem" }}
                >
                  {uiLang === "en" ? "Cancel" : "বাতিল"}
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  style={{ flex: 1, padding: "0.65rem", backgroundColor: "#dc2626", color: "#fff", fontWeight: 700 }}
                >
                  🗑️ {uiLang === "en" ? "Verify & Delete" : "পাসওয়ার্ড দিয়ে ডিলিট করুন"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* UNIFIED MANAGER / ADMIN PASSWORD LOGIN MODAL */}
      {isAdminModalOpen && (
        <div
          className="modal-backdrop"
          onClick={() => {
            setIsAdminModalOpen(false);
            pendingTabRef.current = null;
          }}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                <span style={{ fontSize: "1.5rem" }}>{loginModalRole === "admin" ? "👑" : "👤"}</span>
                <div>
                  <h3 style={{ fontSize: "1.1rem", fontWeight: 700, color: "#fff" }}>
                    {loginModalRole === "admin"
                      ? (uiLang === "en" ? "Admin Password Login" : "অ্যাডমিন পাসওয়ার্ড লগইন")
                      : (uiLang === "en" ? "Manager Password Login" : "ম্যানেজার পাসওয়ার্ড লগইন")}
                  </h3>
                  <p style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                    {loginModalRole === "admin"
                      ? (uiLang === "en"
                          ? "Enter Admin password for full access (Ledger, Settings & Delete)"
                          : "মাসের হিসাব, সেটিংস ও ডিলিট পারমিশনসহ পূর্ণ অ্যাক্সেস পেতে অ্যাডমিন পাসওয়ার্ড দিন")
                      : (uiLang === "en"
                          ? "Enter Manager password to unlock Sales Counter & Purchase Entry"
                          : "সেলস কাউন্টার ও পণ্য ক্রয় এন্ট্রি চালু করতে ম্যানেজার পাসওয়ার্ড দিন")}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsAdminModalOpen(false);
                  pendingTabRef.current = null;
                }}
                className="modal-close-btn"
              >
                ✕
              </button>
            </div>

            {/* Role Selector Tabs (Manager vs Admin) */}
            <div className="role-switch-tabs">
              <button
                type="button"
                onClick={() => {
                  setLoginModalRole("manager");
                  setPinInput("");
                  setPinError("");
                }}
                className={`role-switch-tab ${loginModalRole === "manager" ? "active-manager" : ""}`}
              >
                <span>👤</span>
                <span>{uiLang === "en" ? "Manager" : "ম্যানেজার"}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setLoginModalRole("admin");
                  setPinInput("");
                  setPinError("");
                }}
                className={`role-switch-tab ${loginModalRole === "admin" ? "active-admin" : ""}`}
              >
                <span>👑</span>
                <span>{uiLang === "en" ? "Admin" : "অ্যাডমিন"}</span>
              </button>
            </div>

            <form onSubmit={handleRoleLogin} style={{ marginTop: "1rem" }}>
              <div style={{ textAlign: "center", marginBottom: "1rem" }}>
                <input
                  type="password"
                  maxLength={16}
                  autoFocus={!isTouchDevice}
                  readOnly={isTouchDevice}
                  inputMode={isTouchDevice ? "none" : undefined}
                  value={pinInput}
                  onChange={(e) => {
                    setPinInput(e.target.value);
                    setPinError("");
                  }}
                  placeholder={loginModalRole === "admin" ? (uiLang === "en" ? "Admin Password" : "অ্যাডমিন পাসওয়ার্ড") : (uiLang === "en" ? "Manager Password" : "ম্যানেজার পাসওয়ার্ড")}
                  className="pin-display-input"
                  style={{
                    borderColor: loginModalRole === "admin" ? "#10b981" : "#3b82f6",
                    color: loginModalRole === "admin" ? "#34d399" : "#38bdf8",
                    fontSize: "1.5rem",
                    letterSpacing: "0.3rem",
                  }}
                />
                {pinError && (
                  <p style={{ color: "#f87171", fontSize: "0.85rem", marginTop: "0.5rem", fontWeight: 600 }}>
                    ⚠️ {pinError}
                  </p>
                )}
              </div>

              {/* Touch Keypad for POS / Mobile */}
              <div className="pin-keypad-grid">
                {["1", "2", "3", "4", "5", "6", "7", "8", "9", "C", "0", "⌫"].map((btn) => (
                  <button
                    key={btn}
                    type="button"
                    onClick={() => {
                      if (btn === "C") {
                        setPinInput("");
                        setPinError("");
                      } else if (btn === "⌫") {
                        setPinInput((prev) => prev.slice(0, -1));
                      } else {
                        if (pinInput.length < 16) {
                          setPinInput((prev) => prev + btn);
                          setPinError("");
                        }
                      }
                    }}
                    className="pin-key-btn"
                  >
                    {btn}
                  </button>
                ))}
              </div>

              <div style={{ display: "flex", gap: "0.75rem", marginTop: "1.25rem" }}>
                <button
                  type="button"
                  onClick={() => {
                    setIsAdminModalOpen(false);
                    pendingTabRef.current = null;
                  }}
                  className="btn-secondary"
                  style={{ flex: 1, padding: "0.65rem" }}
                >
                  {uiLang === "en" ? "Cancel" : "বাতিল"}
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  style={{
                    flex: 1,
                    padding: "0.65rem",
                    backgroundColor: loginModalRole === "admin" ? "#10b981" : "#2563eb",
                    color: "#fff",
                    fontWeight: 700,
                  }}
                >
                  🔓 {loginModalRole === "admin"
                    ? (uiLang === "en" ? "Login as Admin" : "অ্যাডমিন লগইন")
                    : (uiLang === "en" ? "Login as Manager" : "ম্যানেজার লগইন")}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Sale Receipt Preview + 58mm / 80mm / RawBT / WhatsApp Print Modal */}
      {previewSaleSlip && (() => {
        const isDueSlip = isDueNote(previewSaleSlip.notes);
        const slipMeta = isDueSlip ? { productName: "", costPrice: null, quantity: 1 } : parseSaleMeta(previewSaleSlip.notes);
        const slipProductText = isDueSlip
          ? `${dueNameFromNote(previewSaleSlip.notes)} (${uiLang === "en" ? "Due" : "বাকি"})`
          : slipMeta.productName
            ? `${slipMeta.productName}${slipMeta.quantity > 1 ? ` (×${formatDigitString(slipMeta.quantity, digitMode)})` : ""}`
            : "";
        const handleSelectPaperWidth = (width: ReceiptPaperWidth) => {
          setReceiptPaperWidth(width);
          try {
            localStorage.setItem("dsp_receipt_paper_width", width);
          } catch {}
        };
        return (
          <div className="modal-backdrop" data-testid="sale-slip-modal" onClick={() => setPreviewSaleSlip(null)}>
            <div className="modal-card" style={{ maxWidth: "430px" }} onClick={(e) => e.stopPropagation()}>
              <div className="modal-header">
                <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
                  <div style={{ fontSize: "1.6rem" }}>🧾</div>
                  <div>
                    <h3 style={{ fontSize: "1.05rem", fontWeight: 700, color: "var(--text-main)", margin: 0 }}>
                      {uiLang === "en" ? "Sales Receipt" : "বিক্রয় রসিদ"}
                    </h3>
                    <p style={{ fontSize: "0.8rem", color: "var(--text-muted)", margin: 0 }}>
                      {uiLang === "en" ? "Print via PC, Mobile or Android POS" : "পিসি, মোবাইল বা অ্যান্ড্রয়েড POS মেশিনে প্রিন্ট করুন"}
                    </p>
                  </div>
                </div>
                <button type="button" onClick={() => setPreviewSaleSlip(null)} className="modal-close-btn">
                  ✕
                </button>
              </div>

              <div style={{ textAlign: "center" }}>
                <div className="receipt-paper-toggle" role="group" aria-label={uiLang === "en" ? "Paper width" : "পেপারের মাপ"}>
                  <button
                    type="button"
                    data-testid="paper-width-58"
                    onClick={() => handleSelectPaperWidth("58mm")}
                    className={`receipt-paper-btn ${receiptPaperWidth === "58mm" ? "receipt-paper-btn-active" : ""}`}
                  >
                    {uiLang === "en" ? "58mm (POS)" : "৫৮ মিমি (POS)"}
                  </button>
                  <button
                    type="button"
                    data-testid="paper-width-80"
                    onClick={() => handleSelectPaperWidth("80mm")}
                    className={`receipt-paper-btn ${receiptPaperWidth === "80mm" ? "receipt-paper-btn-active" : ""}`}
                  >
                    {uiLang === "en" ? "80mm (Wide)" : "৮০ মিমি"}
                  </button>
                </div>
              </div>

              <div
                className={`receipt-paper-preview ${receiptPaperWidth === "80mm" ? "receipt-paper-preview-80" : ""}`}
                data-testid="sale-slip-preview"
              >
                <div className="receipt-paper-shop">{shopName || "ডিজিটাল সার্ভিস পয়েন্ট"}</div>
                <div className="receipt-paper-sub">{shopSubtitle || (uiLang === "en" ? "Sales Receipt" : "সেলস রসিদ")}</div>
                {shopPhone && <div className="receipt-paper-sub">{formatDigitString(shopPhone, digitMode)}</div>}
                <div className="receipt-paper-divider" />
                <div className="receipt-paper-row">
                  <span>{uiLang === "en" ? "Customer No:" : "কাস্টমার নং:"}</span>
                  <b>#{formatDigitString(previewSaleSlip.serial_no, digitMode)}</b>
                </div>
                <div className="receipt-paper-row">
                  <span>{uiLang === "en" ? "Date:" : "তারিখ:"}</span>
                  <span>{formatLedgerDate(previewSaleSlip.date, digitMode)}</span>
                </div>
                <div className="receipt-paper-row">
                  <span>{uiLang === "en" ? "Time:" : "সময়:"}</span>
                  <span>{formatDigitString(previewSaleSlip.time, digitMode)}</span>
                </div>
                {slipProductText && (
                  <div className="receipt-paper-row">
                    <span>{isDueSlip ? (uiLang === "en" ? "Customer:" : "ক্রেতা:") : (uiLang === "en" ? "Product:" : "পণ্য:")}</span>
                    <b>{slipProductText}</b>
                  </div>
                )}
                <div className="receipt-paper-divider" />
                <div className="receipt-paper-total">{formatCurrency(previewSaleSlip.amount, digitMode)}</div>
                <div className="receipt-paper-divider" />
                <div className="receipt-paper-footer">
                  {uiLang === "en" ? "Thank you, please come again!" : "ধন্যবাদ, আবার আসবেন!"}
                </div>
              </div>

              <div className="receipt-modal-actions">
                <button
                  type="button"
                  data-testid="slip-modal-print-btn"
                  onClick={async () => {
                    await printBridge.printSlip(previewSaleSlip, {
                      shopName,
                      subtitle: shopSubtitle,
                      phone: shopPhone,
                      paperWidth: receiptPaperWidth,
                    });
                  }}
                  className="btn-primary w-full justify-center py-2.5 text-base cursor-pointer"
                >
                  🖨️ {uiLang === "en" ? "Print Now" : "প্রিন্ট করুন"}
                </button>
                <button
                  type="button"
                  data-testid="slip-modal-rawbt-btn"
                  onClick={() => {
                    printBridge.printViaRawBT(previewSaleSlip, {
                      shopName,
                      subtitle: shopSubtitle,
                      phone: shopPhone,
                      paperWidth: receiptPaperWidth,
                    });
                    showToast(
                      uiLang === "en"
                        ? "Sent to RawBT! Keep the RawBT app active on your POS machine."
                        : "RawBT-তে প্রিন্ট পাঠানো হয়েছে! (মেশিনে RawBT অ্যাপ চালু রাখুন)",
                      "info"
                    );
                  }}
                  className="receipt-rawbt-btn"
                >
                  ⚡ {uiLang === "en" ? "Android POS Print (RawBT)" : "অ্যান্ড্রয়েড POS প্রিন্ট (RawBT)"}
                </button>
                <button
                  type="button"
                  data-testid="slip-modal-wa-btn"
                  onClick={() => {
                    const txt = printBridge.buildWhatsAppSlipText(previewSaleSlip, {
                      shopName,
                      subtitle: shopSubtitle,
                      phone: shopPhone,
                      paperWidth: receiptPaperWidth,
                    });
                    window.open(`https://api.whatsapp.com/send?text=${encodeURIComponent(txt)}`, "_blank");
                  }}
                  className="btn-secondary w-full justify-center py-2.5 cursor-pointer"
                >
                  💬 {uiLang === "en" ? "Send Receipt on WhatsApp" : "হোয়াটসঅ্যাপে রসিদ পাঠান"}
                </button>
              </div>
              <p className="receipt-modal-note">
                {uiLang === "en"
                  ? "Use 'Print Now' on PC/Chrome, or 'Android POS Print (RawBT)' for 1-tap 58mm thermal printing on Android POS devices."
                  : "পিসি বা Chrome-এ 'প্রিন্ট করুন' চাপুন; অ্যান্ড্রয়েড POS মেশিনে ১ ক্লিকে ৫৮মিমি প্রিন্টের জন্য RawBT অ্যাপ ব্যবহার করুন।"}
              </p>
            </div>
          </div>
        );
      })()}

      <datalist id="dsp-product-catalog-list">
        {productCatalog.map((item) => (
          <option key={item.key} value={item.name} />
        ))}
      </datalist>
    </div>
  );
}
