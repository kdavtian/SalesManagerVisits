// Vaghinak's funnel once the Excel stopped (plan X5c, owner 2026-12-27). The funnel, the next steps and the "similar shops buy this" hint read
// the Excel's order lines; after the last Excel day (9 Dec) those lines slowly leave the 90-day window, so every shop looked like it bought
// fewer groups and fewer litres and the funnel job moved customers DOWN every 3 hours. While the Excel is stopped they also take the app's
// delivered sales (reports/appSaleLines.js: the delivered basis of the management figures, imported, never copied here), one row per piece
// kept (net of returns) with the customer, the catalog product (also one without an ERP id), its family and litres. Live Excel: no rows.
import { appSaleLines } from "../../reports/appSaleLines.js";
import { yerevanToday } from "../../utils/yerevanDate.js";

const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * The app's sales pieces of the days (today - toDaysAgo - days, today - toDaysAgo] -- the same days as the Excel's
 * `order_date > today - days` (toDaysAgo 0) -- as the six arrays of appLinesSql; null while the Excel is live.
 */
export async function funnelAppLines(db, days, { toDaysAgo = 0, today = yerevanToday() } = {}) {
  const to = shift(today, -toDaysAgo);
  const app = await appSaleLines({ from: shift(to, -days + 1), to }, db, { basis: "delivered" });
  if (!app) return null;
  const lines = app.lines.filter((l) => l.qty > 0);
  return [
    lines.map((l) => l.customer_id),
    lines.map((l) => l.product_id),
    lines.map((l) => l.family),
    lines.map((l) => l.qty),
    lines.map((l) => l.liters),
  ];
}

/** Empty arrays in the shape of funnelAppLines (Excel live: the queries read the Excel alone). */
export const NO_APP_LINES = [[], [], [], [], []];

/** For a FROM clause: the rows of funnelAppLines' arrays passed from parameter $n on, as `a`(customer_id, product_id, family, qty, liters). */
export const appLinesSql = (n) =>
  `unnest($${n}::int[], $${n + 1}::int[], $${n + 2}::text[], $${n + 3}::float8[], $${n + 4}::float8[]) AS a(customer_id, product_id, family, qty, liters)`;
