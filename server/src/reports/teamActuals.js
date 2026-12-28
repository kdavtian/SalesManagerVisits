// Team results without the Excel (plan X5a, owner decisions 2026-12-27): plan vs actual, the month close, a rep's "my progress" (/me) and
// Ask KAD plan_vs_actual count SALES exactly as pay (money/paySales.js PAY_SALES_SOURCE_SQL: the Excel's lines up to
// its last order day + every delivered app order on its delivery day by the customer's channel that day, returns in the return's month, the
// replacement rule) and COLLECTED as pay (PAY_COLLECTED_SOURCE_SQL: the accountant's Cashflow "Oil order" rows). Next to them:
//   pending sales     = the part of those sales the accountant has not recorded yet (INSIDE sales since 2026-12-28, not on top of it): on their delivery day, by the customer's channel that day; the same
//                       "the Excel does not hold it" rules as pay and the live debt (appSales.js NOT_IN_EXCEL_SQL, liveDebt.js
//                       inLiveOrderWindowSql), never the internal stock account; less their decided returns;
//   pending collected = rep payments no Cashflow row holds yet (still 'pending' and not recorded, approved and held on "Check with Cashflow", or taken out of Cashflow), less
//                       what the customer's free candidate Cashflow rows already hold (per customer, oldest payment first), by the
//                       customer's channel on the payment day.
// Only for months from the Excel stop month on (the month of the day after the Excel's last order day) while the Excel is stopped
// (erp/excelStopped.js). Earlier months and live mode read sales_performance exactly as before. Home and the Sales screen count the
// same delivered orders (reports/appSales.js), so the totals agree. Channels are matched as payroll.js mineSql does: lower(trim(code)).
import { pool } from "../db/pool.js";
import { PAY_SALES_SOURCE_SQL, PAY_COLLECTED_SOURCE_SQL, LIVE_SALES_SOURCE_SQL } from "../money/paySales.js";
import { DELIVERED_ON, INTERNAL_STOCK_ACCOUNT, NOT_IN_EXCEL_SQL } from "./appSales.js";
import { inLiveOrderWindowSql } from "../money/liveDebt.js";
import { CANDIDATE_ROWS_SQL, waitingForCashflowSql } from "../money/paymentCashRow.js";
import { EXCEL_LAST_ORDER_DAY_SQL, afterExcelLastOrderDaySql, excelStopped } from "../erp/excelStopped.js";

const YEREVAN_DAY = (col) => `((${col}) AT TIME ZONE 'Asia/Yerevan')::date`;
const KEY = (col) => `lower(trim(COALESCE(${col}, '')))`;
const DAY_MS = 86400000;
const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
/** The last day of the month `month` (YYYY-MM-01). */
export const monthEnd = (month) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
/** lower(trim(code)): the key of the Map monthActuals returns. */
export const channelKey = (code) => String(code ?? "").trim().toLowerCase();

// Delivered, not recorded, app orders (alias o) of the days $1..$2 (delivery day): not cancelled, not 10000, not held by the Excel, inside
// the live window, delivered after the Excel's last order day (or answered "Not in Excel" on the review card, as pay). Amount = the total
// less its decided returns; a fully returned order is no pending sale.
export const PENDING_SALES_SQL = `(
  SELECT o.id, o.order_code, o.customer_id, c.name AS customer_name, u.name AS logged_by, d.day, d.at,
         customer_channel_on(o.customer_id, d.day) AS rep,
         GREATEST(o.total_amd - COALESCE((SELECT SUM(r.credit_amd) FROM order_returns r
                   WHERE r.order_id = o.id AND r.kind = 'return' AND r.status IN ('approved', 'done')), 0), 0)::float8 AS amount
    FROM orders o JOIN customers c ON c.id = o.customer_id LEFT JOIN users u ON u.id = o.user_id
    CROSS JOIN LATERAL (SELECT ${DELIVERED_ON} AS at) dt
    CROSS JOIN LATERAL (SELECT ${YEREVAN_DAY("dt.at")} AS day, dt.at) d
   WHERE o.status = 'delivered' AND o.cancelled_at IS NULL
     AND o.created_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Yerevan')
     AND o.updated_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Yerevan')
     AND d.day BETWEEN $1 AND $2
     AND COALESCE(btrim(c.erp_customer_id), '') <> '${INTERNAL_STOCK_ACCOUNT}'
     AND ${NOT_IN_EXCEL_SQL}
     AND ${inLiveOrderWindowSql("o")}
     AND (${afterExcelLastOrderDaySql("d.day")}
          OR (SELECT x.decision FROM excel_stop_reviews x WHERE x.order_id = o.id ORDER BY x.id DESC LIMIT 1) = 'not_in_excel')
  OFFSET 0)`;

