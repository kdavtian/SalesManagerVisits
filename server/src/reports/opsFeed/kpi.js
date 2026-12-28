// GET /api/ops/v1/kpi?period=week|month[&mode=complete|to_date]: the business numbers for the Monday brief and the analyst agents.
// The flows (sales, liters, gross profit, orders, active customers, collections) come from the Excel (ERP order lines and cashflow: the
// trusted source) for three windows: the current period, the previous one and the same period a year ago. The snapshots (receivables with
// aging and top debtors, stock value) are as of now: the live debt the app shows everywhere (money/liveDebt.js) and the synced stock.
// Same SQL rules as Operations control (opsReports.js priceRealization) and Ask KAD (team/askKad/tools.js): customer 10000 is not a sale,
// liters = qty x pack size, gross profit at the CURRENT landing cost of the product (lines of products without one are left out of the
// profit and reported as cost_coverage_pct).
// PRIVACY (owner, 2026-11-07): customers appear only as their ERP customer ID; amounts are whole AMD; no names, phones, TINs or staff.
// Once the Excel stopped (plan X5b): sales, litres, orders and active customers also hold the app's recorded sales the Excel does not hold
// (reports/recordedSales.js, on the delivery day; profit = the pieces x the product's current landing cost, an order with a piece without one
// is left out of the profit like such an Excel line); collections = the accountant's Cashflow "Oil order" rows (money/paySales.js
// PAY_COLLECTED_SOURCE_SQL, the same rows pay counts; money in only, never 10000: appMonthReports.js COLLECTED_IN_SQL); the data reaches today.
import { pool } from "../../db/pool.js";
import { appSaleLines } from "../appSaleLines.js";
import { COLLECTED_IN_SQL } from "../appMonthReports.js";
import { liveDebtors } from "../../money/liveDebt.js";
import { AGING_BUCKETS } from "../../money/debtAging.js";
import { yerevanToday } from "../../utils/yerevanDate.js";

export const KPI_PERIODS = ["week", "month"];
export const KPI_MODES = ["complete", "to_date"];
const TOP_DEBTORS = 10;
// an ERP line's litres: the one rule of migration 255 (line_liters; costModel.js lineLiters)
const SIZE = (col) => `line_liters(${col})`;

const iso = (d) => d.toISOString().slice(0, 10);
const dayOf = (s) => new Date(`${s}T00:00:00Z`);
const addDays = (s, n) => iso(new Date(dayOf(s).getTime() + n * 86400000));
const monthStart = (y, m) => iso(new Date(Date.UTC(y, m, 1))); // m may be out of 0..11: Date.UTC rolls it over
const monthEnd = (y, m) => iso(new Date(Date.UTC(y, m + 1, 0)));
const amd = (v) => Math.round(Number(v) || 0);

/**
 * The three windows of a period (dates inclusive, Yerevan calendar).
 *   week  complete: last Monday-Sunday week; to_date: this Monday .. today. Last year = the same weekdays 52 weeks (364 days) earlier.
 *   month complete: last calendar month; to_date: the 1st .. today. Previous / last year: the same day numbers, cut at the month's end.
 */
export function kpiWindows(period, mode, today) {
  if (period === "week") {
    const monday = addDays(today, -((dayOf(today).getUTCDay() + 6) % 7));
    const current = mode === "to_date" ? { from: monday, to: today } : { from: addDays(monday, -7), to: addDays(monday, -1) };
    const shift = (w, n) => ({ from: addDays(w.from, n), to: addDays(w.to, n) });
    return { current, previous: shift(current, -7), last_year: shift(current, -364) };
  }
  const t = dayOf(today);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth();
  if (mode === "to_date") {
    const d = t.getUTCDate();
    const upTo = (yy, mm) => {
      const from = monthStart(yy, mm);
      const end = monthEnd(yy, mm);
      const want = `${from.slice(0, 8)}${String(d).padStart(2, "0")}`;
      return { from, to: want < end ? want : end };
    };
    return { current: { from: monthStart(y, m), to: today }, previous: upTo(y, m - 1), last_year: upTo(y - 1, m) };
  }
  const whole = (yy, mm) => ({ from: monthStart(yy, mm), to: monthEnd(yy, mm) });
  return { current: whole(y, m - 1), previous: whole(y, m - 2), last_year: whole(y - 1, m - 1) };
}

