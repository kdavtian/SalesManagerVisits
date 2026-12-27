import { Router } from "express";
import { pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { seesAllPerformance } from "../../shared/roles.js";
import { appSales } from "../appSales.js";
import { periodWindow } from "../../utils/periodWindows.js";
import { actualsOf, channelKey, monthBasis, monthEnd, monthActuals } from "../teamActuals.js";
import { channelCodesForUser } from "../channelsOfUser.js";
import { PAY_COLLECTED_SOURCE_SQL } from "../../money/paySales.js";
import { yerevanToday } from "../../utils/yerevanDate.js";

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

const nextMonth = (m) => {
  const [y, mo] = m.split("-").map(Number);
  return new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 10);
};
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

// A year with a month counted from the app (from the Excel stop month on, while stopped; reports/teamActuals.js: sales recorded as pay,
// collected = the Cashflow, one Map per month) reads every month over ONE set of channels: a sales manager's earlier months are the Excel's
// figures (sales_performance) summed over the same directions; a sales director's earlier months stay the Excel's "Sales Director" block.
// A year with no such month: exactly as before (the rows given).
async function withStoppedMonths(user, excelRows) {
  const today = yerevanToday();
  const months = Array.from({ length: Number(today.slice(5, 7)) }, (_, i) => `${today.slice(0, 4)}-${String(i + 1).padStart(2, "0")}-01`);
  const stoppedMonths = [];
  for (const m of months) if ((await monthBasis(pool, m)).stopped) stoppedMonths.push(m);
  if (!stoppedMonths.length) return excelRows;
  const codes = await channelsOfRep(user);
  let earlier = excelRows;
  if (user.role !== "sales_director") {
    ({ rows: earlier } = await pool.query(
      `SELECT month, sum(sales_amd) AS sales_amd, sum(collected_amd) AS collected_amd, sum(budget_amd) AS budget_amd
         FROM sales_performance
        WHERE lower(trim(rep_name)) = ANY($1::text[]) AND month >= $2::date AND month < $3::date
        GROUP BY month ORDER BY month`,
      [codes.map(channelKey), months[0], stoppedMonths[0]]
    ));
  }
  const byMonth = new Map(earlier.filter((r) => monthText(r.month) < stoppedMonths[0]).map((r) => [monthText(r.month), r]));
  const budgets = new Map(excelRows.map((r) => [monthText(r.month), r]));
  for (const m of stoppedMonths) {
    const map = await monthActuals(pool, m);
    const sum = (f) => codes.reduce((n, c) => n + actualsOf(map, c)[f], 0);
    byMonth.set(m, {
      month: budgets.get(m)?.month ?? new Date(`${m}T00:00:00Z`),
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
  // Sales = the Excel's figure per rep + the app's delivered orders the Excel does not hold, by the customer's channel (appSales.js; owner,
  // 2026-12-24). A channel whose only sales are the app's gets its own row. app_only_amd = the added part (inside sales_amd).
  const lastDay = new Date(Date.UTC(Number(w.to.slice(0, 4)), Number(w.to.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const app = await appSales({ from: monthParams[0], to: lastDay });
  const byChannel = new Map();
  for (const o of app.counted) byChannel.set(o.channel || "—", (byChannel.get(o.channel || "—") ?? 0) + o.amount);
  // Collected (plan X5a): the months from the Excel stop month on (while stopped) are the Cashflow "Oil order" rows by channel (pay's
  // PAY_COLLECTED_SOURCE_SQL), not the frozen sales_performance; earlier months as before. Sales keep the delivered basis (owner).
  let stopMonth = null;
  for (let m = monthParams[0]; m <= monthParams[1] && !stopMonth; m = nextMonth(m)) if ((await monthBasis(pool, m)).stopped) stopMonth = m;
  const cash = new Map();
  if (stopMonth) {
    // grouped as pay matches a channel (lower(trim)), each group shown under its channel's code (teamActuals.js does the same)
    const { rows: cashRows } = await pool.query(
      `SELECT s.k, COALESCE((SELECT sc.code FROM sales_channels sc WHERE lower(trim(sc.code)) = s.k ORDER BY sc.id LIMIT 1), max(s.rep)) AS rep,
              SUM(s.amount)::float8 AS amd
         FROM (SELECT lower(trim(COALESCE(x.rep, ''))) AS k, trim(COALESCE(x.rep, '')) AS rep, x.amount FROM ${PAY_COLLECTED_SOURCE_SQL} x) s
        GROUP BY s.k`,
      [stopMonth, monthEnd(monthParams[1])]
    );
    for (const r of cashRows) if (r.k !== SALES_DIRECTOR_REP_NAME.toLowerCase()) cash.set(r.rep || "—", (cash.get(r.rep || "—") ?? 0) + Number(r.amd));
  }
  const { rows } = await pool.query(
    `WITH sales AS (
       SELECT sp.rep_name, sum(sp.sales_amd) AS excel_amd,
              COALESCE(sum(sp.collected_amd) FILTER (WHERE $6::date IS NULL OR sp.month < $6::date), 0) AS collected_amd
       FROM sales_performance sp WHERE sp.month >= $2::date AND sp.month <= $3::date AND sp.rep_name != $1
       GROUP BY sp.rep_name
     ), app AS (
       SELECT * FROM unnest($4::text[], $5::numeric[]) AS a(rep_name, amd)
     ), cash AS (
       SELECT * FROM unnest($7::text[], $8::numeric[]) AS a(rep_name, amd)
     ), reps AS (
       SELECT rep_name FROM sales UNION SELECT rep_name FROM app UNION SELECT rep_name FROM cash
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
     SELECT reps.rep_name, (COALESCE(sales.excel_amd, 0) + COALESCE(app.amd, 0))::numeric AS sales_amd,
       (COALESCE(sales.collected_amd, 0) + COALESCE(cash.amd, 0))::numeric AS collected_amd, COALESCE(plans.plan_amd, 0)::numeric AS plan_amd,
       COALESCE(app.amd, 0)::numeric AS app_only_amd, $6::date IS NOT NULL AS collected_from_cashflow
     FROM reps LEFT JOIN sales USING (rep_name) LEFT JOIN app USING (rep_name) LEFT JOIN cash USING (rep_name)
     LEFT JOIN plans ON plans.code = reps.rep_name
     WHERE sales.rep_name IS NOT NULL OR app.amd <> 0 OR cash.amd <> 0
     ORDER BY 2 DESC, reps.rep_name`,
    [SALES_DIRECTOR_REP_NAME, ...monthParams, [...byChannel.keys()], [...byChannel.values()], stopMonth, [...cash.keys()], [...cash.values()]]
  );
  // live mode answers exactly as before (no collected_from_cashflow field)
  res.json(stopMonth ? rows : rows.map(({ collected_from_cashflow: _c, ...r }) => r));
});