// Rep payments whose money no Cashflow row holds yet, of the days $1..$2 (payment day, Yerevan): still waiting for approval, or approved
// and held on the "Check with Cashflow" list (money/paymentCashRow.js). Netted PER CUSTOMER (second review of X5a): what the customer's
// candidate Cashflow rows around those payments still hold free (the "Check with Cashflow" candidates, each row once) is already in
// "collected", so it comes off the customer's waiting payments, oldest first -- one 150,000 row against 100,000 + 50,000 leaves nothing
// pending; one 100,000 row against two of 100,000 leaves one; 60,000 + 40,000 rows against one 100,000 leave nothing. amount = the part
// of the payment still pending (0 when covered). The rows are shared out ONCE over ALL the customer's waiting payments, whatever their
// date (Codex on #836: one row covered 31 Dec and 1 Jan separately); only then are the payments of the days asked for kept, so the
// months add up to Home's figure.
const IN_DAYS = (col) => `${col} >= ($1::date::timestamp AT TIME ZONE 'Asia/Yerevan') AND ${col} < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Yerevan')`;
export const PENDING_COLLECTED_SQL = `(
  WITH w AS MATERIALIZED (
    SELECT p.id, p.customer_id, COALESCE(c.name, p.customer_name_snapshot) AS customer_name, p.sales_manager_name_snapshot AS logged_by,
           ${YEREVAN_DAY("p.payment_date")} AS day, p.payment_date AS at, p.status,
           customer_channel_on(p.customer_id, ${YEREVAN_DAY("p.payment_date")}) AS rep, p.amount_amd::float8 AS full_amount
      FROM payments p JOIN customers c ON c.id = p.customer_id
     WHERE ${waitingForCashflowSql("p")}
       -- the customers with a waiting payment in the days asked for (each with all its waiting payments)
       AND p.customer_id IN (SELECT q.customer_id FROM payments q
                              WHERE ${IN_DAYS("q.payment_date")}
                                AND ${waitingForCashflowSql("q")})),
  cover AS (
    SELECT r.customer_id, SUM(r.free) AS free
      FROM (SELECT DISTINCT ON (x.id) w.customer_id, x.id, x.free
              FROM w JOIN payments p ON p.id = w.id JOIN customers c ON c.id = p.customer_id
              CROSS JOIN LATERAL (${CANDIDATE_ROWS_SQL}) x) r
     GROUP BY r.customer_id),
  run AS (SELECT w.*, SUM(w.full_amount) OVER (PARTITION BY w.customer_id ORDER BY w.at, w.id) AS upto FROM w)
  SELECT run.id, run.customer_id, run.customer_name, run.logged_by, run.day, run.at, run.status, run.rep, run.full_amount,
         GREATEST(0, LEAST(run.full_amount, run.upto - COALESCE(cover.free, 0)))::float8 AS amount
    FROM run LEFT JOIN cover ON cover.customer_id = run.customer_id
   WHERE ${IN_DAYS("run.at")}
  OFFSET 0)`;

/** The first month counted from the app (YYYY-MM-01: the month of the day after the Excel's last order day) for excelStopped()'s
 *  value, null while the Excel is live. */
export function stopMonthOf(stop) {
  if (!stop) return null;
  const appFrom = stop.lastOrderDay ? nextDay(stop.lastOrderDay) : stop.day;
  return `${appFrom.slice(0, 7)}-01`;
}

/**
 * How the month `month` (YYYY-MM-01) is counted: { stopped, excel_last_order_day, app_from, mixed }. stopped = the Excel is stopped and
 * the month is the stop month or later (the app's numbers); mixed = the stop month holds Excel days too ("Excel to {last} + app from {next}").
 */
export async function monthBasis(db, month) {
  const stop = await excelStopped(db);
  const stopMonth = stopMonthOf(stop);
  if (!stopMonth || month < stopMonth) return { stopped: false, excel_last_order_day: null, app_from: null, mixed: false };
  const appFrom = stop.lastOrderDay ? nextDay(stop.lastOrderDay) : stop.day;
  const mixed = month === stopMonth && appFrom > month;
  return { stopped: true, excel_last_order_day: mixed ? stop.lastOrderDay : null, app_from: mixed ? appFrom : null, mixed };
}