const pct = (a, b) => (b ? Math.round(((a - b) / Math.abs(b)) * 1000) / 10 : null);
const FLOW_KEYS = ["sales_amd", "liters", "gross_profit_amd", "orders", "active_customers", "collections_amd"];

// The app's orders as rows of the sales query: the customer as its ERP id (else "c<id>"), the order's amount and litres, the cost of its
// pieces at the current landing cost -- null when a piece has none (left out of the profit, like an Excel line without a cost).
function appOrderRows({ orders, lines }) {
  const key = (o, id) => (o.return_id ? `r${o.return_id}` : `o${id}`);
  const cost = new Map();
  for (const l of lines) {
    const k = key(l, l.order_id);
    cost.set(k, cost.get(k) === null || l.landing_cost == null ? null : (cost.get(k) ?? 0) + l.qty * l.landing_cost);
  }
  // a return is no order (order_id null): its money, litres and cost come off
  return orders.map((o) => ({
    d: o.date, cust: o.erp_customer_id || `c${o.customer_id}`, order_id: o.return_id ? null : `a:${o.id}`, rev: o.amount, liters: o.liters, cost: cost.get(key(o, o.id)) ?? null,
  }));
}

// Excel stopped: the collections of each window from the Cashflow "Oil order" rows (money in, never the internal stock account 10000).
async function cashflowCollections(db, windows, from, to) {
  const { rows } = await db.query(
    `SELECT to_char(s.day, 'YYYY-MM-DD') AS day, SUM(s.amount)::float8 AS amd FROM ${COLLECTED_IN_SQL} s GROUP BY 1`,
    [from, to]
  );
  const sum = (w) => rows.reduce((n, r) => n + (r.day >= w.from && r.day <= w.to ? r.amd : 0), 0);
  return { rows: [Object.fromEntries(Object.entries(windows).map(([k, w]) => [k, sum(w)]))] };
}

