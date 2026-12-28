// The numbers on the desktop Home (owner, 2026-10-25: "desktop Home = a KPI dashboard instead of duplicating the menu"): sales of the month next to the
// same days of last month, what customers owe and how much of it is late, payments recorded in the app that the Excel does not show, what is waiting
// in the order flow, and open tasks. Every figure is a decision for a person (see the KADDev "data -> decision -> action" rule): each tile opens the page
// where it is dealt with. One request, cached for a minute, so opening Home stays quick.
import { pool } from "../db/pool.js";
import { liveDebtors } from "../money/liveDebt.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { IN_EXCEL_SQL, DAYS_OLD_SQL, EXCEL_GRACE_DAYS } from "../money/paymentExcelMatch.js";
import { PAYMENT_AFTER_EXCEL_STOP_SQL, excelStopped } from "../erp/excelStopped.js";
import { PAY_COLLECTED_SOURCE_SQL, excelTwins, paySalesSourceSql } from "../money/paySales.js";
import { appSales } from "./appSales.js";
import { recordedSales } from "./recordedSales.js";
import { PENDING_COLLECTED_SQL } from "./teamActuals.js";
import { rolesWhere, seesHomeKpis } from "../shared/roles.js";

export const KPI_ROLES = rolesWhere(seesHomeKpis);

const num = (v) => Number(v) || 0;
let cache = { at: 0, data: null };

