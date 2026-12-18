// Print-ready "Delivery-acceptance act" (ՀԱՆՁՆՄԱՆ-ԸՆԴՈՒՆՄԱՆ ԱԿՏ) for orders, laid
// out like the company's printed order blank: brand logos, company + manager
// contact lines, order number / date / customer / code, a numbered table
// (name, liters, qty, price, sum), TOTAL, the debt block (previous balance,
// order, payment, current balance) and the two signature lines.
//
// Two versions, to save paper:
//  - "full": one order on a whole A4 sheet (15 rows, more rows / a second page
//    for big orders);
//  - "half": a compact blank for a small order (up to HALF_MAX_ROWS lines) --
//    two of them share one A4 sheet, separated by a dashed cut line.
// The layouts are drawn in the blank's own units (US-letter points, 612 wide;
// 792 high for "full", 396 for "half") and scaled uniformly to A4.
import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";
import { formatPhone } from "../shared/phoneFormat.js";
import { OFFICE_PHONE } from "../products/pricelistPdf.js";
import { ASSETS_DIR } from "../shared/paths.js";
import { productLiters, lineLiters as sizeTextLiters } from "../../../client/public/js/costModel.js";

export { formatPhone };

const ASSET_DIR = ASSETS_DIR;
const logo = (name) => fs.readFileSync(path.join(ASSET_DIR, "logos", `ob-${name}.png`));

// The demo site (DEMO_MODE=1, docs/demo-site.md) is shown to people who do not read Armenian: the same documents with English labels and
// amounts in US dollars. On the real app L() returns the text as it is, so its documents do not change by a single character.
const DEMO_EN = {
  "Քալանթարյան Ֆէմիլի ՓԲԸ": "KAD Demo LLC",
  "Վճարման ժամկետ՝ առաքման պահին": "Payment due: on delivery",
  "Պատվերի No՝": "Order No:",
  "Առաքման ամսաթիվ՝": "Delivery date:",
  "Կոդ՝": "Code:",
  "Գործընկերոջ անվանում՝": "Customer:",
  "ՀՎՀՀ՝": "Tax ID:",
  "Իրավ. անվանում՝": "Legal name:",
  "Հեռախոս՝": "Phone:",
  "Առաքման հասցե՝": "Delivery address:",
  "ՀԱՆՁՆՄԱՆ-ԸՆԴՈՒՆՄԱՆ ԱԿՏ": "DELIVERY ACCEPTANCE ACT",
  "Հ/Հ": "No",
  "ՄԱՏԱԿԱՐԱՐՎԱԾ ԱՊՐԱՆՔԻ ԱՆՎԱՆՈՒՄ": "PRODUCT DELIVERED",
  "Չ/Մ\n(ԼԻՏՐ)": "SIZE\n(LITRES)",
  "ՔԱՆԱԿ": "QTY",
  "ԳԻՆ": "PRICE",
  "ԳՈՒՄԱՐ": "AMOUNT",
  "ԸՆԴԱՄԵՆԸ՝": "TOTAL:",
  "Հանձնեց՝": "Handed over by:",
  "Ընդունեց՝": "Received by:",
  "ստորագրություն": "signature",
  "Պարտքի նախկին մնացորդ՝": "Previous balance:",
  "Պատվեր՝": "Order:",
  "Վճարում՝": "Payment:",
  "Պարտքի ներկա մնացորդ՝": "Current balance:",
  "Շարունակությունը հաջորդ էջում…": "Continued on the next page…",
  "ՎՃԱՐՄԱՆ ԱՆԴՈՐՐԱԳԻՐ": "PAYMENT RECEIPT",
  "Վճարման ամսաթիվ՝": "Payment date:",
  "Անդորրագրի No՝": "Receipt No:",
  "Ստացավ՝": "Received by:",
  "Վճարեց՝": "Paid by:",
  "դր": " USD",
  "Վճարման ժամկետ՝": "Payment due:",
  "օր": "days",
  "Կանխավճար՝": "Downpayment:",
  "Մենեջեր՝": "Manager:",
  "Հեռ՝": "Tel:",
  "Գրասենյակ՝": "Office:",
  "հատ": "pcs",
  "Ստորագրվել է էլեկտրոնային եղանակով՝": "Signed electronically:",
  "Էջ": "Page",
};
const DEMO_SITE = process.env.DEMO_MODE === "1";
const L = (text) => (DEMO_SITE ? DEMO_EN[text] ?? text : text);

