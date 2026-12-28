import { Router } from "express";
import { notifyApproversOf, notifyDecisionOf } from "../../system/requests/notify.js";
import { pool } from "../../db/pool.js";
import { requireAuth, requireAdmin } from "../../middleware/auth.js";
import { isPerfCeo, canEditChannelPlan, canReviewPlan, canReviseApprovedPlan, canReopenPlanAsDraft, seesAllPerformance, canCloseMonth, ownsSalesChannels } from "../../shared/roles.js";
import { staffLeads, STAFF_LEADS } from "../../team/channelOwners.js";
import { notifyUser } from "../../shared/notifications.js";
import { PERF_APPROVER_ROLES } from "../../shared/notificationPreferences.js";
import { workingDaysForMonth } from "../../shared/workingDays.js";
import { kpiProgress } from "../perfCalc.js";
import { buildRecommendations, buildNeedsAttention } from "../perfRecommendations.js";
import { channelCodesForUser } from "../channelsOfUser.js";
import { SALES_DIRECTOR_REP_NAME } from "./salesPerformance.js";
import { NAME_DISPLAY_SQL, NAME_KEY_SQL } from "../../products/nameKeySql.js";
import { withAppBrandSummary } from "../appMonthReports.js";
import { actualsOf, monthActuals, monthBasis, outsidePlanRows, pendingRows, stoppedMonthActuals } from "../teamActuals.js";
import { excelStopped } from "../../erp/excelStopped.js";

export const teamPerformanceRouter = Router();

teamPerformanceRouter.use(requireAuth);

function isValidMonth(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-01$/.test(value);
}

async function loadChannels() {
  const { rows } = await pool.query(
    `SELECT c.id, c.code, c.name, c.active, c.manager_user_id, u.name AS manager_name,
            c.owner_role, c.parent_channel_id, c.display_order
       FROM sales_channels c
       LEFT JOIN users u ON u.id = c.manager_user_id
      ORDER BY c.display_order, c.code`
  );
  return rows;
}

// Every plan-detail response carries channels + targets + brand targets
// together -- the planning grid always needs all three at once, so this
// avoids a round trip per section.
async function loadPlanDetail(planId) {
  const { rows: planRows } = await pool.query("SELECT * FROM perf_plans WHERE id = $1", [planId]);
  const plan = planRows[0];
  if (!plan) return null;

  const [{ rows: targets }, { rows: brandTargets }, { rows: comments }] = await Promise.all([
    pool.query(
      `SELECT t.*, c.code AS channel_code, c.name AS channel_name, c.owner_role
       FROM perf_plan_targets t JOIN sales_channels c ON c.id = t.channel_id
       WHERE t.plan_id = $1 ORDER BY c.display_order`,
      [planId]
    ),
    pool.query(
      `SELECT bt.*, c.code AS channel_code
       FROM perf_plan_brand_targets bt JOIN sales_channels c ON c.id = bt.channel_id
       WHERE bt.plan_id = $1 ORDER BY c.display_order, bt.brand`,
      [planId]
    ),
    pool.query(
      `SELECT cm.*, u.name AS author_name
       FROM perf_plan_comments cm JOIN users u ON u.id = cm.author_id
       WHERE cm.plan_id = $1 ORDER BY cm.created_at`,
      [planId]
    ),
  ]);

  return { ...plan, targets, brand_targets: brandTargets, comments };
}

// Sales + Collections actuals reuse the existing sales_performance table
// (matched by channel code, same as before Team Performance existed) --
// Collections gets two numbers, not one: `confirmed` is what accounting
// has actually recorded in Excel (authoritative), `pending` is what's been
// logged in the app since that last Excel sync and hasn't reached
// accounting yet. Never blended into one total -- see the confirmed
// business rule this is built against. Team Performance only tracks Sales
// and Collections now (new-customer and brand-liter actuals were dropped
// along with their targets -- Collections has no target of its own either,
// it's shown purely as an actual against Sales' own target, see
// buildChannelDashboardRow).
async function loadChannelActuals(channelCode, monthStr, stopped = null) {
  // plan X5a: from the Excel stop month on (while stopped) the month's Map from reports/teamActuals.js -- delivered sales as pay, the
  // Cashflow's collected, rep payments waiting for approval as pending, the delivered-not-recorded part of the sales as pending sales
  if (stopped) {
    const a = actualsOf(stopped.map, channelCode);
    return {
      sales_actual: a.sales,
      sales_pending: a.pending_sales,
      collected_confirmed: a.collected,
      collected_pending: a.pending_collected,
      collected_synced_at: null,
      excel_part: a.excel_part,
      app_part: a.app_part,
      basis: stopped.basis,
    };
  }
  const { rows: perfRows } = await pool.query(
    "SELECT sales_amd, collected_amd, synced_at FROM sales_performance WHERE rep_name = $1 AND month = $2",
    [channelCode, monthStr]
  );

  const perf = perfRows[0] ?? { sales_amd: 0, collected_amd: 0, synced_at: null };
  const sinceTimestamp = perf.synced_at ?? `${monthStr}T00:00:00Z`;

  const { rows: pendingRows } = await pool.query(
    `SELECT COALESCE(sum(c.amount_collected_amd), 0) AS pending
     FROM checkins c JOIN users u ON u.id = c.user_id
     WHERE u.position = $1
       AND c.timestamp >= date_trunc('month', $2::date)
       AND c.timestamp < (date_trunc('month', $2::date) + interval '1 month')
       AND c.timestamp > $3
       AND c.amount_collected_amd IS NOT NULL`,
    [channelCode, monthStr, sinceTimestamp]
  );

  return {
    sales_actual: Number(perf.sales_amd),
    collected_confirmed: Number(perf.collected_amd),
    collected_pending: Number(pendingRows[0].pending),
    collected_synced_at: perf.synced_at,
  };
}

// The basis label of a stopped month, on every row and dashboard: delivered sales (as pay), and for the stop month "Excel to {last} + app from {next}".
const basisOf = (b) => (b?.stopped ? { recorded: true, mixed: b.mixed, excel_last_order_day: b.excel_last_order_day, app_from: b.app_from } : null);