async function salesFigures(today) {
  const [y, m, d] = today.split("-").map(Number);
  const monthStart = `${y}-${String(m).padStart(2, "0")}-01`;
  const prev = new Date(Date.UTC(y, m - 2, 1));
  const prevStart = prev.toISOString().slice(0, 10);
  // the same number of days of last month (a month that is shorter just ends at its own last day)
  const prevDays = new Date(Date.UTC(prev.getUTCFullYear(), prev.getUTCMonth() + 1, 0)).getUTCDate();
  const prevEnd = new Date(Date.UTC(prev.getUTCFullYear(), prev.getUTCMonth(), Math.min(d, prevDays))).toISOString().slice(0, 10);
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(revenue_amd) FILTER (WHERE order_date >= $1 AND order_date <= $2), 0) AS mtd,
            COALESCE(SUM(revenue_amd) FILTER (WHERE order_date >= $3 AND order_date <= $4), 0) AS prev_mtd,
            COALESCE(SUM(revenue_amd) FILTER (WHERE order_date >= $3 AND order_date < $1), 0) AS prev_month
       FROM erp_order_lines WHERE erp_customer_id <> '10000' AND order_date >= $3`,
    [monthStart, today, prevStart, prevEnd]
  );
  // + the app's delivered orders the Excel does not hold (appSales.js); the same rule for last month, so the two stay comparable
  const prevMonthEnd = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
  const stopped = !!(await excelStopped(pool));
  const none = { counted: [], amount: 0 }; // (stopped: the recorded rows below)
  const [now, prevAll] = stopped ? [none, none] : await Promise.all([appSales({ from: monthStart, to: today }), appSales({ from: prevStart, to: prevMonthEnd })]);
  const prevSameDays = prevAll.counted.reduce((n, o) => n + (o.date <= prevEnd ? o.amount : 0), 0);
  // collected this month (plan X5a): the Cashflow "Oil order" rows, the same rows pay counts (money/paySales.js)
  // while the Excel is stopped only; live mode answers as before
  const cash = stopped ? (await pool.query(`SELECT COALESCE(SUM(s.amount), 0)::float8 AS amd FROM ${PAY_COLLECTED_SOURCE_SQL} s`, [monthStart, today])).rows : null;
  // the month's whole approved plan, every direction, those with no sale yet included, as on the Company dashboard (salesPerformance.js);
  // the same version rule as there: the newest approved or closed one
  const plan = await pool.query(
    `SELECT COALESCE(SUM(pt.sales_target_amd), 0)::float8 AS amd FROM perf_plan_targets pt
      WHERE pt.plan_id = (SELECT id FROM perf_plans WHERE month = $1::date AND status IN ('approved', 'closed') ORDER BY version DESC LIMIT 1)`,
    [monthStart]
  );
  // once the Excel stopped: the rows payroll and the team results count (money/paySales.js), nothing else (owner, 2026-12-28)
  let own = null;
  let waiting = null;
  if (stopped) {
    const twins = await excelTwins();
    const { rows: days } = await pool.query(`SELECT to_char(s.day, 'YYYY-MM-DD') AS d, SUM(s.amount)::float8 AS amd FROM ${paySalesSourceSql(twins.ids)} s GROUP BY 1`, [prevStart, today]);
    const between = (from, to) => Math.round(days.reduce((n, r) => n + (r.d >= from && r.d <= to ? r.amd : 0), 0));
    own = { mtd_amd: between(monthStart, today), prev_mtd_amd: between(prevStart, prevEnd), prev_month_amd: between(prevStart, prevMonthEnd) };
    waiting = await recordedSales({ from: monthStart, to: today }, pool, { withItems: false, twins });
  }
  return {
    plan_amd: Math.round(num(plan.rows[0].amd)),
    mtd_amd: Math.round(num(rows[0].mtd)) + now.amount,
    prev_mtd_amd: Math.round(num(rows[0].prev_mtd)) + prevSameDays,
    prev_month_amd: Math.round(num(rows[0].prev_month)) + prevAll.amount,
    app_only_amd: now.amount,
    app_only_count: now.counted.length,
    ...(own ? { ...own, app_only_amd: waiting.amount, app_only_count: waiting.counted.filter((o) => !o.return_id).length, waiting_amd: waiting.waiting_amount, waiting_count: waiting.waiting.length } : {}),
    ...(cash ? { collected_mtd_amd: Math.round(num(cash[0].amd)) } : {}),
    day: d,
    days_in_month: new Date(Date.UTC(y, m, 0)).getUTCDate(),
  };
}

// What customers owe on the LIVE debt (release 5, owner 2026-11-03): the Excel debt + app orders the Excel does not have yet - app
// payments it does not have yet (money/liveDebt.js); the late part from the same FIFO allocation as the customer card.
async function debtFigures(today) {
  const rows = await liveDebtors(pool, { today });
  let total = 0;
  let overdue = 0;
  let overdueCustomers = 0;
  for (const r of rows) {
    total += r.live.debt_amd;
    if (r.live.aging.overdue_amd > 0) {
      overdue += r.live.aging.overdue_amd;
      overdueCustomers += 1;
    }
  }
  return { total_amd: Math.round(total), customers: rows.length, overdue_amd: Math.round(overdue), overdue_customers: overdueCustomers };
}

export async function computeKpis(now = new Date()) {
  const today = yerevanToday(now);
  const [sales, debt, notInExcel, pending, orders, tasks, stopped] = await Promise.all([
    salesFigures(today),
    debtFigures(today),
    pool.query(
      `SELECT count(*)::int AS n, COALESCE(sum(p.amount_amd), 0) AS amd
         FROM payments p
        WHERE p.status IN ('pending', 'approved') AND p.erp_customer_id_snapshot IS NOT NULL
          AND ${DAYS_OLD_SQL} >= ${EXCEL_GRACE_DAYS} AND NOT ${IN_EXCEL_SQL} AND p.payment_date > now() - interval '120 days'
          AND NOT ${PAYMENT_AFTER_EXCEL_STOP_SQL}`
    ),
    pool.query("SELECT count(*)::int AS n, COALESCE(sum(amount_amd), 0) AS amd FROM payments WHERE status = 'pending'"),
    pool.query(
      `SELECT count(*) FILTER (WHERE status = 'submitted')::int AS to_confirm,
              count(*) FILTER (WHERE status = 'confirmed')::int AS to_pack,
              count(*) FILTER (WHERE status = 'packed_stock_out')::int AS to_deliver
         FROM orders`
    ),
    pool.query(
      `SELECT count(*)::int AS open, count(*) FILTER (WHERE due_date < $1::date)::int AS overdue FROM tasks WHERE status = 'open'`,
      [today]
    ),
    excelStopped(pool),
  ]);
  // while stopped, the tile = the rep payments no Cashflow row holds yet: waiting for approval or held on "Check with Cashflow", netted
  // per customer against her free rows -- the same rows as the team results' "pending collected" (reports/teamActuals.js)
  const waiting = stopped
    ? (await pool.query(`SELECT count(*) FILTER (WHERE w.amount > 0)::int AS n, COALESCE(sum(w.amount), 0)::float8 AS amd FROM ${PENDING_COLLECTED_SQL} w`, ["2000-01-01", today])).rows[0]
    : null;
  return {
    as_of: today,
    sales,
    debt,
    // while the Excel is stopped the "not in Excel" tile is the rep payments waiting for approval (plan X5a): nothing new is "missing from Excel"
    payments: {
      not_in_excel_count: notInExcel.rows[0].n,
      not_in_excel_amd: Math.round(num(notInExcel.rows[0].amd)),
      pending_approval: pending.rows[0].n,
      ...(stopped ? { excel_stopped: true, waiting_count: waiting.n, pending_approval_amd: Math.round(num(waiting.amd)) } : {}),
    },
    orders: orders.rows[0],
    tasks: tasks.rows[0],
  };
}

// One minute is plenty for a Home screen; `force` is for tests.
export async function kpisCached({ force = false } = {}) {
  if (!force && cache.data && Date.now() - cache.at < 60_000) return cache.data;
  const data = await computeKpis();
  cache = { at: Date.now(), data };
  return data;
}
