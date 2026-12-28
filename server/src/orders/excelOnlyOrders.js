// Excel-only orders in the Orders list (owner 2026-12-01): an order entered only in the Excel / ERP, never through the app, was invisible
// on the Orders screen. These are the ERP orders (erp_order_lines grouped by order id + customer + date) that no app order is linked to
// (orders.erp_matched_order_id), shown as read-only "Excel" rows on the All and Recorded tabs. Who sees which follows the app orders' rule:
// the roles that see all activity see all; a sales rep sees the Excel orders of his own customers (customers/customerAccess.js). The search is the Orders
// search (orderSearch.js): every word must match the ERP order number, the customer, a line's product or brand, the Excel sales rep / channel,
// or a date; a 5-digit search is the customer's ERP ID only. The internal stock account (ERP id 10000) is never listed.
import { pool } from "../db/pool.js";
import { seesAllActivity } from "../shared/roles.js";
import { customerIdsMatching } from "../customers/customerSearch.js";
import { searchWords, parseSearchDate, like } from "./orderSearch.js";
import { exactErpId } from "../shared/searchQuery.js";
import { ownCustomersSql } from "../customers/customerAccess.js";
import { repFilterSql } from "../customers/owner.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const EXCEL_ROWS_DEFAULT = 100;
export const EXCEL_ROWS_MAX = 300; // one window of the list: enough for the dates of one page of app orders, never the whole history

/**
 * One page of Excel-only orders, newest first (order date, then ERP order number). Options (all optional): from (inclusive YYYY-MM-DD),
 * to (exclusive), q (the Orders search), region (customers.region), userId (that rep's assigned customers: the desktop Rep filter), limit,
 * offset. Returns { rows, has_more }; a row is { kind: "excel", erp_order_id, order_date, erp_customer_id, customer_id, customer_name,
 * sales_channel, total_amd, total_liters, sales_rep, line_count, matched_products }. customer_id is null for an ERP customer the app does
 * not know (only the office roles get those; the name is then the ERP id).
 */
export async function listExcelOnlyOrders(user, { from, to, q, region, userId, limit, offset } = {}, db = pool) {
  const params = [];
  const where = [
    "l.erp_customer_id <> '10000'", // the company's own stock account
    "NOT EXISTS (SELECT 1 FROM orders x WHERE x.erp_matched_order_id = l.order_id)", // an app order shows it already
  ];
  // a rep: his own customers (customerAccess.js; by channel once owner_live is on); the Rep filter: that rep's customers by the same rule
  if (!seesAllActivity(user.role)) where.push(await ownCustomersSql(user, "c", params, db));
  if (userId != null && /^\d+$/.test(String(userId))) where.push(await repFilterSql(Number(userId), "c", params, db));
  if (region) {
    params.push(String(region));
    where.push(`c.region = $${params.length}`);
  }
  if (from && DATE_RE.test(String(from))) {
    params.push(from);
    where.push(`l.order_date >= $${params.length}::date`);
  }
  if (to && DATE_RE.test(String(to))) {
    params.push(to);
    where.push(`l.order_date < $${params.length}::date`);
  }

  // a 5-digit search is the customer's ERP ID (shared/searchQuery.js): that customer's Excel orders only, not order numbers containing it
  const erpId = exactErpId(q);
  if (erpId) {
    params.push(erpId);
    where.push(`l.erp_customer_id = $${params.length}`);
  }
  // every word must match the order (any of its lines): one HAVING term per word
  const words = erpId ? [] : searchWords(q);
  const having = [];
  for (const word of words) {
    params.push(like(word));
    const p = params.length;
    params.push(await customerIdsMatching(word, { exactId: false })); // one word of a longer search: the 5-digit rule is for a whole query
    let dateSql = "";
    const d = parseSearchDate(word);
    if (d) {
      params.push(d.day, d.month, d.year);
      const n = params.length;
      dateSql = ` OR (extract(day FROM l.order_date) = $${n - 2}::int AND extract(month FROM l.order_date) = $${n - 1}::int
                     AND ($${n}::int IS NULL OR extract(year FROM l.order_date) = $${n}::int))`;
    }
    having.push(`bool_or(l.order_id ILIKE $${p} OR l.erp_customer_id ILIKE $${p} OR c.id = ANY($${p + 1}::int[]) OR c.sales_channel ILIKE $${p}
                         OR l.product_name ILIKE $${p} OR l.brand ILIKE $${p} OR l.sales_rep ILIKE $${p}${dateSql})`);
  }

  const pageSize = Math.min(EXCEL_ROWS_MAX, Math.max(1, Number(limit) || EXCEL_ROWS_DEFAULT));
  const offsetNum = Math.max(0, Math.floor(Number(offset) || 0));
  // the lines that best match the words (as the app rows' matched_products): only for the page, after the LIMIT
  let matched = "NULL::json";
  if (words.length) {
    params.push(words.map(like));
    const w = params.length;
    matched = `(SELECT json_agg(json_build_object('name', m.product_name, 'qty', m.qty::float8) ORDER BY m.id)
                  FROM (SELECT h.*, max(h.hits) OVER () AS best
                          FROM (SELECT ml.id, ml.product_name, ml.qty,
                                       (SELECT count(*) FROM unnest($${w}::text[]) AS pw(pat) WHERE ml.product_name ILIKE pw.pat OR ml.brand ILIKE pw.pat) AS hits
                                  FROM erp_order_lines ml
                                 WHERE ml.erp_customer_id = g.erp_customer_id AND ml.order_id = g.erp_order_id AND ml.order_date = g.order_day) h
                         WHERE h.hits > 0) m
                 WHERE m.hits = m.best)`;
  }
  params.push(pageSize + 1, offsetNum);
  const { rows } = await db.query(
    `SELECT g.*, ${matched} AS matched_products
       FROM (SELECT l.order_id AS erp_order_id, l.order_date AS order_day, to_char(l.order_date, 'YYYY-MM-DD') AS order_date, l.erp_customer_id,
                    c.id AS customer_id, c.name AS customer_name, c.sales_channel,
                    COALESCE(sum(l.revenue_amd), 0)::float8 AS total_amd,
                    COALESCE(sum(l.qty * line_liters(l.size_l)), 0)::float8 AS total_liters, -- migration 255: one litre rule
                    string_agg(DISTINCT NULLIF(trim(l.sales_rep), ''), ', ') AS sales_rep,
                    count(*)::int AS line_count
               FROM erp_order_lines l
               LEFT JOIN customers c ON c.erp_customer_id = l.erp_customer_id
              WHERE ${where.join(" AND ")}
              GROUP BY l.order_id, l.erp_customer_id, l.order_date, c.id
              ${having.length ? `HAVING ${having.join(" AND ")}` : ""}
              ORDER BY l.order_date DESC, l.order_id DESC, l.erp_customer_id
              LIMIT $${params.length - 1} OFFSET $${params.length}) g
      ORDER BY g.order_day DESC, g.erp_order_id DESC, g.erp_customer_id`,
    params
  );
  return {
    rows: rows.slice(0, pageSize).map((r) => {
      delete r.order_day; // (the date column, for the line lookup above)
      return { kind: "excel", ...r, customer_name: r.customer_name ?? r.erp_customer_id };
    }),
    has_more: rows.length > pageSize,
  };
}
