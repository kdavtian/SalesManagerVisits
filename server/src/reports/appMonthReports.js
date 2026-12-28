// The month reports once the Excel stopped (plan X5b): Sales vs budget, Brand volume and the Company dashboard's brand litres read tables
// only the Excel filled (sales_performance, perf_actuals_brand_monthly); Today / This week read the bot's daily snapshot (erp_daily_report).
// From the stop month on (reports/teamActuals.js stopMonthOf) while the Excel is stopped:
//   - Sales vs budget: the team results' month (teamActuals.js monthActuals: recorded orders, as plan vs actual and pay); the budget =
//     the approved plan's sales target (as the Company dashboard's plan_amd); the Excel's budget only when the month has no approved plan
//     at all (an Excel budget of 0 or empty is none);
//   - Brand volume / brand litres: the Excel's litres of the month (what it held up to its last order day) + the app's recorded sales
//     (reports/recordedSales.js) in litres, by the customer's channel on the delivery day and the product's brand (reports/appSaleLines.js);
//   - Today / This week: the Excel's order lines + the app's recorded sales of the day and of the week so far, collected = the Cashflow
//     "Oil order" rows (money/paySales.js PAY_COLLECTED_SOURCE_SQL), in the daily snapshot's field names.
// Earlier months and live mode: null / nothing added, the reports exactly as before.
// Collected (Today / This week here, the Monday brief in opsFeed/kpi.js): COLLECTED_IN_SQL, one filter for both.
import { pool } from "../db/pool.js";
import { excelStopped } from "../erp/excelStopped.js";
import { PAY_COLLECTED_SOURCE_SQL } from "../money/paySales.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { canonicalSpelling, nameKey } from "../shared/nameKey.js";
import { appSaleLines } from "./appSaleLines.js";
import { INTERNAL_STOCK_ACCOUNT } from "./appSales.js";
import { channelKey, monthActuals, monthBasis, monthEnd, stopMonthOf } from "./teamActuals.js";

/** The Cashflow "Oil order" rows of the days $1..$2 that are money in (amount > 0), never the internal stock account: (amount, rep, day,
 *  cust). The collected of the Monday brief and of Today / This week. */
export const COLLECTED_IN_SQL = `(SELECT s.amount, s.rep, s.day, s.cust FROM ${PAY_COLLECTED_SOURCE_SQL} s
    WHERE s.amount > 0 AND COALESCE(btrim(s.cust), '') <> '${INTERNAL_STOCK_ACCOUNT}')`;
const DAY_MS = 86400000;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const mondayOf = (day) => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));

/** The month asked for ("YYYY-MM", else this month) as YYYY-MM-01. */
export const monthOf = (month, today = yerevanToday()) => (/^\d{4}-\d{2}$/.test(month || "") ? `${month}-01` : `${today.slice(0, 7)}-01`);

/**
 * Sales vs budget of a month counted from the app, or null (live mode, a month before the stop month: sales_performance as before).
 * { rows: [{ rep_name, channel_name, sales_amd, budget_amd, collected_amd }], totals, basis }
 */
