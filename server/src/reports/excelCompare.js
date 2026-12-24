// "Compare with Excel" (owner, 2026-12-24: "make the app data live and tell me what is missing compared with excel"): the orders of a Castrol
// workbook a person picks on the Sales screen next to the app's own orders. It only reads: nothing of the file is stored, no order changes.
//
// Every Excel order of the period and every app order delivered in it ends in exactly one list:
//   missing_in_app    the Excel has it, the app does not: no app order answers for it and the app's Excel copy does not hold it either
//   missing_in_excel  the app counts it (a delivered app order, or an order of its Excel copy), the file does not have it
//   not_delivered     both have it, the app order is not delivered yet (so the app does not count it as a sale)
//   different         both have it, delivered, the amounts differ by more than 1 AMD
//   same              both have it with the same amount (only counted)
//   in_copy           no app order, but the app's copy of the last upload (erp_order_lines) holds it with the same amount: it already counts
//                     in sales, debt and stock, so nobody may enter it again (only counted; another amount: `different`)
//   returns           the Excel's own return orders (a total below zero): counted apart, the app keeps a return on its order
// A pair whose two dates lie on both sides of the period's edge belongs to the period when either date does.
// Who answers for whom: the link the app already holds (orders.erp_matched_order_id), then the pairing of the sales totals (appSales.js).
import ExcelJS from "exceljs";
import { pool } from "../db/pool.js";
import { plain, text, num, day } from "../shared/excelCells.js";
import { isDone } from "../orders/orderRecord.js";
import { pairAlike, ITEMS_SQL } from "./appSales.js";

const INTERNAL_STOCK_ACCOUNT = "10000";
const RENUMBERED_DAYS = 3; // an order of the copy that got another number in the file: same customer and amount, dated this close
const LOOK_BACK_DAYS = 60; // an app order typed this long before the period can still be the period's Excel order
const shift = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

export class CompareError extends Error {}

const HEADERS = {
  orderid: "order_id", date: "date", customerid: "erp_customer_id", companyname: "customer_name", productid: "pid", qty: "qty",
  unitprice: "price", discount: "discount", total: "total", salesrep: "channel",
};
const NEEDED = ["order_id", "date", "erp_customer_id", "total"];
const norm = (v) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

/** The ORDERS sheet of an .xlsx (a Buffer), one entry per order number + customer: { orders, skipped } (skipped = rows without a readable date, number, customer or amount). */
export async function parseOrdersWorkbook(buffer) {
  if (!buffer || buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) throw new CompareError("This is not an Excel (.xlsx) file");
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new CompareError("The Excel file could not be read");
  }
  const sheet = workbook.worksheets.find((w) => w.name.trim().toLowerCase() === "orders");
  const columns = {};
  let head = 0;
  for (let r = 1; sheet && r <= Math.min(10, sheet.rowCount) && !head; r++) {
    const found = {};
    sheet.getRow(r).eachCell((cell, col) => {
      const field = HEADERS[norm(plain(cell.value))];
      if (field && found[field] === undefined) found[field] = col;
    });
    if (NEEDED.every((f) => found[f])) {
      head = r;
      Object.assign(columns, found);
    }
  }
  if (!head) throw new CompareError("Could not find the ORDERS sheet with the columns Order ID, Date, Customer ID and Total");
  const byKey = new Map();
  let skipped = 0;
  sheet.eachRow((row, n) => {
    if (n <= head) return;
    const cell = (f) => (columns[f] ? row.getCell(columns[f]).value : null);
    const id = text(cell("order_id"));
    const customer = text(cell("erp_customer_id"));
    const rawDate = plain(cell("date"));
    if (id === null && customer === null && rawDate === null) return; // a blank row
    if (customer === INTERNAL_STOCK_ACCOUNT) return;
    // a Date formula saved without its result: the order number starts with the day (YYMMDD), as the sheet's own formula reads it
    const coded = rawDate === null && /^\d{8}$/.test(id ?? "") ? `20${id.slice(0, 2)}-${id.slice(2, 4)}-${id.slice(4, 6)}` : null;
    const date = day(coded ?? cell("date"));
    const qty = num(cell("qty"));
    // a formula saved without its result: Total = Qty x (UnitPrice + Discount), as the sheet writes it
    const price = num(cell("price"));
    const total = num(cell("total")) ?? (qty !== null && price !== null ? qty * (price + (num(cell("discount")) ?? 0)) : null);
    if (!id || !customer || !date || total === null) {
      skipped += 1;
      return;
    }
    const key = `${customer}|${id}`;
    const o = byKey.get(key) ?? { order_id: id, erp_customer_id: customer, customer_name: text(cell("customer_name")), channel: text(cell("channel")), date, total: 0, items: [] };
    if (date < o.date) o.date = date;
    o.total += total;
    o.items.push({ pid: text(cell("pid"))?.toLowerCase() ?? null, qty });
    byKey.set(key, o);
  });
  if (!byKey.size) throw new CompareError("No order could be read from the ORDERS sheet. Open the file in Excel, save it and pick it again");
  return { orders: [...byKey.values()], skipped };
}

