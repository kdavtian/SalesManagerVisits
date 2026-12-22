// The "To sort out" list of plan D1a (owner decisions 2026-12-22): what must be fixed once before the sales channel alone says whose a
// customer is. Four groups, each most useful first, with its full count (a group shows at most LIMIT rows):
//   overlaps     two reps on one channel on the same days (from before the one-rep rule)
//   clients      per-customer staff_assignments rows (each such customer is put into a channel once)
//   no_channel   customers with no channel, or a value that is no active channel code (free text before 2026-11-12)
//   excel        customers whose app channel differs from Excel's "Assigned sales rep" (the app is in charge; "take Excel's" per customer)
// Read-only here; the one-tap fixes are takeExcelChannel (below) and the D1b screen.
import { pool } from "../db/pool.js";
import { setCustomerChannel } from "./channelHistory.js";
import { supersedePending } from "./pendingEdits.js";

export const SORT_OUT_LIMIT = 500;
// case, outer and double spaces ignored: the database's channel_key (migration 263) = channelHistoryRules.sameChannelKey
const norm = (col) => `channel_key(${col})`;
// the active channel a free-text value means, if any
const activeCodeOf = (col) => `(SELECT sc.code FROM sales_channels sc WHERE sc.active AND ${norm("sc.code")} = ${norm(col)} ORDER BY sc.code LIMIT 1)`;

async function overlaps(db) {
  // every pair of channel rows that share a day; the open ones (still going on) first, then the latest
  const { rows } = await db.query(
    `WITH pairs AS (
       SELECT a.channel_code AS channel, sc.name AS channel_name,
              json_build_array(
                json_build_object('id', a.id, 'staff_id', a.staff_id, 'name', sa.name, 'from_date', a.from_date::text, 'to_date', a.to_date::text),
                json_build_object('id', b.id, 'staff_id', b.staff_id, 'name', sb.name, 'from_date', b.from_date::text, 'to_date', b.to_date::text)
              ) AS reps,
              GREATEST(a.from_date, b.from_date) AS o_from,
              NULLIF(LEAST(COALESCE(a.to_date, 'infinity'::date), COALESCE(b.to_date, 'infinity'::date)), 'infinity'::date) AS o_to
         FROM staff_assignments a
         JOIN staff_assignments b ON b.id > a.id AND b.channel_code IS NOT NULL AND channel_key(b.channel_code) = channel_key(a.channel_code)
              AND a.from_date <= COALESCE(b.to_date, 'infinity'::date) AND b.from_date <= COALESCE(a.to_date, 'infinity'::date)
         JOIN staff_members sa ON sa.id = a.staff_id
         JOIN staff_members sb ON sb.id = b.staff_id
         LEFT JOIN sales_channels sc ON channel_key(sc.code) = channel_key(a.channel_code)
        WHERE a.channel_code IS NOT NULL)
     SELECT channel, channel_name, reps, o_from::text AS from_date, o_to::text AS to_date, count(*) OVER ()::int AS total
       FROM pairs ORDER BY (o_to IS NULL) DESC, o_to DESC NULLS FIRST, channel LIMIT $1`,
    [SORT_OUT_LIMIT]
  );
  return rows;
}

async function clients(db) {
  // the rows still running first, then the most recently ended
  const { rows } = await db.query(
    `SELECT a.id, a.erp_customer_id, cu.id AS customer_id, cu.name AS customer_name, cu.sales_channel,
            a.staff_id, s.name AS rep_name, a.from_date::text AS from_date, a.to_date::text AS to_date, count(*) OVER ()::int AS total
       FROM staff_assignments a
       JOIN staff_members s ON s.id = a.staff_id
       LEFT JOIN customers cu ON cu.erp_customer_id = a.erp_customer_id
      WHERE a.erp_customer_id IS NOT NULL
      ORDER BY (a.to_date IS NULL) DESC, a.to_date DESC NULLS FIRST, cu.name, a.id LIMIT $1`,
    [SORT_OUT_LIMIT]
  );
  return rows;
}

