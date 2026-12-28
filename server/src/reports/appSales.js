// The app's own sales inside the sales totals (owner, 2026-12-24: "yes, count delivered app orders in main sales total"). Every sales figure
// was read from the Excel's order lines only, so a delivered app order the Excel did not hold yet was no sale anywhere: the upload stopped on
// 9 Dec and Home showed 6.1M while 61 delivered app orders (18.2M) waited. The rule, in this one place:
//
//   sales = the Excel's order lines + the app's delivered / recorded orders the Excel does not hold, less their decided returns,
//           on the day of delivery (Yerevan).
//
// One sale is counted once:
//   - an app order linked to an Excel order that is still in the workbook is the Excel's (a link to an order no longer there does not count);
//   - an app order NOT linked, whose customer has a free Excel order (no app order linked to it) that looks like the same sale (alike()
//     below: the total or a quantity was corrected on one side), is NOT added: the Excel's amount stands, and the order is in `to_check`
//     with that Excel order's number, for a person to link or correct. Each Excel order answers for one app order only, except when amounts
//     add up exactly: one app order typed as 2-3 Excel orders, or 2-3 app orders typed as one;
//   - a replacement order sent for a return the Excel does not hold yet adds nothing while the original sale stands there in full: the goods
//     back and the goods sent instead are the same money (orders/returnReplacement.js).
// Orders delivered before APP_SALES_FROM never count: those months are closed in the Excel, and older unlinked deliveries are history from
// before the matching (the same reason orders/notInExcel.js looks back 90 days only).
import { pool } from "../db/pool.js";
import { DONE_SQL } from "../orders/orderRecord.js";
import { compareErpOrder } from "../orders/erpTwinCompare.js";

export const APP_SALES_FROM = "2026-12-01";
export const INTERNAL_STOCK_ACCOUNT = "10000"; // never a sale (dashboardKpis.js)
const DAYS_BEFORE = 7; // the order typed into the app up to a week after the Excel's date of the sale
const DAYS_AFTER = 14; // the Excel entered up to two weeks after the delivery (erpAutoMatch.js)
const DAYS_AFTER_SAME = 60; // the same sale to the dram or the piece: also when a backlog is typed in late under the day of typing
const DAY_MS = 86400000;
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

// The day the order became delivered. Without a history row: the day it was created, never the last change (a correction would move the sale).
export const DELIVERED_ON = "COALESCE((SELECT max(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = 'delivered' AND h.old_status IS DISTINCT FROM 'recorded'), o.created_at)";

// An app order (alias o, its customer c) the Excel does not hold: no link to an Excel order still in the workbook, and not answered
// "Already in Excel" on the Excel-stopped review card (plan X1, orders/excelStopReview.js: a person saw the Excel holds it under another
// number or total -- the Excel's line is the sale, the order adds nothing). Also the pay "sales" basis (money/paySales.js).
export const NOT_IN_EXCEL_SQL = `(o.erp_matched_order_id IS NULL OR NOT EXISTS (SELECT 1 FROM erp_order_lines l WHERE l.order_id = o.erp_matched_order_id AND l.erp_customer_id = c.erp_customer_id))
       AND COALESCE(o.erp_matched_order_id, '') NOT LIKE 'excel-stop-%'`;

const ORDERS_SQL = `
  SELECT * FROM (
    SELECT o.id, o.order_code, o.customer_id, o.total_amd::float8 AS gross, c.name AS customer_name, btrim(c.erp_customer_id) AS erp_customer_id,
           COALESCE(ecd.assigned_sales_rep, c.sales_channel) AS channel,
           to_char(o.created_at AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS created,
           to_char(${DELIVERED_ON} AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS date,
           (SELECT COALESCE(SUM(r.credit_amd), 0)::float8 FROM order_returns r
             WHERE r.order_id = o.id AND r.kind = 'return' AND r.status IN ('approved', 'done')) AS returned,
           rr.order_id AS replaces, rr.recorded_at IS NOT NULL AS return_booked,
           (SELECT x.decision FROM excel_stop_reviews x WHERE x.order_id = o.id ORDER BY x.id DESC LIMIT 1) IS NOT DISTINCT FROM 'not_in_excel' AS surely_new
      FROM orders o JOIN customers c ON c.id = o.customer_id
      LEFT JOIN order_returns rr ON rr.id = o.replacement_for_return_id
      LEFT JOIN erp_customer_data ecd ON ecd.erp_customer_id = c.erp_customer_id
     WHERE o.status IN ${DONE_SQL} AND o.cancelled_at IS NULL
       AND o.updated_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Yerevan') -- a delivery is never later than the order's last change
       AND COALESCE(btrim(c.erp_customer_id), '') <> '${INTERNAL_STOCK_ACCOUNT}'
       AND ${NOT_IN_EXCEL_SQL}
       %SCOPE%
  ) x WHERE date::date >= $1::date ORDER BY date, id`;