export async function kpi(db = pool, { period = "week", mode = "complete", today = yerevanToday() } = {}) {
  const windows = kpiWindows(period, mode, today);
  const names = Object.keys(windows);
  const params = names.flatMap((k) => [windows[k].from, windows[k].to]);
  const inWin = (col, i) => `${col} BETWEEN $${i * 2 + 1}::date AND $${i * 2 + 2}::date`;
  // only the three windows' days (not the 13 months from last year's window to today)
  const anyWin = (col) => `(${names.map((_, i) => inWin(col, i)).join(" OR ")})`;
  const first = names.map((k) => windows[k].from).sort()[0];
  const app = await appSaleLines({ from: first, to: today }, db); // null while the Excel is live
  const appRows = app ? appOrderRows(app) : [];
  const appParam = `$${params.length + 1}`;
  const [sales, cash, through, debtors, stock] = await Promise.all([
    db.query(
      `WITH l AS (
         SELECT eol.order_date AS d, eol.erp_customer_id AS cust, eol.order_id, COALESCE(eol.revenue_amd, 0) AS rev,
                COALESCE(eol.qty, 0) * ${SIZE("eol.size_l")} AS liters,
                CASE WHEN p.landing_cost_amd > 0 THEN COALESCE(eol.qty, 0) * p.landing_cost_amd END AS cost
           FROM erp_order_lines eol LEFT JOIN products p ON lower(p.erp_product_id) = lower(eol.product_id)
          WHERE ${anyWin("eol.order_date")} AND eol.erp_customer_id <> '10000'
         UNION ALL -- Excel stopped: one row per app order (an empty list while the Excel is live)
         SELECT x.d, x.cust, x.order_id, x.rev, x.liters, x.cost
           FROM jsonb_to_recordset(${appParam}::jsonb) AS x(d date, cust text, order_id text, rev numeric, liters numeric, cost numeric)
          WHERE ${anyWin("x.d")})
       SELECT ${names
         .map(
           (k, i) => `COALESCE(sum(rev) FILTER (WHERE ${inWin("d", i)}), 0)::float8 AS ${k}_rev,
              COALESCE(sum(liters) FILTER (WHERE ${inWin("d", i)}), 0)::float8 AS ${k}_liters,
              COALESCE(sum(cost) FILTER (WHERE ${inWin("d", i)}), 0)::float8 AS ${k}_cost,
              COALESCE(sum(rev) FILTER (WHERE ${inWin("d", i)} AND cost IS NOT NULL), 0)::float8 AS ${k}_rev_costed,
              count(DISTINCT cust || ':' || order_id) FILTER (WHERE ${inWin("d", i)})::int AS ${k}_orders,
              count(DISTINCT cust) FILTER (WHERE ${inWin("d", i)} AND rev > 0)::int AS ${k}_customers`
         )
         .join(",\n")}
       FROM l`,
      [...params, JSON.stringify(appRows)]
    ),
    app
      ? cashflowCollections(db, windows, first, today)
      : db.query(
          `SELECT ${names.map((k, i) => `COALESCE(sum(amount_amd) FILTER (WHERE ${inWin("cashflow_date", i)}), 0)::float8 AS ${k}`).join(", ")}
             FROM erp_cashflow_lines WHERE amount_amd > 0 AND erp_customer_id <> '10000' AND ${anyWin("cashflow_date")}`,
          params
        ),
    app
      ? { rows: [{ sales: today, collections: today }] }
      : db.query(
          `SELECT to_char((SELECT max(order_date) FROM erp_order_lines), 'YYYY-MM-DD') AS sales,
                  to_char((SELECT max(cashflow_date) FROM erp_cashflow_lines), 'YYYY-MM-DD') AS collections`
        ),
    liveDebtors(db, { today }),
    db.query(
      `SELECT COALESCE(sum(stock_qty * landing_cost_amd) FILTER (WHERE landing_cost_amd > 0), 0)::float8 AS value,
              count(*)::int AS products, count(*) FILTER (WHERE NOT COALESCE(landing_cost_amd > 0, false))::int AS without_cost,
              max(synced_at) AS synced_at
         FROM products WHERE active AND stock_qty > 0`
    ),
  ]);
  const s = sales.rows[0];
  const flows = Object.fromEntries(
    names.map((k) => {
      const rev = s[`${k}_rev`];
      const costed = s[`${k}_rev_costed`];
      const gp = costed - s[`${k}_cost`];
      return [
        k,
        {
          from: windows[k].from,
          to: windows[k].to,
          sales_amd: amd(rev),
          liters: Math.round(s[`${k}_liters`]),
          gross_profit_amd: amd(gp),
          gross_margin_pct: costed > 0 ? Math.round((gp / costed) * 1000) / 10 : null,
          cost_coverage_pct: rev > 0 ? Math.round((costed / rev) * 1000) / 10 : null,
          orders: s[`${k}_orders`],
          active_customers: s[`${k}_customers`],
          collections_amd: amd(cash.rows[0][k]),
        },
      ];
    })
  );
  const change = (other) => Object.fromEntries(FLOW_KEYS.map((f) => [f, pct(flows.current[f], flows[other][f])]));

  const buckets = Object.fromEntries(AGING_BUCKETS.map((b) => [b, 0]));
  for (const r of debtors) for (const [b, v] of Object.entries(r.live.aging.buckets)) buckets[b] = (buckets[b] ?? 0) + v;
  const st = stock.rows[0];
  return {
    period,
    mode,
    currency: "AMD",
    generated_at: new Date().toISOString(),
    today,
    data_through: through.rows[0],
    flows,
    change_pct: { vs_previous: change("previous"), vs_last_year: change("last_year") },
    receivables: {
      as_of: today,
      total_amd: amd(debtors.reduce((t, r) => t + r.live.debt_amd, 0)),
      overdue_amd: amd(debtors.reduce((t, r) => t + r.live.aging.overdue_amd, 0)),
      customers: debtors.length,
      aging_buckets_amd: Object.fromEntries(Object.entries(buckets).map(([b, v]) => [b, amd(v)])),
      top_debtors: debtors.slice(0, TOP_DEBTORS).map((r) => ({
        customer_erp_id: r.erp_customer_id,
        debt_amd: amd(r.live.debt_amd),
        overdue_amd: amd(r.live.aging.overdue_amd),
        oldest_due_days: r.live.aging.oldest_due_days ?? null,
      })),
    },
    stock: {
      as_of: st.synced_at ? new Date(st.synced_at).toISOString() : null,
      value_landing_amd: amd(st.value),
      products_in_stock: st.products,
      products_without_landing_cost: st.without_cost,
    },
  };
}
