import { exactErpId } from "../../shared/searchQuery.js";
import { Router } from "express";
import multer from "multer";
import { pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { seesFinancialExports } from "../../shared/roles.js";
import { yerevanToday, yerevanMonthStart } from "../../utils/yerevanDate.js";
import { erpSyncFreshness } from "../../erp/erpSyncFreshness.js";
import { appSales, INTERNAL_STOCK_ACCOUNT } from "../appSales.js";
import { recordedSales } from "../recordedSales.js";
import { excelStopped } from "../../erp/excelStopped.js";
import { compareWithExcel, loadWorkbook, parseOrdersSheet, CompareError } from "../excelCompare.js";
import { comparePayments, parsePaymentsSheet } from "../excelComparePayments.js";
import { loadUnpaidOrders, dueDays } from "../../money/debtAge.js";

export const salesRouter = Router();

salesRouter.use(requireAuth);

// Read-only viewer over the sales: the ERP-synced order history (erp_order_lines) plus the app's recorded orders the Excel does not hold and
// their returns (../recordedSales.js: the rows payroll and the team results count, owner 2026-12-28). No write-back. Company-wide, not per-customer like the existing
// GET /customers/:id/erp-orders (which this deliberately mirrors the shape
// of) -- same visibility line as the financial exports/Company Dashboard,
// since this is the same class of raw commercial data.
function requireFinancialAccess(req, res, next) {
  if (!seesFinancialExports(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  next();
}
salesRouter.use(requireFinancialAccess);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Defaults to the current calendar month -- same "this month" framing the
// rest of the app's period pickers default to (see dashboardOverview.js's
// DEFAULT_PERIOD). Both computed in Yerevan's own calendar (see
// utils/yerevanDate.js), not the server's UTC clock -- this used to read
// yesterday's date as "today"/"the 1st" for part of every day.
function resolveDateRange(query) {
  const from = DATE_RE.test(query.from || "") ? query.from : yerevanMonthStart();
  const to = DATE_RE.test(query.to || "") ? query.to : yerevanToday();
  return { from, to };
}

// One row per order (order_id/order_date), summed across its line items --
// the per-line detail is a drill-down (GET /:orderId below), not the list
// view, same split as the existing per-customer erp-orders/erp-orders/:id
// pair. erp_customer_id doesn't always have a matching app customer (an
// ERP account not yet added here), so the name/channel columns fall back
// to the raw erp_customer_id and NULL rather than dropping the row.
// Search syntax (the `q` box): whitespace-separated terms, ALL of which must
// match the same order. A term is either an amount comparison on the order
// total (">50000", ">=50000", "<20000", "<=20000", "=49000") or plain text
// matched (case-insensitive substring) against the order id, the ERP customer
// id, the customer name, or any line of the order (brand + product + size,
// so "edge 0w20 c5 4l" finds the order with that product). A search narrows
// the selected date range (it no longer ignores it); widen the From/To dates
// to look further back.
const AMOUNT_TERM_RE = /^(>=|<=|>|<|=)\s*([0-9][0-9,]*(?:\.[0-9]+)?)$/;
const MAX_SEARCH_TERMS = 8;
const SEARCH_ROW_LIMIT = 1000;

export function parseSalesSearch(q) {
  const amountFilters = [];
  const textTerms = [];
  for (const raw of String(q || "").trim().split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_TERMS)) {
    const m = raw.match(AMOUNT_TERM_RE);
    if (m) amountFilters.push({ op: m[1], value: Number(m[2].replace(/,/g, "")) });
    else textTerms.push(raw);
  }
  return { amountFilters, textTerms };
}

// The same search for an app order (the Excel orders are searched in SQL above).
const COMPARE = { ">": (a, b) => a > b, ">=": (a, b) => a >= b, "<": (a, b) => a < b, "<=": (a, b) => a <= b, "=": (a, b) => a === b };
const squash = (s) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
function matchesSearch(o, { erpId, textTerms, amountFilters }) {
  if (erpId && o.erp_customer_id !== erpId) return false;
  if (!amountFilters.every((f) => COMPARE[f.op](o.amount, f.value))) return false;
  const texts = [o.order_code, o.erp_customer_id, o.customer_name, ...o.labels].map((s) => String(s ?? "").toLowerCase());
  const squashed = o.labels.map(squash);
  return Boolean(erpId) || textTerms.every((term) => {
    const s = squash(term);
    return texts.some((x) => x.includes(term.toLowerCase())) || (s !== "" && squashed.some((x) => x.includes(s)));
  });
}

salesRouter.get("/", async (req, res) => {
  const q = (req.query.q || "").trim();
  const { amountFilters, textTerms } = parseSalesSearch(q);
  const searching = amountFilters.length > 0 || textTerms.length > 0;

  const { from, to } = resolveDateRange(req.query);
  const params = [from, to];
  let where = "WHERE eol.order_date BETWEEN $1 AND $2";
  // once the Excel stopped the same Excel lines as every other sales figure: up to its last order day, never the internal stock account
  // (searched by its number it is still found), for the direction written on the line
  const stop = await excelStopped(pool);
  if (stop) {
    if (exactErpId(q) !== INTERNAL_STOCK_ACCOUNT) where += ` AND eol.erp_customer_id <> '${INTERNAL_STOCK_ACCOUNT}'`;
    if (stop.lastOrderDay) {
      params.push(stop.lastOrderDay);
      where += ` AND eol.order_date <= $${params.length}::date`;
    }
  }
  const lineChannel = stop ? "COALESCE(NULLIF(btrim(eol.sales_rep), ''), ecd.assigned_sales_rep, c.sales_channel)" : "COALESCE(ecd.assigned_sales_rep, c.sales_channel)";

  const channel = (req.query.channel || "").trim();
  if (channel) {
    params.push(channel);
    where += ` AND ${lineChannel} = $${params.length}`;
  }

  // Order-level conditions go in HAVING: the line text is aggregated per
  // order (bool_or over its lines), the amount is the order's own sum.
  const having = [];
  // a 5-digit search is the customer's ERP ID (shared/searchQuery.js, owner 2026-12-13): that customer's orders only, not order
  // numbers or products containing the digits
  const erpId = exactErpId(q);
  if (erpId) {
    params.push(erpId);
    having.push(`eol.erp_customer_id = $${params.length}`);
  }
  for (const term of erpId ? [] : textTerms) {
    params.push(`%${term.replace(/[\\%_]/g, "\\$&")}%`);
    const p = `$${params.length}`;
    // Product text is also compared with every non-alphanumeric stripped on
    // both sides, so "0w20" finds a product spelled "0W-20" and "5w30c3"
    // style runs still match across spaces/dashes.
    const squashed = term.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    let squashedSql = "";
    if (squashed) {
      params.push(`%${squashed}%`);
      squashedSql = ` OR bool_or(regexp_replace(lower(concat_ws(' ', eol.brand, eol.product_name, trim(eol.size_l) || 'L')), '[^[:alnum:]]', '', 'g') LIKE $${params.length})`;
    }
    having.push(
      `(eol.order_id ILIKE ${p} OR eol.erp_customer_id ILIKE ${p} OR COALESCE(c.name, '') ILIKE ${p}
        OR bool_or(concat_ws(' ', eol.brand, eol.product_name, trim(eol.size_l) || 'L') ILIKE ${p})${squashedSql})`
    );
  }
  for (const f of amountFilters) {
    params.push(f.value);
    having.push(`sum(eol.revenue_amd) ${f.op} $${params.length}`);
  }
  const havingSql = having.length ? `HAVING ${having.join(" AND ")}` : "";

  const { rows } = await pool.query(
    `SELECT eol.order_id, eol.order_date, to_char(eol.order_date, 'YYYY-MM-DD') AS date_key, eol.erp_customer_id,
            c.id AS internal_customer_id, c.credit_term_days,
            COALESCE(c.name, eol.erp_customer_id) AS customer_name,
            ${stop ? `max(${lineChannel})` : lineChannel} AS channel,
            sum(eol.revenue_amd) AS total_amd,
            sum(eol.qty) AS total_qty,
            -- where the order came from (owner, 2026-11-12: an "App" / "Excel" chip): an app order the sync matched to this Excel order
            EXISTS (SELECT 1 FROM orders ao JOIN customers ac ON ac.id = ao.customer_id
                    WHERE ao.erp_matched_order_id = eol.order_id AND ac.erp_customer_id = eol.erp_customer_id) AS from_app,
            -- size_l is free text from the ERP extract ("4", "4L", "0,5 L"): read by the one litre rule of migration 255 (line_liters;
            -- costModel.js lineLiters), which never throws on malformed text ("1.5/2.0L" reads 2 L: the number next to the L; "12 pcs" 0)
            sum(eol.qty * line_liters(eol.size_l)) AS total_liters
     FROM erp_order_lines eol
     LEFT JOIN customers c ON c.erp_customer_id = eol.erp_customer_id
     LEFT JOIN erp_customer_data ecd ON ecd.erp_customer_id = eol.erp_customer_id
     ${where}
     GROUP BY eol.order_id, eol.order_date, eol.erp_customer_id, c.id, c.credit_term_days, c.name, ecd.assigned_sales_rep, c.sales_channel
     ${havingSql}
     ORDER BY eol.order_date DESC, eol.order_id DESC
     LIMIT ${searching ? SEARCH_ROW_LIMIT : 10000}`,
    params
  );
  // erp_order_lines has no synced_at column of its own (it's TRUNCATEd
  // and re-inserted in the same transaction as erp_customer_data on every
  // sync -- see routes/erpSync.js), so erp_customer_data's own synced_at
  // is an accurate proxy for "when was this order data last refreshed".
  // FIFO: mark the orders that are still (partly) unpaid and how many days past due they are
  // (the credit term, default 45 days, already deducted).
  const unpaid = await loadUnpaidOrders(pool, rows.map((r) => r.erp_customer_id));
  const today = yerevanToday();
  const annotated = rows.map((r) => {
    const { date_key: date, credit_term_days: term, ...row } = r;
    const u = unpaid.orders.get(`${r.erp_customer_id}|${r.order_id}|${date}`);
    return u ? { ...row, unpaid_amd: u.unpaid_amd, due_days: dueDays(date, today, term ?? 45) } : { ...row, unpaid_amd: 0, due_days: null };
  });
  // the app's recorded orders the Excel does not hold and their returns, under the same search and channel (Excel live: the delivered ones)
  const app = (await recordedSales({ from, to })) ?? { waiting: [], ...(await appSales({ from, to })) };
  const shown = (o) => (!channel || o.channel === channel) && matchesSearch(o, { erpId, textTerms, amountFilters });
  const appRows = app.counted.filter(shown).map((o) => ({
    order_id: o.order_code || `#${o.id}`, order_date: o.date, erp_customer_id: o.erp_customer_id || "", internal_customer_id: o.customer_id,
    customer_name: o.customer_name, channel: o.channel, total_amd: o.amount, total_qty: o.qty, total_liters: o.liters,
    from_app: true, app_order_id: o.id, unpaid_amd: 0, due_days: null, ...(stop ? { recorded: true, ...(o.return_id ? { is_return: true } : {}) } : {}),
  }));
  // delivered, not recorded by the accountant yet: no sale, shown beside the total
  const waiting = app.waiting.filter(shown).map((o) => ({ app_order_id: o.id, order_code: o.order_code || `#${o.id}`, date: o.date, customer_name: o.customer_name, channel: o.channel, amount: o.amount }));
  const day = new Map([...annotated.map((r, i) => [r, rows[i].date_key]), ...appRows.map((r) => [r, r.order_date])]);
  const all = appRows.length ? [...day.keys()].sort((a, b) => day.get(b).localeCompare(day.get(a)) || String(b.order_id).localeCompare(String(a.order_id))) : annotated;
  // app orders that look like an Excel order with another amount: not in the total, for a person to link or correct
  const toCheck = app.to_check.filter(shown).map((o) => ({
    app_order_id: o.id, order_code: o.order_code || `#${o.id}`, date: o.date, customer_name: o.customer_name, channel: o.channel, amount: o.amount, excel: o.excel,
  }));
  res.json({ from, to, searching, rows: all, to_check: toCheck, ...(stop ? { waiting } : {}), sync: await erpSyncFreshness("erp_customer_data") });
});

// "Compare with Excel": the workbook picked on the Sales screen next to the app's orders and customer payments of ?from&to. Read only
// (excelCompare.js, excelComparePayments.js). payments = null while the Excel is live, or { error } when the Cashflow sheet cannot be read.
const workbookUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 1 } });
salesRouter.post("/compare-excel", (req, res, next) => {
  workbookUpload.single("file")(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "The file is larger than 25 MB" : "The file could not be uploaded" });
    next();
  });
}, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose the Excel file" });
  const { from, to } = resolveDateRange(req.query);
  try {
    const workbook = await loadWorkbook(req.file.buffer);
    const { orders, skipped } = parseOrdersSheet(workbook);
    const lists = await compareWithExcel(orders, { from, to });
    let payments;
    try {
      payments = await comparePayments(parsePaymentsSheet(workbook), { from, to });
    } catch (err) {
      if (!(err instanceof CompareError)) throw err;
      payments = { error: err.message }; // the orders are still worth showing
    }
    res.json({ from, to, skipped, ...lists, payments });
  } catch (err) {
    if (err instanceof CompareError) return res.status(400).json({ error: err.message });
    throw err;
  }
});