export const COMPANY_NAME = L("Քալանթարյան Ֆէմիլի ՓԲԸ");
export const HALF_MAX_ROWS = 8;
export const FULL_MIN_ROWS = 15;
const FULL_PAGE_ROWS = 22;

const A4 = { w: 595.28, h: 841.89 };
const K = A4.w / 612;
const INK = "#111111";
const LINE = "#8A8A8A";
const SHADE = "#F1F1F1";
// Column edges (blank units): No | name | liters | qty | price | sum
const COLS = [21.6, 52.8, 326, 377.6, 435, 497.6, 589.6];

export function suggestVariant(items) {
  return items.length <= HALF_MAX_ROWS ? "half" : "full";
}

// "5,700դր" -- amounts always carry the currency on the blank.
function amd(n) {
  if (n === null || n === undefined || n === "") return "";
  return `${Math.round(Number(n)).toLocaleString("en-US")}${L("դր")}`;
}

// Payment terms line of the blank (1.337.0): only the due days and the downpayment, so the customer signs for them
// together with the goods. NULL = an order made before these fields existed (nothing is printed for it).
export function paymentTermsText(terms) {
  if (!terms) return { due: null, down: null };
  const days = terms.dueDays;
  const due = days == null ? null : Number(days) === 0 ? L("Վճարման ժամկետ՝ առաքման պահին") : `${L("Վճարման ժամկետ՝")} ${Number(days)} ${L("օր")}`;
  const pct = terms.downpaymentPct != null && Number(terms.downpaymentPct) > 0 ? ` (${Number(terms.downpaymentPct)}%)` : "";
  const down = terms.downpaymentAmd == null ? null : `${L("Կանխավճար՝")} ${amd(terms.downpaymentAmd)}${pct}`;
  return { due, down };
}

// Package size column: "4" / "4L" / "208 l" -> "4 L"; anything that is not a
// plain litre figure (e.g. "pcs") is printed as is.
export function formatSize(size) {
  const raw = String(size ?? "").trim();
  if (!raw) return "";
  const m = raw.match(/^(\d+(?:[.,]\d+)?)\s*(?:l|L|լ|Լ)?$/);
  return m ? `${m[1].replace(",", ".")} L` : raw;
}

// Litres of one line: quantity x the piece's litres by the one rule (costModel.js): the product's size field, else its size / unit text
// ("4", "4L", "4 L", "0,5 լ"); 0 for a non-litre unit ("12 pcs", "set").
export function lineLiters(item) {
  const each = productLiters({ size_l: item.product_size_l }) || sizeTextLiters(item.size_l);
  return each * (Number(item.quantity) || 0);
}

export function formatLiters(total) {
  return `${Number(total.toFixed(1)).toLocaleString("en-US")} L`;
}

// Customer name as printed: the ERP id is already in the "Կոդ" field, so a
// leading "10324 " / "10324 - " is dropped.
export function cleanCustomerName(name) {
  return String(name ?? "").replace(/^\s*\d{4,6}\s*[-–—.:/]?\s*/, "").trim();
}

// Everything drawn for one blank, in blank units, inside the current transform.
function makeCanvas(doc) {
  const hline = (y, x1 = 21.6, x2 = 589.6, color = LINE, w = 0.6) => doc.save().moveTo(x1, y).lineTo(x2, y).lineWidth(w).strokeColor(color).stroke().restore();
  const textW = (s, o = {}) => doc.font(o.bold ? "B" : "R").fontSize(o.size ?? 10).widthOfString(String(s ?? ""));
  const text = (s, x, y, o = {}) => doc.font(o.bold ? "B" : "R").fontSize(o.size ?? 10).fillColor(INK).text(String(s ?? ""), x, y, { lineBreak: false });
  const right = (s, xr, y, o = {}) => text(s, xr - textW(s, o), y, o);
  const center = (s, x1, x2, y, o = {}) => text(s, x1 + (x2 - x1 - textW(s, o)) / 2, y, o);
  const fit = (s, width, size) => {
    let t = String(s ?? "");
    if (textW(t, { size }) <= width) return t;
    while (t.length > 1 && textW(`${t}…`, { size }) > width) t = t.slice(0, -1);
    return `${t}…`;
  };
  const field = (label, value, x, y, lineEnd, size = 10) => {
    text(label, x, y, { size });
    const lx = x + textW(label, { size }) + 4;
    if (value) text(value, lx + 2, y, { bold: true, size });
    hline(y + size + 1, lx, lineEnd, value ? "#999999" : "#555555", value ? 0.4 : 0.5);
  };
  return { hline, text, textW, right, center, fit, field };
}

