export const GAS_CODE_TEMPLATE = `/**
 * ডিজিটাল সার্ভিস পয়েন্ট / শোরুম - Google Apps Script Two-Way Sync Backend
 * Features:
 *  - সম্পূর্ণ নিরাপদ ও নিখুঁত টু-ওয়ে সিঙ্ক (মোবাইল + পিসি + গুগল শিট)
 *  - ইউজার রোল সাপোর্ট (ম্যানেজার vs অ্যাডমিন অডিট লগ)
 *  - অটোমেটিক "রোল_ও_নিয়মাবলী" গাইডলাইন শিট তৈরি
 *  - ০ বা ফাঁকা টাকার কোনো এন্ট্রি শিটে ঢুকবে না
 *  - শিট ব্লিংকিং সম্পূর্ণ বন্ধ (Read-only fast path + in-place clearContent)
 *  - "Sorry, it is not possible to delete all non-frozen rows" এরর সম্পূর্ণ মুক্ত
 */

function parseAmount(val) {
  // NaN/Infinity are still typeof "number" and must not pass through (see the
  // identical guard in src/lib/sync/normalize.ts's parseAmount for why).
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  var s = String(val || "").trim();
  var bnDigits = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];
  for (var i = 0; i < 10; i++) {
    s = s.split(bnDigits[i]).join(String(i));
  }
  s = s.replace(/[^0-9.]/g, "");
  return parseFloat(s) || 0;
}

function extractDateFromId(id) {
  var m = String(id || "").trim().match(/^(?:DUE-)?DSP-(\\d{2})(\\d{2})(\\d{2})-[SPD]/i);
  if (!m) return "";
  var year = 2000 + parseInt(m[1], 10);
  var month = parseInt(m[2], 10);
  var day = parseInt(m[3], 10);
  if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
    return year + "-" + m[2] + "-" + m[3];
  }
  return "";
}

function normalizeDate(d, recordId) {
  var idDate = extractDateFromId(recordId);
  if (idDate) return idDate;
  if (d === null || d === undefined || d === "") return "";
  if (typeof d === "number" && Number.isFinite(d) && d >= 25000 && d <= 100000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(d) * 86400000).toISOString().slice(0, 10);
  }
  if (Object.prototype.toString.call(d) === "[object Date]" && !isNaN(d.getTime())) {
    return Utilities.formatDate(d, "Asia/Dhaka", "yyyy-MM-dd");
  }
  var bn = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];
  var str = String(d).replace(/[০-৯]/g, function(ch) { return String(bn.indexOf(ch)); }).trim();
  if (/^\\d{4}-\\d{2}-\\d{2}$/.test(str)) return str;
  if (/^\\d{5}(\\.\\d+)?$/.test(str)) {
    var serial = parseFloat(str);
    if (serial >= 25000 && serial <= 100000) {
      return new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86400000).toISOString().slice(0, 10);
    }
  }
  var head = str.split(/[T\\s]/)[0];
  var candidate = /^\\d{1,4}[\\/\\-.]\\d{1,2}[\\/\\-.]\\d{1,4}$/.test(head) ? head : str;
  if (/^\\d{4}-\\d{2}-\\d{2}$/.test(candidate)) return candidate;
  var parts = candidate.split(/[\\/\\-.]/);
  if (parts.length === 3) {
    if (parts[0].length === 4) return parts[0] + "-" + ("0" + parts[1]).slice(-2) + "-" + ("0" + parts[2]).slice(-2);
    if (parts[2].length === 4) {
      var a = parseInt(parts[0], 10);
      var b = parseInt(parts[1], 10);
      if (a > 12) return parts[2] + "-" + ("0" + parts[1]).slice(-2) + "-" + ("0" + parts[0]).slice(-2);
      if (b > 12) return parts[2] + "-" + ("0" + parts[0]).slice(-2) + "-" + ("0" + parts[1]).slice(-2);
      return parts[2] + "-" + ("0" + parts[0]).slice(-2) + "-" + ("0" + parts[1]).slice(-2);
    }
  }
  var dt = new Date(candidate);
  if (!isNaN(dt.getTime())) {
    return Utilities.formatDate(dt, "Asia/Dhaka", "yyyy-MM-dd");
  }
  return str;
}

// Recognizes both canonical 24h output (HH:MM:SS) and legacy/Sheets-display AM/PM formats
// as "already normalized" so a value is never reformatted twice.
var ALREADY_NORMALIZED_TIME = /^([01]?\\d|2[0-3]):[0-5]\\d(:[0-5]\\d)?(\\s?[AP]M)?$/i;

function normalizeTime(t) {
  if (!t) return "";
  var str = String(t).trim();
  if (ALREADY_NORMALIZED_TIME.test(str)) return str;
  var d = new Date(str);
  if (!isNaN(d.getTime())) {
    return Utilities.formatDate(d, "Asia/Dhaka", "HH:mm:ss");
  }
  return str;
}

/**
 * সমস্ত শিট, হেডার ও 'রোল_ও_নিয়মাবলী' ট্যাব স্বয়ংক্রিয়ভাবে নিশ্চিত করার ফাংশন
 */
function ensureSheets(ss) {
  if (!ss) ss = SpreadsheetApp.getActiveSpreadsheet();

  // Sheet 1: দৈনিক ক্রয়, বিক্রি ও অবশিষ্ট স্টক
  var summarySheet = ss.getSheetByName("দৈনিক_ক্রয়_বিক্রয়_স্টক");
  if (!summarySheet) {
    summarySheet = ss.insertSheet("দৈনিক_ক্রয়_বিক্রয়_স্টক", 0);
    summarySheet.appendRow([
      "তারিখ", "মাল ক্রয় (৳)", "মাল বিক্রি (৳)", "অবশিষ্ট স্টক (৳)", "কাস্টমার সংখ্যা", "সর্বশেষ আপডেট"
    ]);
    summarySheet.getRange(1, 1, 1, 6)
      .setFontWeight("bold")
      .setBackground("#0f172a")
      .setFontColor("#ffffff");
    summarySheet.setFrozenRows(1);
  }

  // Sheet 2: লেনদেন বিস্তারিত লগ (অপারেটর কলাম সহ)
  var logSheet = ss.getSheetByName("লেনদেন_বিস্তারিত");
  if (!logSheet) {
    logSheet = ss.insertSheet("লেনদেন_বিস্তারিত", 1);
    logSheet.appendRow([
      "আইডি", "তারিখ", "সময়", "ধরন", "টাকার পরিমাণ", "কাস্টমার নং", "বিবরণ / নোট", "অপারেটর", "আপডেট সময়"
    ]);
    logSheet.getRange(1, 1, 1, 9)
      .setFontWeight("bold")
      .setBackground("#1e293b")
      .setFontColor("#f8fafc");
    logSheet.setFrozenRows(1);
  } else {
    // যদি আগে ৮ কলামের পুরনো শিট থাকে, তবে কলাম ৮ ও ৯ কে অপারেটর ও আপডেট সময় নিশ্চিত করা
    try {
      var headerVal = logSheet.getRange(1, 8).getValue();
      if (headerVal !== "অপারেটর") {
        logSheet.getRange(1, 8).setValue("অপারেটর");
        logSheet.getRange(1, 9).setValue("আপডেট সময়");
        logSheet.getRange(1, 1, 1, 9)
          .setFontWeight("bold")
          .setBackground("#1e293b")
          .setFontColor("#f8fafc");
        logSheet.setFrozenRows(1);
      }
    } catch(e) {}
  }

  // Sheet 3: ইউজার রোল ও সিস্টেম ব্যবহারের নীতিমালা
  var rulesSheet = ss.getSheetByName("রোল_ও_নিয়মাবলী");
  if (!rulesSheet) {
    rulesSheet = ss.insertSheet("রোল_ও_নিয়মাবলী", 2);
    rulesSheet.appendRow(["🏢 DSP ePOS - ইউজার রোল, নিরাপত্তা ও ব্যবহারের নির্দেশিকা"]);
    rulesSheet.appendRow(["বিষয়", "ম্যানেজার (Manager)", "অ্যাডমিন / মালিক (Admin)", "নিরাপত্তা ও নিয়মাবলী"]);

    var rulesData = [
      ["মূল দায়িত্ব", "ক্যাশ কাউন্টারে সেলস এন্ট্রি ও রসিদ প্রিন্ট", "সার্বিক নিয়ন্ত্রণ, মাল ক্রয়, হিসাব ও স্টক নিরীক্ষা", "দোকানের হিসাব স্বচ্ছ ও নিরাপদ রাখা"],
      ["বিক্রি এন্ট্রি (Sale)", "অনুমোদিত (কিবোর্ডের Enter দিয়ে দ্রুত বিক্রি)", "অনুমোদিত", "প্রতিটি বিক্রির পাশে অপারেটরের নাম রেকর্ড থাকবে"],
      ["বিক্রি ডিলিট (Delete)", "নিষিদ্ধ (মুছতে পারবে না)", "অনুমোদিত (অ্যাডমিন পাসওয়ার্ড দিয়ে ডিলিট)", "কর্মচারী যাতে ক্যাশ নিয়ে বিক্রি ভয়েড না করতে পারে"],
      ["মাল ক্রয় এন্ট্রি (Purchase)", "অনুমোদিত (ডিলিট করতে পারবে না)", "অনুমোদিত (পাসওয়ার্ড দিয়ে ডিলিট করতে পারবে)", "ম্যানেজার ক্রয় এন্ট্রি করতে পারবে কিন্তু মুছতে পারবে না"],
      ["মাসের হিসাব ও স্টক শিট", "লকড (দেখতে পারবে না)", "পূর্ণ প্রবেশাধিকার (দৈনিক ও মাসিক খতিয়ান)", "মালিক ব্যতীত ব্যবসায়িক মোট লাভ/স্টক তথ্য গোপন থাকবে"],
      ["গুগল শিট সিঙ্ক সেটিংস", "লকড (পরিবর্তন করতে পারবে না)", "পূর্ণ নিয়ন্ত্রণ (শিট লিংক ও দোকানের নাম বদল)", "সিঙ্ক সেটিংস ভুলক্রমে যাতে নষ্ট না হয়"],
      ["লগইন ও পাসওয়ার্ড নিয়ন্ত্রণ", "ম্যানেজার পাসওয়ার্ড দিয়ে লগইন (ডিফল্ট: 1122)", "অ্যাডমিন পাসওয়ার্ড দিয়ে লগইন (ডিফল্ট: 7788)", "পাসওয়ার্ড_ও_সেটিংস ট্যাব থেকে সরাসরি পাসওয়ার্ড বদলানো যায়"],
      ["মাসের শেষে ডাটা ক্লিয়ার", "কোনো অনুমতি নেই", "অ্যাডমিন পাসওয়ার্ড দিয়ে ফ্রেশ রিসেট", "পাসওয়ার্ড ছাড়া কোনো ডাটা মুছে ফেলা যাবে না"]
    ];

    for (var rd = 0; rd < rulesData.length; rd++) {
      rulesSheet.appendRow(rulesData[rd]);
    }

    rulesSheet.getRange(1, 1, 1, 4).merge().setFontWeight("bold").setFontSize(13).setBackground("#0f172a").setFontColor("#ffffff").setHorizontalAlignment("center");
    rulesSheet.getRange(2, 1, 1, 4).setFontWeight("bold").setFontSize(11).setBackground("#1e293b").setFontColor("#38bdf8").setHorizontalAlignment("center");
    rulesSheet.getRange(3, 1, rulesData.length, 4).setFontSize(10).setVerticalAlignment("middle");
    rulesSheet.getRange(3, 1, rulesData.length, 1).setFontWeight("bold").setBackground("#f1f5f9");
    rulesSheet.setColumnWidth(1, 180);
    rulesSheet.setColumnWidth(2, 260);
    rulesSheet.setColumnWidth(3, 280);
    rulesSheet.setColumnWidth(4, 300);
    rulesSheet.setRowHeights(1, rulesData.length + 2, 28);
  }

  // Sheet 4: ম্যানেজার ও অ্যাডমিন পাসওয়ার্ড নিয়ন্ত্রণ ট্যাব
  var settingsSheet = ss.getSheetByName("পাসওয়ার্ড_ও_সেটিংস");
  if (!settingsSheet) {
    settingsSheet = ss.insertSheet("পাসওয়ার্ড_ও_সেটিংস", 3);
    settingsSheet.appendRow(["🔐 DSP ePOS - ম্যানেজার ও অ্যাডমিন পাসওয়ার্ড নিয়ন্ত্রণ"]);
    settingsSheet.appendRow(["রোল / পদবি", "পাসওয়ার্ড / পিন", "নির্দেশিকা"]);
    settingsSheet.appendRow([
      "ম্যানেজার পাসওয়ার্ড (Manager)",
      "1122",
      "এই ঘরে (B3) নতুন পাসওয়ার্ড লিখলেই ৫ সেকেন্ডের মধ্যে সব মোবাইল ও পিসিতে ম্যানেজারের পাসওয়ার্ড বদলে যাবে"
    ]);
    settingsSheet.appendRow([
      "অ্যাডমিন পাসওয়ার্ড (Admin)",
      "7788",
      "এই ঘরে (B4) নতুন পাসওয়ার্ড লিখলেই ৫ সেকেন্ডের মধ্যে সব মোবাইল ও পিসিতে অ্যাডমিনের পাসওয়ার্ড বদলে যাবে"
    ]);

    settingsSheet.getRange(1, 1, 1, 3).merge().setFontWeight("bold").setFontSize(13).setBackground("#0f172a").setFontColor("#ffffff").setHorizontalAlignment("center");
    settingsSheet.getRange(2, 1, 1, 3).setFontWeight("bold").setFontSize(11).setBackground("#1e293b").setFontColor("#fbbf24").setHorizontalAlignment("center");
    settingsSheet.getRange(3, 1, 2, 1).setFontWeight("bold").setFontSize(11).setBackground("#f1f5f9").setVerticalAlignment("middle");
    settingsSheet.getRange("B3:B4").setNumberFormat("@").setFontWeight("bold").setFontSize(13).setBackground("#fef3c7").setFontColor("#0f172a").setHorizontalAlignment("center").setVerticalAlignment("middle");
    settingsSheet.getRange("B3").setValue("1122");
    settingsSheet.getRange("B4").setValue("7788");
    settingsSheet.getRange(3, 3, 2, 1).setFontSize(10).setFontColor("#334155").setVerticalAlignment("middle");
    settingsSheet.setColumnWidth(1, 240);
    settingsSheet.setColumnWidth(2, 180);
    settingsSheet.setColumnWidth(3, 210);
    settingsSheet.setColumnWidth(4, 420);
    settingsSheet.setRowHeights(1, 4, 32);
  }

  // পাসওয়ার্ড_ও_সেটিংস ট্যাবে মেনু ও মডিউল রিমোট কন্ট্রোল সেকশন নিশ্চিত করা (নতুন ও রানিং—উভয় শিটেই কাজ করবে)
  try {
    var featHeaderVal = String(settingsSheet.getRange("A6").getDisplayValue() || "").trim();
    if (!featHeaderVal) {
      settingsSheet.getRange("A6:D6").setValues([[
        "🎛️ মেনু / মডিউল কন্ট্রোল (সুপার অ্যাডমিন)",
        "স্ট্যাটাস (ON / OFF)",
        "ফিচার কোড (বদলাবেন না)",
        "নির্দেশিকা (ঘরে বসে ON/OFF লিখলেই ৫ সেকেন্ডে আপডেট হবে)"
      ]]);
      settingsSheet.getRange("A6:D6")
        .setFontWeight("bold")
        .setFontSize(11)
        .setBackground("#1e293b")
        .setFontColor("#38bdf8")
        .setHorizontalAlignment("center")
        .setVerticalAlignment("middle");

      var defaultFeatureRows = [
        ["মাল ক্রয় এন্ট্রি মেনু", "ON", "purchase_tab", "সব দোকানের জন্য সবসময় চালু — এখানে বদলালে কিছু হবে না"],
        ["মাসের হিসাব ও স্টক মেনু", "ON", "monthly_tab", "সব দোকানের জন্য সবসময় চালু — এখানে বদলালে কিছু হবে না"],
        ["বাকি খাতা (অ্যাড-অন ১)", "OFF", "addon_due_ledger", "নতুন মডিউল (ডিফল্ট OFF) — ক্লায়েন্ট নিলে ON লিখুন"],
        ["দৈনিক খরচ", "ON", "addon_expense", "সব দোকানের জন্য সবসময় চালু — এখানে বদলালে কিছু হবে না"],
        ["মাল্টি-কাউন্টার (অ্যাড-অন ৩)", "OFF", "addon_multi_counter", "নতুন মডিউল (ডিফল্ট OFF) — বড় শোরুমে ON লিখুন"],
        ["সেল কাউন্টারে পণ্যের নাম", "OFF", "counter_product_name", "বাই-ডিফল্ট OFF — ON করলে পণ্যের নাম লেখা ও পরে যোগ করা যাবে"],
        ["সেল কাউন্টারে পণ্যের ক্রয়মূল্য", "OFF", "counter_cost_price", "বাই-ডিফল্ট OFF — ON করলে ক্রয়মূল্য লেখা যাবে; লাভ শুধু অ্যাডমিন দেখবে"],
        ["পণ্যভিত্তিক মাল ক্রয় (অটো ক্রয়মূল্য)", "OFF", "purchase_itemized", "বাই-ডিফল্ট OFF — ON করলে মাল ক্রয়ে পণ্য, পিস ও দর দিয়ে সেলে অটো গড় ক্রয়মূল্য বসবে"],
        ["স্টক বিবরণ (মাস শুরুর স্টক তালিকা)", "OFF", "opening_stock_itemized", "বাই-ডিফল্ট OFF — ON করলে মাস শুরুর স্টকে এমআরপি ও ক্রয়মূল্য এবং পণ্যভিত্তিক স্টক বিবরণ দেখাবে"]
      ];
      settingsSheet.getRange(7, 1, defaultFeatureRows.length, 4).setValues(defaultFeatureRows);
      settingsSheet.getRange(7, 1, defaultFeatureRows.length, 1).setFontWeight("bold").setFontSize(10).setBackground("#f1f5f9").setVerticalAlignment("middle");
      settingsSheet.getRange(7, 2, defaultFeatureRows.length, 1).setNumberFormat("@").setFontWeight("bold").setFontSize(11).setHorizontalAlignment("center").setVerticalAlignment("middle");
      settingsSheet.getRange("B7:B8").setBackground("#dcfce7").setFontColor("#166534");
      settingsSheet.getRange("B9:B11").setBackground("#fee2e2").setFontColor("#991b1b");
      settingsSheet.getRange(7, 3, defaultFeatureRows.length, 1).setFontFamily("monospace").setFontSize(10).setFontColor("#475569").setHorizontalAlignment("center").setVerticalAlignment("middle");
      settingsSheet.getRange(7, 4, defaultFeatureRows.length, 1).setFontSize(10).setFontColor("#334155").setVerticalAlignment("middle");
      settingsSheet.setColumnWidth(1, 240);
      settingsSheet.setColumnWidth(2, 160);
      settingsSheet.setColumnWidth(3, 200);
      settingsSheet.setColumnWidth(4, 420);
      settingsSheet.setRowHeights(6, defaultFeatureRows.length + 1, 30);
    }
  } catch (e) {}

  // নিশ্চিত করা যাতে শিটে পর্যাপ্ত খালি রো থাকে
  if (logSheet.getMaxRows() < 100) {
    logSheet.insertRowsAfter(logSheet.getMaxRows(), 500);
  }
  if (summarySheet.getMaxRows() < 100) {
    summarySheet.insertRowsAfter(summarySheet.getMaxRows(), 500);
  }

  return { summarySheet: summarySheet, logSheet: logSheet, rulesSheet: rulesSheet, settingsSheet: settingsSheet };
}

/**
 * গুগল শিটের 'পাসওয়ার্ড_ও_সেটিংস' ট্যাব থেকে ম্যানেজার ও অ্যাডমিন পাসওয়ার্ড পড়া
 */
function readAuthConfig(settingsSheet) {
  var mPin = "1122";
  var aPin = "7788";
  try {
    if (settingsSheet) {
      var rawM = String(settingsSheet.getRange("B3").getDisplayValue() || "").trim();
      var rawA = String(settingsSheet.getRange("B4").getDisplayValue() || "").trim();
      if (rawM.length >= 4) mPin = rawM;
      if (rawA.length >= 4) aPin = rawA;
    }
  } catch (e) {}
  return { managerPin: mPin, adminPin: aPin };
}

/**
 * গুগল শিটের 'পাসওয়ার্ড_ও_সেটিংস' ট্যাব থেকে মেনু ও মডিউল ফ্ল্যাগ (ON/OFF) পড়া
 * যেকোনো নতুন রো (Row 7+) যোগ করলেও স্বয়ংক্রিয়ভাবে পড়ে নেবে।
 */
function readFeatureFlags(settingsSheet) {
  var flags = {
    purchase_tab: true,
    monthly_tab: true,
    addon_due_ledger: false,
    addon_expense: true,
    addon_multi_counter: false,
    counter_product_name: false,
    counter_cost_price: false,
    purchase_itemized: false,
    opening_stock_itemized: false
  };
  try {
    if (settingsSheet) {
      var lastRow = settingsSheet.getLastRow();
      if (lastRow >= 7) {
        var rows = settingsSheet.getRange(7, 1, lastRow - 6, 3).getDisplayValues();
        for (var i = 0; i < rows.length; i++) {
          var statusRaw = String(rows[i][1] || "").trim().toUpperCase();
          var key = String(rows[i][2] || "").trim();
          if (!key) continue;
          if (statusRaw === "ON" || statusRaw === "TRUE" || statusRaw === "YES" || statusRaw === "1" || statusRaw === "চালু") {
            flags[key] = true;
          } else if (statusRaw === "OFF" || statusRaw === "FALSE" || statusRaw === "NO" || statusRaw === "0" || statusRaw === "বন্ধ") {
            flags[key] = false;
          }
        }
      }
    }
  } catch (e) {}
  return flags;
}

/**
 * অ্যাপের সুপার অ্যাডমিন প্যানেল থেকে পাঠানো মেনু ফ্ল্যাগ (ON/OFF) গুগল শিটে সেভ করা
 */
function writeFeatureFlags(settingsSheet, incomingFlags) {
  if (!settingsSheet || !incomingFlags || typeof incomingFlags !== "object") return;
  try {
    var lastRow = Math.max(settingsSheet.getLastRow(), 6);
    var keyRowMap = {};
    if (lastRow >= 7) {
      var existing = settingsSheet.getRange(7, 1, lastRow - 6, 3).getDisplayValues();
      for (var i = 0; i < existing.length; i++) {
        var k = String(existing[i][2] || "").trim();
        if (k) keyRowMap[k] = 7 + i;
      }
    }

    var keys = Object.keys(incomingFlags);
    for (var j = 0; j < keys.length; j++) {
      var key = keys[j];
      var isOn = Boolean(incomingFlags[key]);
      var labelVal = isOn ? "ON" : "OFF";
      var bgColor = isOn ? "#dcfce7" : "#fee2e2";
      var txtColor = isOn ? "#166534" : "#991b1b";

      if (keyRowMap[key]) {
        settingsSheet
          .getRange(keyRowMap[key], 2)
          .setNumberFormat("@")
          .setValue(labelVal)
          .setBackground(bgColor)
          .setFontColor(txtColor)
          .setFontWeight("bold")
          .setHorizontalAlignment("center");
      } else {
        var newRow = Math.max(settingsSheet.getLastRow() + 1, 7);
        settingsSheet.getRange(newRow, 1, 1, 4).setValues([[
          key,
          labelVal,
          key,
          "অ্যাপ সুপার অ্যাডমিন থেকে সংযুক্ত"
        ]]);
        settingsSheet.getRange(newRow, 2)
          .setNumberFormat("@")
          .setBackground(bgColor)
          .setFontColor(txtColor)
          .setFontWeight("bold")
          .setHorizontalAlignment("center");
        keyRowMap[key] = newRow;
      }
    }
  } catch (e) {}
}

/**
 * এই ফাংশনটি Apps Script এডিটরে সরাসরি রান (Run ▶️) করা যায়
 */
function initialSetup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  ensureSheets(ss);
  SpreadsheetApp.flush();
}

/**
 * গুগল স্প্রেডশিট ওপেন বা রিফ্রেশ করলেই স্বয়ংক্রিয়ভাবে চলবে
 */
function onOpen() {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    ensureSheets(ss);
  } catch(e) {}
}

function doGet(e) {
  return ContentService.createTextOutput(
    JSON.stringify({
      status: "online",
      brand: "DSP ePOS Role-Based Sync Server",
      timestamp: new Date().toISOString()
    })
  ).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) {
    return ContentService.createTextOutput(
      JSON.stringify({ success: false, error: "সার্ভার ব্যস্ত, কিছুক্ষণ পর আবার চেষ্টা করুন।" })
    ).setMimeType(ContentService.MimeType.JSON);
  }

  try {
    if (!e || !e.postData || !e.postData.contents) {
      return ContentService.createTextOutput(
        JSON.stringify({ success: false, error: "খালি রিকোয়েস্ট" })
      ).setMimeType(ContentService.MimeType.JSON);
    }

    var request = JSON.parse(e.postData.contents);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheets = ensureSheets(ss);
    var summarySheet = sheets.summarySheet;
    var logSheet = sheets.logSheet;
    var settingsSheet = sheets.settingsSheet;
    var authConfig = readAuthConfig(settingsSheet);
    var featureFlags = readFeatureFlags(settingsSheet);

    var now = new Date().toISOString();

    // ০ক. সুপার অ্যাডমিন থেকে মেনু / মডিউল ফ্ল্যাগ (ON/OFF) আপডেট কমান্ড
    if (request.action === "UPDATE_FEATURES") {
      writeFeatureFlags(settingsSheet, request.featureFlags);
      SpreadsheetApp.flush();
      return ContentService.createTextOutput(
        JSON.stringify({
          success: true,
          message: "Feature flags updated in Google Sheet",
          serverTime: now,
          authConfig: authConfig,
          featureFlags: readFeatureFlags(settingsSheet)
        })
      ).setMimeType(ContentService.MimeType.JSON);
    }

    // ০. অ্যাপ থেকে পাসওয়ার্ড আপডেট কমান্ড
    if (request.action === "UPDATE_PASSWORDS") {
      var suppliedAdminPinUP = String(request.currentAdminPin || request.adminPin || "").trim();
      if (suppliedAdminPinUP !== String(authConfig.adminPin || "").trim()) {
        return ContentService.createTextOutput(
          JSON.stringify({ success: false, error: "ভুল অ্যাডমিন পাসওয়ার্ড! পাসওয়ার্ড পরিবর্তন করা যায়নি।" })
        ).setMimeType(ContentService.MimeType.JSON);
      }
      var newM = String(request.managerPin || "").trim();
      var newA = String(request.adminPin || "").trim();
      if (newM.length >= 4) {
        settingsSheet.getRange("B3").setNumberFormat("@").setValue(newM);
      }
      if (newA.length >= 4) {
        settingsSheet.getRange("B4").setNumberFormat("@").setValue(newA);
      }
      SpreadsheetApp.flush();
      return ContentService.createTextOutput(
        JSON.stringify({
          success: true,
          message: "Passwords updated in Google Sheet",
          serverTime: now,
          authConfig: readAuthConfig(settingsSheet),
          featureFlags: featureFlags
        })
      ).setMimeType(ContentService.MimeType.JSON);
    }

    // ১. সম্পূর্ণ ডাটা ক্লিয়ার করার কমান্ড (পাসওয়ার্ড_ও_সেটিংস ট্যাব নিরাপদ থাকবে)
    if (request.action === "CLEAR_ALL_DATA") {
      var suppliedAdminPinCA = String(request.adminPin || "").trim();
      if (suppliedAdminPinCA !== String(authConfig.adminPin || "").trim()) {
        return ContentService.createTextOutput(
          JSON.stringify({ success: false, error: "ভুল অ্যাডমিন পাসওয়ার্ড! ডাটা ক্লিয়ার করা যায়নি।" })
        ).setMimeType(ContentService.MimeType.JSON);
      }
      var maxLogCols = Math.max(9, logSheet.getLastColumn());
      var currentLogLastRow = logSheet.getLastRow();
      if (currentLogLastRow > 1) {
        logSheet.getRange(2, 1, currentLogLastRow - 1, maxLogCols).clearContent();
      }

      var maxSumCols = Math.max(6, summarySheet.getLastColumn());
      var currentSummaryLastRow = summarySheet.getLastRow();
      if (currentSummaryLastRow > 1) {
        summarySheet.getRange(2, 1, currentSummaryLastRow - 1, maxSumCols).clearContent();
      }

      var extraTabsToClear = [
        { name: "বাকি_খাতা", cols: 20 },
        { name: "খরচ_খাতা", cols: 8 },
        { name: "ক্যাশ_সামারী", cols: 8 }
      ];
      for (var et = 0; et < extraTabsToClear.length; et++) {
        var extraSheet = ss.getSheetByName(extraTabsToClear[et].name);
        if (extraSheet) {
          var extraLastRow = extraSheet.getLastRow();
          if (extraLastRow > 1) {
            extraSheet.getRange(2, 1, extraLastRow - 1, extraTabsToClear[et].cols).clearContent();
          }
        }
      }

      return ContentService.createTextOutput(
        JSON.stringify({
          success: true,
          message: "All data cleared successfully",
          serverTime: now,
          serverChanges: [],
          authConfig: authConfig,
          featureFlags: featureFlags
        })
      ).setMimeType(ContentService.MimeType.JSON);
    }

    // ২. ব্যাচ সিঙ্ক কমান্ড
    if (request.action === "BATCH_SYNC") {
      var mutations = request.mutations || [];

      // ক. রিড-অনলি মোড (যদি নতুন কোনো পরিবর্তন না থাকে)
      if (mutations.length === 0) {
        var logDataRange = logSheet.getDataRange();
        var logValues = logDataRange.getDisplayValues();
        var allServerRecords = [];

        for (var r = 1; r < logValues.length; r++) {
          var row = logValues[r];
          var rowId = String(row[0] || "").trim();
          var amt = parseAmount(row[4]);
          var dateStr = normalizeDate(row[1], rowId);

          if (!rowId || rowId === "undefined" || rowId === "null" || amt <= 0 || !dateStr) {
            continue;
          }

          var isPurchase = (row[3] === "মাল ক্রয়" || row[3] === "মাল ক্রয়" || row[3] === "PURCHASE");
          allServerRecords.push({
            id: rowId,
            date: dateStr,
            time: String(row[2] || ""),
            type: isPurchase ? "PURCHASE" : "SALE",
            amount: amt,
            serial_no: Number(row[5]) || 0,
            notes: String(row[6] || ""),
            operator: String(row[7] || (isPurchase ? "অ্যাডমিন" : "ম্যানেজার")),
            created_at: String(row[8] || now),
            updated_at: String(row[8] || now),
            is_deleted: 0
          });
        }

        allServerRecords.sort(function(a, b) {
          if (a.date !== b.date) return a.date.localeCompare(b.date);
          if (a.time !== b.time) return a.time.localeCompare(b.time);
          return (a.serial_no || 0) - (b.serial_no || 0);
        });

        return ContentService.createTextOutput(
          JSON.stringify({
            success: true,
            serverTime: now,
            serverChanges: allServerRecords,
            authConfig: authConfig,
            featureFlags: featureFlags
          })
        ).setMimeType(ContentService.MimeType.JSON);
      }

      // খ. মিউটেশন ফিল্টারিং ও প্রসেসিং
      var deleteIds = {};
      var upsertMap = {};

      mutations.forEach(function(m) {
        var recId = String(m.record_id || "").trim();
        if (!recId || recId === "undefined" || recId === "null") return;

        if (m.action === "DELETE") {
          deleteIds[recId] = true;
        } else {
          var payload = m.payload;
          while (typeof payload === "string") {
            try {
              payload = JSON.parse(payload);
            } catch (e) {
              break;
            }
          }
          if (payload && typeof payload === "object") {
            var pAmt = parseAmount(payload.amount);
            if (pAmt > 0) {
              payload.amount = pAmt;
              payload.__action = m.action || "INSERT";
              upsertMap[recId] = payload;
            }
          }
        }
      });

      // গ. গুগল শিটের বিদ্যমান ডাটা পড়া
      var logDataRange = logSheet.getDataRange();
      var logValues = logDataRange.getDisplayValues();
      var keptRows = [];
      var handledIds = {};

      for (var r = 1; r < logValues.length; r++) {
        var row = logValues[r];
        var rowId = String(row[0] || "").trim();
        var existingAmt = parseAmount(row[4]);
        var existingDate = normalizeDate(row[1], rowId);
        var existingTime = String(row[2] || "");

        if (!rowId || rowId === "undefined" || rowId === "null" || existingAmt <= 0 || !existingDate) {
          continue;
        }

        if (deleteIds[rowId]) {
          continue;
        }

        if (upsertMap[rowId]) {
          var up = upsertMap[rowId];
          var upAmt = parseAmount(up.amount);
          if (upAmt > 0) {
            var isPurch = (up.type === "PURCHASE" || up.type === "মাল ক্রয়" || up.type === "মাল ক্রয়");
            var op = String(up.operator || row[7] || (isPurch ? "অ্যাডমিন" : "ম্যানেজার"));
            keptRows.push([
              rowId,
              normalizeDate(up.date, rowId) || existingDate,
              normalizeTime(up.time) || existingTime,
              isPurch ? "মাল ক্রয়" : "বিক্রি",
              upAmt,
              Number(up.serial_no) || 0,
              String(up.notes || ""),
              op,
              now
            ]);
            handledIds[rowId] = true;
          }
        } else {
          var isPurchRow = (row[3] === "মাল ক্রয়" || row[3] === "মাল ক্রয়" || row[3] === "PURCHASE");
          var existingOp = String(row[7] || (isPurchRow ? "অ্যাডমিন" : "ম্যানেজার"));
          keptRows.push([
            rowId,
            existingDate,
            String(row[2] || ""),
            isPurchRow ? "মাল ক্রয়" : "বিক্রি",
            existingAmt,
            Number(row[5]) || 0,
            String(row[6] || ""),
            existingOp,
            String(row[8] || now)
          ]);
          handledIds[rowId] = true;
        }
      }

      // ঘ. নতুন ইনসার্ট হওয়া এন্ট্রি যোগ করা
      Object.keys(upsertMap).forEach(function(newId) {
        if (!handledIds[newId] && !deleteIds[newId] && upsertMap[newId].__action !== "UPDATE") {
          var p = upsertMap[newId];
          var amt = parseAmount(p.amount);
          if (amt <= 0) return;

          var dateStr = normalizeDate(p.date, newId) || normalizeDate(new Date());
          var isPurch = (p.type === "PURCHASE" || p.type === "মাল ক্রয়" || p.type === "মাল ক্রয়");
          var op = String(p.operator || (isPurch ? "অ্যাডমিন" : "ম্যানেজার"));

          keptRows.push([
            newId,
            dateStr,
            normalizeTime(p.time) || "00:00:00",
            isPurch ? "মাল ক্রয়" : "বিক্রি",
            amt,
            Number(p.serial_no) || 0,
            String(p.notes || ""),
            op,
            now
          ]);
        }
      });

      // ৪.১: সব লেনদেন নিখুঁতভাবে সাজানো
      keptRows.sort(function(a, b) {
        var d1 = String(a[1] || "");
        var d2 = String(b[1] || "");
        if (d1 !== d2) return d1.localeCompare(d2);

        var t1 = String(a[2] || "");
        var t2 = String(b[2] || "");
        if (t1 !== t2) return t1.localeCompare(t2);

        var s1 = Number(a[5]) || 0;
        var s2 = Number(b[5]) || 0;
        return s1 - s2;
      });

      // ৪.২: প্রতিটি দিনের জন্য একক ও ধারাবাহিক কাস্টমার সিরিয়াল (#১, #২, #৩...)
      var dayCustomerSeq = {};
      for (var k = 0; k < keptRows.length; k++) {
        var rowDate = String(keptRows[k][1] || "");
        var rowType = String(keptRows[k][3] || "");
        if (rowType === "বিক্রি") {
          if (!dayCustomerSeq[rowDate]) dayCustomerSeq[rowDate] = 0;
          dayCustomerSeq[rowDate]++;
          var currentSeq = dayCustomerSeq[rowDate];
          keptRows[k][5] = currentSeq;
          
          var noteVal = String(keptRows[k][6] || "").trim();
          if (!noteVal) {
            keptRows[k][6] = "কাস্টমার #" + currentSeq;
          } else if (/^কাস্টমার\\s*#\\d+/.test(noteVal) || noteVal === "কাস্টমার") {
            keptRows[k][6] = noteVal.replace(/^কাস্টমার(?:\\s*#\\d+)?/, "কাস্টমার #" + currentSeq);
          }
        }
      }

      // ঙ. "লেনদেন_বিস্তারিত" শিট আপডেট করা
      var maxLogCols = Math.max(9, logSheet.getLastColumn());
      var currentLogLastRow = logSheet.getLastRow();
      if (currentLogLastRow > 1) {
        logSheet.getRange(2, 1, currentLogLastRow - 1, maxLogCols).clearContent().setBackground(null).setFontWeight("normal");
      }

      if (keptRows.length > 0) {
        if (logSheet.getMaxRows() < keptRows.length + 5) {
          logSheet.insertRowsAfter(logSheet.getMaxRows(), keptRows.length + 50 - logSheet.getMaxRows());
        }
        var logRange = logSheet.getRange(2, 1, keptRows.length, 9);
        // তারিখ ও সময় কলামকে Plain Text (@) রাখা যাতে গুগল শিট কখনো মাস/দিন উল্টে না দেয়
        logSheet.getRange(2, 2, keptRows.length, 2).setNumberFormat("@");
        logSheet.getRange(2, 7, keptRows.length, 2).setNumberFormat("@");
        logRange.setValues(keptRows);

        // ১. প্রফেশনাল অ্যালাইনমেন্ট ও ফরম্যাটিং
        logSheet.getRange(2, 1, keptRows.length, 1).setFontFamily("Courier New").setHorizontalAlignment("center");
        logSheet.getRange(2, 2, keptRows.length, 2).setHorizontalAlignment("center");
        logSheet.getRange(2, 4, keptRows.length, 1).setHorizontalAlignment("center");
        logSheet.getRange(2, 5, keptRows.length, 1).setNumberFormat("৳#,##0.00").setHorizontalAlignment("right");
        logSheet.getRange(2, 6, keptRows.length, 1).setHorizontalAlignment("center");
        logSheet.getRange(2, 7, keptRows.length, 1).setHorizontalAlignment("left");
        logSheet.getRange(2, 8, keptRows.length, 1).setHorizontalAlignment("center").setFontWeight("bold");
        logSheet.getRange(2, 9, keptRows.length, 1).setHorizontalAlignment("center");

        // ২. জেব্রা স্ট্রাইপ ও অপারেটর হাইলাইট
        var logBgs = [];
        for (var y = 0; y < keptRows.length; y++) {
          var isPurchLog = (keptRows[y][3] === "মাল ক্রয়");
          var c = isPurchLog ? (y % 2 === 0 ? "#eff6ff" : "#dbeafe") : (y % 2 === 0 ? "#ffffff" : "#f8fafc");
          logBgs.push([c, c, c, c, c, c, c, c, c]);
        }
        logRange.setBackgrounds(logBgs);

        // ৩. কলামগুলোর প্রস্থ
        logSheet.setColumnWidth(1, 140);
        logSheet.setColumnWidth(2, 110);
        logSheet.setColumnWidth(3, 100);
        logSheet.setColumnWidth(4, 90);
        logSheet.setColumnWidth(5, 130);
        logSheet.setColumnWidth(6, 100);
        logSheet.setColumnWidth(7, 180);
        logSheet.setColumnWidth(8, 120);
        logSheet.setColumnWidth(9, 160);
      }

      // চ. "দৈনিক_ক্রয়_বিক্রয়_স্টক" শিট স্বয়ংক্রিয়ভাবে হিসাব করা
      var dateMap = {};

      keptRows.forEach(function(row) {
        var d = String(row[1]);
        if (!d) return;
        var type = String(row[3]);
        var amt = parseAmount(row[4]);

        if (!dateMap[d]) {
          dateMap[d] = { purchase: 0, sale: 0, count: 0 };
        }

        if (type === "মাল ক্রয়") {
          dateMap[d].purchase += amt;
        } else if (type === "বিক্রি") {
          dateMap[d].sale += amt;
          dateMap[d].count += 1;
        }
      });

      var sortedDates = Object.keys(dateMap).sort();
      var runningStock = 0;
      var totalPurchAll = 0;
      var totalSaleAll = 0;
      var totalCustAll = 0;
      var summaryRows = [];

      sortedDates.forEach(function(d) {
        var item = dateMap[d];
        runningStock += (item.purchase - item.sale);
        totalPurchAll += item.purchase;
        totalSaleAll += item.sale;
        totalCustAll += item.count;

        summaryRows.push([
          d,
          item.purchase,
          item.sale,
          runningStock,
          item.count,
          new Date().toLocaleTimeString("en-US", { timeZone: "Asia/Dhaka" })
        ]);
      });

      // গ্র্যান্ড টোটাল সামারি রো
      var hasSummaryData = summaryRows.length > 0;
      if (hasSummaryData) {
        summaryRows.push([
          "মোট সর্বমোট হিসাব",
          totalPurchAll,
          totalSaleAll,
          runningStock,
          totalCustAll,
          "সার্বিক ব্যালেন্স"
        ]);
      }

      var maxSumCols = Math.max(6, summarySheet.getLastColumn());
      var currentSummaryLastRow = summarySheet.getLastRow();
      if (currentSummaryLastRow > 1) {
        summarySheet.getRange(2, 1, currentSummaryLastRow - 1, maxSumCols).clearContent().setBackground(null).setFontWeight("normal");
      }

      if (summaryRows.length > 0) {
        if (summarySheet.getMaxRows() < summaryRows.length + 5) {
          summarySheet.insertRowsAfter(summarySheet.getMaxRows(), summaryRows.length + 50 - summarySheet.getMaxRows());
        }
        var sumRange = summarySheet.getRange(2, 1, summaryRows.length, 6);
        summarySheet.getRange(2, 1, summaryRows.length, 1).setNumberFormat("@");
        sumRange.setValues(summaryRows);

        summarySheet.getRange(2, 1, summaryRows.length, 1).setHorizontalAlignment("center");
        summarySheet.getRange(2, 2, summaryRows.length, 3).setNumberFormat("৳#,##0.00").setHorizontalAlignment("right");
        summarySheet.getRange(2, 5, summaryRows.length, 2).setHorizontalAlignment("center");

        var sumBgs = [];
        for (var z = 0; z < summaryRows.length - 1; z++) {
          var bg = (z % 2 === 0) ? "#ffffff" : "#f8fafc";
          sumBgs.push([bg, bg, bg, bg, bg, bg]);
        }
        sumBgs.push(["#e2e8f0", "#e2e8f0", "#e2e8f0", "#e2e8f0", "#e2e8f0", "#e2e8f0"]);
        sumRange.setBackgrounds(sumBgs);

        summarySheet.getRange(summaryRows.length + 1, 1, 1, 6).setFontWeight("bold");

        summarySheet.setColumnWidth(1, 120);
        summarySheet.setColumnWidth(2, 140);
        summarySheet.setColumnWidth(3, 140);
        summarySheet.setColumnWidth(4, 160);
        summarySheet.setColumnWidth(5, 120);
        summarySheet.setColumnWidth(6, 140);
      }

      // ছ. রেসপন্স তৈরি
      var allServerRecords = keptRows.map(function(row) {
        var isPurch = (row[3] === "মাল ক্রয়" || row[3] === "PURCHASE");
        return {
          id: String(row[0]),
          date: String(row[1]),
          time: String(row[2]),
          type: isPurch ? "PURCHASE" : "SALE",
          amount: parseAmount(row[4]),
          serial_no: Number(row[5]) || 0,
          notes: String(row[6] || ""),
          operator: String(row[7] || (isPurch ? "অ্যাডমিন" : "ম্যানেজার")),
          created_at: String(row[8] || now),
          updated_at: String(row[8] || now),
          is_deleted: 0
        };
      });

      return ContentService.createTextOutput(
        JSON.stringify({
          success: true,
          serverTime: now,
          serverChanges: allServerRecords,
          authConfig: authConfig,
          featureFlags: featureFlags
        })
      ).setMimeType(ContentService.MimeType.JSON);
    }

    return ContentService.createTextOutput(
      JSON.stringify({ success: false, error: "অজানা কমান্ড" })
    ).setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    return ContentService.createTextOutput(
      JSON.stringify({ success: false, error: err.toString() })
    ).setMimeType(ContentService.MimeType.JSON);
  } finally {
    lock.releaseLock();
  }
}
`;