async function appOrders(db, from, to) {
  const { rows } = await db.query(
    `SELECT o.id, o.order_code, o.status, o.erp_matched_order_id AS linked, o.total_amd::float8 AS gross, c.name AS customer_name, btrim(c.erp_customer_id) AS erp_customer_id,
            c.sales_channel AS channel, to_char(o.created_at AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS created,
            to_char(COALESCE((SELECT max(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = 'delivered' AND h.old_status IS DISTINCT FROM 'recorded'), o.created_at) AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS delivered,
            (SELECT COALESCE(SUM(r.credit_amd), 0)::float8 FROM order_returns r WHERE r.order_id = o.id AND r.kind = 'return' AND r.status IN ('approved', 'done')) AS returned,
            rr.order_id AS replaces, rr.recorded_at IS NOT NULL AS return_booked
       FROM orders o JOIN customers c ON c.id = o.customer_id LEFT JOIN order_returns rr ON rr.id = o.replacement_for_return_id
      WHERE o.cancelled_at IS NULL AND COALESCE(btrim(c.erp_customer_id), '') <> '${INTERNAL_STOCK_ACCOUNT}'
        AND o.created_at < (($2::date + 15)::timestamp AT TIME ZONE 'Asia/Yerevan')
        AND (o.created_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Yerevan') OR o.updated_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Yerevan'))
      ORDER BY o.id`,
    [shift(from, -LOOK_BACK_DAYS), to]
  );
  const { rows: items } = await db.query(ITEMS_SQL, [rows.map((o) => o.id)]);
  const itemsOf = new Map();
  for (const i of items) itemsOf.set(i.order_id, [...(itemsOf.get(i.order_id) ?? []), i]);
  return rows.map((o) => {
    const done = isDone(o.status);
    return { ...o, done, date: done ? o.delivered : to, amount: Math.max(0, Math.round(o.gross - o.returned)), items: itemsOf.get(o.id) ?? [] };
  });
}

// The orders of the app's Excel copy around the period that no app order is linked to.
async function copyOrders(db, from, to) {
  const { rows } = await db.query(
    `SELECT l.order_id, btrim(l.erp_customer_id) AS erp_customer_id, COALESCE(MAX(c.name), l.erp_customer_id) AS customer_name, MAX(l.sales_rep) AS channel,
            to_char(MIN(l.order_date), 'YYYY-MM-DD') AS date, SUM(COALESCE(l.revenue_amd, 0))::float8 AS total
       FROM erp_order_lines l LEFT JOIN customers c ON c.erp_customer_id = l.erp_customer_id
      WHERE l.order_date BETWEEN $1::date AND $2::date AND l.erp_customer_id <> '${INTERNAL_STOCK_ACCOUNT}'
        AND NOT EXISTS (SELECT 1 FROM orders x JOIN customers xc ON xc.id = x.customer_id WHERE x.erp_matched_order_id = l.order_id AND xc.erp_customer_id = l.erp_customer_id)
      GROUP BY l.order_id, l.erp_customer_id ORDER BY MIN(l.order_date), l.order_id`,
    [shift(from, -RENUMBERED_DAYS), shift(to, RENUMBERED_DAYS)]
  );
  return rows;
}