// Combines one channel's Sales plan target with its actuals into the shape
// every dashboard (management, Sales Director, personal) renders. Only
// Sales carries a target/pace/forecast (from the single perfCalc.js
// engine) -- Collections is shown purely as an actual (plus what's pending
// confirmation), plotted against Sales' own target as a marker rather than
// tracked against a target of its own.
function buildChannelDashboardRow(target, actuals, wd) {
  const kpiArgs = { elapsedWorkingDays: wd.elapsed, totalWorkingDays: wd.total, remainingWorkingDays: wd.remaining };

  const row = {
    channel_id: target.channel_id,
    plan_id: target.plan_id,
    channel_code: target.channel_code,
    channel_name: target.channel_name,
    working_days: wd,
    sales: kpiProgress({ actual: actuals.sales_actual, target: Number(target.sales_target_amd), ...kpiArgs }),
    collections: {
      actual: actuals.collected_confirmed,
      pending_amd: actuals.collected_pending,
      confirmed_synced_at: actuals.collected_synced_at,
    },
  };
  if (actuals.basis) {
    row.sales.pending_amd = actuals.sales_pending;
    row.sales.excel_part = actuals.excel_part;
    row.sales.app_part = actuals.app_part;
    row.basis = basisOf(actuals.basis);
  }
  row.recommendations = buildRecommendations(row);
  // while the Excel is stopped the pending money is rep payments waiting for approval, not "not yet in Excel"
  if (actuals.basis) for (const r of row.recommendations) if (r.kind === "collections_pending") r.kind = "payments_waiting";
  return row;
}

// Same shape as buildChannelDashboardRow, but from a frozen closed-month
// snapshot row instead of live targets+actuals -- a closed month is always
// fully elapsed (wd.elapsed === wd.total), so forecast is moot and
// required_daily_rate/status just report the final outcome.
function buildClosedChannelRow(snapshot, wd) {
  const kpiArgs = { elapsedWorkingDays: wd.elapsed, totalWorkingDays: wd.total, remainingWorkingDays: wd.remaining };

  const row = {
    channel_id: snapshot.channel_id,
    plan_id: snapshot.plan_id,
    channel_code: snapshot.channel_code,
    channel_name: snapshot.channel_name,
    working_days: wd,
    closed: true,
    sales: kpiProgress({ actual: Number(snapshot.sales_actual_amd), target: Number(snapshot.sales_target_amd), ...kpiArgs }),
    collections: {
      actual: Number(snapshot.collection_actual_amd),
      pending_amd: 0,
      confirmed_synced_at: null,
    },
  };
  // a month closed from the app's numbers (plan X5a) keeps its Excel / app parts
  if (snapshot.excel_part_amd != null) {
    row.sales.excel_part = Number(snapshot.excel_part_amd);
    row.sales.app_part = Number(snapshot.app_part_amd);
  }
  row.recommendations = [];
  return row;
}