const sumBy = (sql, extra = "") =>
  `SELECT ${KEY("s.rep")} AS k, max(trim(COALESCE(s.rep, ''))) AS code, COALESCE(SUM(s.amount), 0)::float8 AS amd FROM ${sql} s ${extra} GROUP BY 1`;

/**
 * The month's team actuals, computed once (five grouped queries, none per channel):
 *   Map(lower(trim(channel code)) -> { code, sales, collected, pending_collected, pending_sales, excel_part, app_part }).
 * sales = excel_part + app_part (app_part: delivered app orders less returns; pending_sales = the not recorded part of it). A row with no channel has the key "".
 */
export async function monthActuals(db, month) {
  const params = [month, monthEnd(month)];
  const [sales, excel, collected, pendingSales, pendingCollected] = await Promise.all([
    db.query(sumBy(PAY_SALES_SOURCE_SQL), params),
    db.query(sumBy(LIVE_SALES_SOURCE_SQL, `WHERE s.day <= ${EXCEL_LAST_ORDER_DAY_SQL}`), params),
    db.query(sumBy(PAY_COLLECTED_SOURCE_SQL), params),
    db.query(sumBy(PENDING_SALES_SQL), params),
    db.query(sumBy(PENDING_COLLECTED_SQL), params),
  ]);
  const out = new Map();
  const put = (rows, field) => {
    for (const r of rows) {
      const cur = out.get(r.k) ?? { code: r.code, sales: 0, collected: 0, pending_collected: 0, pending_sales: 0, excel_part: 0, app_part: 0 };
      cur[field] += Number(r.amd) || 0;
      out.set(r.k, cur);
    }
  };
  put(sales.rows, "sales");
  put(excel.rows, "excel_part");
  put(collected.rows, "collected");
  put(pendingSales.rows, "pending_sales");
  put(pendingCollected.rows, "pending_collected");
  for (const v of out.values()) {
    for (const f of ["sales", "collected", "pending_collected", "pending_sales", "excel_part"]) v[f] = Math.round(v[f]);
    v.app_part = v.sales - v.excel_part;
  }
  return out;
}

/** One channel's numbers from the Map (zeros when it has none). */
export const actualsOf = (map, code) =>
  map.get(channelKey(code)) ?? { code, sales: 0, collected: 0, pending_collected: 0, pending_sales: 0, excel_part: 0, app_part: 0 };

/** The Map's numbers for the stopped month, or null when the month reads sales_performance (live mode, earlier months). */
export async function stoppedMonthActuals(month, db = pool) {
  const basis = await monthBasis(db, month);
  if (!basis.stopped) return null;
  return { basis, map: await monthActuals(db, month) };
}

/**
 * The rows behind one channel's pending figure of the month: kpi "sales_pending" (delivered orders not recorded yet) or
 * "collections_pending" (rep payments no Cashflow row holds yet). [{ id, customer_id, customer_name, logged_by, timestamp, amount_amd,
 * amount_collected_amd (the same amount; the old drill-down's field), order_code (orders only) }], newest first.
 */
export async function pendingRows(db, kpi, month, code) {
  const orders = kpi === "sales_pending";
  const { rows } = await db.query(
    `SELECT s.id, s.customer_id, s.customer_name, s.logged_by, s.at AS timestamp, s.amount AS amount_amd, s.amount AS amount_collected_amd
            ${orders ? ", s.order_code" : ""}
       FROM ${orders ? PENDING_SALES_SQL : PENDING_COLLECTED_SQL} s
      WHERE ${KEY("s.rep")} = $3 AND s.amount > 0 ORDER BY s.at DESC, s.id DESC`,
    [month, monthEnd(month), channelKey(code)]
  );
  return rows;
}

/**
 * The directions of the Map that are not in the plan (`planCodes`) and have sales or money -- "Not in this total" on the dashboard; the
 * shared Sales Director block is never one. Rows { rep_name ("—" = no channel), sales_amd, collected_amd, pending_sales_amd,
 * pending_collected_amd }, by name.
 */
export function outsidePlanRows(map, planCodes, never = []) {
  const skip = new Set([...planCodes, ...never].map(channelKey));
  return [...map]
    .filter(([k, v]) => !skip.has(k) && (v.sales !== 0 || v.collected !== 0 || v.pending_sales !== 0 || v.pending_collected !== 0))
    .map(([k, v]) => ({ rep_name: k === "" ? "—" : v.code, sales_amd: v.sales, collected_amd: v.collected, pending_sales_amd: v.pending_sales, pending_collected_amd: v.pending_collected }))
    .sort((a, b) => a.rep_name.localeCompare(b.rep_name));
}
