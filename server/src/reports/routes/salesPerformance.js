import { Router } from "express";
import { pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { seesAllPerformance } from "../../shared/roles.js";
import { appSales } from "../appSales.js";
import { recordedSales } from "../recordedSales.js";
import { excelTwinIds, excelTwins } from "../../money/paySales.js";
import { periodWindow } from "../../utils/periodWindows.js";
import { actualsOf, channelKey, monthActuals, stopMonthOf } from "../teamActuals.js";
import { channelCodesForUser } from "../channelsOfUser.js";
import { yerevanToday } from "../../utils/yerevanDate.js";
import { excelStopped } from "../../erp/excelStopped.js";

// The dashboard's period codes -> the standard period they mean.
const LEADERBOARD_PERIODS = { mtd: "month", last_month: "last_month", qtd: "quarter", last_quarter: "last_quarter", ytd: "year", last_year: "last_year" };

export const salesPerformanceRouter = Router();

salesPerformanceRouter.use(requireAuth);

export const SALES_DIRECTOR_REP_NAME = "Sales Director";

// A Sales Manager's rep_name is their `position` (e.g. "SM YVN") -- the
// same free-text field admins already set to match Castrol's per-channel
// naming (see roles overhaul: position suggestions drawn from the same
// workbook). Sales Directors all share the single "Sales Director" block;
// the sheet has no per-director breakdown to match against individually.
function repNameForUser(user) {
  if (user.role === "sales_director") return SALES_DIRECTOR_REP_NAME;
  if (user.role === "sales_manager" && user.position) return user.position;
  return null;
}

function summarize(rows) {
  const ytd = rows.reduce(
    (sum, r) => ({
      sales_amd: sum.sales_amd + Number(r.sales_amd),
      collected_amd: sum.collected_amd + Number(r.collected_amd),
      budget_amd: sum.budget_amd + Number(r.budget_amd),
    }),
    { sales_amd: 0, collected_amd: 0, budget_amd: 0 }
  );
  return ytd;
}

// a DATE column comes back as local midnight: its own year / month, whatever the server's time zone
const monthText = (m) => (m instanceof Date ? `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, "0")}-01` : `${String(m).slice(0, 7)}-01`);

// The channels a rep's numbers are made of once the Excel stopped (plan X5a): a sales manager's directions as on My performance
// (channelsOfUser.js: his active channels, else the one his position names); a sales director's "Sales Director" block = every direction
// the sales director owns (the Excel block's exact meaning is to be checked on production data, plan X5b).
async function channelsOfRep(user) {
  if (user.role === "sales_director") {
    const { rows } = await pool.query("SELECT code FROM sales_channels WHERE owner_role = 'sales_director'");
    return rows.map((r) => r.code);
  }
  return channelCodesForUser(user);
}

// A year with a month counted from the app (from the Excel stop month on, while stopped; reports/teamActuals.js: sales as pay,
// collected = the Cashflow, one Map per month) reads every month over ONE set of channels: a sales manager's earlier months are the Excel's
// figures (sales_performance) summed over the same directions; a sales director's earlier months stay the Excel's "Sales Director" block.
// A year with no such month: exactly as before (the rows given).
async function withStoppedMonths(user, excelRows) {
  const today = yerevanToday();
  const months = Array.from({ length: Number(today.slice(5, 7)) }, (_, i) => `${today.slice(0, 4)}-${String(i + 1).padStart(2, "0")}-01`);
  const stopMonth = stopMonthOf(await excelStopped(pool)); // one read of the setting for the whole year
  const stoppedMonths = stopMonth ? months.filter((m) => m >= stopMonth) : [];
  if (!stoppedMonths.length) return excelRows;
  const codes = await channelsOfRep(user);
  // the Excel's months (sales, collected, budget) over the same directions; a director keeps the Excel's "Sales Director" block
  let excel = excelRows;
  if (user.role !== "sales_director") {
    ({ rows: excel } = await pool.query(
      `SELECT month, sum(sales_amd) AS sales_amd, sum(collected_amd) AS collected_amd, sum(budget_amd) AS budget_amd
         FROM sales_performance
        WHERE lower(trim(rep_name)) = ANY($1::text[]) AND month >= $2::date AND month <= $3::date
        GROUP BY month ORDER BY month`,
      [codes.map(channelKey), months[0], months[months.length - 1]]
    ));
  }
  const byMonth = new Map(excel.filter((r) => monthText(r.month) < stoppedMonths[0]).map((r) => [monthText(r.month), r]));
  const budgets = new Map(excel.map((r) => [monthText(r.month), r]));
  const twins = stoppedMonths.length ? await excelTwinIds() : [];
  for (const m of stoppedMonths) {
    const map = await monthActuals(pool, m, twins);
    const sum = (f) => codes.reduce((n, c) => n + actualsOf(map, c)[f], 0);
    byMonth.set(m, {
      month: excelRows.find((r) => monthText(r.month) === m)?.month ?? new Date(`${m}T00:00:00Z`),
      sales_amd: sum("sales"),
      collected_amd: sum("collected"),
      budget_amd: Number(budgets.get(m)?.budget_amd ?? 0),
      pending_sales_amd: sum("pending_sales"),
      pending_collected_amd: sum("pending_collected"),
      recorded_basis: true,
    });
  }
  return [...byMonth.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, r]) => r);
}

