// Full "daily closing summary" text for the WhatsApp button under the sales counter.
// Pure function (no DB / DOM) so it can be unit-tested. Add-on sections (baki khata,
// daily expense / cash drawer) appear only when that add-on is ON for the shop.
import { formatCurrency, formatCustomerCount, type DigitMode, type UiLang } from "@/lib/i18n";
import { handCashFromData, entryKind, parseOutText } from "@/lib/expense";
import { remainingOf, normalizePaymentAt } from "@/lib/due-ledger";

const round2 = (n: number) => {
  const r = Math.round((n + Number.EPSILON) * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
};

interface Money { amount: number }
interface ExpenseLike { id: string; description: string; amount: number; date: string; created_at: string }
interface DueLike { amount: number; name: string; date: string; payments: { amount: number; at: string }[] }

export interface DailyReportInput {
  shopName: string;
  shopSubtitle?: string;
  today: string; // YYYY-MM-DD
  digits: DigitMode;
  lang: UiLang;
  sales: Money[];
  purchases: Money[];
  remainingStock: number;
  openingStock?: number; // month's opening stock (MRP)
  salesByDate?: { date: string; total: number }[]; // every day's total sales (for the running হ্যান্ড ক্যাশ)
  dueOn: boolean;
  expenseOn: boolean;
  dues: DueLike[];
  expenses: ExpenseLike[];
}

const MAX_LINES = 15; // keep the message a sensible length

export function buildDailyReport(i: DailyReportInput): string {
  const en = i.lang === "en";
  const L = (bn: string, e: string) => (en ? e : bn);
  const m = (n: number) => formatCurrency(n, i.digits);
  const sum = (xs: Money[]) => xs.reduce((a, x) => a + x.amount, 0);

  const parts = i.today.split("-");
  const date = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : i.today;
  const bar = "━━━━━━━━━━━━━━━━━━━━";

  const totalSale = sum(i.sales);
  const totalPurchase = sum(i.purchases);

  const lines: string[] = [
    `📊 *${L("দৈনিক হিসাব ক্লোজিং রিপোর্ট", "Daily Closing Report")}*`,
    `🏪 *${i.shopName}*${i.shopSubtitle ? ` (${i.shopSubtitle})` : ""}`,
    `📅 *${L("তারিখ", "Date")}:* ${date}`,
    bar,
    `💰 *${L("আজকের মোট বিক্রি", "Total Sales")}:* ${m(totalSale)}`,
  ];

  // ---- baki khata ----
  const dueSalesToday = i.dueOn ? i.dues.filter((d) => d.date === i.today).reduce((a, d) => a + d.amount, 0) : 0;
  const collectedToday = i.dueOn
    ? i.dues.reduce((a, d) => a + d.payments.filter((p) => normalizePaymentAt(p.at).startsWith(i.today)).reduce((x, p) => x + p.amount, 0), 0)
    : 0;
  if (i.dueOn) {
    const outstanding = i.dues.reduce((a, d) => a + remainingOf(d.amount, d.payments), 0);
    lines.push(
      `   💵 ${L("নগদ বিক্রি", "Cash sales")}: ${m(round2(totalSale - dueSalesToday))}`,
      `   📒 ${L("বাকি বিক্রি", "Credit (baki) sales")}: ${m(dueSalesToday)}`,
      `   ✅ ${L("আজ বাকি আদায়", "Baki collected today")}: ${m(collectedToday)}`,
      `   📕 ${L("এখনো মোট বাকি (সব দিনের)", "Total baki still due (all days)")}: ${m(outstanding)}`
    );
  }

  // ---- expense + cash drawer ----
  if (i.expenseOn) {
    const todays = i.expenses.filter((x) => x.date === i.today);
    const expenseList = todays.filter((x) => entryKind(x.id) === "EXPENSE");
    const outList = todays.filter((x) => entryKind(x.id) === "OUT");
    const retList = todays.filter((x) => entryKind(x.id) === "RETURN");
    const totalExpense = round2(sum(expenseList));
    const outToday = round2(sum(outList));
    const returned = round2(sum(retList));
    const stillOutside = round2(
      sum(i.expenses.filter((x) => entryKind(x.id) === "OUT")) - sum(i.expenses.filter((x) => entryKind(x.id) === "RETURN"))
    );

    // দোকান শুরুর হ্যান্ড ক্যাশ = নগদ ক্যাশ + পাওনা থেকে পরিশোধ হওয়া টাকা (never reset); আজকের ক্যাশ /
    // আজকের হ্যান্ড ক্যাশ are today only — the same rules as the ক্যাশ সামারী page
    const { openingCash, totalOpening, receivableTotal, receivableRemaining, receivablePaid } = handCashFromData({
      entries: i.expenses,
      salesByDate: i.salesByDate ?? [{ date: i.today, total: totalSale }],
      dues: i.dueOn ? i.dues : [],
      dueOn: i.dueOn,
    });

    const shopHandCash = Math.round((openingCash + receivablePaid + Number.EPSILON) * 100) / 100;
    const todayCash = Math.round((totalSale - totalExpense + Number.EPSILON) * 100) / 100;
    const todayHandCash = Math.round((todayCash - dueSalesToday + collectedToday - outToday + returned + Number.EPSILON) * 100) / 100;

    // cash-out rows read "নাম ‖ বিবরণ" → show "নাম — বিবরণ"
    const label = (x: ExpenseLike) => {
      if (entryKind(x.id) !== "OUT") return x.description || "-";
      const { name, detail } = parseOutText(x.description);
      return [name, detail].filter(Boolean).join(" — ") || "-";
    };
    const listBlock = (title: string, rows: ExpenseLike[]) => {
      if (rows.length === 0) return [] as string[];
      const shown = rows.slice(0, MAX_LINES).map((x) => `   • ${label(x)}: ${m(x.amount)}`);
      if (rows.length > MAX_LINES) shown.push(`   … ${L(`আরও ${rows.length - MAX_LINES} টি`, `and ${rows.length - MAX_LINES} more`)}`);
      return [title, ...shown];
    };

    lines.push(
      bar,
      `🏦 *${L("দোকান শুরুর ক্যাশ", "Shop Opening Cash")}:* ${m(totalOpening)}`,
      ...(receivableTotal > 0 ? [`   ${L("এখনো পাওনা (শুরুর)", "Opening receivables still due")}: ${m(receivableRemaining)}`] : []),
      `🗄️ *${L("দোকান শুরুর হ্যান্ড ক্যাশ", "Shop Opening Hand Cash")}:* ${m(shopHandCash)}`,
      `   ${L("নগদ", "Cash")} ${m(openingCash)} + ${L("পরিশোধিত পাওনা", "receivable paid")} ${m(receivablePaid)}`,
      `🧾 *${L("আজকের মোট খরচ", "Total Expenses")}:* ${m(totalExpense)}`,
      ...listBlock(`${L("খরচের বিবরণ", "Expense details")}:`, expenseList),
      bar,
      `📤 *${L("ক্যাশ সামারী — আজ বের হয়েছে", "Cash Summary — out today")}:* ${m(outToday)}`,
      ...listBlock(`${L("বিবরণ", "Details")}:`, outList),
      `📥 *${L("আজ ফেরত এসেছে", "Received back today")}:* ${m(returned)}`,
      ...listBlock(`${L("বিবরণ", "Details")}:`, retList),
      `⏳ ${L("এখনো পাওনা (সব দিনের)", "Still to receive (all days)")}: ${m(stillOutside)}`,
      `💵 *${L("আজকের ক্যাশ", "Today's Cash")}:* ${m(todayCash)}`,
      `🗄️ *${L("আজকের হ্যান্ড ক্যাশ", "Today's Hand Cash")}:* ${m(todayHandCash)}`
    );
  }

  lines.push(
    bar,
    `📦 *${L("আজকের পণ্য ক্রয়", "Total Purchases")}:* ${m(totalPurchase)}`,
    `👥 *${L("মোট কাস্টমার", "Total Customers")}:* ${formatCustomerCount(i.sales.length, i.digits, i.lang)}`,
    ...(i.openingStock !== undefined ? [`🏁 *${L("শুরুর স্টক MRP", "Opening Stock (MRP)")}:* ${m(i.openingStock)}`] : []),
    `📈 *${L("বর্তমান অবশিষ্ট স্টক", "Remaining Stock")}:* ${m(i.remainingStock)}`,
    bar,
    `✅ *${i.shopName} ePOS System*`
  );
  return lines.join("\n");
}
