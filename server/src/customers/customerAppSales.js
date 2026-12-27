// One customer's app sales once the Excel stopped (plan X5c, owner 2026-12-27: "usual order", "repeat last order", the Frequent list and the
// customer's sales history count DELIVERED orders only). The orders are the ones the sales totals count (reports/appSales.js through
// its customer scope, imported, never copied): delivered / recorded app orders the Excel does not hold, not paired with a free Excel order,
// on the delivery day, their amount net of decided returns. A cancelled, rejected, draft or not-yet-delivered order is never one of them, and
// an order the Excel holds is not one either (the Excel's line stands for it), so nothing is counted twice. Live Excel: null (every screen as before).
import { pool } from "../db/pool.js";
import { appSales, APP_SALES_FROM } from "../reports/appSales.js";
import { excelStopped } from "../erp/excelStopped.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { compareVersions, parseVersion } from "../middleware/appVersion.js";

/**
 * The customer's counted app sales delivered from `from` (default APP_SALES_FROM) up to today, newest first:
 * [{ id, order_code, date (delivery day), amount, liters, qty }], or null while the Excel is live. Read for this customer alone
 * (appSales' customer scope: the same rows as the company-wide run, without reading every open order of the company).
 */
export async function customerAppSales(customerId, db = pool, { from = APP_SALES_FROM, today = yerevanToday() } = {}) {
  if (!(await excelStopped(db))) return null;
  const app = await appSales({ from: from < APP_SALES_FROM ? APP_SALES_FROM : from, to: today }, db, { customerId: Number(customerId) });
  return app.counted
    .filter((o) => o.customer_id === Number(customerId))
    .map((o) => ({ id: o.id, order_code: o.order_code, date: o.date, amount: o.amount, liters: o.liters, qty: o.qty }))
    .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
}

/**
 * The customer's order history rows (GET /customers/:id/erp-orders) for those sales, in the Excel rows' shape and flagged
 * source: "app" (with app_order_id, so a screen opens the app order): order_id = the order's code, total_amd = its amount net of returns.
 */
export async function appSaleHistoryRows(sales, db = pool) {
  if (!sales?.length) return [];
  const { rows } = await db.query(
    `SELECT oi.order_id, array_remove(array_agg(DISTINCT NULLIF(trim(COALESCE(p.brand, oi.brand)), '')), NULL) AS brands
       FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ANY($1::int[]) GROUP BY oi.order_id`,
    [sales.map((s) => s.id)]
  );
  const brandsOf = new Map(rows.map((r) => [r.order_id, r.brands]));
  return sales.map((s) => ({
    source: "app",
    app_order_id: s.id,
    order_id: s.order_code || `#${s.id}`,
    order_date: s.date,
    date_key: s.date,
    total_amd: s.amount,
    items_qty: s.qty,
    liters: s.liters,
    brands: brandsOf.get(s.id) ?? [],
  }));
}

/** The usual size of an order day (the card's "usual order"): the median of the day totals when there are 4+ days, else null. */
export function usualDayAmount(dayTotals) {
  const days = [...dayTotals.values()].filter((v) => v > 0).sort((a, b) => a - b);
  if (days.length < 4) return null;
  const m = Math.floor(days.length / 2);
  return Math.round(days.length % 2 ? days[m] : (days[m - 1] + days[m]) / 2);
}

/**
 * The card's "usual order" (customers.usual_order_amd) once the Excel stopped: the order days of the last 365 days, the Excel's (up to its
 * last day) and the delivered app sales (customerAppSales), a day's total the sum of both. undefined while the Excel is live (the card keeps
 * its Excel-only figure); null for the company's own stock account 10000 (never a sale) or fewer than 4 order days.
 */
// `sales`: the customer's customerAppSales already read (the card reads them once for several figures).
export async function usualOrderAmd(customer, db = pool, { today = yerevanToday(), sales: known } = {}) {
  const from = new Date(Date.parse(`${today}T00:00:00Z`) - 365 * 86400000).toISOString().slice(0, 10);
  const sales = (known === undefined ? await customerAppSales(customer.id, db, { from, today }) : known)?.filter((s) => s.date >= from) ?? null;
  if (!sales) return undefined;
  if (customer.erp_customer_id === "10000") return null;
  const days = new Map();
  if (customer.erp_customer_id) {
    const { rows } = await db.query(
      `SELECT to_char(order_date, 'YYYY-MM-DD') AS d, sum(revenue_amd)::float8 AS amd FROM erp_order_lines
        WHERE erp_customer_id = $1 AND order_date >= $2::date GROUP BY order_date`,
      [customer.erp_customer_id, from]
    );
    for (const r of rows) days.set(r.d, r.amd);
  }
  for (const s of sales) days.set(s.date, (days.get(s.date) ?? 0) + s.amount);
  return usualDayAmount(days);
}

// Plan X5c: a phone from 1.713.0 on (X-App-Version, client api/core.js) lists the app's delivered sales among the customer's orders
// (GET /customers/:id/erp-orders) and expects the card's shape that goes with it; an older phone (or a caller without the header: the bot,
// scripts) keeps the old shape, so nothing is counted twice while the service worker updates. The same URL either way: saved offline
// copies and caches stay keyed as before. ?app=1 also asks for it (tests, tools).
const LISTS_APP_SALES_SINCE = [1, 713, 0];
export function listsAppSalesFor(req) {
  if (req.query?.app === "1") return true;
  const phone = parseVersion(req.get?.("X-App-Version"));
  return Boolean(phone) && compareVersions(phone, LISTS_APP_SALES_SINCE) >= 0;
}
