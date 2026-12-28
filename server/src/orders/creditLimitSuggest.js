// Suggested credit limits for customers that have NONE (a customer without a limit is never checked: unlimited credit).
// Suggestion = what the customer normally owes at any time if they pay on time, with a safety margin:
//   average monthly purchases of the last 6 months (Excel order lines; Excel stopped, plan X5c-A / owner 2026-12-27: + the app's DELIVERED
//   sales of those months net of returns, reports/appSales.js through appSaleLines, the basis Home counts) x payment term / 30 x 1.25,
//   rounded UP to 100,000 AMD, never below 300,000. Cash customers count a 7 day term.
// Customers whose current (live) debt already exceeds the suggestion are flagged (over_now): the limit would put every new
// order of theirs into the director's approval queue straight away -- management decides, they start unticked.
import { liveDebtMap } from "../money/liveDebt.js";
import { excelStopped } from "../erp/excelStopped.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { appSaleLines } from "../reports/appSaleLines.js";
import { RETURNS_AFTER_STOP_DATED_SQL } from "../money/debtAsOf.js";

const WINDOW_DAYS = 180;
const shiftDay = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
// the customers the suggestions are for (alias c): no limit, open, not the internal stock account or a check-in-for-all customer; Excel live
// only customers with an ERP code (their purchases are the Excel's), Excel stopped also those without one (plan X1, second review M3)
const candidateSql = (stopped) => `${stopped ? "COALESCE(c.erp_customer_id, '') <> '10000'" : "c.erp_customer_id IS NOT NULL AND c.erp_customer_id <> '10000'"}
       AND NOT COALESCE(c.checkin_for_all, false) AND c.closed_at IS NULL`;

/** Operations control's credit-limit counts: { without_limit (the customers the suggestions are for), with_limit }. */
export async function creditLimitCounts(db) {
  const stopped = await excelStopped(db);
  const { rows } = await db.query(
    `SELECT count(*) FILTER (WHERE c.credit_limit_amd IS NULL AND ${candidateSql(stopped)})::int AS without_limit,
            count(*) FILTER (WHERE c.credit_limit_amd IS NOT NULL)::int AS with_limit
     FROM customers c`
  );
  return rows[0];
}

export const LIMIT_FLOOR_AMD = 300_000;
export const LIMIT_SAFETY = 1.25;
const ROUND_TO = 100_000;

export function suggestLimit({ monthlyAvg, termDays, cash }) {
  const days = cash ? 7 : Number(termDays) > 0 ? Number(termDays) : 45;
  const raw = Math.max(0, Number(monthlyAvg) || 0) * (days / 30) * LIMIT_SAFETY;
  return Math.max(LIMIT_FLOOR_AMD, Math.ceil(raw / ROUND_TO) * ROUND_TO);
}

export async function creditLimitSuggestions(db) {
  // Excel stopped (plan X1, second review M3): customers without an ERP code too (their debt is the app's own, liveDebtMap)
  const stopped = await excelStopped(db);
  const { rows } = await db.query(
    `SELECT c.id AS customer_id, c.erp_customer_id, c.name, c.sales_channel, c.payment_method, COALESCE(c.credit_term_days, 45) AS term_days,
            COALESCE(erp.debt_amd, 0)::float8 AS debt_amd, u.name AS rep_name,
            COALESCE((SELECT SUM(l.revenue_amd) FROM erp_order_lines l
                       WHERE l.erp_customer_id = c.erp_customer_id AND l.order_date >= (now() AT TIME ZONE 'Asia/Yerevan')::date - ${WINDOW_DAYS}), 0)::float8 / 6 AS monthly_avg
     FROM customers c
     LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
     LEFT JOIN users u ON u.id = c.assigned_manager_id
     WHERE c.credit_limit_amd IS NULL AND ${candidateSql(stopped)} -- a closed customer takes no orders: no limit to set
     ORDER BY COALESCE(erp.debt_amd, 0) DESC, c.name`
  );
  // Excel stopped: + the app's delivered sales of the same 180 days (the Excel holds none of them), per customer
  const today = yerevanToday();
  const app = stopped ? await appSaleLines({ from: shiftDay(today, -WINDOW_DAYS), to: today }, db, { withLines: false, basis: "delivered" }) : null;
  const appSum = new Map();
  for (const o of app?.orders ?? []) appSum.set(o.customer_id, (appSum.get(o.customer_id) ?? 0) + o.amount);
  // ... less the returns decided in the window on orders the Excel holds (review of X5c-A, L4): the Excel line above keeps the whole sale,
  // the return the Excel can no longer book comes off here (the live debt's own rule, liveDebt.js RETURNS_AFTER_STOP_SQL)
  if (stopped && rows.length) {
    const { rows: back } = await db.query(`SELECT x.customer_id, x.credit FROM (${RETURNS_AFTER_STOP_DATED_SQL}) x WHERE x.day >= $2`, [rows.map((r) => r.customer_id), shiftDay(today, -WINDOW_DAYS)]);
    for (const x of back) appSum.set(x.customer_id, (appSum.get(x.customer_id) ?? 0) - Math.round(x.credit));
  }
  for (const r of rows) r.monthly_avg = Math.max(0, r.monthly_avg + (appSum.get(r.customer_id) ?? 0) / 6);
  // the current debt is the LIVE one (release 5): what the order check compares the limit with (orders/creditLimit.js)
  const live = await liveDebtMap(db, rows.map((r) => ({ id: r.customer_id, erp_customer_id: r.erp_customer_id, debt_amd: r.debt_amd, credit_term_days: r.term_days })), today);
  for (const r of rows) r.debt_amd = live.get(r.customer_id)?.debt_amd ?? r.debt_amd;
  rows.sort((a, b) => b.debt_amd - a.debt_amd || String(a.name).localeCompare(String(b.name)));
  return rows.map((r) => {
    const suggested = suggestLimit({ monthlyAvg: r.monthly_avg, termDays: r.term_days, cash: r.payment_method === "cash" });
    return {
      customer_id: r.customer_id,
      name: r.name,
      sales_channel: r.sales_channel,
      rep_name: r.rep_name,
      term_days: Number(r.term_days),
      monthly_avg_amd: Math.round(r.monthly_avg),
      debt_amd: Math.round(r.debt_amd),
      suggested_amd: suggested,
      has_history: r.monthly_avg > 0,
      over_now: r.debt_amd > suggested,
    };
  });
}
