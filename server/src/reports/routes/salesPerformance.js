import { Router } from "express";
import { pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { seesAllPerformance } from "../../shared/roles.js";
import { appSales } from "../appSales.js";
import { periodWindow } from "../../utils/periodWindows.js";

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

// The logged-in rep's own monthly series + YTD totals -- "my progress"
// for Sales Managers and Sales Directors specifically (per spec, this
// isn't a general team view; that's the /leaderboard-style endpoint below).
salesPerformanceRouter.get("/me", async (req, res) => {
  const repName = repNameForUser(req.user);
  if (!repName) {
    return res.status(403).json({ error: "Sales performance is only available to Sales Managers and Sales Directors" });
  }

  const { rows } = await pool.query(
    `SELECT month, sales_amd, collected_amd, budget_amd
     FROM sales_performance
     WHERE rep_name = $1 AND month >= date_trunc('year', now())
     ORDER BY month`,
    [repName]
  );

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
  // Sales = the Excel's figure per rep + the app's delivered orders the Excel does not hold, by the customer's channel (appSales.js; owner,
  // 2026-12-24). A channel whose only sales are the app's gets its own row. app_only_amd = the added part (inside sales_amd).
  const lastDay = new Date(Date.UTC(Number(w.to.slice(0, 4)), Number(w.to.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const app = await appSales({ from: monthParams[0], to: lastDay });
  const byChannel = new Map();
  for (const o of app.counted) byChannel.set(o.channel || "—", (byChannel.get(o.channel || "—") ?? 0) + o.amount);
  const { rows } = await pool.query(
    `WITH sales AS (
       SELECT sp.rep_name, sum(sp.sales_amd) AS excel_amd, sum(sp.collected_amd) AS collected_amd
       FROM sales_performance sp WHERE sp.month >= $2::date AND sp.month <= $3::date AND sp.rep_name != $1
       GROUP BY sp.rep_name
     ), app AS (
       SELECT * FROM unnest($4::text[], $5::numeric[]) AS a(rep_name, amd)
     ), plans AS (
       SELECT sc.code, sum(pt.sales_target_amd) AS plan_amd
       FROM perf_plan_targets pt
       -- a closed month keeps counting its plan (improvement plan 0.19); newest approved/closed version only
       JOIN perf_plans pp ON pp.id = pt.plan_id AND pp.status IN ('approved', 'closed')
         AND pp.version = (SELECT max(x.version) FROM perf_plans x WHERE x.month = pp.month AND x.status IN ('approved', 'closed'))
       JOIN sales_channels sc ON sc.id = pt.channel_id
       WHERE pp.month >= $2::date AND pp.month <= $3::date
       GROUP BY sc.code
     )
     SELECT rep_name, (COALESCE(sales.excel_amd, 0) + COALESCE(app.amd, 0))::numeric AS sales_amd,
       COALESCE(sales.collected_amd, 0)::numeric AS collected_amd, COALESCE(plans.plan_amd, 0)::numeric AS plan_amd,
       COALESCE(app.amd, 0)::numeric AS app_only_amd
     FROM sales FULL JOIN app USING (rep_name) LEFT JOIN plans ON plans.code = rep_name
     ORDER BY 2 DESC, rep_name`,
    [SALES_DIRECTOR_REP_NAME, ...monthParams, [...byChannel.keys()], [...byChannel.values()]]
  );
  res.json(rows);
});