// A Yerevan calendar date (the server runs in UTC) as "dd/mm/yyyy".
export function yerevanDate(when) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Yerevan", day: "2-digit", month: "2-digit", year: "numeric" }).formatToParts(new Date(when ?? Date.now()));
  const get = (t) => parts.find((x) => x.type === t).value;
  return `${get("day")}/${get("month")}/${get("year")}`;
}

// The two dates of the blank (owner, 2026-10-22): the day the order was made, and the DELIVERY date = the day the blank is
// printed (a blank of an order made on 02/03/2026 and printed today carries today as its delivery date).
export function blankDates(order, printedAt = new Date()) {
  return { orderDate: yerevanDate(order.created_at), deliveryDate: yerevanDate(printedAt) };
}

function totals({ order, items, previousDebtAmd = null, paymentAmd = null }) {
  const sum = items.reduce((s, it) => s + Number(it.line_total_amd ?? Number(it.quantity) * Number(it.unit_price_amd)), 0);
  const orderTotal = order.total_amd != null ? Number(order.total_amd) : sum;
  const current = previousDebtAmd !== null && paymentAmd !== null ? Number(previousDebtAmd) + orderTotal - Number(paymentAmd) : null;
  const liters = items.reduce((s, it) => s + lineLiters(it), 0);
  const qty = items.reduce((s, it) => s + Number(it.quantity || 0), 0);
  return { sum, orderTotal, current, liters, qty };
}

// A field whose line is exactly as long as a fixed-length value needs (owner, 2026-10-27: the ՀՎՀՀ is always 8 digits, the customer code 5),
// ending at `right`. Returns the x where its label starts, so the field before it can end there.
function fixedField(c, label, value, digits, right, y, fs) {
  const lineW = c.textW("0".repeat(digits), { bold: true, size: fs }) + 10;
  const x = right - lineW - c.textW(label, { size: fs }) - 4;
  c.field(label, value, x, y, right, fs);
  return x;
}

// head: { title, dateLabel } -- the delivery-acceptance act by default; the payment slip passes its own.
function drawHeader(c, doc, { order, customer, rep, printedAt }, v, head = {}) {
  const { deliveryDate } = blankDates(order ?? {}, printedAt);
  const { hline, text, center, field, fit, right, textW } = c;
  hline(v.rule1);
  text(COMPANY_NAME, 21.6, v.rule1 + 3.5, { size: v.fs });
  text(`${L("Մենեջեր՝")} ${rep?.name ?? ""}`, 21.6, v.rule1 + 3.5 + v.lh, { size: v.fs });
  // Phones, right aligned: the sales rep's own number first, the office number
  // always (also when the rep has none on file).
  const phoneLines = [rep?.phone ? `${L("Հեռ՝")} ${formatPhone(rep.phone)}` : null, `${L("Գրասենյակ՝")} ${formatPhone(rep?.officePhone || OFFICE_PHONE)}`].filter(Boolean);
  phoneLines.forEach((line, i) => right(line, 589.6, v.rule1 + 3.5 + i * v.lh, { size: v.fs }));
  hline(v.rule2);
  // Number on the left, the one date (delivery / payment) on the right. The order date is gone (owner, 2026-10-27).
  if (head.numberLabel !== null) field(head.numberLabel ?? L("Պատվերի No՝"), head.number ?? order?.order_code ?? "", 21.6, v.row1, 170, v.fs);
  const dateLabel = head.dateLabel ?? L("Առաքման ամսաթիվ՝");
  const dateW = textW(dateLabel, { size: v.fs }) + 4 + textW(deliveryDate, { bold: true, size: v.fs }) + 12;
  field(dateLabel, deliveryDate, 589.6 - dateW, v.row1, 589.6, v.fs);
  const codeX = fixedField(c, L("Կոդ՝"), customer?.erp_customer_id ?? "", 5, 589.6, v.row2, v.fs);
  field(L("Գործընկերոջ անվանում՝"), fit(cleanCustomerName(customer?.name), codeX - 160, v.fs), 21.6, v.row2, codeX - 14, v.fs);
  const tinX = fixedField(c, L("ՀՎՀՀ՝"), customer?.tin ?? "", 8, 589.6, v.row3, v.fs);
  field(L("Իրավ. անվանում՝"), fit(customer?.legal_name ?? "", tinX - 130, v.fs), 21.6, v.row3, tinX - 14, v.fs);
  // Delivery address on the left and the customer's phone on the right, on one line (owner, 2026-10-27).
  const phone = customer?.phone ? formatPhone(customer.phone) : "";
  const phoneLineW = Math.max(textW("+374 00 000 000", { bold: true, size: v.fs }), textW(phone, { bold: true, size: v.fs })) + 10;
  const phoneX = 589.6 - phoneLineW - textW(L("Հեռախոս՝"), { size: v.fs }) - 4;
  field(L("Հեռախոս՝"), phone, phoneX, v.row4, 589.6, v.fs);
  field(L("Առաքման հասցե՝"), fit(customer?.address ?? "", phoneX - 120, v.fs), 21.6, v.row4, phoneX - 14, v.fs);
  const title = head.title ?? L("ՀԱՆՁՆՄԱՆ-ԸՆԴՈՒՆՄԱՆ ԱԿՏ");
  center(title, 21.6, 589.6, v.title, { bold: true, size: v.fs + 1 });
  const tw = c.textW(title, { bold: true, size: v.fs + 1 });
  hline(v.title + v.fs + 5, (611.2 - tw) / 2, (611.2 + tw) / 2, INK, 0.8);
}

