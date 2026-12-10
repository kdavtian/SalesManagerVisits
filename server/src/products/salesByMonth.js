// Sales by calendar month, for the product-by-product purchase cards (owner, 2026-12-10: "exact sales volumes for last 6 closed months
// (by month)", "total in and out quantities"). From the Excel order lines, keyed by the ERP product id, like the demand model's weeks
// (demandInputs.js). A CLOSED month is a whole calendar month before the month of `today` (Yerevan): the running month is never in it,
// so a half month never reads as a weak one.
export const CLOSED_MONTHS = 6;

/** The last `count` closed months before `today` ("YYYY-MM-DD"), oldest first: ["2026-06", ..., "2026-11"]. */
export function closedMonths(today, count = CLOSED_MONTHS) {
  const year = Number(String(today).slice(0, 4));
  const month = Number(String(today).slice(5, 7));
  const out = [];
  for (let k = count; k >= 1; k -= 1) {
    const d = new Date(Date.UTC(year, month - 1 - k, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

/**
 * { months: ["YYYY-MM" x count], byProduct: Map(erp product id -> { months: [pieces x count], sold12m }) }.
 * sold12m = the pieces sold in the 365 days up to today (returns, written as negative lines, lower it).
 */
export async function loadSalesByMonth(db, today, count = CLOSED_MONTHS) {
  const months = closedMonths(today, count);
  const [{ rows: monthly }, { rows: yearly }] = await Promise.all([
    db.query(
      `SELECT product_id, to_char(order_date, 'YYYY-MM') AS ym, SUM(qty)::float8 AS qty
         FROM erp_order_lines
        WHERE product_id IS NOT NULL AND order_date >= $1::date AND order_date < date_trunc('month', $2::date)
        GROUP BY product_id, ym`,
      [`${months[0]}-01`, today]
    ),
    db.query(
      `SELECT product_id, SUM(qty)::float8 AS qty FROM erp_order_lines
        WHERE product_id IS NOT NULL AND order_date > $1::date - 365 AND order_date <= $1::date GROUP BY product_id`,
      [today]
    ),
  ]);
  const at = new Map(months.map((m, i) => [m, i]));
  const byProduct = new Map();
  const of = (id) => {
    if (!byProduct.has(id)) byProduct.set(id, { months: months.map(() => 0), sold12m: 0 });
    return byProduct.get(id);
  };
  for (const r of monthly) if (at.has(r.ym)) of(r.product_id).months[at.get(r.ym)] = Math.round(r.qty * 100) / 100;
  for (const r of yearly) of(r.product_id).sold12m = Math.round(r.qty * 100) / 100;
  return { months, byProduct };
}
