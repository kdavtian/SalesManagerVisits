import { Router } from "express";
import { pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { seesFinancialExports } from "../../shared/roles.js";
import { toCsv } from "../../utils/csv.js";
import { liveDebtors } from "../../money/liveDebt.js";
import { yerevanToday } from "../../utils/yerevanDate.js";

export const exportsRouter = Router();

exportsRouter.use(requireAuth);
exportsRouter.use((req, res, next) => {
  if (!seesFinancialExports(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  next();
});

function isValidDateString(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function sendCsv(res, filename, headers, rows, summaryRows) {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(toCsv(headers, rows, summaryRows));
}

// Every checkin where a rep recorded a collection -- the accountant's raw
// material for reconciling what's actually been paid in.
exportsRouter.get("/payments.csv", async (req, res) => {
  const { from, to } = req.query;
  const conditions = ["ch.amount_collected_amd IS NOT NULL"];
  const params = [];
  if (isValidDateString(from)) {
    params.push(from);
    conditions.push(`ch.timestamp >= $${params.length}::date`);
  }
  if (isValidDateString(to)) {
    params.push(to);
    conditions.push(`ch.timestamp < ($${params.length}::date + interval '1 day')`);
  }

  const { rows } = await pool.query(
    `SELECT ch.timestamp, u.name AS rep_name, c.name AS customer_name, ch.amount_collected_amd
     FROM checkins ch
     JOIN users u ON u.id = ch.user_id
     JOIN customers c ON c.id = ch.customer_id
     WHERE ${conditions.join(" AND ") || "TRUE"}
     ORDER BY ch.timestamp DESC`,
    params
  );

  const totalAmd = rows.reduce((sum, r) => sum + Number(r.amount_collected_amd || 0), 0);
  sendCsv(
    res,
    "payments.csv",
    ["date", "rep", "customer", "amount_amd"],
    rows.map((r) => ({
      date: new Date(r.timestamp).toISOString(),
      rep: r.rep_name,
      customer: r.customer_name,
      amount_amd: r.amount_collected_amd,
    })),
    [
      ["Rows", rows.length],
      ["Total amount_amd", totalAmd],
    ]
  );
});

// Current outstanding debt per ERP-linked customer -- the LIVE debt (release 5), the same figure each customer's card shows: the Excel
// debt + app orders it does not have yet - app payments it does not have yet; the Excel figure next to it.
exportsRouter.get("/debt.csv", async (req, res) => {
  const rows = await liveDebtors(pool, {
    select: "c.name AS customer_name, CASE WHEN erp.erp_customer_id IS NULL THEN c.sales_channel ELSE erp.assigned_sales_rep END AS assigned_sales_rep, erp.last_payment_date, erp.days_since_payment, erp.aging_bucket, erp.synced_at",
    today: yerevanToday(),
  });

  sendCsv(
    res,
    "debt.csv",
    ["customer", "erp_customer_id", "assigned_sales_rep", "debt_amd", "excel_debt_amd", "overdue_amd", "last_payment_date", "days_since_payment", "aging_bucket", "synced_at"],
    rows.map((r) => ({
      customer: r.customer_name,
      erp_customer_id: r.erp_customer_id,
      assigned_sales_rep: r.assigned_sales_rep,
      debt_amd: r.live.debt_amd,
      excel_debt_amd: r.live.excel_amd,
      overdue_amd: r.live.aging.overdue_amd,
      last_payment_date: r.last_payment_date ? new Date(r.last_payment_date).toISOString().slice(0, 10) : "",
      days_since_payment: r.days_since_payment,
      aging_bucket: r.aging_bucket,
      synced_at: r.synced_at ? new Date(r.synced_at).toISOString() : "",
    })),
    [
      ["Rows", rows.length],
      ["Total debt_amd", rows.reduce((sum, r) => sum + r.live.debt_amd, 0)],
      ["Total excel_debt_amd", rows.reduce((sum, r) => sum + r.live.excel_amd, 0)],
    ]
  );
});

// One row per order line -- flatter than the app's own order/item split,
// which is what a spreadsheet reconciliation actually wants.
exportsRouter.get("/orders.csv", async (req, res) => {
  const { from, to } = req.query;
  const conditions = [];
  const params = [];
  if (isValidDateString(from)) {
    params.push(from);
    conditions.push(`o.created_at >= $${params.length}::date`);
  }
  if (isValidDateString(to)) {
    params.push(to);
    conditions.push(`o.created_at < ($${params.length}::date + interval '1 day')`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ") || "TRUE"}` : "";

  const { rows } = await pool.query(
    `SELECT o.id AS order_id, o.created_at, o.status, u.name AS rep_name, c.name AS customer_name,
            oi.product_name, oi.product_id, oi.quantity, oi.unit_price_amd, oi.line_total_amd
     FROM orders o
     JOIN users u ON u.id = o.user_id
     JOIN customers c ON c.id = o.customer_id
     JOIN order_items oi ON oi.order_id = o.id
     ${where}
     ORDER BY o.created_at DESC, o.id`,
    params
  );

  sendCsv(
    res,
    "orders.csv",
    ["order_id", "date", "status", "rep", "customer", "product", "price_source", "quantity", "unit_price_amd", "line_total_amd"],
    rows.map((r) => ({
      order_id: r.order_id,
      date: new Date(r.created_at).toISOString(),
      status: r.status,
      rep: r.rep_name,
      customer: r.customer_name,
      product: r.product_name,
      // A line with no product_id was priced by the rep at order time, not
      // looked up from the catalog -- worth flagging separately for
      // reconciliation, since that price hasn't been vetted the way a
      // catalog price has.
      price_source: r.product_id ? "catalog" : "custom",
      quantity: r.quantity,
      unit_price_amd: r.unit_price_amd,
      line_total_amd: r.line_total_amd,
    })),
    orderStatusSummary(rows)
  );
});

// A single grand total across every status here would blend draft/rejected
// lines in with delivered ones, which isn't a number anyone actually wants
// to reconcile against -- one total PER STATUS is what separates "what's
// actually been delivered" from "what's still in the pipeline" (see the
// improvement item this addresses: "clearly separate submitted, approved,
// delivered and recorded amounts").
function orderStatusSummary(rows) {
  const byStatus = new Map();
  for (const r of rows) {
    const entry = byStatus.get(r.status) ?? { count: 0, total: 0 };
    entry.count += 1;
    entry.total += Number(r.line_total_amd || 0);
    byStatus.set(r.status, entry);
  }
  const summary = [["Rows", rows.length]];
  for (const [status, { count, total }] of byStatus) {
    summary.push([`${status} rows`, count]);
    summary.push([`${status} line_total_amd`, total]);
  }
  return summary;
}