function drawTable(c, doc, chunk, startNo, rowCount, v) {
  const { hline, text, right, center, fit } = c;
  const top = v.tableTop;
  const bottom = top + v.headH + rowCount * v.rowH;
  doc.save().rect(COLS[0], top, COLS[6] - COLS[0], v.headH).fill("#E9E9E9").restore();
  [L("Հ/Հ"), L("ՄԱՏԱԿԱՐԱՐՎԱԾ ԱՊՐԱՆՔԻ ԱՆՎԱՆՈՒՄ"), L("Չ/Մ\n(ԼԻՏՐ)"), L("ՔԱՆԱԿ"), L("ԳԻՆ"), L("ԳՈՒՄԱՐ")].forEach((h, i) => {
    const lines = h.split("\n");
    const hs = v.fs - 1.5;
    const y0 = top + (v.headH - lines.length * (hs + 1.5)) / 2 + 0.5;
    lines.forEach((l, li) => center(l, COLS[i], COLS[i + 1], y0 + li * (hs + 1.5), { bold: true, size: hs }));
  });
  for (let r = 0; r < rowCount; r++) {
    const y = top + v.headH + r * v.rowH;
    if (r % 2 === 0) doc.save().rect(COLS[0], y, COLS[6] - COLS[0], v.rowH).fill(SHADE).restore();
    const it = chunk[r];
    const ty = y + (v.rowH - v.cs) / 2;
    text(String(startNo + r), COLS[0] + 3, ty, { size: v.cs });
    if (it) {
      const name = [it.brand, it.product_name].filter(Boolean).join(" ").replace(/\s+/g, " ");
      text(fit(name, COLS[2] - COLS[1] - 8, v.cs), COLS[1] + 4, ty, { size: v.cs });
      center(formatSize(it.size_l), COLS[2], COLS[3], ty, { size: v.cs });
      center(`${Number(it.quantity)} ${L("հատ")}`, COLS[3], COLS[4], ty, { size: v.cs });
      right(amd(it.unit_price_amd), COLS[5] - 5, ty, { size: v.cs });
      right(amd(it.line_total_amd ?? Number(it.quantity) * Number(it.unit_price_amd)), COLS[6] - 5, ty, { size: v.cs });
    }
  }
  doc.save().rect(COLS[0], top, COLS[6] - COLS[0], bottom - top).lineWidth(0.8).strokeColor("#555555").stroke().restore();
  hline(top + v.headH, COLS[0], COLS[6], "#555555", 0.8);
  for (let r = 1; r < rowCount; r++) hline(top + v.headH + r * v.rowH, COLS[0], COLS[6], "#C4C4C4", 0.4);
  COLS.forEach((x) => doc.save().moveTo(x, top).lineTo(x, bottom).lineWidth(0.6).strokeColor(LINE).stroke().restore());
  return bottom;
}