async function writeAudit(client, planId, actorId, action, before, after, reason) {
  await client.query(
    `INSERT INTO perf_plan_audit (plan_id, actor_id, action, before, after, reason)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [planId, actorId, action, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, reason ?? null]
  );
}

teamPerformanceRouter.get("/channels", async (req, res) => {
  res.json(await loadChannels());
});

// Admin-only: set who owns a sales channel. This is the single canonical
// place a channel gets a manager -- Routes Distribution's own
// assigned_manager_id column and the sales-manager position-text autofill
// are both being consolidated to read this instead of maintaining their own
// divergent channel-to-manager association.
teamPerformanceRouter.patch("/channels/:id", requireAdmin, async (req, res) => {
  const { manager_user_id } = req.body ?? {};
  if (manager_user_id !== null && manager_user_id !== undefined && !Number.isInteger(manager_user_id)) {
    return res.status(400).json({ error: "manager_user_id must be an integer or null" });
  }
  if (!/^\d{1,9}$/.test(String(req.params.id))) return res.status(404).json({ error: "Not found" });
  if (await staffLeads()) return res.status(409).json({ error: STAFF_LEADS, code: "staff_leads" });
  // only an active person who can own a direction (review 2026-11-12: a left rep or a missing id was accepted)
  if (manager_user_id != null) {
    const { rows: who } = await pool.query("SELECT role, status FROM users WHERE id = $1", [manager_user_id]);
    if (!who[0] || who[0].status !== "active" || !ownsSalesChannels(who[0].role)) {
      return res.status(400).json({ error: "The manager must be an active sales manager, sales director or accountant", code: "manager_invalid" });
    }
  }
  const { rows } = await pool.query(
    `UPDATE sales_channels SET manager_user_id = $1, updated_at = now() WHERE id = $2
     RETURNING id, code, name, active, manager_user_id, owner_role, parent_channel_id, display_order`,
    [manager_user_id ?? null, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: "Not found" });
  res.json(rows[0]);
});

// Every channel a Sales Manager owns, each with its own approved plan for
// the month combined with its actuals and pacing -- a Sales Manager's own
// "My Performance" view. Never exposes any other manager's channel (see
// seesAllPerformance for who gets the full cross-channel picture instead).
teamPerformanceRouter.get("/my-performance", async (req, res) => {
  const { month } = req.query;
  if (!isValidMonth(month)) return res.status(400).json({ error: "month must be YYYY-MM-01" });

  if (seesAllPerformance(req.user.role)) {
    return res.status(400).json({ error: "Use /plans/:id/dashboard for a full cross-channel view" });
  }
  const channelCodes = await channelCodesForUser(req.user);
  if (!channelCodes.length) {
    return res.status(403).json({ error: "Team Performance is only available to Sales Managers with an assigned channel" });
  }

  const monthDate = new Date(`${month}T00:00:00Z`);
  const wd = await workingDaysForMonth(monthDate);
  const stopped = await stoppedMonthActuals(month); // one Map for every channel of the request (plan X5a), null = sales_performance
  const rows = await Promise.all(
    channelCodes.map(async (channelCode) => {
      const { rows: targetRows } = await pool.query(
        `SELECT t.channel_id, p.id AS plan_id, c.code AS channel_code, c.name AS channel_name,
           t.sales_target_amd, p.status
         FROM perf_plan_targets t
         JOIN perf_plans p ON p.id = t.plan_id
         JOIN sales_channels c ON c.id = t.channel_id
         WHERE c.code = $1 AND p.month = $2 AND p.status IN ('approved', 'closed')
           AND p.version = (SELECT max(x.version) FROM perf_plans x WHERE x.month = p.month AND x.status IN ('approved', 'closed'))`,
        [channelCode, month]
      );
      const target = targetRows[0];
      if (!target) return null;
      if (target.status === "closed") {
        // a closed month shows the numbers frozen at close, like the management dashboard (Codex review of 0.19)
        const { rows: snap } = await pool.query("SELECT * FROM perf_plan_closed_snapshot WHERE plan_id = $1 AND channel_id = $2", [target.plan_id, target.channel_id]);
        if (snap[0]) return buildClosedChannelRow(snap[0], wd);
      }
      const actuals = await loadChannelActuals(channelCode, month, stopped);
      return buildChannelDashboardRow(target, actuals, wd);
    })
  );
  res.json(rows.filter(Boolean));
});

// The full cross-channel dashboard for one plan -- Management/Sales
// Director view. Restricted to roles that see company-wide data at all
// (seesAllPerformance); a Sales Director still only sees this for
// channels/plans they have some standing in via the same role check used
// everywhere else in this file, not a per-channel filter, since the whole
// point of this screen is comparing channels side by side.
teamPerformanceRouter.get("/plans/:id/dashboard", async (req, res) => {
  if (!seesAllPerformance(req.user.role)) return res.status(403).json({ error: "Not allowed" });

  const detail = await loadPlanDetail(req.params.id);
  if (!detail) return res.status(404).json({ error: "Plan not found" });

  const monthStr = detail.month.toISOString().slice(0, 10);
  const monthDate = new Date(`${monthStr}T00:00:00Z`);
  const wd = await workingDaysForMonth(monthDate);

  let rows;
  let stopped = null;
  if (detail.status === "closed") {
    // A closed month reads from its frozen snapshot, never from live
    // actuals -- see migration 040. This is what makes "closed" mean
    // something: the numbers on this screen can't drift after the fact.
    const { rows: snapshot } = await pool.query(
      "SELECT * FROM perf_plan_closed_snapshot WHERE plan_id = $1 ORDER BY channel_name",
      [detail.id]
    );
    rows = snapshot.map((s) => buildClosedChannelRow(s, wd));
  } else {
    stopped = await stoppedMonthActuals(monthStr);
    rows = await Promise.all(
      detail.targets.map(async (target) => {
        const actuals = await loadChannelActuals(target.channel_code, monthStr, stopped);
        return buildChannelDashboardRow(target, actuals, wd);
      })
    );
  }

  // Directions Excel has numbers for this month that are not a channel of this plan: they are in no card and so not in the total
  // (owner, 2026-12-05: "SM CAS" collected 70,000 and the total was 70,000 under Excel). The shared "Sales Director" block is a sum of
  // other directions, not a direction.
  // A stopped month (plan X5a): the same Map, its channels outside the plan (money with no channel shows as "—"). A closed month keeps
  // the basis of its own cards: closed from the app's numbers -> the rows frozen at its close (or the Map, closed before they were kept);
  // closed on the Excel's figures (before X5a: no Excel / app parts, nothing frozen) -> sales_performance, with no app label.
  let outsidePlan;
  const closed = detail.status === "closed";
  const closedBasis = closed ? await monthBasis(pool, monthStr) : null;
  const closedFromApp = closed && (detail.closed_outside_plan != null || rows.some((r) => r.sales.excel_part != null));
  const closedOnExcel = closed && !closedFromApp && !!closedBasis?.stopped;
  const planCodes = rows.map((r) => r.channel_code);
  if (closed && detail.closed_outside_plan) {
    outsidePlan = detail.closed_outside_plan;
  } else if (stopped || (closedFromApp && closedBasis?.stopped)) {
    outsidePlan = outsidePlanRows(stopped?.map ?? (await monthActuals(pool, monthStr)), planCodes, [SALES_DIRECTOR_REP_NAME]);
  } else {
    ({ rows: outsidePlan } = await pool.query(
      `SELECT rep_name, sales_amd::float8 AS sales_amd, collected_amd::float8 AS collected_amd
         FROM sales_performance
        WHERE month = $1 AND rep_name <> ALL($2::text[]) AND rep_name <> $3 AND (sales_amd <> 0 OR collected_amd <> 0)
        ORDER BY rep_name`,
      [monthStr, planCodes, SALES_DIRECTOR_REP_NAME]
    ));
  }

  // the label of a month counted from the app (plan X5a); absent in live mode, for months before the stop and for a month closed on the Excel
  const basis = basisOf(stopped?.basis ?? (closedFromApp ? closedBasis : null));
  res.json({
    ...(basis ? { basis } : {}),
    ...(closedOnExcel ? { closed_on_excel: true } : {}),
    plan_id: detail.id,
    month: detail.month,
    status: detail.status,
    working_days: wd,
    channels: rows,
    outside_plan: outsidePlan,
    needs_attention: buildNeedsAttention(rows),
  });
});

// Drill-down behind the two KPIs Field Visits actually has transaction-
// level data for. Sales Amount and confirmed Collections come only from
// the Excel-authoritative sales_performance aggregate -- there is no
// per-transaction record of those in this database to drill into (Excel is
// the system of record; see the erpSync business rule this module is built
// against). Pending (not-yet-confirmed) collections is the one thing Field
// Visits itself tracks transaction-by-transaction, so that's the only real
// drill-down left.
teamPerformanceRouter.get("/plans/:id/channels/:channelId/drilldown", async (req, res) => {
  if (!seesAllPerformance(req.user.role) && req.user.role !== "sales_manager") {
    return res.status(403).json({ error: "Not allowed" });
  }
  const { kpi } = req.query;
  if (kpi !== "collections_pending" && kpi !== "sales_pending") {
    return res.status(400).json({ error: "kpi must be collections_pending or sales_pending" });
  }

  const { rows: planRows } = await pool.query("SELECT month FROM perf_plans WHERE id = $1", [req.params.id]);
  if (!planRows[0]) return res.status(404).json({ error: "Plan not found" });
  const monthStr = planRows[0].month.toISOString().slice(0, 10);

  const { rows: channelRows } = await pool.query("SELECT code FROM sales_channels WHERE id = $1", [req.params.channelId]);
  const channel = channelRows[0];
  if (!channel) return res.status(404).json({ error: "Channel not found" });

  // a manager opens the lists of every direction of his My performance (the same rule, review of X5a: a second direction was refused)
  if (req.user.role === "sales_manager" && !(await channelCodesForUser(req.user)).some((c) => c.toLowerCase() === channel.code.toLowerCase())) {
    return res.status(403).json({ error: "Not allowed to view another channel's data" });
  }

  // plan X5a: a stopped month lists the rep payments waiting for approval, or the delivered orders not recorded yet, of the channel
  // (the customer's channel on the day) -- the same rows as the dashboard's pending figures (reports/teamActuals.js)
  const basis = await monthBasis(pool, monthStr);
  if (basis.stopped) {
    return res.json(await pendingRows(pool, kpi, monthStr, channel.code));
  }
  if (kpi === "sales_pending") return res.json([]);

  const { rows: perfRows } = await pool.query("SELECT synced_at FROM sales_performance WHERE rep_name = $1 AND month = $2", [
    channel.code,
    monthStr,
  ]);
  const sinceTimestamp = perfRows[0]?.synced_at ?? `${monthStr}T00:00:00Z`;
  const { rows } = await pool.query(
    `SELECT c.id AS checkin_id, c.timestamp, c.amount_collected_amd, cu.name AS customer_name, u.name AS logged_by
     FROM checkins c
     JOIN users u ON u.id = c.user_id
     LEFT JOIN customers cu ON cu.id = c.customer_id
     WHERE u.position = $1
       AND c.timestamp >= date_trunc('month', $2::date)
       AND c.timestamp < (date_trunc('month', $2::date) + interval '1 month')
       AND c.timestamp > $3
       AND c.amount_collected_amd IS NOT NULL
     ORDER BY c.timestamp DESC`,
    [channel.code, monthStr, sinceTimestamp]
  );
  res.json(rows);
});

// The single "live" plan for a month -- draft/pending/approved/rejected,
// never a superseded or closed one (see the partial unique index in
// migration 038: at most one row can hold that state per month at a time).
// The plan routes below (the plan, its versions, its audit trail, comments) are the management screen's: the same people as the full
// dashboard (seesAllPerformance). A sales manager reads his own channels through /my-performance only (improvement plan 0.10).
teamPerformanceRouter.get("/plans", async (req, res) => {
  if (!seesAllPerformance(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { month } = req.query;
  if (!isValidMonth(month)) return res.status(400).json({ error: "month must be YYYY-MM-01" });

  const { rows } = await pool.query(
    `SELECT id FROM perf_plans WHERE month = $1 AND status IN ('draft', 'pending_approval', 'approved', 'rejected')`,
    [month]
  );
  if (!rows.length) return res.json(null);
  res.json(await loadPlanDetail(rows[0].id));
});

teamPerformanceRouter.get("/plans/:id", async (req, res) => {
  if (!seesAllPerformance(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const detail = await loadPlanDetail(req.params.id);
  if (!detail) return res.status(404).json({ error: "Plan not found" });
  res.json(detail);
});

// Every approved revision's full lineage, oldest first -- what the
// Approval Review / History screens diff against.
teamPerformanceRouter.get("/plans/:id/history", async (req, res) => {
  if (!seesAllPerformance(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `WITH RECURSIVE chain AS (
       SELECT * FROM perf_plans WHERE id = $1
       UNION ALL
       SELECT p.* FROM perf_plans p JOIN chain ON p.id = chain.supersedes_plan_id
     )
     SELECT id, month, version, status, created_at, approved_at, revision_reason FROM chain ORDER BY version`,
    [req.params.id]
  );
  res.json(rows);
});

teamPerformanceRouter.get("/plans/:id/audit", async (req, res) => {
  if (!seesAllPerformance(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `SELECT a.*, u.name AS actor_name
     FROM perf_plan_audit a JOIN users u ON u.id = a.actor_id
     WHERE a.plan_id = $1 ORDER BY a.created_at`,
    [req.params.id]
  );
  res.json(rows);
});

// Creates a fresh DRAFT for a month. Optionally seeded from another
// month's targets ("copy previous month" / "same month last year" /
// "use previous actual" -- source_month picks the plan to copy targets
// from; the caller decides which month that is). Never auto-submits.
teamPerformanceRouter.post("/plans", async (req, res) => {
  const { month, source_month } = req.body ?? {};
  if (!isValidMonth(month)) return res.status(400).json({ error: "month must be YYYY-MM-01" });
  if (!isPerfCeo(req.user.role) && req.user.role !== "sales_director" && req.user.role !== "accountant") {
    return res.status(403).json({ error: "Not allowed to create a plan" });
  }

  const { rows: existing } = await pool.query(
    `SELECT id FROM perf_plans WHERE month = $1 AND status IN ('draft', 'pending_approval', 'approved', 'rejected')`,
    [month]
  );
  if (existing.length) return res.status(409).json({ error: "A plan already exists for this month" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: created } = await client.query(
      `INSERT INTO perf_plans (month, version, status, created_by) VALUES ($1, 1, 'draft', $2) RETURNING *`,
      [month, req.user.id]
    );
    const plan = created[0];

    if (isValidMonth(source_month)) {
      const { rows: sourcePlan } = await client.query(
        `SELECT id FROM perf_plans WHERE month = $1 AND status IN ('approved', 'closed') ORDER BY version DESC LIMIT 1`,
        [source_month]
      );
      if (sourcePlan.length) {
        await client.query(
          `INSERT INTO perf_plan_targets (plan_id, channel_id, sales_target_amd, collection_target_amd, new_customers_target)
           SELECT $1, channel_id, sales_target_amd, collection_target_amd, new_customers_target
           FROM perf_plan_targets WHERE plan_id = $2`,
          [plan.id, sourcePlan[0].id]
        );
        await client.query(
          `INSERT INTO perf_plan_brand_targets (plan_id, channel_id, brand, target_liters)
           SELECT $1, channel_id, brand, target_liters
           FROM perf_plan_brand_targets WHERE plan_id = $2`,
          [plan.id, sourcePlan[0].id]
        );
      }
    }

    await writeAudit(client, plan.id, req.user.id, "create", null, { month, source_month: source_month ?? null });
    await client.query("COMMIT");
    res.status(201).json(await loadPlanDetail(plan.id));
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// Upserts one channel's targets on a draft. One channel at a time (not a
// whole-plan bulk save) so the planning grid can autosave per cell/row
// without a lost-update risk on unrelated channels; lock_version still
// guards concurrent edits to the *same* channel row.
teamPerformanceRouter.put("/plans/:id/targets/:channelId", async (req, res) => {
  const { rows: planRows } = await pool.query("SELECT * FROM perf_plans WHERE id = $1", [req.params.id]);
  const plan = planRows[0];
  if (!plan) return res.status(404).json({ error: "Plan not found" });
  // A rejected plan is editable exactly like a draft -- being sent back for
  // revision is the whole point of "rejected"; without this it was a dead
  // end (not editable, and not resubmittable either -- see /submit below),
  // permanently stuck with no path back to draft and blocking a fresh plan
  // for that month too (the "one live plan per month" index treats
  // 'rejected' as still live).
  if (plan.status !== "draft" && plan.status !== "rejected") {
    return res.status(409).json({ error: "Only a draft or rejected plan can be edited" });
  }

  const { rows: channelRows } = await pool.query("SELECT * FROM sales_channels WHERE id = $1", [req.params.channelId]);
  const channel = channelRows[0];
  if (!channel) return res.status(404).json({ error: "Channel not found" });
  if (!canEditChannelPlan(req.user.role, channel.owner_role)) {
    return res.status(403).json({ error: "Not allowed to edit this channel's plan" });
  }

  const { sales_target_amd, collection_target_amd, new_customers_target, brand_targets, expected_lock_version } = req.body ?? {};
  if (![sales_target_amd, collection_target_amd].every((v) => v === undefined || (Number.isFinite(v) && v >= 0))) {
    return res.status(400).json({ error: "Targets must be non-negative numbers" });
  }
  if (new_customers_target !== undefined && (!Number.isInteger(new_customers_target) || new_customers_target < 0)) {
    return res.status(400).json({ error: "new_customers_target must be a non-negative integer" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    if (expected_lock_version !== undefined) {
      const { rows: lockCheck } = await client.query(
        "SELECT lock_version FROM perf_plans WHERE id = $1 FOR UPDATE",
        [plan.id]
      );
      if (lockCheck[0].lock_version !== expected_lock_version) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "This plan was modified by another user. Reload and try again." });
      }
    }

    const { rows: beforeRows } = await client.query(
      "SELECT * FROM perf_plan_targets WHERE plan_id = $1 AND channel_id = $2",
      [plan.id, channel.id]
    );

    const { rows: afterRows } = await client.query(
      `INSERT INTO perf_plan_targets (plan_id, channel_id, sales_target_amd, collection_target_amd, new_customers_target)
       VALUES ($1, $2, COALESCE($3, 0), COALESCE($4, 0), COALESCE($5, 0))
       ON CONFLICT (plan_id, channel_id) DO UPDATE SET
         sales_target_amd = COALESCE($3, perf_plan_targets.sales_target_amd),
         collection_target_amd = COALESCE($4, perf_plan_targets.collection_target_amd),
         new_customers_target = COALESCE($5, perf_plan_targets.new_customers_target)
       RETURNING *`,
      [plan.id, channel.id, sales_target_amd, collection_target_amd, new_customers_target]
    );

    if (Array.isArray(brand_targets)) {
      for (const bt of brand_targets) {
        if (!bt?.brand || !Number.isFinite(bt.target_liters) || bt.target_liters < 0) continue;
        await client.query(
          `INSERT INTO perf_plan_brand_targets (plan_id, channel_id, brand, target_liters)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (plan_id, channel_id, brand) DO UPDATE SET target_liters = $4`,
          [plan.id, channel.id, String(bt.brand), bt.target_liters]
        );
      }
    }

    await client.query("UPDATE perf_plans SET lock_version = lock_version + 1, updated_at = now() WHERE id = $1", [plan.id]);
    await writeAudit(client, plan.id, req.user.id, "edit_target", beforeRows[0] ?? null, afterRows[0]);

    await client.query("COMMIT");
    res.json(await loadPlanDetail(plan.id));
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

teamPerformanceRouter.post("/plans/:id/comments", async (req, res) => {
  if (!seesAllPerformance(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { body, channel_id } = req.body ?? {};
  if (!body || typeof body !== "string" || !body.trim()) {
    return res.status(400).json({ error: "body is required" });
  }
  const { rows } = await pool.query(
    `INSERT INTO perf_plan_comments (plan_id, channel_id, author_id, body) VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [req.params.id, channel_id ?? null, req.user.id, body.trim()]
  );
  res.status(201).json(rows[0]);
});

