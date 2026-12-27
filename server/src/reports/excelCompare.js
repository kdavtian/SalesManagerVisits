// "Compare with Excel" (owner, 2026-12-24: "make the app data live and tell me what is missing compared with excel"): the orders of a Castrol
// workbook a person picks on the Sales screen next to the app's own orders. It only reads: nothing of the file is stored, no order changes.
//
// Every Excel order of the period and every app order delivered in it ends in exactly one list:
//   missing_in_app    the Excel has it, the app does not: no app order answers for it and the app's Excel copy does not hold it either
//   missing_in_excel  the app counts it (a delivered app order, or an order of its Excel copy), the file does not have it
//   not_delivered     both have it, the app order is not delivered yet (so the app does not count it as a sale)
//   different         both have it, but the amount (by more than 1 AMD), the order number or the customer differs: a person looks
//   perhaps           the Excel has it, and the same customer has an order in the app that no Excel order explains (any status, an amount of the same size):
//                     it may be this sale, typed late, renumbered or corrected -- or another one. Never called missing, never called the same
//   same              both have it with the same amount (only counted)
//   in_copy           no app order, but the app's copy of the last upload (erp_order_lines) holds it with the same amount: it already counts
//                     in sales, debt and stock, so nobody may enter it again (only counted; another amount, number or customer: `different`)
//   returns           the Excel's own return orders (a total below zero): counted apart, the app keeps a return on its order
// A pair whose two dates lie on both sides of the period's edge belongs to the period when either date does.
// Who answers for whom, the surest first: the link the app holds (orders.erp_matched_order_id); the copy's order of the same number; the
// pairing of the sales totals (appSales.js); an app order beside an order the copy holds; an order of the copy renumbered or moved to another
// customer. "Missing in the app" makes someone enter an order, so whatever is still unexplained on both sides goes to `perhaps` first.
import ExcelJS from "exceljs";
import { pool } from "../db/pool.js";
import { plain, text, num, day } from "../shared/excelCells.js";
import { isDone } from "../orders/orderRecord.js";
import { pairAlike, ITEMS_SQL } from "./appSales.js";

const INTERNAL_STOCK_ACCOUNT = "10000";
const SURE_DAYS = 3; // an unlinked pair counts as the same sale without asking only when it is one to one and dated this close
const PERHAPS_DAYS = 60; // how far apart the two sides of `perhaps` may be dated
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

/** The uploaded .xlsx (a Buffer) as an ExcelJS workbook. */
export async function loadWorkbook(buffer) {
  if (!buffer || buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) throw new CompareError("This is not an Excel (.xlsx) file");
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new CompareError("The Excel file could not be read");
  }
  return workbook;
}

export const parseOrdersWorkbook = async (buffer) => parseOrdersSheet(await loadWorkbook(buffer));