function drawTotal(c, doc, y, t, h, fs) {
  doc.save().rect(COLS[0], y, COLS[6] - COLS[0], h).lineWidth(0.8).strokeColor("#555555").stroke().restore();
  const ty = y + (h - fs) / 2;
  c.text(L("ԸՆԴԱՄԵՆԸ՝"), COLS[0] + 3, ty, { bold: true, size: fs });
  // Total litres under the size column, total pieces under the quantity column.
  if (t.liters > 0) c.center(formatLiters(t.liters), COLS[2], COLS[3], ty, { bold: true, size: fs - 0.5 });
  c.center(`${t.qty} ${L("հատ")}`, COLS[3], COLS[4], ty, { bold: true, size: fs - 0.5 });
  c.right(amd(t.sum), COLS[6] - 5, ty, { bold: true, size: fs });
}

// A Yerevan date and time as "dd/mm/yyyy hh:mm" (the stamp under an electronic signature).
export function yerevanDateTime(when) {
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Yerevan", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(when ?? Date.now()));
  return `${yerevanDate(when)} ${time}`;
}

// data.signatures (the electronic signature, owner 2026-10-26): { signerName, rep: PNG Buffer | null, customer: PNG Buffer | null, signedAt }.
// The images are drawn on the two signature lines, so the same paper that was printed for a pen is now signed on the phone.
// labels: [rep side, customer side] -- the act: the rep hands over the goods, the customer receives them; the payment slip: the rep
// receives the money, the customer pays it.
function drawSignatures(c, doc, data, y, fs, labels = [L("Հանձնեց՝"), L("Ընդունեց՝")]) {
  const { field, center, textW } = c;
  const sig = data.signatures;
  const signer = sig?.signerName ?? data.rep?.name ?? "";
  const [repLabel, customerLabel] = labels;
  field(repLabel, signer, 21.6, y, 345, fs);
  field(customerLabel, "", 379, y, 589.6, fs);
  center(L("ստորագրություն"), 21.6 + textW(repLabel, { size: fs }) + 4, 345, y + fs + 4, { size: 7 });
  center(L("ստորագրություն"), 379 + textW(customerLabel, { size: fs }) + 4, 589.6, y + fs + 4, { size: 7 });
  if (!sig) return;
  const h = fs > 9 ? 34 : 24;
  const place = (img, x1, x2) => {
    if (!img || x2 - x1 < 20) return;
    try {
      doc.image(img, x1, y + fs + 1 - h, { fit: [x2 - x1, h], align: "center", valign: "bottom" });
    } catch {
      /* an unreadable image leaves the line empty */
    }
  };
  const repStart = 21.6 + textW(repLabel, { size: fs }) + 4 + 2 + textW(signer, { bold: true, size: fs }) + 8;
  place(sig.rep, repStart, 345);
  place(sig.customer, 379 + textW(customerLabel, { size: fs }) + 8, 589.6);
  if (sig.signedAt) c.text(`${L("Ստորագրվել է էլեկտրոնային եղանակով՝")} ${yerevanDateTime(sig.signedAt)}`, 21.6, y + fs + 15, { size: 6.5 });
}

// The owner's notice at the foot of every blank (owner, 2026-10-27: "This message should be printed on all pdf's"; the text is edited in
// Settings > Sales & customers, documentTexts.js). Bold, centred, in a thin frame, wrapped to the blank's width.
function drawWarning(doc, text, y, size) {
  if (!text) return;
  const x = 21.6;
  const w = 568;
  doc.font("B").fontSize(size);
  const h = doc.heightOfString(text, { width: w - 12, align: "center", lineGap: 1 });
  doc.save().roundedRect(x, y - 3, w, h + 6, 3).lineWidth(0.6).strokeColor("#555555").stroke().restore();
  doc.fillColor(INK).text(text, x + 6, y, { width: w - 12, align: "center", lineGap: 1 });
}