teamPerformanceRouter.post("/plans/:id/submit", async (req, res) => {
  const { rows: planRows } = await pool.query("SELECT * FROM perf_plans WHERE id = $1", [req.params.id]);
  const plan = planRows[0];
  if (!plan) return res.status(404).json({ error: "Plan not found" });
  // A rejected plan can be resubmitted after fixing it up -- same status set
  // as the edit endpoint above accepts (see its comment for why 'rejected'
  // needs to behave like 'draft' here).
  if (plan.status !== "draft" && plan.status !== "rejected") {
    return res.status(409).json({ error: "Only a draft or rejected plan can be submitted" });
  }
  if (!isPerfCeo(req.user.role) && req.user.role !== "sales_director" && req.user.role !== "accountant") {
    return res.status(403).json({ error: "Not allowed to submit this plan" });
  }

  const { rows: targetCount } = await pool.query("SELECT count(*)::int AS n FROM perf_plan_targets WHERE plan_id = $1", [plan.id]);
  if (!targetCount[0].n) {
    return res.status(400).json({ error: "Add at least one channel's targets before submitting" });
  }

  // a plan its own submitter may review (the CEO, the operations director, the admin) is approved at once, in their name
  // (owner, 2026-11-19); the sales director's plan still goes to the CEO / accountant
  if (canReviewPlan(req.user.role, req.user.role)) {
    const { rows: approved } = await pool.query(
      `UPDATE perf_plans SET status = 'approved', submitted_by = $1, submitted_at = now(), approved_by = $1, approved_at = now(),
         rejected_reason = NULL, lock_version = lock_version + 1, updated_at = now()
       WHERE id = $2 AND status IN ('draft', 'rejected') RETURNING *`,
      [req.user.id, plan.id]
    );
    if (!approved[0]) return res.status(409).json({ error: "Only a draft or rejected plan can be submitted" });
    await writeAudit(pool, plan.id, req.user.id, "submit", { status: plan.status }, { status: "pending_approval" });
    await writeAudit(pool, plan.id, req.user.id, "approved", { status: "pending_approval" }, { status: "approved" });
    return res.json({ ...approved[0], self_approved: true });
  }

  const { rows: updated } = await pool.query(
    `UPDATE perf_plans SET status = 'pending_approval', submitted_by = $1, submitted_at = now(),
       rejected_reason = NULL, lock_version = lock_version + 1, updated_at = now()
     WHERE id = $2 RETURNING *`,
    [req.user.id, plan.id]
  );
  await writeAudit(pool, plan.id, req.user.id, "submit", { status: plan.status }, { status: "pending_approval" });
  res.json(updated[0]);

  // every person who may review it (canReviewPlan) gets a push that opens the request card (owner, 2026-11-08)
  notifyApproversOf("perf_plan", plan.id, { type: "perf_plan_submitted" });
});