// One customer's run (plan X5c, the customer card): only the orders that can compete with theirs for an Excel order -- their own and
// those of every customer with the same Customer ID (pairing is per Customer ID). A replacement order and its original are the same
// customer's (orders/returnReplacement.js), so `sameMoney` sees the same orders. The result for that customer is the company-wide one.
const ORDERS_ALL_SQL = ORDERS_SQL.replace("%SCOPE%", "");
const ORDERS_ONE_SQL = ORDERS_SQL.replace("%SCOPE%", "AND (c.id = $2 OR ($3::text <> '' AND btrim(c.erp_customer_id) = $3))");

// the pieces kept: ordered less returned
export const ITEMS_SQL = `
  SELECT oi.order_id, lower(btrim(p.erp_product_id)) AS pid, concat_ws(' ', oi.brand, oi.product_name, p.unit) AS label,
         GREATEST(oi.quantity - COALESCE((SELECT SUM(ri.quantity) FROM order_return_items ri JOIN order_returns r ON r.id = ri.return_id
             WHERE ri.order_item_id = oi.id AND r.kind = 'return' AND r.status IN ('approved', 'done')), 0), 0)::float8 AS qty,
         COALESCE(product_liters(p.size_l, p.unit), 0)::float8 AS liters
    FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ANY($1::int[])`;

// the customers' Excel orders no app order is linked to
const FREE_EXCEL_SQL = `
  SELECT l.erp_customer_id, l.order_id, to_char(MIN(l.order_date), 'YYYY-MM-DD') AS date, SUM(COALESCE(l.revenue_amd, 0))::float8 AS total,
         json_agg(json_build_object('pid', lower(btrim(l.product_id)), 'qty', l.qty::float8)) AS items
    FROM erp_order_lines l
   WHERE l.erp_customer_id = ANY($1::text[]) AND l.order_date BETWEEN $2::date AND $3::date
     AND NOT EXISTS (SELECT 1 FROM orders x JOIN customers xc ON xc.id = x.customer_id WHERE x.erp_matched_order_id = l.order_id AND xc.erp_customer_id = l.erp_customer_id)
   GROUP BY l.erp_customer_id, l.order_id`;

// How alike an app order and a free Excel order are: 0 = the same sale (same total, or the same products and quantities), up = less alike,
// null = another sale. Alike: totals within 5 % (but not when the two have no product in common), or at least half of all their products in
// common and totals within 30 %.
export function alike(order, excel) {
  const gap = Math.min(Math.abs(order.gross - excel.total), Math.abs(order.amount - excel.total));
  if (gap <= 1) return 0;
  const cmp = compareErpOrder(order.items, excel.items, order.amount, excel.total);
  if (cmp.products_total > 0 && cmp.products_same === cmp.products_total && cmp.qty_diff_pct === 0) return 0;
  const share = excel.total > 0 ? gap / excel.total : 1;
  const otherProducts = cmp.products_same === 0 && [order.items, excel.items].every((l) => l.length > 0 && l.every((i) => i.pid));
  if (share <= 0.05) return otherProducts ? null : share;
  return cmp.products_total > 0 && cmp.products_same / cmp.products_total >= 0.5 && share <= 0.3 ? share : null;
}