// Castrol, Lotos and Royal Super on one line: same height, centred on the same
// horizontal axis, first flush with the left edge, last with the right edge and
// the middle one equally spaced between them.
const LOGO_ASPECT = { castrol: 558 / 148, lotos: 452 / 113, royal: 401 / 105 };
// The Lotos artwork is wide and fills its box, so at the same height it looks
// bigger than the Castrol mark; scaled down to match it optically.
const LOGO_SCALE = { castrol: 1, lotos: 0.78, royal: 1 };
function drawLogos(doc, cy, h) {
  // the demo site shows one brand only (owner, 2026-11-27)
  const names = DEMO_SITE ? ["castrol"] : ["castrol", "lotos", "royal"];
  const heights = names.map((n) => h * LOGO_SCALE[n]);
  const widths = names.map((n, i) => heights[i] * LOGO_ASPECT[n]);
  const gap = (COLS[6] - COLS[0] - widths.reduce((a, b) => a + b, 0)) / Math.max(1, names.length - 1);
  let x = COLS[0];
  names.forEach((n, i) => {
    doc.image(logo(n), x, cy - heights[i] / 2, { width: widths[i], height: heights[i] });
    x += widths[i] + gap;
  });
}

// ---- FULL: one order per A4 sheet (several sheets when it has many lines) -------------
function drawFull(doc, data, firstPageDrawn) {
  const { items } = data;
  const pages = [];
  for (let i = 0; i < items.length; i += FULL_PAGE_ROWS) pages.push(items.slice(i, i + FULL_PAGE_ROWS));
  if (!pages.length) pages.push([]);
  const t = totals(data);
  pages.forEach((chunk, pi) => {
    if (pi > 0 || firstPageDrawn) doc.addPage({ size: "A4", margin: 0 });
    const last = pi === pages.length - 1;
    doc.save();
    doc.scale(K);
    const c = makeCanvas(doc);
    drawLogos(doc, 43, 40);
    const v = { rule1: 81.5, rule2: 114, row1: 136, row2: 162, row3: 188, row4: 214, title: 243, fs: 10, lh: 13, cs: 9, tableTop: 277, headH: 28 };
    drawHeader(c, doc, data, v);
    const rowCount = Math.max(FULL_MIN_ROWS, chunk.length);
    v.rowH = Math.min(20.7, (last ? 612 - v.tableTop - v.headH - 22 : 700 - v.tableTop - v.headH) / rowCount);
    const bottom = drawTable(c, doc, chunk, pi * FULL_PAGE_ROWS + 1, rowCount, v);
    if (last) {
      drawTotal(c, doc, bottom, t, 22, 10);
      const y = bottom + 22 + 22;
      [[L("Պարտքի նախկին մնացորդ՝"), data.previousDebtAmd ?? null], [L("Պատվեր՝"), t.orderTotal], [L("Վճարում՝"), data.paymentAmd ?? null], [L("Պարտքի ներկա մնացորդ՝"), t.current]].forEach(([label, value], i) => {
        const ry = y + i * 21;
        if (i % 2 === 1 || i === 3) doc.save().rect(21.6, ry - 3, 568, 21).fill(SHADE).restore();
        c.text(label, 24.6, ry + 1, { bold: true, size: 10 });
        if (value !== null && value !== undefined) c.right(amd(value), 580, ry + 1, { bold: true, size: 10 });
        else c.hline(ry + 12, 215, 589, "#555555", 0.5);
      });
      const terms = paymentTermsText(data.terms);
      let sigY = y + 4 * 21 + 38;
      if (terms.due || terms.down) {
        const ry = y + 4 * 21;
        doc.save().rect(21.6, ry - 3, 568, 21).fill(SHADE).restore();
        if (terms.due) c.text(terms.due, 24.6, ry + 1, { bold: true, size: 10 });
        if (terms.down) c.right(terms.down, 580, ry + 1, { bold: true, size: 10 });
        sigY = y + 5 * 21 + 30;
      }
      drawSignatures(c, doc, data, sigY, 10);
      drawWarning(doc, data.warning, sigY + 40, 8.5);
    } else {
      c.text(L("Շարունակությունը հաջորդ էջում…"), 21.6, bottom + 8, { size: 9 });
    }
    // "Էջ 1/2" in the lower right corner of every sheet of a multi-page order.
    if (pages.length > 1) c.right(`${L("Էջ")} ${pi + 1}/${pages.length}`, 589.6, 767, { size: 9 });
    doc.restore();
  });
}

