import { describe, it, expect } from "vitest";
import { buildDailyReport, type DailyReportInput } from "@/lib/daily-report";

const T = "2026-12-12";
const base: DailyReportInput = {
  shopName: "টেস্ট দোকান", shopSubtitle: "", today: T, digits: "en", lang: "bn",
  sales: [{ amount: 60000 }, { amount: 40000 }], purchases: [{ amount: 7000 }], remainingStock: 123,
  dueOn: false, expenseOn: false, dues: [], expenses: [],
};
const ex = (id: string, description: string, amount: number, date = T, at = "2026-12-12T01:00:00.000Z") =>
  ({ id, description, amount, date, created_at: at });

describe("buildDailyReport", () => {
  it("both add-ons OFF: classic summary only, no baki / cash / drawer sections", () => {
    const r = buildDailyReport(base);
    expect(r).toContain("আজকের মোট বিক্রি");
    expect(r).toContain("আজকের পণ্য ক্রয়");
    expect(r).toContain("মোট কাস্টমার");
    expect(r).not.toContain("বাকি");
    expect(r).not.toContain("ড্রয়ার");
    expect(r).not.toContain("খরচ");
  });

  it("expense ON (no baki): 100000 sale, 20000 expense, 2000 opening, 10000 bKash out → hand cash 72000", () => {
    const r = buildDailyReport({
      ...base, expenseOn: true,
      expenses: [
        ex("OPN-1", "শুরুর ক্যাশ", 2000),
        ex("EXP-1", "দোকান ভাড়া", 15000), ex("EXP-2", "চা-নাস্তা", 5000),
        ex("OUT-1", "মালিক ‖ বিকাশে নিলেন", 10000),
        ex("OUT-0", "আগের দিনের", 5000, "2026-12-11"),
      ],
    });
    expect(r).toContain("শুরুর ক্যাশ:* ৳2,000");
    expect(r).toContain("আজকের মোট খরচ:* ৳20,000");
    expect(r).toContain("• দোকান ভাড়া: ৳15,000");
    expect(r).toContain("• চা-নাস্তা: ৳5,000");
    expect(r).toContain("আজ বের হয়েছে:* ৳10,000");
    expect(r).toContain("• মালিক — বিকাশে নিলেন: ৳10,000");
    expect(r).toContain("দোকান শুরুর হ্যান্ড ক্যাশ:* ৳2,000"); // নগদ 2000 + paid পাওনা 0
    expect(r).toContain("আজকের ক্যাশ:* ৳80,000"); // 100000 − 20000
    expect(r).toContain("আজকের হ্যান্ড ক্যাশ:* ৳70,000"); // 80000 − 10000
    expect(r).toContain("এখনো পাওনা (সব দিনের): ৳15,000"); // 10000 today + 5000 yesterday
    expect(r).not.toContain("আগের দিনের"); // old-day details stay out of today's lines
    expect(r).toContain("আজকের পণ্য ক্রয়:* ৳7,000"); // purchase never touches cash
  });

  it("baki ON + expense ON: credit not in cash, collection is", () => {
    const r = buildDailyReport({
      ...base, sales: [{ amount: 10000 }], dueOn: true, expenseOn: true,
      dues: [
        { name: "করিম", amount: 2000, date: T, payments: [] },
        { name: "রহিম", amount: 1000, date: "2026-12-10", payments: [{ amount: 500, at: `${T} 09:00:00` }] },
      ],
      expenses: [ex("OPN-1", "x", 500), ex("EXP-1", "y", 300)],
    });
    expect(r).toContain("নগদ বিক্রি: ৳8,000");
    expect(r).toContain("বাকি বিক্রি: ৳2,000");
    expect(r).toContain("আজ বাকি আদায়: ৳500");
    expect(r).toContain("এখনো মোট বাকি (সব দিনের): ৳2,500"); // 2000 + (1000-500)
    expect(r).toContain("আজকের হ্যান্ড ক্যাশ:* ৳8,200"); // 8000 cash sales + 500 collected − 300
  });

  it("hand cash carries over: yesterday's sales / expenses / cash-out still count today", () => {
    const r = buildDailyReport({
      ...base, expenseOn: true, sales: [{ amount: 1000 }], openingStock: 5000,
      salesByDate: [{ date: "2026-12-10", total: 4000 }, { date: "2026-12-11", total: 3000 }, { date: T, total: 1000 }],
      expenses: [
        ex("OPN-1", "x", 2000, "2026-12-10"),
        ex("EXP-1", "ভাড়া", 500, "2026-12-11"),
        ex("OUT-1", "মালিক ‖ বিকাশ", 1500, "2026-12-11"),
        ex("RET-1.1", "মালিক", 400, T),
      ],
    });
    expect(r).toContain("আজকের হ্যান্ড ক্যাশ:* ৳1,400"); // today only: sale 1000 + 400 that came back (earlier days are not in it)
    expect(r).toContain("দোকান শুরুর হ্যান্ড ক্যাশ:* ৳2,000");
    expect(r).toContain("আজ ফেরত এসেছে:* ৳400");
    expect(r).toContain("শুরুর স্টক MRP:* ৳5,000");
  });

  it("the owner's example: নগদ 500000 + পাওনা থেকে পরিশোধ 50000 = 550000 (never 551300); today 1300", () => {
    const r = buildDailyReport({
      ...base, expenseOn: true, sales: [{ amount: 1500 }],
      salesByDate: [{ date: T, total: 1500 }],
      expenses: [
        ex("OPN-1", "x", 500000, "2026-12-10"),
        ex("RCV-m", "মাসুদ সাহেব", 100000, "2026-12-10"),
        ex("RCP-m.1", "মাসুদ সাহেব", 50000, T),
        ex("EXP-1", "চা", 100),
        ex("OUT-1", "মালিক", 100),
      ],
    });
    expect(r).toContain("দোকান শুরুর হ্যান্ড ক্যাশ:* ৳5,50,000");
    expect(r).toContain("আজকের ক্যাশ:* ৳1,400"); // 1500 − 100
    expect(r).toContain("আজকের হ্যান্ড ক্যাশ:* ৳1,300"); // 1400 − 100
    expect(r).not.toContain("5,51,300");
    expect(r).not.toContain("আজ ফেরত এসেছে:* ৳50,000"); // a পাওনা payment is not "ফেরত"
  });

  it("baki ON only: baki lines, but no cash / drawer lines", () => {
    const r = buildDailyReport({ ...base, dueOn: true, dues: [{ name: "ক", amount: 1000, date: T, payments: [] }] });
    expect(r).toContain("বাকি বিক্রি: ৳1,000");
    expect(r).not.toContain("ড্রয়ার");
  });

  it("English labels and long lists are capped", () => {
    const many = Array.from({ length: 20 }, (_, k) => ex(`EXP-${k}`, `item${k}`, 10));
    const r = buildDailyReport({ ...base, lang: "en", expenseOn: true, expenses: many });
    expect(r).toContain("Total Expenses:* ৳200");
    expect(r).toContain("and 5 more");
    expect(r).toContain("Hand Cash");
  });
});