// Every group of 2 or 3 of `list` whose `value` adds up to `total` (within 1 AMD): the first one found, or null. At most the 12 first are tried.
function addsUp(list, total, value) {
  const l = list.slice(0, 12);
  for (let i = 0; i < l.length; i++) {
    for (let j = i + 1; j < l.length; j++) {
      const two = value(l[i]) + value(l[j]);
      if (Math.abs(two - total) <= 1) return [l[i], l[j]];
      for (let k = j + 1; k < l.length; k++) if (Math.abs(two + value(l[k]) - total) <= 1) return [l[i], l[j], l[k]];
    }
  }
  return null;
}
// near() with each app order's window worked out once (pairing asks it for every Excel order of the customer, several times)
function nearOnce() {
  const windows = new Map();
  return (o, e, after = DAYS_AFTER) => {
    let w = windows.get(o);
    if (!w) windows.set(o, (w = { from: shift(o.created, -DAYS_BEFORE), to: new Map() }));
    if (!(e.date >= w.from)) return false; // as near(): the window's end is only worked out for an Excel order after its start
    let to = w.to.get(after);
    if (to === undefined) w.to.set(after, (to = shift(o.date, after)));
    return e.date <= to;
  };
}

// Pairs each app order with at most one free Excel order and the reverse, the most alike first, then the nearest day: the same sales, then
// the groups that add up exactly (an app order typed as 2-3 Excel orders, 2-3 app orders typed as one), then the only alike ones. Map(app order id -> the Excel order(s) as one).
// Orders and Excel orders are grouped by customer once: one customer's pairing never looks at another's orders (it used to re-filter every
// open order for every customer, which grew with the square of the open orders; 22 s at 120k). Same pairs, order and tie-breaks as before
// (test/appSalesPairing.test.js holds the old version and compares both on random data).
export function pairAlike(orders, excelOrders) {
  const near = nearOnce();
  const byCustomer = new Map();
  for (const e of excelOrders) {
    const list = byCustomer.get(e.erp_customer_id);
    if (list) list.push(e);
    else byCustomer.set(e.erp_customer_id, [e]);
  }
  const ordersOf = new Map(); // only the customers with Excel orders: the others have nothing to pair
  for (const o of orders) {
    if (!byCustomer.has(o.erp_customer_id)) continue;
    const list = ordersOf.get(o.erp_customer_id);
    if (list) list.push(o);
    else ordersOf.set(o.erp_customer_id, [o]);
  }
  const pairs = [];
  for (const o of orders) {
    for (const e of byCustomer.get(o.erp_customer_id) ?? []) {
      if (!near(o, e, DAYS_AFTER_SAME)) continue;
      const score = alike(o, e);
      if (score != null && (score === 0 || near(o, e))) pairs.push({ o, e, score, days: Math.abs(Date.parse(e.date) - Date.parse(o.date)) });
    }
  }
  pairs.sort((a, b) => a.score - b.score || a.days - b.days || a.o.id - b.o.id || String(a.e.order_id).localeCompare(String(b.e.order_id)));
  const result = new Map();
  const used = new Set();
  const take = (list) => {
    for (const { o, e } of list) {
      if (result.has(o.id) || used.has(e)) continue;
      result.set(o.id, e);
      used.add(e);
    }
  };
  take(pairs.filter((p) => p.score === 0));
  for (const [customer, list] of byCustomer) {
    const own = ordersOf.get(customer) ?? [];
    const free = () => list.filter((e) => !used.has(e) && e.total > 0);
    const left = () => own.filter((o) => !result.has(o.id));
    for (const o of left()) {
      const parts = addsUp(free().filter((e) => near(o, e)), o.amount, (e) => e.total);
      if (!parts) continue;
      parts.forEach((e) => used.add(e));
      result.set(o.id, { ...parts[0], order_id: parts.map((e) => e.order_id).join(" + "), total: parts.reduce((n, e) => n + e.total, 0), parts });
    }
    for (const e of free()) {
      const parts = addsUp(left().filter((o) => near(o, e)), e.total, (o) => o.amount);
      if (!parts) continue;
      used.add(e);
      parts.forEach((o) => result.set(o.id, e));
    }
  }
  take(pairs);
  return result;
}

