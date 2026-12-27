// The Payments report (Sales > Payments, report key erp_payments) once the Excel has stopped (plan X5c-A, item 9; owner 2026-12-27: "it lists
// everything the live debt counts ... in separate kinds; it matches the customer's debt"). While the Excel is live the report reads the
// Excel's Cashflow lines (reports/routes/reports.js) exactly as before.
//
// After the stop each row is one entry of the customer's ONE payment history (customerPayments.js paymentHistory): the live debt's own
// payments, each piece of money once -- a rep payment and the Cashflow row that records it are one entry, shown as her row (kind
// 'cashflow'); a bank / card payment with no row of hers ('bank' / 'card'); a rep payment no row records yet ('rep', confirmed false while
// it waits for approval) -- plus the Excel's Cashflow lines up to the stop's day ('excel': the money the Excel's last debt holds). So the
// report's total for a period is the money the debt counts for that period, and nothing is counted twice.
import { pool } from "../db/pool.js";
import { paymentHistory } from "./customerPayments.js";
import { exactErpId } from "../shared/searchQuery.js";

export const PAYMENT_KINDS = ["cashflow", "bank", "card", "rep", "excel"];

// A customer who may have a payment in the history: an app payment (rep, bank / card), one of her Cashflow income rows, or an Excel
// Cashflow line (alias c).
const HAS_PAYMENT_SQL = `(EXISTS (SELECT 1 FROM payments p WHERE p.customer_id = c.id AND p.status IN ('pending', 'approved'))
    OR EXISTS (SELECT 1 FROM customer_payments cp WHERE cp.customer_id = c.id AND cp.voided_at IS NULL AND cp.legacy_payment_id IS NULL AND cp.method IN ('bank', 'card'))
    OR EXISTS (SELECT 1 FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND k.kind = 'income'
                WHERE e.origin <> 'excel' AND e.amount_amd > 0 AND (e.customer_id = c.id OR (e.customer_id IS NULL AND btrim(e.erp_customer_id) = btrim(c.erp_customer_id))))
    OR EXISTS (SELECT 1 FROM erp_cashflow_lines cf WHERE cf.erp_customer_id = c.erp_customer_id AND cf.amount_amd > 0))`;
const CHANNEL_SQL = "COALESCE(erp.assigned_sales_rep, c.sales_channel)";

/**
 * The report's rows from the payment history. Filters: from / to (YYYY-MM-DD, null = open), q (name or ERP id; 5 digits = the ERP id or the
 * amount exactly), channels, regionKeys ("region::subregion", "__none__" = no subregion), managerId (a sales manager: own customers only).
 * { rows (newest first, at most `limit`), truncated, totals: { payment_count, total_amd, by_kind: { kind: { count, amount } } }, facets }.
 */
export async function paymentsFromApp(db = pool, { from = null, to = null, q = "", channels = [], regionKeys = [], managerId = null, limit = 2000 } = {}) {
  const scope = [HAS_PAYMENT_SQL];
  const scopeParams = [];
  if (managerId != null) {
    scopeParams.push(managerId);
    scope.push(`c.assigned_manager_id = $${scopeParams.length}`);
  }
  const conditions = [...scope];
  const params = [...scopeParams];
  const text = String(q ?? "").trim();
  const exact = exactErpId(text);
  if (text && !exact) {
    params.push(`%${text.replace(/[\\%_]/g, "\\$&")}%`);
    conditions.push(`(COALESCE(c.name, erp.customer_name, '') ILIKE $${params.length} OR c.erp_customer_id ILIKE $${params.length})`);
  }
  if (channels.length) {
    params.push(channels);
    conditions.push(`${CHANNEL_SQL} = ANY($${params.length})`);
  }
  if (regionKeys.length) {
    const parts = regionKeys.map((key) => {
      const [region, sub] = key.split("::");
      params.push(region);
      const r = `c.region = $${params.length}`;
      if (!sub || sub === "__none__") return `(${r} AND COALESCE(c.subregion, '') = '')`;
      params.push(sub);
      return `(${r} AND c.subregion = $${params.length})`;
    });
    conditions.push(`(${parts.join(" OR ")})`);
  }
  const FROM = "FROM customers c LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id";
  const [{ rows: customers }, { rows: facetRows }] = await Promise.all([
    db.query(
      `SELECT c.id, NULLIF(btrim(c.erp_customer_id), '') AS erp_customer_id, COALESCE(c.name, erp.customer_name, c.erp_customer_id) AS customer_name,
              ${CHANNEL_SQL} AS sales_channel, c.region, c.subregion
         ${FROM} WHERE ${conditions.join(" AND ")}`,
      params
    ),
    db.query(`SELECT DISTINCT ${CHANNEL_SQL} AS sales_channel, c.region, c.subregion ${FROM} WHERE ${scope.join(" AND ")}`, scopeParams),
  ]);
  const history = await paymentHistory(db, customers.map((c) => c.id));
  const all = [];
  for (const c of customers) {
    for (const e of history.get(c.id) ?? []) {
      if ((from && e.date < from) || (to && e.date > to)) continue;
      if (exact && c.erp_customer_id !== exact && Math.abs(e.amount) !== Number(exact)) continue;
      all.push({
        date: e.date, amount_amd: e.amount, kind: e.source, confirmed: e.confirmed, at: e.at,
        customer_id: c.id, erp_customer_id: c.erp_customer_id, customer_name: c.customer_name, sales_channel: c.sales_channel, region: c.region, subregion: c.subregion,
      });
    }
  }
  all.sort((a, b) => b.date.localeCompare(a.date) || new Date(b.at ?? 0).getTime() - new Date(a.at ?? 0).getTime() || a.customer_id - b.customer_id);
  const byKind = Object.fromEntries(PAYMENT_KINDS.map((k) => [k, { count: 0, amount: 0 }]));
  for (const r of all) {
    byKind[r.kind].count += 1;
    byKind[r.kind].amount += r.amount_amd;
  }
  return {
    rows: all.slice(0, limit).map(({ at: _at, ...r }) => r),
    truncated: all.length > limit,
    totals: { payment_count: all.length, total_amd: all.reduce((s, r) => s + r.amount_amd, 0), by_kind: byKind },
    facets: {
      sales_channels: [...new Set(facetRows.map((r) => r.sales_channel).filter(Boolean))].sort(),
      regions: [...new Map(facetRows.filter((r) => r.region).map((r) => [`${r.region}::${r.subregion ?? ""}`, { region: r.region, subregion: r.subregion }])).values()],
    },
  };
}