/** The ORDERS sheet, one entry per order number + customer: { orders, skipped } (skipped = rows without a readable date, number, customer or amount). */
export function parseOrdersSheet(workbook) {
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
        AND (o.created_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Yerevan') OR o.updated_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Yerevan'))
      ORDER BY o.id`,
    [shift(from, -LOOK_BACK_DAYS)]
  );
  const { rows: items } = await db.query(ITEMS_SQL, [rows.map((o) => o.id)]);
  const itemsOf = new Map();
  for (const i of items) itemsOf.set(i.order_id, [...(itemsOf.get(i.order_id) ?? []), i]);
  return rows.map((o) => {
    const done = isDone(o.status);
    return { ...o, done, date: done ? o.delivered : o.created > to ? o.created : to, amount: Math.max(0, Math.round(o.gross - o.returned)), items: itemsOf.get(o.id) ?? [] };
  });
}

// The orders of the app's Excel copy: those around the period, and any the file holds under the same customer and number whatever its date.
async function copyOrders(db, from, to, excel) {
  const { rows } = await db.query(
    `SELECT l.order_id, btrim(l.erp_customer_id) AS erp_customer_id, COALESCE(MAX(c.name), btrim(l.erp_customer_id)) AS customer_name, MAX(l.sales_rep) AS channel,
            to_char(MIN(l.order_date), 'YYYY-MM-DD') AS date, SUM(COALESCE(l.revenue_amd, 0))::float8 AS total,
            json_agg(json_build_object('pid', lower(btrim(l.product_id)), 'qty', l.qty::float8)) AS items
       FROM erp_order_lines l LEFT JOIN customers c ON btrim(c.erp_customer_id) = btrim(l.erp_customer_id)
      WHERE btrim(l.erp_customer_id) <> '${INTERNAL_STOCK_ACCOUNT}'
        AND (l.order_date BETWEEN $1::date AND $2::date OR l.order_id = ANY($3::text[]))
      GROUP BY l.order_id, btrim(l.erp_customer_id) ORDER BY MIN(l.order_date), l.order_id`,
    [shift(from, -RENUMBERED_DAYS), shift(to, RENUMBERED_DAYS), [...new Set(excel.map((e) => e.order_id))]]
  );
  return rows;
}

/** The lists described above for from..to (YYYY-MM-DD, both included). `excel` = parseOrdersWorkbook's orders. */
export async function compareWithExcel(excel, { from, to }, db = pool) {
  const app = await appOrders(db, from, to);
  const copy = await copyOrders(db, from, to, excel);
  const keyOf = (x) => `${x.erp_customer_id}|${x.order_id}`;
  const byKey = new Map(excel.map((e) => [keyOf(e), e]));
  const copyByKey = new Map(copy.map((c) => [keyOf(c), c]));
  const answers = new Map(); // app order id -> the Excel orders it answers for
  const taken = new Map(); // Excel order -> the app orders that answer for it
  const heldBy = new Map(); // Excel order -> the copy's order that holds it
  const usedCopy = new Set(); // orders of the copy accounted for
  const join = (o, parts) => {
    answers.set(o.id, parts);
    for (const e of parts) {
      taken.set(e, [...(taken.get(e) ?? []), o]);
      heldBy.delete(e);
    }
  };
  const joinPairs = (orders, pairs) => {
    for (const o of orders) if (pairs.has(o.id)) join(o, pairs.get(o.id).parts ?? [pairs.get(o.id)]);
  };
  const open = (done) => app.filter((o) => o.done === done && o.gross > 0 && !answers.has(o.id) && !String(o.linked ?? "").startsWith("excel-stop-"));
  const free = () => excel.filter((e) => !taken.has(e) && !heldBy.has(e) && e.total >= 1);

  // 1. the links. The copy's order of a loaded, delivered app order is that app order (listed once, as the app order)
  for (const o of app) {
    if (!o.linked) continue;
    const key = `${o.erp_customer_id}|${o.linked}`;
    if (byKey.has(key)) join(o, [byKey.get(key)]);
    if (copyByKey.has(key) && (o.done || byKey.has(key))) usedCopy.add(copyByKey.get(key));
  }
  // 2. the copy's order of the same number, whatever its date (also one whose app order was cancelled: the copy still counts it)
  for (const c of copy) {
    const e = byKey.get(keyOf(c));
    if (!e) continue;
    usedCopy.add(c);
    if (!taken.has(e)) heldBy.set(e, c);
  }
  // 3. the pairing of the sales totals, delivered orders first
  for (const done of [true, false]) joinPairs(open(done), pairAlike(open(done), free()));
  // 4. an app order beside an order the copy holds: one sale (the sales totals count the copy's only)
  const heldPairs = pairAlike(open(true), [...heldBy.keys()].filter((e) => e.total >= 1));
  joinPairs(open(true), heldPairs);
  // 5. what is left of the copy: renumbered in the file since (a free Excel order first, else one an app order was paired with), or moved to
  //    another customer
  const moved = new Map(); // Excel order -> the copy's order it was
  const sameMoney = (e, x) => Math.abs(e.total - x.total) <= 1;
  // its app order already stands for another order of the copy, or for this number
  const linkedByNumber = (e) => (taken.get(e) ?? []).some((o) => o.linked && (o.linked === e.order_id || copyByKey.has(`${o.erp_customer_id}|${o.linked}`)));
  for (const c of copy) {
    if (usedCopy.has(c) || c.total < 1) continue;
    const loose = (x) => !heldBy.has(x) && !moved.has(x) && !copyByKey.has(keyOf(x)) && sameMoney(x, c);
    const renumbered = (x) => loose(x) && x.erp_customer_id === c.erp_customer_id && x.date >= shift(c.date, -RENUMBERED_DAYS) && x.date <= shift(c.date, RENUMBERED_DAYS);
    const e =
      excel.find((x) => loose(x) && !taken.has(x) && x.order_id === c.order_id) ??
      excel.find((x) => renumbered(x) && !taken.has(x)) ??
      excel.find((x) => renumbered(x) && !linkedByNumber(x));
    if (!e) continue;
    usedCopy.add(c);
    if (!taken.has(e)) moved.set(e, c);
  }
  // 6. an app order and an order of the copy the file does not have as such: one sale, one line. `beside` = shown with that copy order's row
  const beside = new Map(); // app order id -> that copy order; only when the row is shown (the file's order is in the period)
  const movedCopies = [...moved].filter(([e]) => e.date >= from && e.date <= to).map(([, c]) => c);
  for (const [id, c] of pairAlike(open(true), movedCopies)) beside.set(id, c.parts?.[0] ?? c);
  const lone = copy.filter((c) => !usedCopy.has(c) && c.total >= 1);
  for (const c of pairAlike(open(true).filter((o) => !beside.has(o.id)), lone).values()) for (const part of c.parts ?? [c]) usedCopy.add(part);

  // 7. perhaps the same sale: every Excel order of the period still unexplained, against what is unexplained in the app: first an order linked
  //    to that number (its customer was corrected in the file), then the same customer's, the nearest amount and day first
  const perhaps = new Map(); // Excel order -> { app: order } | { copy: order }
  const days = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;
  const unexplained = free().filter((e) => e.date >= from && e.date <= to && !moved.has(e));
  const leftApp = app.filter((o) => o.gross > 0 && !answers.has(o.id) && !beside.has(o.id));
  const leftCopy = copy.filter((c) => !usedCopy.has(c) && c.total >= 1);
  // the smaller at least a third of the larger: a typing mistake, a changed order or one half of a split -- not 15,000 beside 1,000,000
  const sameSize = (a, b) => Math.min(a, b) * 3 >= Math.max(a, b);
  const guesses = [];
  for (const e of unexplained) {
    for (const o of leftApp) {
      const byNumber = o.linked === e.order_id && sameSize(o.gross, e.total);
      const gap = Math.min(Math.abs(o.gross - e.total), Math.abs(o.amount - e.total));
      const far = Math.min(days(o.created, e.date), o.done ? days(o.date, e.date) : Infinity);
      if (byNumber || (o.erp_customer_id === e.erp_customer_id && far <= PERHAPS_DAYS && sameSize(o.gross, e.total))) guesses.push({ e, app: o, key: `a${o.id}`, first: byNumber ? 0 : 1, gap, far });
    }
    for (const c of leftCopy) if ((c.erp_customer_id === e.erp_customer_id || c.order_id === e.order_id) && sameSize(c.total, e.total)) guesses.push({ e, copy: c, key: `c${keyOf(c)}`, first: c.order_id === e.order_id ? 0 : 1, gap: Math.abs(c.total - e.total), far: days(c.date, e.date) });
  }
  guesses.sort((a, b) => a.first - b.first || a.gap - b.gap || a.far - b.far);
  const guessed = new Set();
  for (const g of guesses) {
    if (perhaps.has(g.e) || guessed.has(g.key)) continue;
    perhaps.set(g.e, g);
    guessed.add(g.key);
    if (g.copy) usedCopy.add(g.copy);
  }
  // one app order typed as several Excel orders: what is still unexplained is shown beside an app order that already explains a part, while
  // the parts still fit into its amount (more than that is another sale, really missing)
  const explained = new Map();
  for (const [e, g] of perhaps) if (g.app) explained.set(g.app.id, (explained.get(g.app.id) ?? 0) + e.total);
  for (const g of guesses) {
    if (!g.app || perhaps.has(g.e)) continue;
    const sum = (explained.get(g.app.id) ?? 0) + g.e.total;
    if (sum > g.app.gross * 1.05) continue;
    perhaps.set(g.e, g);
    explained.set(g.app.id, sum);
  }

  const appRow = (o) => ({ id: o.id, order_code: o.order_code || `#${o.id}`, date: o.done ? o.date : o.created, status: o.status, amount: o.amount });
  const excelRow = (e) => ({ order_id: e.order_id, date: e.date, amount: Math.round(e.total) });
  const who = (x) => ({ customer_name: x.customer_name, erp_customer_id: x.erp_customer_id || "", channel: x.channel });
  const inPeriod = (d) => d >= from && d <= to;
  const out = { missing_in_app: [], missing_in_excel: [], not_delivered: [], different: [], perhaps: [], same: { count: 0, amount: 0 }, returns: { count: 0, amount: 0 }, in_copy: { count: 0, amount: 0 } };
  const copyRow = (c) => ({ id: null, order_code: c.order_id, date: c.date, status: "excel_copy", amount: Math.round(c.total) });
  for (const e of excel) {
    if (!inPeriod(e.date)) continue;
    if (e.total <= -1) {
      if (!taken.has(e)) {
        out.returns.count += 1;
        out.returns.amount += Math.round(-e.total);
      }
      continue;
    }
    if (taken.has(e)) continue;
    const held = heldBy.get(e);
    const other = moved.get(e) ?? (held && Math.abs(held.total - e.total) > 1 ? held : null);
    if (other) out.different.push({ ...who(e), excel: [excelRow(e)], app: [...app.filter((o) => beside.get(o.id) === other).map(appRow), copyRow(other)] });
    else if (held) {
      if (e.total >= 1) {
        out.in_copy.count += 1;
        out.in_copy.amount += Math.round(e.total);
      }
    } else if (perhaps.has(e)) {
      const g = perhaps.get(e);
      out.perhaps.push({ ...who(e), excel: [excelRow(e)], app: [g.app ? appRow(g.app) : copyRow(g.copy)] });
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
    const o1 = orders[0];
    const sure = orders.every((o) => o.linked && parts.some((p) => p.order_id === o.linked))
      || (orders.length === 1 && parts.length === 1 && (heldPairs.has(o1.id) || (parts[0].date >= shift(o1.created, -SURE_DAYS) && parts[0].date <= shift(o1.date, SURE_DAYS))));
    const total = parts.reduce((n, p) => n + p.total, 0);
    const sum = (f) => orders.reduce((n, o) => n + f(o), 0);
    if (orders.some((o) => !o.done)) out.not_delivered.push(row);
    // the Excel may hold the sale with or without its return
    else if (Math.abs(total - sum((o) => o.amount)) <= 1 || Math.abs(total - sum((o) => o.gross)) <= 1) {
      // the same money on days far apart, or several orders that add up, can also be another sale nobody typed: shown, not counted as the same
      if (!sure) {
        out.perhaps.push(row);
        continue;
      }
      const own = parts.filter((p) => inPeriod(p.date)); // only the period's Excel orders: the line says "n of the Excel's m"
      out.same.count += own.length;
      out.same.amount += Math.round(own.reduce((n, p) => n + p.total, 0));
    } else out.different.push(row);
  }
  for (const o of app) {
    if (!o.done || o.amount <= 0 || !inPeriod(o.date) || answers.has(o.id) || beside.has(o.id) || guessed.has(`a${o.id}`)) continue;
    // goods sent instead of returned ones, the original standing in the Excel in full: the Excel's amount is right as it is (appSales.js)
    if (o.replaces != null && !o.return_booked && answers.has(o.replaces)) continue;
    if (String(o.linked ?? "").startsWith("excel-stop-")) continue; // a person answered "Already in Excel" (orders/excelStopReview.js)
    out.missing_in_excel.push({ ...who(o), excel: [], app: [appRow(o)] });
  }
  for (const c of copy) if (!usedCopy.has(c) && inPeriod(c.date) && c.total >= 1) out.missing_in_excel.push({ ...who(c), excel: [], app: [copyRow(c)] });
  const newest = (r) => (r.excel[0] ?? r.app[0]).date;
  for (const list of [out.missing_in_app, out.missing_in_excel, out.not_delivered, out.different, out.perhaps]) list.sort((a, b) => newest(b).localeCompare(newest(a)));
  const held = excel.filter((e) => inPeriod(e.date) && e.total >= 1);
  return { ...out, excel: { count: held.length, amount: Math.round(held.reduce((n, e) => n + e.total, 0)), last_day: excel.reduce((d, e) => (e.date > d ? e.date : d), "") || null } };
}