/**
 * The app's sales the Excel does not hold, delivered from..to (YYYY-MM-DD, both included):
 *   { counted, to_check, amount } -- `counted` are added to the Excel's sales (amount = their sum), `to_check` are not (see above).
 * `excel_held` = every order (whatever its day) the Excel holds unlinked, also replacements and fully returned ones: [{ id, date of the Excel order }].
 * A row: { id, order_code, customer_id, customer_name, erp_customer_id, channel, date, amount, liters, qty, labels, excel }, where
 * excel = { order_id, date, total } on a to_check row.
 */
//  { customerId }: only that customer's rows (and those of the customers sharing its Customer ID), read without the rest of the company.
export async function appSales({ from, to }, db = pool, { customerId = null } = {}) {
  const none = { counted: [], to_check: [], amount: 0, excel_held: [] };
  if (to < APP_SALES_FROM || from > to) return none;
  // every open order, not only the period's: which Excel order answers for which app order must not depend on the dates asked for
  const { rows: open } = customerId == null
    ? await db.query(ORDERS_ALL_SQL, [APP_SALES_FROM])
    : await db.query(ORDERS_ONE_SQL, [APP_SALES_FROM, customerId, (await db.query("SELECT btrim(COALESCE(erp_customer_id, '')) AS e FROM customers WHERE id = $1", [customerId])).rows[0]?.e ?? ""]);
  if (!open.length) return none;
  const { rows: items } = await db.query(ITEMS_SQL, [open.map((o) => o.id)]);
  const itemsOf = new Map();
  for (const i of items) {
    const list = itemsOf.get(i.order_id);
    if (list) list.push(i);
    else itemsOf.set(i.order_id, [i]);
  }
  const all = open.map((o) => {
    const own = itemsOf.get(o.id) ?? [];
    return {
      ...o,
      amount: Math.max(0, Math.round(o.gross - o.returned)),
      items: own,
      qty: own.reduce((n, i) => n + i.qty, 0),
      liters: own.reduce((n, i) => n + i.qty * i.liters, 0),
      labels: own.map((i) => i.label),
    };
  });
  const orders = all.filter((o) => o.amount > 0); // a fully returned order is no sale
  const returned = all.filter((o) => !(o.amount > 0) && !o.surely_new);
  const erpIds = [...new Set(all.map((o) => o.erp_customer_id).filter(Boolean))];
  let twins = new Map();
  let returnedTwins = new Map();
  if (erpIds.length) {
    const first = all.reduce((d, o) => (o.created < d ? o.created : d), all[0].created);
    const last = all.reduce((d, o) => (o.date > d ? o.date : d), all[0].date);
    const { rows: excel } = await db.query(FREE_EXCEL_SQL, [erpIds, shift(first, -DAYS_BEFORE), shift(last, DAYS_AFTER_SAME)]);
    twins = pairAlike(orders.filter((o) => !o.surely_new), excel); // a person saw the Excel does not hold it (the Excel-stopped review)
    // the fully returned ones against the Excel orders still free, by what was sold: no sale on this screen either way, but pay takes the sale
    // and its return apart (money/paySales.js) and must know the Excel holds the sale
    const used = new Set([...twins.values()].flatMap((e) => e.parts ?? [e]));
    returnedTwins = pairAlike(returned.map((o) => ({ ...o, amount: o.gross })), excel.filter((e) => !used.has(e)));
  }
  // the original sale is counted here (less its return) or stands in the Excel in full (linked, paired above, or of a closed month)
  const isOpen = new Set(open.map((o) => o.id));
  const sameMoney = (o) => o.replaces != null && !o.return_booked && !(isOpen.has(o.replaces) && !twins.has(o.replaces));
  const inPeriod = orders
    .filter((o) => o.date >= from && o.date <= to && !sameMoney(o))
    .map(({ items: _items, gross: _gross, returned: _returned, created: _created, replaces: _replaces, return_booked: _booked, surely_new: _new, ...o }) => {
      const e = twins.get(o.id);
      return { ...o, excel: e ? { order_id: e.order_id, date: e.date, total: Math.round(e.total) } : null };
    });
  const counted = inPeriod.filter((o) => !o.excel);
  return { counted, to_check: inPeriod.filter((o) => o.excel), amount: counted.reduce((n, o) => n + o.amount, 0), excel_held: [...twins, ...returnedTwins].map(([id, e]) => ({ id, date: e.date })) };
}