// ---- HALF: compact blank, drawn in a 612 x 396 box at slot offset ------------------------
function drawHalf(doc, data, slotTop, slotH) {
  const t = totals(data);
  doc.save();
  doc.translate(0, slotTop + (slotH - 396 * K) / 2);
  doc.scale(K);
  const c = makeCanvas(doc);
  drawLogos(doc, 24, 25);
  const v = { rule1: 46, rule2: 76, row1: 81, row2: 95, row3: 109, row4: 123, title: 142, fs: 8.5, lh: 11, cs: 8, tableTop: 161, headH: 22, rowH: 12.2 };
  drawHeader(c, doc, data, v);
  const bottom = drawTable(c, doc, data.items.slice(0, HALF_MAX_ROWS), 1, HALF_MAX_ROWS, v);
  drawTotal(c, doc, bottom, t, 16, 9);
  // debt block: 2 x 2
  const y = bottom + 16 + 9;
  const cells = [
    [L("Պարտքի նախկին մնացորդ՝"), data.previousDebtAmd ?? null, 21.6, 289],
    [L("Վճարում՝"), data.paymentAmd ?? null, 306, 589.6],
    [L("Պատվեր՝"), t.orderTotal, 21.6, 289],
    [L("Պարտքի ներկա մնացորդ՝"), t.current, 306, 589.6],
  ];
  cells.forEach(([label, value, x1, x2], i) => {
    const ry = y + Math.floor(i / 2) * 15;
    c.text(label, x1 + 2, ry, { bold: true, size: 8.5 });
    const lx = x1 + 4 + c.textW(label, { bold: true, size: 8.5 });
    if (value !== null && value !== undefined) c.right(amd(value), x2 - 2, ry, { bold: true, size: 8.5 });
    else c.hline(ry + 10, lx, x2, "#555555", 0.5);
  });
  const terms = paymentTermsText(data.terms);
  // a little tighter when the warning has to fit under the signatures (the half blank is 396 high)
  const tight = data.warning ? 6 : 0;
  let sigY = y + 30 + 16 - tight;
  if (terms.due || terms.down) {
    const ry = y + 30;
    if (terms.due) c.text(terms.due, 23.6, ry, { bold: true, size: 8.5 });
    if (terms.down) c.right(terms.down, 587.6, ry, { bold: true, size: 8.5 });
    sigY = y + 45 + 10 - tight;
  }
  drawSignatures(c, doc, data, sigY, 8.5);
  drawWarning(doc, data.warning, sigY + (data.signatures?.signedAt ? 34 : 27), 6.8);
  doc.restore();
}

function drawCutLine(doc, y) {
  doc.save().moveTo(20, y).lineTo(A4.w - 20, y).dash(4, { space: 3 }).lineWidth(0.5).strokeColor("#9A9A9A").stroke().undash().restore();
}

// orders: [{ variant: "full" | "half" | undefined (= suggestVariant), order, items, customer, rep, previousDebtAmd, paymentAmd }]
// Half blanks are packed two to a sheet (a lone one takes the top half); full ones follow.
// options.warning: the notice printed at the foot of every blank (documentTexts.js pdf_warning).
export function buildOrderBlanksPdf(orders, { warning = null } = {}) {
  const doc = new PDFDocument({ size: "A4", margin: 0, bufferPages: true, info: { Title: "Order blanks", Author: "KAD Motors" } });
  doc.registerFont("R", path.join(ASSET_DIR, "fonts", "DejaVuSans.ttf"));
  doc.registerFont("B", path.join(ASSET_DIR, "fonts", "DejaVuSans-Bold.ttf"));
  const chunks = [];
  doc.on("data", (x) => chunks.push(x));
  const done = new Promise((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));

  // One print moment for the whole PDF: the delivery date on every blank is the day it was printed.
  const printedAt = new Date();
  const withVariant = orders.map((o) => ({ ...o, warning: o.warning ?? warning, printedAt: o.printedAt ?? printedAt, variant: o.variant ?? suggestVariant(o.items) }));
  const halves = withVariant.filter((o) => o.variant === "half" && o.items.length <= HALF_MAX_ROWS);
  const fulls = withVariant.filter((o) => !(o.variant === "half" && o.items.length <= HALF_MAX_ROWS));
  let drawn = false;
  for (let i = 0; i < halves.length; i += 2) {
    if (drawn) doc.addPage({ size: "A4", margin: 0 });
    drawn = true;
    const slotH = A4.h / 2;
    drawHalf(doc, halves[i], 0, slotH);
    if (halves[i + 1]) drawHalf(doc, halves[i + 1], slotH, slotH);
    drawCutLine(doc, slotH);
  }
  for (const f of fulls) {
    drawFull(doc, f, drawn);
    drawn = true;
  }
  if (!drawn) doc.text(" ");
  doc.end();
  return done;
}