async function noChannel(db) {
  // a value to fix (unknown / switched-off channel) before an empty one; open customers before closed; ERP-linked before the rest
  const { rows } = await db.query(
    `WITH bad AS (
       SELECT c.id, c.name, c.erp_customer_id, c.sales_channel, c.closed_at IS NOT NULL AS closed,
              ${activeCodeOf("c.sales_channel")} AS suggested,
              CASE WHEN btrim(COALESCE(c.sales_channel, '')) = '' THEN 'none'
                   WHEN EXISTS (SELECT 1 FROM sales_channels sc WHERE sc.code = c.sales_channel) THEN 'inactive'
                   ELSE 'unknown' END AS problem
         FROM customers c
        WHERE NOT EXISTS (SELECT 1 FROM sales_channels sc WHERE sc.code = c.sales_channel AND sc.active))
     SELECT *, count(*) OVER ()::int AS total FROM bad
      ORDER BY (problem = 'none'), closed, (erp_customer_id IS NULL), name, id LIMIT $1`,
    [SORT_OUT_LIMIT]
  );
  return rows;
}

async function excel(db) {
  // the ones "take Excel's" can fix (Excel's value is an active channel) first, open customers before closed, the bigger debt first
  const { rows } = await db.query(
    `WITH diff AS (
       SELECT c.id, c.name, c.erp_customer_id, c.sales_channel AS app_channel, e.assigned_sales_rep AS excel_channel,
              ${activeCodeOf("e.assigned_sales_rep")} AS excel_code, c.closed_at IS NOT NULL AS closed, e.debt_amd
         FROM customers c
         JOIN erp_customer_data e ON e.erp_customer_id = c.erp_customer_id
        WHERE btrim(COALESCE(e.assigned_sales_rep, '')) <> '' AND ${norm("c.sales_channel")} <> ${norm("e.assigned_sales_rep")})
     SELECT *, count(*) OVER ()::int AS total FROM diff
      ORDER BY (excel_code IS NULL), closed, debt_amd DESC NULLS LAST, name, id LIMIT $1`,
    [SORT_OUT_LIMIT]
  );
  return rows;
}

// { group: { count, rows } } -- the window's total is taken off every row
const group = (rows) => ({ count: rows[0]?.total ?? 0, rows: rows.map(({ total: _total, ...r }) => r) });

export async function sortOutLists(db = pool) {
  const [o, c, n, e] = await Promise.all([overlaps(db), clients(db), noChannel(db), excel(db)]);
  return { overlaps: group(o), clients: group(c), no_channel: group(n), excel: group(e), limit: SORT_OUT_LIMIT };
}

/** The customer as "take Excel's" needs it (locked; run inside a transaction). -> row | null */
export async function customerForExcelTake(client, customerId) {
  const { rows } = await client.query(
    `SELECT c.id, c.created_by, c.sales_channel, e.assigned_sales_rep AS excel_channel, ${activeCodeOf("e.assigned_sales_rep")} AS excel_code
       FROM customers c LEFT JOIN erp_customer_data e ON e.erp_customer_id = c.erp_customer_id
      WHERE c.id = $1 FOR UPDATE OF c`,
    [customerId]
  );
  return rows[0] ?? null;
}

/**
 * "Take Excel's": the customer's channel becomes Excel's "Assigned sales rep" (as the active channel it names) from today, reason
 * "taken from Excel". The caller checked the right to change this customer's channel. Run inside a transaction.
 * -> { changed, channel } | { error: "not_found" | "no_excel_channel" | "unknown_sales_channel" }
 */
export async function takeExcelChannel(client, customer, actor) {
  if (!customer) return { error: "not_found" };
  if (!String(customer.excel_channel ?? "").trim()) return { error: "no_excel_channel" };
  if (!customer.excel_code) return { error: "unknown_sales_channel" };
  const out = await setCustomerChannel(client, { customerId: customer.id, channelCode: customer.excel_code, reason: "taken from Excel", actor });
  // an older pending edit request proposing another channel would put it back when approved (customers.js PATCH does the same)
  if (out.changed) await supersedePending(client, customer.id, 0, ["sales_channel"], actor?.id ?? null, "Auto-rejected: superseded by a direct edit");
  return out;
}