// The logged-in rep's own monthly series + YTD totals -- "my progress"
// for Sales Managers and Sales Directors specifically (per spec, this
// isn't a general team view; that's the /leaderboard-style endpoint below).
salesPerformanceRouter.get("/me", async (req, res) => {
  const repName = repNameForUser(req.user);
  if (!repName) {
    return res.status(403).json({ error: "Sales performance is only available to Sales Managers and Sales Directors" });
  }

  const { rows: excelRows } = await pool.query(
    `SELECT month, sales_amd, collected_amd, budget_amd
     FROM sales_performance
     WHERE rep_name = $1 AND month >= date_trunc('year', now())
     ORDER BY month`,
    [repName]
  );
  const rows = await withStoppedMonths(req.user, excelRows);

  if (!rows.length) {
    return res.json({ rep_name: repName, synced: false, monthly: [], ytd: null, current_month: null });
  }

  const currentMonth = rows.find(
    (r) => new Date(r.month).getUTCFullYear() === new Date().getUTCFullYear() && new Date(r.month).getUTCMonth() === new Date().getUTCMonth()
  );

  res.json({
    rep_name: repName,
    synced: true,
    monthly: rows,
    ytd: summarize(rows),
    current_month: currentMonth ?? null,
  });
});

// Compact ranking across every rep in the sheet -- for directors/CEO/
// admin to see the whole team at a glance (mirrors the points leaderboard's
// "who's ahead" framing, but for actual sales attainment). Sales/Collected
// are only ever tracked per calendar month (see sales_performance.month
// below), so this only supports the two periods that figure actually
// means something for -- "mtd" (this month) or "ytd" (every month so far
// this year, the default/only mode before the Company Dashboard's period
// filter was added). Today/WTD have no plan concept at this grain; the
// Company Dashboard instead reads those two from the daily-management
// report's day/wtd actuals (see reports.js), with no plan comparison.
//
// The "plan" figure compared against here used to be sales_performance's
// own budget_amd column (an Excel-synced field, separate from and never
// reconciled with Team Performance's own approved targets) -- that column
// turned out to carry stale/unreliable values (reported as Company
// Dashboard's Sales-vs-Plan bar reading e.g. "12,102,300 / 86,694 (100%)",
// a plan two orders of magnitude below actual sales). Team Performance
// already has a real, actively-maintained Sales plan per channel per
// month -- perf_plan_targets.sales_target_amd, entered through its own
// Planning workflow and gated on the plan being 'approved' -- so this now
// sums that instead, joined to sales_channels by code the same way
// teamPerformance.js's own loadChannelActuals matches a channel's actuals
// (rep_name = sales_channels.code). budget_amd itself is left as-is
// (still synced, just no longer read here) in case something else needs
// it later; nothing else in the app reads it.
salesPerformanceRouter.get("/", async (req, res) => {
  // Same company-wide visibility as the rest of Team Performance
  // (seesAllPerformance) -- Accountant reconciles these numbers day to
  // day just like Sales Director/CEO/admin, so it belongs here too (used
  // by the Company Dashboard quick action alongside those other roles).
  if (!seesAllPerformance(req.user.role)) {
    return res.status(403).json({ error: "Not allowed" });
  }

  // Company dashboard periods (owner, 2026-10-22): this month / quarter / year to date and the previous month / quarter / year.
  // Everything here is per calendar month, so a period is a range of first-of-month dates.
  const key = LEADERBOARD_PERIODS[req.query.period] ?? "year"; // "ytd" (and anything unknown) is the year to date, as before
  const w = periodWindow(key);
  const firstOfMonth = (d) => `${d.slice(0, 7)}-01`;
  const monthParams = [firstOfMonth(w.from), firstOfMonth(w.to)];
  // Sales (Excel live) = the Excel's figure per rep + the app's delivered orders the Excel does not hold, by the customer's channel (appSales.js; owner,
  // 2026-12-24). A channel whose only sales are the app's gets its own row. app_only_amd = the added part (inside sales_amd).
  const lastDay = new Date(Date.UTC(Number(w.to.slice(0, 4)), Number(w.to.slice(5, 7)), 0)).toISOString().slice(0, 10);
  // Every source is grouped as pay matches a channel -- lower(trim(code)) -- and each group is shown under its channel's code (second
  // review of X5a: "SM A" in the Excel and "sm a " in the app made two rows); a group with no channel is "—".
  const add = (map, code, amd) => {
    const k = channelKey(code);
    const cur = map.get(k) ?? { shown: String(code ?? "").trim() || "—", amd: 0 };
    cur.amd += Number(amd) || 0;
    map.set(k, cur);
  };
  const byChannel = new Map();
  // Collected (plan X5a): the months from the Excel stop month on (while stopped) are the Cashflow "Oil order" rows by channel (pay's
  // PAY_COLLECTED_SOURCE_SQL), not the frozen sales_performance; earlier months as before. Sales of those months too: the team results' month
  // (teamActuals.js monthActuals: the rows payroll counts), so the two screens and pay cannot differ (owner, 2026-12-28).
  const first = stopMonthOf(await excelStopped(pool));
  const stopMonth = first && first <= monthParams[1] ? (first > monthParams[0] ? first : monthParams[0]) : null;
  const cash = new Map();
  let waiting = 0;
  if (stopMonth) {
    const twins = await excelTwins();
    // an order of the last days before the stop month that the Excel never got (the review card's "Not in Excel"): pay counts it in its month
    if (stopMonth > monthParams[0]) {
      const early = await recordedSales({ from: monthParams[0], to: new Date(Date.parse(`${stopMonth}T00:00:00Z`) - 86400000).toISOString().slice(0, 10) }, pool, { withItems: false, twins });
      for (const o of early?.counted ?? []) add(byChannel, o.channel, o.amount);
    }
    for (let m = stopMonth; m <= monthParams[1]; m = nextMonth(m)) {
      for (const v of (await monthActuals(pool, m, twins.ids)).values()) {
        add(byChannel, v.code, v.sales);
        add(cash, v.code, v.collected);
        waiting += v.pending_sales;
      }
    }
  } else for (const o of (await appSales({ from: monthParams[0], to: lastDay })).counted) add(byChannel, o.channel, o.amount);
  cash.delete(channelKey(SALES_DIRECTOR_REP_NAME));
  const arr = (map) => [[...map.keys()], [...map.values()].map((v) => v.shown), [...map.values()].map((v) => v.amd)];
  const [appK, appShown, appAmd] = arr(byChannel);
  const [cashK, cashShown, cashAmd] = arr(cash);
  const { rows } = await pool.query(
    `WITH sales AS (
       SELECT lower(trim(sp.rep_name)) AS k, max(trim(sp.rep_name)) AS shown, COALESCE(sum(sp.sales_amd) FILTER (WHERE $6::date IS NULL OR sp.month < $6::date), 0) AS excel_amd,
              COALESCE(sum(sp.collected_amd) FILTER (WHERE $6::date IS NULL OR sp.month < $6::date), 0) AS collected_amd
       FROM sales_performance sp WHERE sp.month >= $2::date AND sp.month <= $3::date AND lower(trim(sp.rep_name)) <> lower($1)
       GROUP BY 1
     ), app AS (
       SELECT * FROM unnest($4::text[], $9::text[], $5::numeric[]) AS a(k, shown, amd)
     ), cash AS (
       SELECT * FROM unnest($7::text[], $10::text[], $8::numeric[]) AS a(k, shown, amd)
     ), plans AS (
       SELECT lower(trim(sc.code)) AS k, sum(pt.sales_target_amd) AS plan_amd
       FROM perf_plan_targets pt
       -- a closed month keeps counting its plan (improvement plan 0.19); newest approved/closed version only
       JOIN perf_plans pp ON pp.id = pt.plan_id AND pp.status IN ('approved', 'closed')
         AND pp.version = (SELECT max(x.version) FROM perf_plans x WHERE x.month = pp.month AND x.status IN ('approved', 'closed'))
       JOIN sales_channels sc ON sc.id = pt.channel_id
       WHERE pp.month >= $2::date AND pp.month <= $3::date AND lower(trim(sc.code)) <> lower($1)
       GROUP BY 1
     ), reps AS (
       -- a direction with a plan and no sale yet has its row too (0 of its plan): without it the total plan was too small and the % too high
       -- (owner, 2026-12-27)
       SELECT k FROM sales UNION SELECT k FROM app UNION SELECT k FROM cash UNION SELECT k FROM plans
     )
     SELECT COALESCE((SELECT sc.code FROM sales_channels sc WHERE lower(trim(sc.code)) = reps.k AND reps.k <> '' ORDER BY sc.id LIMIT 1),
                     sales.shown, app.shown, cash.shown) AS rep_name,
       (COALESCE(sales.excel_amd, 0) + COALESCE(app.amd, 0))::numeric AS sales_amd,
       (COALESCE(sales.collected_amd, 0) + COALESCE(cash.amd, 0))::numeric AS collected_amd, COALESCE(plans.plan_amd, 0)::numeric AS plan_amd,
       COALESCE(app.amd, 0)::numeric AS app_only_amd, $6::date IS NOT NULL AS collected_from_cashflow
     FROM reps LEFT JOIN sales USING (k) LEFT JOIN app USING (k) LEFT JOIN cash USING (k) LEFT JOIN plans USING (k)
     WHERE sales.k IS NOT NULL OR app.amd <> 0 OR cash.amd <> 0 OR plans.plan_amd <> 0
     ORDER BY 2 DESC, 1`,
    [SALES_DIRECTOR_REP_NAME, ...monthParams, appK, appAmd, stopMonth, cashK, cashAmd, appShown, cashShown]
  );
  // live mode answers exactly as before (no collected_from_cashflow field)
  if (stopMonth) return res.json(rows.map((r) => ({ ...r, waiting_total_amd: waiting })));
  res.json(rows.map(({ collected_from_cashflow: _c, ...r }) => r));
});
const nextMonth = (m) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 1)).toISOString().slice(0, 10);