// Line-item detail for one order -- erp_customer_id + order_id together,
// since order_id alone (a free-text ERP order number) isn't guaranteed
// unique across different customers.
salesRouter.get("/order", async (req, res) => {
  const erpCustomerId = String(req.query.erp_customer_id || "");
  const orderId = String(req.query.order_id || "");
  if (!erpCustomerId || !orderId) return res.status(400).json({ error: "erp_customer_id and order_id are required" });

  const { rows } = await pool.query(
    `SELECT eol.order_id, eol.order_date, eol.erp_customer_id, eol.product_id, eol.brand, eol.product_name,
            eol.size_l, eol.qty, eol.unit_price_amd, eol.revenue_amd, eol.discount_amd,
            c.id AS internal_customer_id, COALESCE(c.name, eol.erp_customer_id) AS customer_name,
            COALESCE(ecd.assigned_sales_rep, c.sales_channel) AS channel
     FROM erp_order_lines eol
     LEFT JOIN customers c ON c.erp_customer_id = eol.erp_customer_id
     LEFT JOIN erp_customer_data ecd ON ecd.erp_customer_id = eol.erp_customer_id
     WHERE eol.erp_customer_id = $1 AND eol.order_id = $2
     ORDER BY eol.brand, eol.product_name`,
    [erpCustomerId, orderId]
  );
  if (!rows.length) return res.status(404).json({ error: "Order not found" });
  res.json({
    order_id: rows[0].order_id,
    order_date: rows[0].order_date,
    erp_customer_id: rows[0].erp_customer_id,
    internal_customer_id: rows[0].internal_customer_id,
    customer_name: rows[0].customer_name,
    channel: rows[0].channel,
    total_amd: rows.reduce((sum, r) => sum + Number(r.revenue_amd || 0), 0),
    lines: rows,
  });
});