teamPerformanceRouter.post("/plans/:id/approve", async (req, res) => {
  await reviewPlan(req, res, "approved");
});

teamPerformanceRouter.post("/plans/:id/reject", async (req, res) => {
  const { reason } = req.body ?? {};
  if (!reason || typeof reason !== "string" || !reason.trim()) {
    return res.status(400).json({ error: "A rejection reason is required" });
  }
  await reviewPlan(req, res, "rejected", reason.trim());
});

async function reviewPlan(req, res, nextStatus, reason) {
  const { rows: planRows } = await pool.query(
    "SELECT p.*, u.role AS submitted_by_role FROM perf_plans p LEFT JOIN users u ON u.id = p.submitted_by WHERE p.id = $1",
    [req.params.id]
  );
  const plan = planRows[0];
  if (!plan) return res.status(404).json({ error: "Plan not found" });
  if (plan.status !== "pending_approval") return res.status(409).json({ error: "Only a plan pending approval can be reviewed" });
  if (!canReviewPlan(req.user.role, plan.submitted_by_role)) {
    return res.status(403).json({ error: "Not allowed to review this plan" });
  }

  // status guard: two reviewers deciding at the same moment -- the second one gets 409, not a second decision
  const { rows: updated } = await pool.query(
    `UPDATE perf_plans SET status = $1, approved_by = $2, approved_at = now(),
       rejected_reason = $3, lock_version = lock_version + 1, updated_at = now()
     WHERE id = $4 AND status = 'pending_approval' RETURNING *`,
    [nextStatus, req.user.id, nextStatus === "rejected" ? reason : null, plan.id]
  );
  if (!updated[0]) return res.status(409).json({ error: "Only a plan pending approval can be reviewed" });
  await writeAudit(pool, plan.id, req.user.id, nextStatus, { status: "pending_approval" }, { status: nextStatus }, reason);
  res.json(updated[0]);

  notifyDecisionOf("perf_plan", plan.id, { deciderId: req.user.id, approved: nextStatus === "approved", reason, type: "perf_plan_reviewed" });
}