export async function stoppedSalesBudget(month, db = pool) {
  const basis = await monthBasis(db, month);
  if (!basis.stopped) return null;
  const [map, { rows: budgets }, { rows: plan }, { rows: channels }] = await Promise.all([
    monthActuals(db, month),
    db.query("SELECT rep_name, budget_amd::float8 AS budget FROM sales_performance WHERE month = $1::date AND budget_amd > 0", [month]),
    db.query(
      `SELECT c.code, t.sales_target_amd::float8 AS target
         FROM perf_plans p LEFT JOIN perf_plan_targets t ON t.plan_id = p.id LEFT JOIN sales_channels c ON c.id = t.channel_id
        WHERE p.month = $1::date AND p.status IN ('approved', 'closed')
          AND p.version = (SELECT max(x.version) FROM perf_plans x WHERE x.month = p.month AND x.status IN ('approved', 'closed'))`,
      [month]
    ),
    db.query("SELECT code, name FROM sales_channels"),
  ]);
  const budgetOf = new Map();
  for (const r of budgets) budgetOf.set(channelKey(r.rep_name), (budgetOf.get(channelKey(r.rep_name)) ?? 0) + (Number(r.budget) || 0));
  const hasPlan = plan.length > 0; // an approved (or closed) plan for the month, whatever its targets
  const planOf = new Map(plan.filter((r) => r.code != null).map((r) => [channelKey(r.code), Number(r.target) || 0]));
  const nameOf = new Map(channels.map((c) => [channelKey(c.code), c]));
  const keys = new Set([...map.keys(), ...budgetOf.keys(), ...planOf.keys()]);
  const rows = [...keys]
    .map((k) => {
      const a = map.get(k);
      // the approved plan's target (as the Company dashboard's plan); the Excel's budget only for a month with no approved plan at all
      const budget = hasPlan ? (planOf.get(k) ?? 0) : (budgetOf.get(k) ?? 0);
      return { rep_name: k === "" ? "—" : (nameOf.get(k)?.code ?? a?.code ?? k), channel_name: nameOf.get(k)?.name ?? null, sales_amd: a?.sales ?? 0, budget_amd: Math.round(budget), collected_amd: a?.collected ?? 0 };
    })
    .filter((r) => r.sales_amd !== 0 || r.budget_amd !== 0 || r.collected_amd !== 0)
    .sort((a, b) => b.sales_amd - a.sales_amd || a.rep_name.localeCompare(b.rep_name));
  const totals = rows.reduce(
    (t, r) => ({ sales_amd: t.sales_amd + r.sales_amd, budget_amd: t.budget_amd + r.budget_amd, collected_amd: t.collected_amd + r.collected_amd }),
    { sales_amd: 0, budget_amd: 0, collected_amd: 0 }
  );
  return { rows, totals, basis };
}

/**
 * The app's litres of the months from..to (YYYY-MM-01) that are counted from the app, by month, channel and brand, or [] (live mode, or
 * every month before the stop month). [{ month: "YYYY-MM-01", channel_code, brand, liters }]
 */
export async function appBrandLitres(fromMonth, toMonth, db = pool) {
  const stopMonth = stopMonthOf(await excelStopped(db));
  if (!stopMonth || toMonth < stopMonth) return [];
  const from = fromMonth > stopMonth ? fromMonth : stopMonth;
  const app = await appSaleLines({ from, to: monthEnd(toMonth) }, db);
  const out = new Map();
  for (const l of app?.lines ?? []) {
    if (!l.liters) continue; // (a return's litres come off in its month)
    const month = `${l.date.slice(0, 7)}-01`;
    const key = `${month}|${l.channel ?? ""}|${nameKey(l.brand ?? "")}`;
    const cur = out.get(key) ?? { month, channel_code: l.channel ?? null, brand: l.brand ?? null, liters: 0 };
    cur.liters += l.liters;
    out.set(key, cur);
  }
  return [...out.values()];
}

/**
 * The Brand volume report's rows with the app's litres added: rows [{ channel_code, channel_name, brand, liters }] and by_brand
 * [{ brand, total_liters }], one row per channel and brand (brand without case or spacing), largest first.
 */
export async function withAppBrandVolume({ rows, byBrand }, month, channel, db = pool) {
  const app = (await appBrandLitres(month, month, db)).filter((r) => !channel || r.channel_code === channel);
  if (!app.length) return { rows, byBrand };
  const shown = canonicalSpelling([...rows.map((r) => r.brand), ...app.map((r) => r.brand)]);
  const spell = (b) => shown.get(nameKey(b ?? "")) ?? b ?? null;
  const { rows: chans } = await db.query("SELECT code, name FROM sales_channels");
  const chanName = new Map(chans.map((c) => [c.code, c.name]));
  const merged = new Map();
  for (const r of [...rows, ...app]) {
    const key = `${r.channel_code ?? ""}|${nameKey(r.brand ?? "")}`;
    const cur = merged.get(key) ?? { channel_code: r.channel_code ?? null, channel_name: r.channel_name ?? chanName.get(r.channel_code) ?? null, brand: spell(r.brand), liters: 0 };
    cur.liters += Number(r.liters) || 0;
    merged.set(key, cur);
  }
  const brands = new Map();
  for (const r of byBrand) brands.set(nameKey(r.brand ?? ""), { brand: spell(r.brand), total_liters: Number(r.total_liters) || 0 });
  for (const r of app) {
    const cur = brands.get(nameKey(r.brand ?? "")) ?? { brand: spell(r.brand), total_liters: 0 };
    cur.total_liters += r.liters;
    brands.set(nameKey(r.brand ?? ""), cur);
  }
  return {
    rows: [...merged.values()].sort((a, b) => b.liters - a.liters),
    byBrand: [...brands.values()].sort((a, b) => b.total_liters - a.total_liters),
  };
}

