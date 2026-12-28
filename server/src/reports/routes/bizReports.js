// Two management reports: the weekly scorecard per rep (scorecard.js) and the new-customer
// pipeline (customers waiting for an Excel/ERP ID and how new customers convert).
import { searchMatches } from "../../shared/searchQuery.js";
import { Router } from "express";
import { pool } from "../../db/pool.js";
import { ownCustomersSql } from "../../customers/customerAccess.js";
import { repJoinSql } from "../../customers/owner.js";
import { requireAuth } from "../../middleware/auth.js";
import { canAccessReport } from "../reports.js";
import { buildScorecard } from "../scorecard.js";
import { yerevanToday } from "../../utils/yerevanDate.js";
import { AGING_BUCKETS } from "../../money/debtAging.js";
import { liveDebtors } from "../../money/liveDebt.js";
import { ERP_OPENING_DATE } from "../../money/debtAge.js";

export const bizReportsRouter = Router();
bizReportsRouter.use(requireAuth);

const isDate = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

bizReportsRouter.get("/scorecard", async (req, res) => {
  if (!(await canAccessReport(req.user.role, "weekly_scorecard"))) return res.status(403).json({ error: "Not allowed" });
  const week = isDate(req.query.week) ? req.query.week : yerevanToday();
  // A sales manager only ever sees their own row.
  const card = await buildScorecard(week, { userId: req.user.role === "sales_manager" ? req.user.id : null });
  res.json(card);
});

bizReportsRouter.get("/pipeline", async (req, res) => {
  if (!(await canAccessReport(req.user.role, "customer_pipeline"))) return res.status(403).json({ error: "Not allowed" });
  const repParams = [];
  const rep = await repJoinSql("c", repParams); // the rep shown: assigned rep, or the rep by channel once on (customers/owner.js)
  const { rows: waiting } = await pool.query(
    `SELECT c.id, c.name, c.region, c.created_at, ((now() AT TIME ZONE 'Asia/Yerevan')::date - (c.created_at AT TIME ZONE 'Asia/Yerevan')::date)::int AS age_days,
            cu.name AS created_by_name, am.name AS manager_name,
            (SELECT count(*)::int FROM orders o WHERE o.customer_id = c.id AND o.status = 'draft' AND o.cancelled_at IS NULL) AS draft_orders,
            COALESCE((SELECT SUM(o.total_amd) FROM orders o WHERE o.customer_id = c.id AND o.status = 'draft' AND o.cancelled_at IS NULL), 0)::float8 AS draft_amd
     FROM customers c
     LEFT JOIN users cu ON cu.id = c.created_by
     ${rep.join}
     WHERE c.erp_customer_id IS NULL AND c.customer_tier <> 'competitor'
     ORDER BY c.created_at ASC LIMIT 300`,
    repParams
  );
  const { rows: funnel } = await pool.query(
    `SELECT count(*)::int AS created,
            count(*) FILTER (WHERE c.erp_customer_id IS NOT NULL)::int AS with_erp_id,
            count(*) FILTER (WHERE c.erp_customer_id IS NOT NULL AND (
              EXISTS (SELECT 1 FROM erp_order_lines l WHERE l.erp_customer_id = c.erp_customer_id)
              OR EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id AND o.status <> 'draft')))::int AS ordered
     FROM customers c WHERE c.created_at >= now() - interval '90 days' AND c.customer_tier <> 'competitor'`
  );
  res.json({ waiting, funnel: funnel[0] });
});

// Delivery speed (item 12 of the process review): how long confirmed orders take to be packed and
// delivered. Drivers do not use the app, so "delivered" is either marked by hand or set when the Excel
// sync finds the order (delivered_from_erp) -- the report splits the two, because an Excel match carries
// the lag of the sync.
const HOURS = (a, b) => `EXTRACT(EPOCH FROM (${b} - ${a})) / 3600`;
bizReportsRouter.get("/delivery-speed", async (req, res) => {
  if (!(await canAccessReport(req.user.role, "delivery_speed"))) return res.status(403).json({ error: "Not allowed" });
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const base = `
    SELECT o.id, o.order_code, o.status, o.delivered_from_erp, c.name AS customer_name,
      (SELECT min(x.changed_at) FROM order_status_history x WHERE x.order_id = o.id AND x.new_status = 'confirmed') AS confirmed_at,
      (SELECT max(x.changed_at) FROM order_status_history x WHERE x.order_id = o.id AND x.old_status = 'confirmed' AND x.new_status = 'packed_stock_out') AS packed_at,
      (SELECT max(x.changed_at) FROM order_status_history x WHERE x.order_id = o.id AND x.new_status = 'delivered' AND x.old_status IS DISTINCT FROM 'recorded') AS delivered_at
    FROM orders o JOIN customers c ON c.id = o.customer_id`;
  const { rows: done } = await pool.query(
    `WITH b AS (${base})
     SELECT id, order_code, customer_name, delivered_from_erp, confirmed_at, packed_at, delivered_at,
            ${HOURS("confirmed_at", "packed_at")}::float8 AS pack_hours,
            ${HOURS("packed_at", "delivered_at")}::float8 AS deliver_hours,
            ${HOURS("confirmed_at", "delivered_at")}::float8 AS total_hours
     FROM b WHERE status IN ('delivered', 'recorded') AND confirmed_at IS NOT NULL AND delivered_at >= now() - ($1 || ' days')::interval
     ORDER BY delivered_at DESC LIMIT 2000`,
    [days]
  );
  const { rows: open } = await pool.query(
    `WITH b AS (${base})
     SELECT id, order_code, customer_name, status, confirmed_at, packed_at,
            ${HOURS("COALESCE(packed_at, confirmed_at)", "now()")}::float8 AS waiting_hours
     FROM b WHERE status IN ('confirmed', 'packed_stock_out') AND confirmed_at IS NOT NULL
     ORDER BY COALESCE(packed_at, confirmed_at) ASC LIMIT 15`
  );
  const nums = (key, only) => done.filter((r) => (only ? only(r) : true) && r[key] !== null && r[key] >= 0).map((r) => r[key]).sort((a, b) => a - b);
  const stat = (values) => ({
    n: values.length,
    avg: values.length ? Math.round((values.reduce((a, v) => a + v, 0) / values.length) * 10) / 10 : null,
    median: values.length ? Math.round(values[Math.floor(values.length / 2)] * 10) / 10 : null,
  });
  const totals = nums("total_hours");
  const within = (h) => (totals.length ? Math.round((totals.filter((v) => v <= h).length / totals.length) * 100) : null);
  res.json({
    days,
    delivered: done.length,
    pack: stat(nums("pack_hours")),
    deliver_by_hand: stat(nums("deliver_hours", (r) => !r.delivered_from_erp)),
    deliver_from_excel: stat(nums("deliver_hours", (r) => r.delivered_from_erp)),
    total: stat(totals),
    within_24h_pct: within(24),
    within_48h_pct: within(48),
    open,
    slowest: [...done].filter((r) => r.total_hours !== null).sort((a, b) => b.total_hours - a.total_hours).slice(0, 10).map((r) => ({ id: r.id, order_code: r.order_code, customer_name: r.customer_name, total_hours: Math.round(r.total_hours * 10) / 10, from_excel: r.delivered_from_erp })),
  });
});