// CEO-only: revises an already-approved plan. Never edits the approved row
// -- inserts version+1 as the new approved plan and marks the old one
// superseded, so every past version stays queryable forever (see
// perf_plans.supersedes_plan_id and GET /plans/:id/history above).
teamPerformanceRouter.post("/plans/:id/revise", async (req, res) => {
  if (!canReviseApprovedPlan(req.user.role)) {
    return res.status(403).json({ error: "Only the CEO can revise an approved plan" });
  }
  const { reason, targets } = req.body ?? {};
  if (!reason || typeof reason !== "string" || !reason.trim()) {
    return res.status(400).json({ error: "A reason is required to revise an approved plan" });
  }
  if (!Array.isArray(targets) || !targets.length) {
    return res.status(400).json({ error: "targets must be a non-empty array of { channel_id, ...fields to change }" });
  }

  const { rows: planRows } = await pool.query("SELECT * FROM perf_plans WHERE id = $1", [req.params.id]);
  const plan = planRows[0];
  if (!plan) return res.status(404).json({ error: "Plan not found" });
  if (plan.status !== "approved") return res.status(409).json({ error: "Only an approved plan can be revised" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Demote the old row first: the partial unique index only allows one
    // 'approved' plan per month, and it's not deferrable, so inserting the
    // new revision before this would collide with the row it's replacing.
    await client.query("UPDATE perf_plans SET status = 'superseded', updated_at = now() WHERE id = $1", [plan.id]);

    const { rows: created } = await client.query(
      `INSERT INTO perf_plans (month, version, status, supersedes_plan_id, created_by, submitted_by, submitted_at, approved_by, approved_at, revision_reason)
       VALUES ($1, $2, 'approved', $3, $4, $4, now(), $4, now(), $5)
       RETURNING *`,
      [plan.month, plan.version + 1, plan.id, req.user.id, reason.trim()]
    );
    const revision = created[0];

    await client.query(
      `INSERT INTO perf_plan_targets (plan_id, channel_id, sales_target_amd, collection_target_amd, new_customers_target)
       SELECT $1, channel_id, sales_target_amd, collection_target_amd, new_customers_target FROM perf_plan_targets WHERE plan_id = $2`,
      [revision.id, plan.id]
    );
    await client.query(
      `INSERT INTO perf_plan_brand_targets (plan_id, channel_id, brand, target_liters)
       SELECT $1, channel_id, brand, target_liters FROM perf_plan_brand_targets WHERE plan_id = $2`,
      [revision.id, plan.id]
    );

    const changedChannels = [];
    for (const t of targets) {
      if (!Number.isInteger(t?.channel_id)) continue;
      const { rows: beforeRows } = await client.query(
        "SELECT * FROM perf_plan_targets WHERE plan_id = $1 AND channel_id = $2",
        [revision.id, t.channel_id]
      );
      const before = beforeRows[0] ?? null;
      const { rows: afterRows } = await client.query(
        `UPDATE perf_plan_targets SET
           sales_target_amd = COALESCE($3, sales_target_amd),
           collection_target_amd = COALESCE($4, collection_target_amd),
           new_customers_target = COALESCE($5, new_customers_target)
         WHERE plan_id = $1 AND channel_id = $2 RETURNING *`,
        [revision.id, t.channel_id, t.sales_target_amd, t.collection_target_amd, t.new_customers_target]
      );
      if (afterRows[0]) {
        changedChannels.push(t.channel_id);
        await writeAudit(client, revision.id, req.user.id, "revise_target", before, afterRows[0], reason.trim());
      }
    }

    await writeAudit(client, plan.id, req.user.id, "superseded", { status: "approved" }, { status: "superseded" }, reason.trim());

    await client.query("COMMIT");
    res.status(201).json(await loadPlanDetail(revision.id));

    (async () => {
      try {
        const notifyRoles = ["admin", "ceo", "operations_director", "sales_director", "accountant"];
        const { rows: notifyRecipients } = await pool.query("SELECT id FROM users WHERE role = ANY($1)", [notifyRoles]);
        for (const recipient of notifyRecipients) {
          if (recipient.id === req.user.id) continue;
          notifyUser(recipient.id, "perf_plan_reviewed", {
            title: "Աշխատանքային պլանը վերանայվեց ԳՏ-ի կողմից",
            body: `${plan.month.toISOString?.() ?? plan.month}-ի պլանը վերանայվել է՝ ${reason.trim()}`,
            url: "/#/team-performance?tab=planning",
          });
        }
      } catch (err) {
        console.error("Post-perf-plan-revision notification failed:", err);
      }
    })();
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// Manual unblock: pulls a pending_approval or approved plan straight back
// to draft, in place (same row/version -- unlike /revise above, this does
// NOT create a new version, since the point here is exactly to let someone
// freely re-edit and resubmit without waiting on a reviewer or being
// limited to the CEO-only Revise flow). Clears the submit/approval/
// rejection bookkeeping since none of it describes this plan's state once
// it's a draft again; the transition itself stays visible in
// perf_plan_audit either way. See canReopenPlanAsDraft in roles.js for who
// -- the same role set that can submit a plan in the first place.
teamPerformanceRouter.post("/plans/:id/reopen-as-draft", async (req, res) => {
  if (!canReopenPlanAsDraft(req.user.role)) {
    return res.status(403).json({ error: "Not allowed to reopen this plan as a draft" });
  }
  const { rows: planRows } = await pool.query("SELECT * FROM perf_plans WHERE id = $1", [req.params.id]);
  const plan = planRows[0];
  if (!plan) return res.status(404).json({ error: "Plan not found" });
  if (plan.status !== "pending_approval" && plan.status !== "approved") {
    return res.status(409).json({ error: "Only a plan pending approval or approved can be reopened as a draft" });
  }

  const { rows: updated } = await pool.query(
    `UPDATE perf_plans SET status = 'draft', submitted_by = NULL, submitted_at = NULL,
       approved_by = NULL, approved_at = NULL, rejected_reason = NULL,
       lock_version = lock_version + 1, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [plan.id]
  );
  await writeAudit(pool, plan.id, req.user.id, "reopen_as_draft", { status: plan.status }, { status: "draft" });
  res.json(updated[0]);

  (async () => {
    try {
      const notifyRoles = PERF_APPROVER_ROLES.includes(req.user.role)
        ? ["admin", "ceo", "operations_director", "sales_director"]
        : ["admin", "ceo", "operations_director", "accountant"];
      const { rows: recipients } = await pool.query("SELECT id FROM users WHERE role = ANY($1)", [notifyRoles]);
      for (const recipient of recipients) {
        if (recipient.id === req.user.id) continue;
        notifyUser(recipient.id, "perf_plan_reviewed", {
          title: "Աշխատանքային պլանը վերաբացվեց որպես սևագիր",
          body: `${plan.month.toISOString?.() ?? plan.month}-ի պլանը (եղել է՝ ${plan.status}) վերաբացվել է խմբագրման համար։`,
          url: "/#/team-performance?tab=planning",
        });
      }
    } catch (err) {
      console.error("Post-perf-plan-reopen notification failed:", err);
    }
  })();
});

// All plans currently awaiting this reviewer's decision -- the Approval
// Center list.
teamPerformanceRouter.get("/approvals", async (req, res) => {
  if (!PERF_APPROVER_ROLES.includes(req.user.role)) return res.json([]);

  const { rows } = await pool.query(
    `SELECT p.id, p.month, p.version, p.submitted_at, u.name AS submitted_by_name, u.role AS submitted_by_role,
       (SELECT count(*)::int FROM perf_plan_targets t WHERE t.plan_id = p.id) AS channel_count
     FROM perf_plans p LEFT JOIN users u ON u.id = p.submitted_by
     WHERE p.status = 'pending_approval'
     ORDER BY p.submitted_at`
  );
  // Accountant only reviews Sales Director submissions -- filter here since
  // that's a single small list, not worth pushing into the SQL above.
  const visible = req.user.role === "accountant" ? rows.filter((r) => r.submitted_by_role === "sales_director") : rows;
  res.json(visible);
});

// One row per month with any plan history -- superseded rows are excluded
// so this always shows each month's current/latest state (draft, pending,
// approved, rejected, or closed). The History screen's month list.
teamPerformanceRouter.get("/history", async (req, res) => {
  if (!seesAllPerformance(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `SELECT p.id, p.month, p.version, p.status, p.closed_at,
       (SELECT count(*)::int FROM perf_plan_targets t WHERE t.plan_id = p.id) AS channel_count
     FROM perf_plans p
     WHERE p.status != 'superseded'
     ORDER BY p.month DESC`
  );
  res.json(rows);
});

// Freezes an approved plan's final numbers into perf_plan_closed_snapshot
// and marks it closed. Irreversible by design -- a closed month is the
// permanent historical record; if a real correction is needed later it
// happens in Excel and gets flagged there, per the no-duplicate-source-of-
// truth business rule this whole module is built against, not by reopening
// a closed month here.
teamPerformanceRouter.post("/plans/:id/close", async (req, res) => {
  if (!canCloseMonth(req.user.role)) {
    return res.status(403).json({ error: "Only the CEO or Accountant can close a month" });
  }

  const detail = await loadPlanDetail(req.params.id);
  if (!detail) return res.status(404).json({ error: "Plan not found" });
  if (detail.status !== "approved") return res.status(409).json({ error: "Only an approved plan can be closed" });

  const monthStr = detail.month.toISOString().slice(0, 10);
  const stopped = await stoppedMonthActuals(monthStr); // plan X5a: the month's Map once, not a query per channel

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    for (const target of detail.targets) {
      const actuals = await loadChannelActuals(target.channel_code, monthStr, stopped);

      // new_customers_target/actual and brand_actuals are vestigial NOT
      // NULL columns from when Team Performance also planned/tracked those
      // -- always 0/[] now since only Sales is planned and only
      // Sales+Collections are shown anywhere this snapshot is read.
      await client.query(
        `INSERT INTO perf_plan_closed_snapshot
           (plan_id, channel_id, channel_code, channel_name, sales_target_amd, sales_actual_amd,
            collection_target_amd, collection_actual_amd, new_customers_target, new_customers_actual, brand_actuals, excel_part_amd, app_part_amd)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, '[]', $9, $10)
         ON CONFLICT (plan_id, channel_id) DO NOTHING`,
        [
          detail.id,
          target.channel_id,
          target.channel_code,
          target.channel_name,
          target.sales_target_amd,
          actuals.sales_actual,
          target.collection_target_amd,
          actuals.collected_confirmed,
          actuals.excel_part ?? null,
          actuals.app_part ?? null,
        ]
      );
    }

    // plan X5a: a month counted from the app freezes its "Not in this total" directions with it
    const outside = stopped ? outsidePlanRows(stopped.map, detail.targets.map((t) => t.channel_code), [SALES_DIRECTOR_REP_NAME]) : null;
    const { rows: updated } = await client.query(
      `UPDATE perf_plans SET status = 'closed', closed_by = $1, closed_at = now(), lock_version = lock_version + 1, updated_at = now(),
              closed_outside_plan = $3
       WHERE id = $2 AND status = 'approved' RETURNING *`,
      [req.user.id, detail.id, outside ? JSON.stringify(outside) : null]
    );
    // closed (or changed) by someone else since it was read: nothing of this close stays (second review of X5a)
    if (!updated[0]) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Only an approved plan can be closed" });
    }
    await writeAudit(client, detail.id, req.user.id, "close", { status: "approved" }, { status: "closed" });

    await client.query("COMMIT");
    res.json(updated[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// Data Quality: surfaces the configuration gaps that make a channel's
// numbers wrong or invisible on this module's dashboards -- not a general
// data-integrity audit of the whole app, just the handful of things that
// break Team Performance specifically. Every check here is a cheap,
// read-only query against small tables; nothing here recomputes actuals.
teamPerformanceRouter.get("/data-quality", async (req, res) => {
  if (!seesAllPerformance(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  // plan X5a: while the Excel is stopped no channel gets a sales_performance sync again; the numbers come from the app, so "stale" is not a gap
  const stopped = !!(await excelStopped(pool));

  const [
    { rows: unmappedSalesReps },
    { rows: unmappedErpReps },
    { rows: staleChannels },
    { rows: unassignedChannels },
  ] = await Promise.all([
    // A rep_name in the Excel-sourced sales_performance table that doesn't
    // match any configured sales_channels.code -- that channel's Sales/
    // Collections numbers are being synced but have nowhere to land, so
    // they're silently absent from every Team Performance dashboard.
    pool.query(
      `SELECT DISTINCT sp.rep_name, max(sp.month) AS latest_month, max(sp.synced_at) AS latest_sync
       FROM sales_performance sp
       WHERE NOT EXISTS (SELECT 1 FROM sales_channels c WHERE c.code = sp.rep_name)
       GROUP BY sp.rep_name ORDER BY sp.rep_name`
    ),
    // Same idea for the customer/debt feed -- an assigned_sales_rep with no
    // matching channel means that rep's customers can never be counted as
    // "new customers" for any channel.
    pool.query(
      `SELECT DISTINCT assigned_sales_rep, count(*)::int AS customer_count
       FROM erp_customer_data
       WHERE assigned_sales_rep IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM sales_channels c WHERE c.code = erp_customer_data.assigned_sales_rep)
       GROUP BY assigned_sales_rep ORDER BY assigned_sales_rep`
    ),
    // An active channel with no sales_performance sync at all in the last
    // 45 days -- the Excel pipeline may have stopped sending this channel's
    // numbers, which would otherwise look identical to "genuinely zero"
    // sales on the dashboard.
    stopped ? { rows: [] } : pool.query(
      `SELECT c.id, c.code, c.name, max(sp.synced_at) AS latest_sync
       FROM sales_channels c
       LEFT JOIN sales_performance sp ON sp.rep_name = c.code
       WHERE c.active
       GROUP BY c.id, c.code, c.name
       HAVING max(sp.synced_at) IS NULL OR max(sp.synced_at) < now() - interval '45 days'
       ORDER BY c.display_order`
    ),
    // A sales_director-owned channel with no manager_user_id -- plannable
    // and approvable, but nobody in the app is actually accountable for it.
    pool.query(
      `SELECT id, code, name FROM sales_channels
       WHERE active AND owner_role = 'sales_director' AND manager_user_id IS NULL
       ORDER BY display_order`
    ),
  ]);

  res.json({ unmappedSalesReps, unmappedErpReps, staleChannels, unassignedChannels });
});

// Company-wide brand-volume actuals (liters), aggregated across every
// channel and grouped by month/brand -- there's no existing endpoint that
// rolls perf_actuals_brand_monthly up past a single channel (loadChannelActuals
// above is always scoped to one channel_code), so this is a small, purpose-
// built read for the Company Dashboard's brand-volume section.
teamPerformanceRouter.get("/brand-actuals-summary", async (req, res) => {
  if (!seesAllPerformance(req.user.role)) return res.status(403).json({ error: "Not allowed" });

  // "Castrol" and "CASTROL" are one brand (owner, 2026-12-11): one spelling for the whole year, the one most rows use
  const { rows } = await pool.query(
    `WITH f AS (SELECT * FROM perf_actuals_brand_monthly WHERE month >= date_trunc('year', now())),
          bc AS (SELECT ${NAME_KEY_SQL("brand")} AS k, ${NAME_DISPLAY_SQL("brand")} AS shown FROM f GROUP BY 1)
     SELECT f.month, bc.shown AS brand, sum(f.liters)::numeric AS liters
     FROM f JOIN bc ON bc.k = ${NAME_KEY_SQL("f.brand")}
     GROUP BY f.month, bc.shown
     ORDER BY f.month, bc.shown`
  );
  res.json(await withAppBrandSummary(rows)); // Excel stopped (plan X5b): + the app's delivered litres of the months from the stop on
});
