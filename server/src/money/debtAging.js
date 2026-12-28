// Invoice-based debt aging for the reports (Customer debt, Debt balances, Unpaid invoices).
// The same FIFO rule as debtAge.js: payments clear the oldest invoices first, so the debt is made
// of the newest orders (walk newest -> oldest until they add up to the debt; the rest is the
// opening balance of the paper era). Each unpaid piece ages by its own due date = order date +
// the customer's credit term, so the buckets count days PAST DUE, not days since the last payment.
import { ERP_OPENING_DATE, dueDays } from "./debtAge.js";
import { appSaleLines } from "../reports/appSaleLines.js";

export const AGING_BUCKETS = ["not_due", "d1_30", "d31_60", "d61_90", "d90_plus", "opening"];
const AMOUNT_EPSILON = 1; // AMD

export function bucketOfDueDays(days) {
  if (days <= 0) return "not_due";
  if (days <= 30) return "d1_30";
  if (days <= 60) return "d31_60";
  if (days <= 90) return "d61_90";
  return "d90_plus";
}

// orders: [{ order_id, date: "YYYY-MM-DD", total, term_days? }] newest first. debt <= 0 -> nothing unpaid.
export function allocateFifo({ orders, debt, today, termDays }) {
  const result = { invoices: [], opening: null, buckets: Object.fromEntries(AGING_BUCKETS.map((b) => [b, 0])), oldest_due_days: null, overdue_amd: 0 };
  let remaining = Number(debt) || 0;
  if (remaining <= AMOUNT_EPSILON) return result;
  for (const o of orders) {
    if (remaining <= AMOUNT_EPSILON) break;
    const total = Number(o.total) || 0;
    if (total <= 0) continue;
    const unpaid = Math.min(total, remaining);
    remaining -= unpaid;
    // an app order with its own payment term (plan X3: Excel stopped) is due by it; every other order by the customer's term
    const days = dueDays(o.date, today, o.term_days ?? termDays);
    const bucket = bucketOfDueDays(days);
    result.invoices.push({ order_id: o.order_id, ...(o.code ? { code: o.code } : {}), ...(o.term_days != null ? { term_days: o.term_days } : {}), date: o.date, total, unpaid, due_days: days, bucket });
    result.buckets[bucket] += unpaid;
  }
  if (remaining > AMOUNT_EPSILON) {
    const days = dueDays(ERP_OPENING_DATE, today, termDays);
    result.opening = { unpaid: remaining, due_days: days, bucket: "opening" };
    result.buckets.opening += remaining;
  }
  const dueList = [...result.invoices.map((i) => i.due_days), ...(result.opening ? [result.opening.due_days] : [])];
  if (dueList.length) result.oldest_due_days = Math.max(...dueList);
  result.overdue_amd = Math.round(
    result.invoices.filter((i) => i.due_days > 0).reduce((s, i) => s + i.unpaid, 0) + (result.opening && result.opening.due_days > 0 ? result.opening.unpaid : 0)
  );
  return result;
}

// Every customer's Excel orders (one total per order and date), newest first. The order lines change once a day (the ERP sync) but are
// read on every Debt balances, Customer debt and dashboard load, so the server keeps this copy and reloads it only when the table's
// version (migration 168: raised by every statement that changes it) has moved. Owner, 2026-10-29: "make the server faster".
let allOrders = null; // { version, map }
let loadingAll = null; // { version, promise }

async function orderLinesVersion(db) {
  const { rows } = await db.query("SELECT version FROM data_versions WHERE table_name = 'erp_order_lines'");
  return rows[0] ? String(rows[0].version) : null;
}

function groupOrders(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.erp_customer_id)) map.set(r.erp_customer_id, []);
    map.get(r.erp_customer_id).push({ order_id: r.order_id, date: r.date, total: Number(r.total) });
  }
  return map;
}

async function allOrdersMap(db, version) {
  if (allOrders?.version === version) return allOrders.map;
  if (loadingAll?.version !== version) {
    const promise = db
      .query(
        `SELECT erp_customer_id, order_id, to_char(order_date, 'YYYY-MM-DD') AS date, SUM(COALESCE(revenue_amd, 0)) AS total
         FROM erp_order_lines GROUP BY erp_customer_id, order_id, order_date
         ORDER BY erp_customer_id, order_date DESC, order_id DESC`
      )
      .then(({ rows }) => {
        const map = groupOrders(rows);
        // a version read before the load: a change while loading only makes the next request load again
        allOrders = { version, map };
        return map;
      })
      .finally(() => {
        if (loadingAll?.promise === promise) loadingAll = null;
      });
    loadingAll = { version, promise };
  }
  return loadingAll.promise;
}

// A few customers (a customer card) are read straight from the table unless the copy is already current; a long list builds the copy.
const COPY_FROM = 50;

// erpIds -> Map(erpId -> [{ order_id, date, total }]) newest first, optionally only orders up to asOf.
export async function loadOrdersNewestFirst(db, erpIds, { asOf = null } = {}) {
  const ids = [...new Set((erpIds ?? []).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;
  const version = await orderLinesVersion(db);
  if (version && (ids.length >= COPY_FROM || allOrders?.version === version)) {
    const all = await allOrdersMap(db, version);
    for (const id of ids) {
      const list = all.get(id);
      if (!list) continue;
      const shown = asOf ? list.filter((o) => o.date <= String(asOf)) : list.slice();
      if (shown.length) map.set(id, shown);
    }
    return map;
  }
  const params = [ids];
  let bound = "";
  if (asOf) {
    params.push(asOf);
    bound = "AND order_date <= $2::date";
  }
  const { rows } = await db.query(
    `SELECT erp_customer_id, order_id, to_char(order_date, 'YYYY-MM-DD') AS date, SUM(COALESCE(revenue_amd, 0)) AS total
     FROM erp_order_lines WHERE erp_customer_id = ANY($1) ${bound}
     GROUP BY erp_customer_id, order_id, order_date
     ORDER BY erp_customer_id, order_date DESC, order_id DESC`,
    params
  );
  return groupOrders(rows);
}

// Excel stopped (plan X5c-A): the app's DELIVERED sales of the customers (internal ids) delivered from..to, as orders newest first --
// reports/appSales.js through appSaleLines (delivered / recorded app orders the Excel does not hold, less their decided returns, on the
// delivery day), so "last order" and "orders of 12 months" are what the customer received (his debt). Map(customerId -> [{ order_id: 'app-<id>', code,
// date, total }]); empty while the Excel is live (the Excel's order lines are the whole story then).
export async function appOrdersNewestFirst(db, customerIds, { from, to }) {
  const map = new Map();
  const ids = new Set((customerIds ?? []).map(Number).filter(Number.isInteger));
  if (!ids.size) return map;
  const app = await appSaleLines({ from, to }, db, { withLines: false, basis: "delivered" });
  for (const o of app?.orders ?? []) {
    if (!ids.has(o.customer_id)) continue;
    map.set(o.customer_id, [...(map.get(o.customer_id) ?? []), { order_id: `app-${o.id}`, code: o.order_code, date: o.date, total: o.amount }]);
  }
  for (const list of map.values()) list.sort((a, b) => b.date.localeCompare(a.date) || String(b.order_id).localeCompare(String(a.order_id)));
  return map;
}