/** The lists described above for from..to (YYYY-MM-DD, both included). `excel` = parseOrdersWorkbook's orders. */
export async function compareWithExcel(excel, { from, to }, db = pool) {
  const app = await appOrders(db, from, to);
  // app order id -> { excel orders }, and which Excel order is taken
  const answers = new Map();
  const taken = new Map(); // Excel order -> the app orders it answers for
  const join = (o, parts) => {
    answers.set(o.id, parts);
    for (const e of parts) taken.set(e, [...(taken.get(e) ?? []), o]);
  };
  const byKey = new Map(excel.map((e) => [`${e.erp_customer_id}|${e.order_id}`, e]));
  for (const o of app) {
    const e = o.linked && byKey.get(`${o.erp_customer_id}|${o.linked}`);
    if (e) join(o, [e]);
  }
  // delivered orders choose first, then the ones still on their way
  for (const done of [true, false]) {
    const pairs = pairAlike(app.filter((o) => o.done === done && o.gross > 0 && !answers.has(o.id)), excel.filter((e) => !taken.has(e) && e.total >= 1));
    for (const o of app) if (pairs.has(o.id)) join(o, pairs.get(o.id).parts ?? [pairs.get(o.id)]);
  }

  const appRow = (o) => ({ id: o.id, order_code: o.order_code || `#${o.id}`, date: o.done ? o.date : o.created, status: o.status, amount: o.amount });
  const excelRow = (e) => ({ order_id: e.order_id, date: e.date, amount: Math.round(e.total) });
  const who = (x) => ({ customer_name: x.customer_name, erp_customer_id: x.erp_customer_id || "", channel: x.channel });
  const inPeriod = (d) => d >= from && d <= to;
  const out = { missing_in_app: [], missing_in_excel: [], not_delivered: [], different: [], same: { count: 0, amount: 0 }, returns: { count: 0, amount: 0 }, in_copy: { count: 0, amount: 0 } };
  // what the app holds from its last Excel upload: by order number first, then an order that was renumbered in the file since
  const copy = await copyOrders(db, from, to);
  const copyOf = new Map();
  const usedCopy = new Set();
  const keep = (e, c) => {
    if (e) copyOf.set(e, c);
    usedCopy.add(c);
  };
  for (const c of copy) {
    const e = byKey.get(`${c.erp_customer_id}|${c.order_id}`);
    if (e) keep(taken.has(e) ? null : e, c);
  }
  for (const c of copy) {
    if (usedCopy.has(c)) continue;
    const e = excel.find((x) => !taken.has(x) && !copyOf.has(x) && x.erp_customer_id === c.erp_customer_id && Math.abs(x.total - c.total) <= 1
      && x.date >= shift(c.date, -RENUMBERED_DAYS) && x.date <= shift(c.date, RENUMBERED_DAYS));
    if (e) keep(e, c);
  }
  const copyRow = (c) => ({ id: null, order_code: c.order_id, date: c.date, status: "excel_copy", amount: Math.round(c.total) });
  for (const e of excel) {
    if (taken.has(e) || !inPeriod(e.date)) continue;
    const held = copyOf.get(e);
    if (held) {
      if (Math.abs(held.total - e.total) > 1) out.different.push({ ...who(e), excel: [excelRow(e)], app: [copyRow(held)] });
      else if (e.total >= 1) {
        out.in_copy.count += 1;
        out.in_copy.amount += Math.round(e.total);
      }
      continue;
    }
    if (e.total <= -1) {
      out.returns.count += 1;
      out.returns.amount += Math.round(-e.total);
    } else if (e.total >= 1) out.missing_in_app.push({ ...who(e), excel: [excelRow(e)], app: [] });
  }
  const seen = new Set();
  for (const [e, first] of taken) {
    if (seen.has(e)) continue;
    const parts = [...new Set(first.flatMap((o) => answers.get(o.id)))];
    const orders = [...new Set(parts.flatMap((p) => taken.get(p)))];
    parts.forEach((p) => seen.add(p));
    if (!parts.some((p) => inPeriod(p.date)) && !orders.some((o) => o.done && inPeriod(o.date))) continue;
    const row = { ...who(orders[0]), excel: parts.map(excelRow), app: orders.map(appRow) };
    const total = parts.reduce((n, p) => n + p.total, 0);
    const sum = (f) => orders.reduce((n, o) => n + f(o), 0);
    if (orders.some((o) => !o.done)) out.not_delivered.push(row);
    // the Excel may hold the sale with or without its return
    else if (Math.abs(total - sum((o) => o.amount)) <= 1 || Math.abs(total - sum((o) => o.gross)) <= 1) {
      const own = parts.filter((p) => inPeriod(p.date)); // only the period's Excel orders: the line says "n of the Excel's m"
      out.same.count += own.length;
      out.same.amount += Math.round(own.reduce((n, p) => n + p.total, 0));
    } else out.different.push(row);
  }
  for (const o of app) {
    if (!o.done || o.amount <= 0 || !inPeriod(o.date) || answers.has(o.id)) continue;
    // goods sent instead of returned ones, the original standing in the Excel in full: the Excel's amount is right as it is (appSales.js)
    if (o.replaces != null && !o.return_booked && answers.has(o.replaces)) continue;
    if (String(o.linked ?? "").startsWith("excel-stop-")) continue; // a person answered "Already in Excel" (orders/excelStopReview.js)
    out.missing_in_excel.push({ ...who(o), excel: [], app: [appRow(o)] });
  }
  for (const c of copy) if (!usedCopy.has(c) && inPeriod(c.date) && c.total >= 1) out.missing_in_excel.push({ ...who(c), excel: [], app: [copyRow(c)] });
  const newest = (r) => (r.excel[0] ?? r.app[0]).date;
  for (const list of [out.missing_in_app, out.missing_in_excel, out.not_delivered, out.different]) list.sort((a, b) => newest(b).localeCompare(newest(a)));
  const held = excel.filter((e) => inPeriod(e.date) && e.total >= 1);
  return { ...out, excel: { count: held.length, amount: Math.round(held.reduce((n, e) => n + e.total, 0)), last_day: excel.reduce((d, e) => (e.date > d ? e.date : d), "") || null } };
}