// Unpaid invoices: every order that is still (partly) unpaid, company-wide (a sales manager sees
// their own customers), oldest first. Payments clear the oldest invoices first (FIFO), each piece
// ages from its own due date (order date + the customer's credit term) -- see debtAging.js.
bizReportsRouter.get("/unpaid-invoices", async (req, res) => {
  if (!(await canAccessReport(req.user.role, "unpaid_invoices"))) return res.status(403).json({ error: "Not allowed" });
  const params = [];
  // a sales manager: his own customers (customers/customerAccess.js: assigned rep, or the rep by channel once on)
  const scope = req.user.role === "sales_manager" ? await ownCustomersSql(req.user, "c", params) : "";
  // the rep shown: assigned rep, or the rep by channel once on (customers/owner.js)
  const rep = await repJoinSql("c", params);
  // on the LIVE debt (release 5): app orders the Excel does not have yet are unpaid invoices too, app payments it lacks have paid the oldest
  const today = yerevanToday();
  const customers = await liveDebtors(pool, {
    select: "c.name AS customer_name, am.name AS manager_name, COALESCE(erp.assigned_sales_rep, c.sales_channel) AS channel",
    join: rep.join,
    where: scope,
    params,
    today,
  });
  const appCodes = new Map();
  if (customers.length) {
    const { rows: codes } = await pool.query("SELECT id, order_code FROM orders WHERE customer_id = ANY($1) AND status IN ('delivered', 'recorded') AND erp_matched_order_id IS NULL", [customers.map((c) => c.id)]);
    for (const o of codes) appCodes.set(`app-${o.id}`, o.order_code);
  }
  const q = String(req.query.q ?? "").trim().toLowerCase();
  const bucketFilter = String(req.query.bucket ?? "").split(",").filter((b) => AGING_BUCKETS.includes(b));
  const all = [];
  for (const c of customers) {
    const a = c.live.aging;
    const base = { customer_id: c.id, customer_name: c.customer_name, erp_customer_id: c.erp_customer_id, manager_name: c.manager_name, channel: c.channel };
    for (const i of a.invoices) {
      const app = String(i.order_id).startsWith("app-");
      all.push({ ...base, order_id: app ? (appCodes.get(i.order_id) ?? i.order_id) : i.order_id, in_app: app || undefined, order_date: i.date, total_amd: Math.round(i.total), unpaid_amd: Math.round(i.unpaid), due_days: i.due_days, bucket: i.bucket });
    }
    if (a.opening) all.push({ ...base, order_id: null, order_date: ERP_OPENING_DATE, total_amd: Math.round(a.opening.unpaid), unpaid_amd: Math.round(a.opening.unpaid), due_days: a.opening.due_days, bucket: "opening" });
  }
  // the one search rule (shared/searchQuery.js): a 5-digit search is the customer's ERP ID, exactly; other text in both scripts
  const matching = q
    ? all.filter((r) => searchMatches(q, { erpId: r.erp_customer_id, text: [r.customer_name, r.erp_customer_id, r.order_id, r.manager_name].filter(Boolean).join(" ") }))
    : all;
  const summary = AGING_BUCKETS.map((bucket) => {
    const list = matching.filter((r) => r.bucket === bucket);
    return { bucket, amount_amd: list.reduce((s, r) => s + r.unpaid_amd, 0), invoices: list.length, customers: new Set(list.map((r) => r.customer_id)).size };
  }).filter((b) => b.invoices > 0);
  const shown = (bucketFilter.length ? matching.filter((r) => bucketFilter.includes(r.bucket)) : matching).sort(
    (a, b) => b.due_days - a.due_days || b.unpaid_amd - a.unpaid_amd
  );
  const LIMIT = 400;
  res.json({
    today,
    summary,
    total_unpaid_amd: shown.reduce((s, r) => s + r.unpaid_amd, 0),
    count: shown.length,
    truncated: shown.length > LIMIT,
    rows: shown.slice(0, LIMIT),
  });
});
