import { ESCPOSEncoder } from "./escpos-encoder";
import { TransactionRecord, DailySummaryRow } from "../db/types";
import { escapeHtml } from "../sanitize";
import { parseSaleMeta } from "../sale-meta";

export type ReceiptPaperWidth = "58mm" | "80mm";

export interface ReceiptProfile {
  shopName?: string;
  subtitle?: string;
  phone?: string;
  paperWidth?: ReceiptPaperWidth;
}

class PrintBridge {
  private serialPort: any = null;

  async connectHardwarePrinter(): Promise<boolean> {
    if (typeof navigator === "undefined" || !("serial" in navigator)) {
      alert("Web Serial API is not supported in this browser. Use Chrome or Edge on Desktop/Android.");
      return false;
    }

    try {
      this.serialPort = await (navigator as any).serial.requestPort();
      await this.serialPort.open({ baudRate: 9600 });
      return true;
    } catch (e) {
      console.warn("[PrintBridge] Hardware printer connection cancelled:", e);
      return false;
    }
  }

  isHardwareConnected(): boolean {
    return this.serialPort !== null;
  }

  buildSlipEscPosBytes(record: TransactionRecord, profile?: ReceiptProfile): Uint8Array {
    const sName = profile?.shopName || "ডিজিটাল সার্ভিস পয়েন্ট";
    const sSub = profile?.subtitle || "DSP ePOS সেলস রসিদ";
    const sPhone = profile?.phone ? `মোবাইল: ${profile.phone}` : "";
    const meta = parseSaleMeta(record.notes);
    const colWidth = profile?.paperWidth === "80mm" ? 42 : 32;

    const encoder = new ESCPOSEncoder();
    encoder
      .init()
      .alignCenter()
      .bold(true)
      .doubleSize(true)
      .text(sName)
      .doubleSize(false)
      .bold(false)
      .text(sSub);

    if (sPhone) {
      encoder.text(sPhone);
    }

    encoder
      .line("=", colWidth)
      .alignLeft()
      .twoColumn(`কাস্টমার নং: #${record.serial_no}`, record.time, colWidth)
      .twoColumn("তারিখ:", record.date, colWidth);

    if (meta.productName) {
      const qtySuffix = meta.quantity > 1 ? ` (×${meta.quantity})` : "";
      encoder.twoColumn("পণ্য:", `${meta.productName}${qtySuffix}`, colWidth);
    }

    encoder
      .line("-", colWidth)
      .bold(true)
      .doubleSize(true)
      .alignCenter()
      .text(`৳${record.amount.toFixed(2)}`)
      .doubleSize(false)
      .bold(false)
      .line("=", colWidth)
      .text("ধন্যবাদ, আবার আসবেন!")
      .feed(3)
      .cut();

    return encoder.encode();
  }

  buildRawBTUrl(record: TransactionRecord, profile?: ReceiptProfile): string {
    const bytes = this.buildSlipEscPosBytes(record, profile);
    let base64 = "";
    if (typeof btoa === "function") {
      let binary = "";
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      base64 = btoa(binary);
    } else if (typeof Buffer !== "undefined") {
      base64 = Buffer.from(bytes).toString("base64");
    }
    return `rawbt:base64,${base64}`;
  }