// ---- PAYMENT SLIP (ՎՃԱՐՄԱՆ ԱՆԴՈՐՐԱԳԻՐ, owner 2026-10-27) ------------------------------------------------------------------
// The order blank's header with its own title and date, no order table, three amounts (previous balance, payment, current balance)
// and the two signatures (the rep received the money, the customer paid it). Half an A4 sheet: one slip is a half-A4 page (easy to
// read on a phone); buildPaymentSlipsPdf(..., { twoPerPage: true }) packs two to an A4 sheet with a cut line, for printing.
// data: { number, paidAt, amountAmd, previousDebtAmd, customer, rep, signatures }
function drawPaymentSlip(doc, data, slotTop, slotH) {
  doc.save();
  doc.translate(0, slotTop + (slotH - 396 * K) / 2);
  doc.scale(K);
  const c = makeCanvas(doc);
  drawLogos(doc, 24, 25);
  const v = { rule1: 46, rule2: 76, row1: 87, row2: 107, row3: 127, row4: 147, title: 172, fs: 9.5, lh: 12 };
  drawHeader(c, doc, { order: {}, customer: data.customer, rep: data.rep, printedAt: data.paidAt }, v, {
    title: L("ՎՃԱՐՄԱՆ ԱՆԴՈՐՐԱԳԻՐ"),
    dateLabel: L("Վճարման ամսաթիվ՝"),
    numberLabel: L("Անդորրագրի No՝"),
    number: data.number ?? "",
  });
  const prev = data.previousDebtAmd ?? null;
  const pay = data.amountAmd;
  const current = prev !== null ? Number(prev) - Number(pay) : null;
  const y = 205;
  [[L("Պարտքի նախկին մնացորդ՝"), prev], [L("Վճարում՝"), pay], [L("Պարտքի ներկա մնացորդ՝"), current]].forEach(([label, value], i) => {
    const ry = y + i * 22;
    if (i !== 0) doc.save().rect(21.6, ry - 4, 568, 22).fill(SHADE).restore();
    c.text(label, 24.6, ry + 1, { bold: true, size: 10.5 });
    if (value !== null && value !== undefined) c.right(amd(value), 580, ry + 1, { bold: true, size: i === 1 ? 12 : 10.5 });
    else c.hline(ry + 13, 215, 589, "#555555", 0.5);
  });
  drawSignatures(c, doc, data, y + 3 * 22 + 40, 9.5, [L("Ստացավ՝"), L("Վճարեց՝")]);
  drawWarning(doc, data.warning, y + 3 * 22 + 40 + 36, 8.5);
  doc.restore();
}

const HALF_A4 = [A4.w, A4.h / 2];
export function buildPaymentSlipsPdf(input, { twoPerPage = false, warning = null } = {}) {
  const slips = input.map((slip) => ({ ...slip, warning: slip.warning ?? warning }));
  const doc = new PDFDocument({ size: twoPerPage ? "A4" : HALF_A4, margin: 0, info: { Title: "Payment slips", Author: "KAD Motors" } });
  doc.registerFont("R", path.join(ASSET_DIR, "fonts", "DejaVuSans.ttf"));
  doc.registerFont("B", path.join(ASSET_DIR, "fonts", "DejaVuSans-Bold.ttf"));
  const chunks = [];
  doc.on("data", (x) => chunks.push(x));
  const done = new Promise((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
  if (twoPerPage) {
    for (let i = 0; i < slips.length; i += 2) {
      if (i) doc.addPage({ size: "A4", margin: 0 });
      drawPaymentSlip(doc, slips[i], 0, A4.h / 2);
      if (slips[i + 1]) drawPaymentSlip(doc, slips[i + 1], A4.h / 2, A4.h / 2);
      drawCutLine(doc, A4.h / 2);
    }
  } else {
    slips.forEach((slip, i) => {
      if (i) doc.addPage({ size: HALF_A4, margin: 0 });
      drawPaymentSlip(doc, slip, 0, A4.h / 2);
    });
  }
  if (!slips.length) doc.text(" ");
  doc.end();
  return done;
}

export function buildOrderBlankPdf(data, options) {
  return buildOrderBlanksPdf([data], options);
}