/** The Company dashboard's brand litres of the year ([{ month, brand, liters }]) with the app's litres of the stopped months added. */
export async function withAppBrandSummary(rows, today = yerevanToday(), db = pool) {
  const app = await appBrandLitres(`${today.slice(0, 4)}-01-01`, `${today.slice(0, 7)}-01`, db);
  if (!app.length) return rows;
  // a date column comes from pg as local midnight: read it in local time, and give an added month the same form
  const monthKey = (m) => (m instanceof Date ? `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, "0")}` : String(m).slice(0, 7));
  const shown = canonicalSpelling([...rows.map((r) => r.brand), ...app.map((r) => r.brand)]);
  const merged = new Map();
  for (const r of rows) merged.set(`${monthKey(r.month)}|${nameKey(r.brand ?? "")}`, { ...r, brand: shown.get(nameKey(r.brand ?? "")) ?? r.brand, liters: Number(r.liters) || 0 });
  for (const r of app) {
    const key = `${monthKey(r.month)}|${nameKey(r.brand ?? "")}`;
    const cur = merged.get(key) ?? { month: new Date(Number(r.month.slice(0, 4)), Number(r.month.slice(5, 7)) - 1, 1), brand: shown.get(nameKey(r.brand ?? "")) ?? r.brand, liters: 0 };
    cur.liters += r.liters;
    merged.set(key, cur);
  }
  return [...merged.values()].sort((a, b) => monthKey(a.month).localeCompare(monthKey(b.month)) || String(a.brand ?? "").localeCompare(String(b.brand ?? "")));
}

/**
 * Today / This week while the Excel is stopped, in the daily snapshot's field names (erp_daily_report), for the day `date` (default
 * today): sales of the day and of its week so far (Monday..date) = the Excel's order lines + the app's recorded sales, collected = the
 * Cashflow "Oil order" rows; each by direction. null while the Excel is live.
 */
export async function appDayWeek(date, db = pool) {
  if (!(await excelStopped(db))) return null;
  const today = yerevanToday();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date || "") && date <= today ? date : today;
  const monday = mondayOf(day);
  const [{ rows: excel }, app, { rows: cash }] = await Promise.all([
    db.query(
      `SELECT to_char(order_date, 'YYYY-MM-DD') AS day, NULLIF(trim(sales_rep), '') AS channel, SUM(COALESCE(revenue_amd, 0))::float8 AS amd
         FROM erp_order_lines WHERE order_date BETWEEN $1 AND $2 AND erp_customer_id <> '${INTERNAL_STOCK_ACCOUNT}' GROUP BY 1, 2`,
      [monday, day]
    ),
    appSaleLines({ from: monday, to: day }, db, { withLines: false }),
    db.query(`SELECT to_char(s.day, 'YYYY-MM-DD') AS day, NULLIF(trim(s.rep), '') AS channel, SUM(s.amount)::float8 AS amd FROM ${COLLECTED_IN_SQL} s GROUP BY 1, 2`, [monday, day]),
  ]);
  const sales = [...excel, ...(app?.orders ?? []).map((o) => ({ day: o.date, channel: o.channel, amd: o.amount }))];
  const total = (list, onlyDay) => Math.round(list.reduce((n, r) => n + (!onlyDay || r.day === day ? Number(r.amd) || 0 : 0), 0));
  const byChannel = (list, onlyDay) => {
    const m = new Map();
    for (const r of list) if (!onlyDay || r.day === day) m.set(r.channel ?? "—", (m.get(r.channel ?? "—") ?? 0) + (Number(r.amd) || 0));
    return [...m].map(([channel_code, amd]) => ({ channel_code, amd: Math.round(amd) })).filter((c) => c.amd !== 0).sort((a, b) => b.amd - a.amd);
  };
  const dates = Array.from({ length: 30 }, (_, i) => addDays(today, -i));
  return {
    report: {
      report_date: day,
      excel_stopped: true,
      sales_day_amd: total(sales, true),
      sales_wtd_amd: total(sales, false),
      payments_day_amd: total(cash, true),
      payments_wtd_amd: total(cash, false),
      sales_by_channel: byChannel(sales, true),
      sales_by_channel_wtd: byChannel(sales, false),
      payments_by_channel: byChannel(cash, true),
      payments_by_channel_wtd: byChannel(cash, false),
    },
    available_dates: dates,
    period: "daily",
  };
}