  printViaRawBT(record: TransactionRecord, profile?: ReceiptProfile): string {
    const url = this.buildRawBTUrl(record, profile);
    if (typeof document !== "undefined") {
      const link = document.createElement("a");
      link.href = url;
      link.rel = "noopener";
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
    return url;
  }

  buildWhatsAppSlipText(record: TransactionRecord, profile?: ReceiptProfile): string {
    const sName = profile?.shopName || "ডিজিটাল সার্ভিস পয়েন্ট";
    const sSub = profile?.subtitle ? `${profile.subtitle}\n` : "";
    const sPhone = profile?.phone ? `📞 ${profile.phone}\n` : "";
    const meta = parseSaleMeta(record.notes);
    const qtySuffix = meta.quantity > 1 ? ` (×${meta.quantity})` : "";
    const productLine = meta.productName ? `🏷️ পণ্য: ${meta.productName}${qtySuffix}\n` : "";

    return (
      `🧾 *${sName}*\n` +
      sSub +
      sPhone +
      `----------------\n` +
      `কাস্টমার নং: #${record.serial_no}\n` +
      `📅 তারিখ: ${record.date}\n` +
      `🕒 সময়: ${record.time}\n` +
      productLine +
      `----------------\n` +
      `💰 *মোট বিল: ৳${record.amount.toFixed(2)}*\n` +
      `----------------\n` +
      `ধন্যবাদ, আবার আসবেন!`
    );
  }

  async printSlip(record: TransactionRecord, profile?: ReceiptProfile): Promise<void> {
    // 1. Direct Thermal Hardware Printer (PC Web Serial)
    if (this.serialPort) {
      try {
        const rawData = this.buildSlipEscPosBytes(record, profile);
        const writer = this.serialPort.writable.getWriter();
        await writer.write(rawData);
        writer.releaseLock();
        return;
      } catch (err) {
        console.warn("[PrintBridge] Hardware print fallback to CSS print:", err);
      }
    }

    // 2. High-Speed CSS Print Fallback
    this.printViaCSS(record, profile);
  }

  private printViaCSS(record: TransactionRecord, profile?: ReceiptProfile) {
    if (typeof document === "undefined") return;
    const widthCls = profile?.paperWidth === "80mm" ? "print-receipt-80mm" : "print-receipt-58mm";
    profile = profile
      ? {
          shopName: escapeHtml(profile.shopName),
          subtitle: escapeHtml(profile.subtitle),
          phone: escapeHtml(profile.phone),
          paperWidth: profile.paperWidth,
        }
      : profile;

    const sName = profile?.shopName || "ডিজিটাল সার্ভিস পয়েন্ট";
    const sSub = profile?.subtitle || "DSP ePOS সেলস রসিদ";
    const sPhone = profile?.phone ? `<div class="text-center text-xs text-slate-600">${profile.phone}</div>` : "";
    const meta = parseSaleMeta(record.notes);
    const qtySuffix = meta.quantity > 1 ? ` (×${meta.quantity})` : "";
    const productLine = meta.productName
      ? `<div class="flex-between"><span>পণ্য:</span><span class="font-bold">${escapeHtml(meta.productName)}${qtySuffix}</span></div>`
      : "";

    let mount = document.getElementById("epos-print-mount");
    if (!mount) {
      mount = document.createElement("div");
      mount.id = "epos-print-mount";
      document.body.appendChild(mount);
    }

    mount.innerHTML = `
      <div class="print-receipt-container ${widthCls}">
        <div class="text-center font-bold text-xl">${sName}</div>
        <div class="text-center text-xs">${sSub}</div>
        ${sPhone}
        <div class="print-divider">================================</div>
        <div class="flex-between"><span>কাস্টমার নং:</span><span class="font-bold">#${record.serial_no}</span></div>
        <div class="flex-between"><span>তারিখ:</span><span>${escapeHtml(record.date)}</span></div>
        <div class="flex-between"><span>সময়:</span><span>${escapeHtml(record.time)}</span></div>
        ${productLine}
        <div class="print-divider">--------------------------------</div>
        <div class="text-center font-bold text-2xl my-2">৳${record.amount.toFixed(2)}</div>
        <div class="print-divider">================================</div>
        <div class="text-center text-xs mt-2">ধন্যবাদ, আবার আসবেন!</div>
      </div>
    `;

    window.print();
  }

  // "বাকি পরিশোধ রসিদ" — receipt given to a customer who has just paid off a due.
  printDueReceipt(
    info: { name: string; amount: number; dueDate: string; paidAt: string; total: number; paidSoFar: number; remaining: number },
    profile?: ReceiptProfile
  ) {
    if (typeof document === "undefined") return;
    const widthCls = profile?.paperWidth === "80mm" ? "print-receipt-80mm" : "print-receipt-58mm";
    const sName = escapeHtml(profile?.shopName || "ডিজিটাল সার্ভিস পয়েন্ট");
    const sPhone = profile?.phone ? `<div class="text-center text-xs">${escapeHtml(profile.phone)}</div>` : "";

    let mount = document.getElementById("epos-print-mount");
    if (!mount) {
      mount = document.createElement("div");
      mount.id = "epos-print-mount";
      document.body.appendChild(mount);
    }
    mount.innerHTML = `
      <div class="print-receipt-container ${widthCls}">
        <div class="text-center font-bold text-xl">${sName}</div>
        <div class="text-center text-xs">বাকি পরিশোধ রসিদ</div>
        ${sPhone}
        <div class="print-divider">================================</div>
        <div class="flex-between"><span>ক্রেতা:</span><span class="font-bold">${escapeHtml(info.name)}</span></div>
        <div class="flex-between"><span>বাকির তারিখ:</span><span>${escapeHtml(info.dueDate)}</span></div>
        <div class="flex-between"><span>মোট বাকি ছিল:</span><span>৳${info.total.toFixed(2)}</span></div>
        <div class="flex-between"><span>পরিশোধের সময়:</span><span>${escapeHtml(info.paidAt)}</span></div>
        <div class="print-divider">--------------------------------</div>
        <div class="text-center text-xs">এবার পরিশোধ</div>
        <div class="text-center font-bold text-2xl my-2">৳${info.amount.toFixed(2)}</div>
        <div class="flex-between"><span>এ পর্যন্ত পরিশোধ:</span><span>৳${info.paidSoFar.toFixed(2)}</span></div>
        <div class="text-center font-bold">${info.remaining > 0 ? `এখনো বাকি: ৳${info.remaining.toFixed(2)}` : "সম্পূর্ণ বাকি পরিশোধিত"}</div>
        <div class="print-divider">================================</div>
        <div class="text-center text-xs mt-2">ধন্যবাদ, আবার আসবেন!</div>
      </div>
    `;
    window.print();
  }

  printCustomerDueStatement(
    customer: {
      code: string;
      name: string;
      phone?: string;
      totalDue: number;
      totalPaid: number;
      remaining: number;
      timeline: { kind: "DUE" | "PAYMENT"; date: string; amount: number }[];
    },
    profile?: ReceiptProfile
  ) {
    if (typeof document === "undefined") return;
    const widthCls = profile?.paperWidth === "80mm" ? "print-receipt-80mm" : "print-receipt-58mm";
    const sName = escapeHtml(profile?.shopName || "ডিজিটাল সার্ভিস পয়েন্ট");
    const sSub = profile?.subtitle ? `<div class="text-center text-xs">${escapeHtml(profile.subtitle)}</div>` : "";
    const sPhone = profile?.phone ? `<div class="text-center text-xs">${escapeHtml(profile.phone)}</div>` : "";
    const fmt = (n: number) => `৳${Number.isInteger(n) ? n : n.toFixed(2)}`;
    const rowsHtml = customer.timeline
      .map(
        (item) =>
          `<div class="flex-between"><span>${escapeHtml(item.date)} (${item.kind === "DUE" ? "বাকি" : "জমা"})</span><span>${fmt(item.amount)}</span></div>`
      )
      .join("");

    let mount = document.getElementById("epos-print-mount");
    if (!mount) {
      mount = document.createElement("div");
      mount.id = "epos-print-mount";
      document.body.appendChild(mount);
    }
    mount.innerHTML = `
      <div class="print-receipt-container ${widthCls}">
        <div class="text-center font-bold text-xl">${sName}</div>
        ${sSub}
        <div class="text-center text-xs">বাকি হিসাবের বিবরণী</div>
        ${sPhone}
        <div class="print-divider">================================</div>
        <div class="flex-between"><span>আইডি নং:</span><span class="font-bold">#${escapeHtml(customer.code)}</span></div>
        <div class="flex-between"><span>ক্রেতা:</span><span class="font-bold">${escapeHtml(customer.name)}</span></div>
        ${customer.phone ? `<div class="flex-between"><span>মোবাইল:</span><span>${escapeHtml(customer.phone)}</span></div>` : ""}
        ${rowsHtml ? `<div class="print-divider">--------------------------------</div>${rowsHtml}` : ""}
        <div class="print-divider">--------------------------------</div>
        <div class="flex-between"><span>মোট বাকি:</span><span>${fmt(customer.totalDue)}</span></div>
        <div class="flex-between"><span>মোট পরিশোধ:</span><span>${fmt(customer.totalPaid)}</span></div>
        <div class="text-center font-bold my-2">${customer.remaining > 0 ? `বর্তমান পাওনা: ${fmt(customer.remaining)}` : "সম্পূর্ণ বাকি পরিশোধিত"}</div>
        <div class="print-divider">================================</div>
        <div class="text-center text-xs mt-2">ধন্যবাদ, আবার আসবেন!</div>
      </div>
    `;
    window.print();
  }

  printLedgerReport(
    rows: DailySummaryRow[],
    periodTitle: string,
    totals: { opening: number; purchase: number; totalStock: number; sale: number; stock: number; customers: number; expense?: number },
    profile?: ReceiptProfile
  ) {
    if (typeof document === "undefined") return;
    profile = profile ? { shopName: escapeHtml(profile.shopName), subtitle: escapeHtml(profile.subtitle), phone: escapeHtml(profile.phone) } : profile;
    const sName = profile?.shopName || "ডিজিটাল সার্ভিস পয়েন্ট";
    const sSub = profile?.subtitle ? `<div style="font-size: 13px; font-weight: 700; color: #b45309; margin-bottom: 2px;">${profile.subtitle}</div>` : "";
    const sPhone = profile?.phone ? `<div style="font-size: 11px; color: #475569; margin-bottom: 4px;">${profile.phone}</div>` : "";

    let mount = document.getElementById("epos-print-mount");
    if (!mount) {
      mount = document.createElement("div");
      mount.id = "epos-print-mount";
      document.body.appendChild(mount);
    }

    const formatBnMoney = (n: number) => {
      const isNeg = n < 0;
      const formatted = Math.abs(n).toLocaleString("bn-BD");
      return isNeg ? `-৳${formatted}` : `৳${formatted}`;
    };

    const rowsHtml = rows
      .map(
        (r) => {
          const parts = r.date.split("-");
          const dmy = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : r.date;
          return `
      <tr style="border-bottom: 1px solid #e2e8f0;">
        <td style="padding: 6px 8px; text-align: center; font-family: 'Hind Siliguri', sans-serif; font-weight: 600;">${dmy}</td>
        <td style="padding: 6px 8px; text-align: right; color: #475569; font-weight: 600;">${formatBnMoney(r.opening_stock || 0)}</td>
        <td style="padding: 6px 8px; text-align: right; color: #1e40af; font-weight: 600;">${formatBnMoney(r.total_purchase)}</td>
        <td style="padding: 6px 8px; text-align: right; color: #6d28d9; font-weight: 700;">${formatBnMoney(r.total_stock || 0)}</td>
        <td style="padding: 6px 8px; text-align: right; color: #047857; font-weight: 600;">${formatBnMoney(r.total_sale)}</td>
        <td style="padding: 6px 8px; text-align: right; font-weight: 700; color: ${r.remaining_stock < 0 ? '#dc2626' : '#b45309'};">${formatBnMoney(r.remaining_stock)}</td>
        <td style="padding: 6px 8px; text-align: center;">${r.sales_count} জন</td>
        <td style="padding: 6px 8px; text-align: right; color: #c2410c; font-weight: 600;">${formatBnMoney(r.total_expense || 0)}</td>
      </tr>
    `;
        }
      )
      .join("");

    mount.innerHTML = `
      <div class="print-report-container">
        <div style="text-align: center; border-bottom: 2px solid #0f172a; padding-bottom: 10px; margin-bottom: 14px;">
          <h1 style="font-size: 22px; font-weight: 800; margin: 0 0 3px 0; color: #0f172a;">${sName}</h1>
          ${sSub}
          ${sPhone}
          <p style="font-size: 13px; font-weight: 600; color: #334155; margin: 2px 0 4px 0;">দৈনিক ক্রয়, বিক্রয় ও স্টক খতিয়ান হিসাব রিপোর্ট</p>
          <div style="font-size: 11px; color: #64748b; display: flex; justify-content: space-between; margin-top: 6px;">
            <span>রিপোর্ট পরিধি: <strong>${escapeHtml(periodTitle)}</strong></span>
            <span>প্রিন্ট সময়: ${new Date().toLocaleString("bn-BD")}</span>
          </div>
        </div>

        <div style="display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin-bottom: 16px;">
          <div style="border: 1px solid #cbd5e1; border-radius: 6px; padding: 8px 6px; text-align: center; background: #f8fafc;">
            <div style="font-size: 10.5px; color: #64748b; font-weight: 600;">মাসের শুরুর স্টক</div>
            <div style="font-size: 13.5px; font-weight: 800; color: #475569; margin-top: 2px;">${formatBnMoney(totals.opening)}</div>
          </div>
          <div style="border: 1px solid #cbd5e1; border-radius: 6px; padding: 8px 6px; text-align: center; background: #f8fafc;">
            <div style="font-size: 10.5px; color: #64748b; font-weight: 600;">মোট মাল ক্রয়</div>
            <div style="font-size: 13.5px; font-weight: 800; color: #1e40af; margin-top: 2px;">${formatBnMoney(totals.purchase)}</div>
          </div>
          <div style="border: 1px solid #cbd5e1; border-radius: 6px; padding: 8px 6px; text-align: center; background: #f8fafc;">
            <div style="font-size: 10.5px; color: #64748b; font-weight: 600;">সর্বমোট স্টক</div>
            <div style="font-size: 13.5px; font-weight: 800; color: #6d28d9; margin-top: 2px;">${formatBnMoney(totals.totalStock)}</div>
          </div>
          <div style="border: 1px solid #cbd5e1; border-radius: 6px; padding: 8px 6px; text-align: center; background: #f8fafc;">
            <div style="font-size: 10.5px; color: #64748b; font-weight: 600;">মোট মাল বিক্রি</div>
            <div style="font-size: 13.5px; font-weight: 800; color: #047857; margin-top: 2px;">${formatBnMoney(totals.sale)}</div>
          </div>
          <div style="border: 1px solid #cbd5e1; border-radius: 6px; padding: 8px 6px; text-align: center; background: #f8fafc;">
            <div style="font-size: 10.5px; color: #64748b; font-weight: 600;">অবশিষ্ট স্টক</div>
            <div style="font-size: 13.5px; font-weight: 800; color: ${totals.stock < 0 ? '#dc2626' : '#b45309'}; margin-top: 2px;">${formatBnMoney(totals.stock)}</div>
          </div>
        </div>

        <table style="width: 100%; border-collapse: collapse; font-size: 10.5px; border: 1px solid #cbd5e1; margin-bottom: 30px;">
          <thead>
            <tr style="background: #0f172a; color: #ffffff;">
              <th style="padding: 7px 6px; border: 1px solid #cbd5e1; text-align: center;">তারিখ</th>
              <th style="padding: 7px 6px; border: 1px solid #cbd5e1; text-align: right;">শুরুর স্টক (৳)</th>
              <th style="padding: 7px 6px; border: 1px solid #cbd5e1; text-align: right;">মাল ক্রয় (৳)</th>
              <th style="padding: 7px 6px; border: 1px solid #cbd5e1; text-align: right;">মোট স্টক (৳)</th>
              <th style="padding: 7px 6px; border: 1px solid #cbd5e1; text-align: right;">মাল বিক্রি (৳)</th>
              <th style="padding: 7px 6px; border: 1px solid #cbd5e1; text-align: right;">অবশিষ্ট স্টক (৳)</th>
              <th style="padding: 7px 6px; border: 1px solid #cbd5e1; text-align: center;">কাস্টমার</th>
              <th style="padding: 7px 6px; border: 1px solid #cbd5e1; text-align: right;">খরচ (৳)</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml || `<tr><td colspan="8" style="text-align: center; padding: 15px; color: #94a3b8;">কোনো তথ্য পাওয়া যায়নি</td></tr>`}
          </tbody>
          <tfoot>
            <tr style="background: #e2e8f0; font-weight: 800; font-size: 11px; border-top: 2px solid #0f172a;">
              <td style="padding: 8px 6px; border: 1px solid #cbd5e1; text-align: center;">সর্বমোট হিসাব</td>
              <td style="padding: 8px 6px; border: 1px solid #cbd5e1; text-align: right; color: #475569;">${formatBnMoney(totals.opening)}</td>
              <td style="padding: 8px 6px; border: 1px solid #cbd5e1; text-align: right; color: #1e40af;">${formatBnMoney(totals.purchase)}</td>
              <td style="padding: 8px 6px; border: 1px solid #cbd5e1; text-align: right; color: #6d28d9;">${formatBnMoney(totals.totalStock)}</td>
              <td style="padding: 8px 6px; border: 1px solid #cbd5e1; text-align: right; color: #047857;">${formatBnMoney(totals.sale)}</td>
              <td style="padding: 8px 6px; border: 1px solid #cbd5e1; text-align: right; color: #b45309;">${formatBnMoney(totals.stock)}</td>
              <td style="padding: 8px 6px; border: 1px solid #cbd5e1; text-align: center;">${totals.customers} জন</td>
              <td style="padding: 8px 6px; border: 1px solid #cbd5e1; text-align: right; color: #c2410c;">${formatBnMoney(totals.expense || 0)}</td>
            </tr>
          </tfoot>
        </table>

        <div style="display: flex; justify-content: space-between; margin-top: 48px; padding: 0 30px;">
          <div style="text-align: center; border-top: 1px dashed #000; width: 150px; padding-top: 6px; font-size: 11px;">ক্যাশিয়ার / ম্যানেজার স্বাক্ষর</div>
          <div style="text-align: center; border-top: 1px dashed #000; width: 150px; padding-top: 6px; font-size: 11px;">স্বত্বাধিকারী / মালিক স্বাক্ষর</div>
        </div>
      </div>
    `;

    window.print();
  }
}

export const printBridge = new PrintBridge();
