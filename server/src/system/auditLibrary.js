// Reading the audit library (owner, 2026-12-28): the audit log (auditTrail.js) and the histories the app has kept all along, as one list,
// newest first. Nothing is copied: every source is asked for its newest lines only (an index on its time) and the page of them is merged, so
// the library costs nothing until somebody opens it.
//
// A source gives, per line: at, id, user_id, action, entity, entity_id, label, amount, before, after, note. `t` is its table.
import { pool } from "../db/pool.js";

export const AUDIT_AREAS = ["money", "orders", "customers", "products", "team", "security", "settings", "files", "other"];
const status = (col) => `jsonb_build_object('status', ${col})`;
const one = (key, col) => `jsonb_build_object('${key}', ${col})`;
const customerOf = (idSql) => `(SELECT concat_ws(' ', NULLIF(btrim(c.erp_customer_id), ''), c.name) FROM customers c WHERE c.id = ${idSql})`;
const productOf = (idSql) => `(SELECT p.name FROM products p WHERE p.id = ${idSql})`;

const SOURCES = [
  { key: "log", area: "t.area", from: "audit_log t", at: "t.at", user: "t.user_id", name: "t.user_name", action: "t.action", entity: "t.entity", ref: "t.entity_id", label: "t.label", amount: "t.amount_amd", before: "t.before", after: "t.after", note: "concat_ws(' · ', t.reason, t.ip)" },
  // ---- money ----
  { key: "payment", area: "'money'", from: "payment_status_history t JOIN payments p ON p.id = t.payment_id", at: "t.changed_at", user: "t.changed_by", action: "CASE WHEN t.old_status IS NULL THEN 'create' WHEN t.old_status = t.new_status THEN 'update' ELSE 'status' END", entity: "'payment'", ref: "t.payment_id", label: "concat_ws(' ', p.erp_customer_id_snapshot, p.customer_name_snapshot)", amount: "p.amount_amd", before: `CASE WHEN t.old_status IS NOT NULL THEN ${status("t.old_status")} END`, after: status("t.new_status"), note: "t.reason" },
  { key: "payment_deleted", area: "'money'", from: "deleted_payments t", at: "t.deleted_at", user: "t.deleted_by", name: "t.deleted_by_name", action: "'delete'", entity: "'payment'", ref: "t.payment_id", label: "t.payment->>'customer_name_snapshot'", amount: "(t.payment->>'amount_amd')::numeric", before: "t.payment - 'approved_from_erp' - 'erp_match_key'", after: "NULL::jsonb", note: "t.reason" },
  // what a deleted payment went through before (kept with the deletion)
  { key: "payment_before", area: "'money'", from: `(SELECT (h->>'id')::bigint AS id, (h->>'changed_at')::timestamptz AS at, (h->>'changed_by')::int AS by_id, h->>'old_status' AS old_status, h->>'new_status' AS new_status, h->>'reason' AS reason,
      d.payment_id, concat_ws(' ', d.payment->>'erp_customer_id_snapshot', d.payment->>'customer_name_snapshot') AS label, (d.payment->>'amount_amd')::numeric AS amount
      FROM deleted_payments d CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(d.history) = 'array' THEN d.history ELSE '[]' END) h) t`, at: "t.at", user: "t.by_id", action: "CASE WHEN t.old_status IS NULL THEN 'create' WHEN t.old_status = t.new_status THEN 'update' ELSE 'status' END", entity: "'payment'", gone: true, ref: "t.payment_id", label: "t.label", amount: "t.amount", before: `CASE WHEN t.old_status IS NOT NULL THEN ${status("t.old_status")} END`, after: status("t.new_status"), note: "t.reason" },
  { key: "bank", area: "'money'", from: "customer_payment_events t JOIN customer_payments p ON p.id = t.payment_id AND p.legacy_payment_id IS NULL", at: "t.at", user: "t.actor_id", action: "t.kind", entity: "'bank_payment'", ref: "t.payment_id", label: "p.customer_name_snapshot", amount: "p.amount_amd", before: "NULL::jsonb", after: "to_jsonb(t.detail)", note: "NULL" },
  { key: "handover", area: "'money'", from: "cash_handoff_events t JOIN cash_handoffs h ON h.id = t.handoff_id JOIN users fu ON fu.id = h.from_user_id LEFT JOIN users tu ON tu.id = t.to_user_id", at: "t.created_at", user: "t.user_id", action: "t.kind", entity: "'handover'", ref: "t.handoff_id", label: "concat_ws(' → ', fu.name, tu.name)", amount: "t.amount_amd", before: "NULL::jsonb", after: "NULL::jsonb", note: "t.note" },
  { key: "handover_fix", area: "'money'", from: "cash_handoff_corrections t", at: "t.created_at", user: "t.created_by", action: "'fix_' || t.action", entity: "CASE WHEN t.handoff_id IS NULL THEN 'payment' ELSE 'handover' END", ref: "COALESCE(t.handoff_id, t.payment_id)", label: "t.customer_name", amount: "COALESCE(t.new_amd, t.old_amd)", before: one("amount_amd", "t.old_amd"), after: "CASE WHEN t.new_amd IS NOT NULL THEN jsonb_build_object('amount_amd', t.new_amd) END", note: "t.reason" },
  { key: "cashflow", area: "'money'", from: "cash_entry_log t", at: "t.at", user: "t.user_id", action: "t.action", entity: "'cash_entry'", ref: "t.entry_id", label: "COALESCE(t.after, t.before)->>'info'", amount: "(COALESCE(t.after, t.before)->>'amount_amd')::numeric", before: "t.before", after: "t.after", note: "t.note" },
  // ---- orders ----
  { key: "order", area: "'orders'", from: "order_status_history t JOIN orders o ON o.id = t.order_id", at: "t.changed_at", user: "t.changed_by", action: "CASE WHEN t.old_status IS NULL THEN 'create' ELSE 'status' END", entity: "'order'", ref: "t.order_id", label: `concat_ws(' · ', o.order_code, ${customerOf("o.customer_id")})`, amount: "o.total_amd", before: `CASE WHEN t.old_status IS NOT NULL THEN ${status("t.old_status")} END`, after: status("t.new_status"), note: "t.reason" },
  { key: "order_fix", area: "'orders'", from: "order_corrections t JOIN orders o ON o.id = t.order_id", at: "t.corrected_at", user: "t.corrected_by", action: "'update'", entity: "'order'", ref: "t.order_id", label: `concat_ws(' · ', o.order_code, ${customerOf("o.customer_id")})`, amount: "o.total_amd", before: "t.before", after: "t.after", note: "t.reason" },
  { key: "order_deleted", area: "'orders'", from: "deleted_orders_log t", at: "t.deleted_at", user: "t.deleted_by", action: "'delete'", entity: "'order'", ref: "t.order_id", label: "concat_ws(' · ', t.order_code, t.customer_name)", amount: "t.total_amd", before: "jsonb_build_object('status', t.status, 'items', t.items)", after: "NULL::jsonb", note: "NULL" },
  { key: "order_before", area: "'orders'", from: `(SELECT (h->>'id')::bigint AS id, (h->>'changed_at')::timestamptz AS at, (h->>'changed_by')::int AS by_id, h->>'old_status' AS old_status, h->>'new_status' AS new_status, h->>'reason' AS reason,
      d.order_id, concat_ws(' · ', d.order_code, d.customer_name) AS label, d.total_amd
      FROM deleted_orders_log d CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(d.history) = 'array' THEN d.history ELSE '[]' END) h) t`, at: "t.at", user: "t.by_id", action: "CASE WHEN t.old_status IS NULL THEN 'create' ELSE 'status' END", entity: "'order'", gone: true, ref: "t.order_id", label: "t.label", amount: "t.total_amd", before: `CASE WHEN t.old_status IS NOT NULL THEN ${status("t.old_status")} END`, after: status("t.new_status"), note: "t.reason" },
  { key: "kad_os", area: "'orders'", from: "app_orders_log t", at: "t.at", user: "t.user_id", action: "t.action", entity: "'kad_os'", ref: "NULL", label: "'KAD OS'", amount: "NULL::numeric", before: "NULL::jsonb", after: "t.detail", note: "NULL" },
  // ---- customers ----
  { key: "special_price", area: "'customers'", from: "customer_product_price_history t", at: "t.changed_at", user: "t.changed_by", action: "'update'", entity: "'special_price'", ref: "t.customer_id", label: `concat_ws(' · ', ${customerOf("t.customer_id")}, ${productOf("t.product_id")})`, amount: "t.new_price_amd", before: one("price", "t.old_price_amd"), after: one("price", "t.new_price_amd"), note: "t.source" },
  { key: "frozen_credit", area: "'customers'", from: "customer_frozen_credit_log t", at: "t.changed_at", user: "t.changed_by", action: "'update'", entity: "'customer'", ref: "t.customer_id", label: customerOf("t.customer_id"), amount: "t.new_amount", before: one("frozen_credit_amd", "t.old_amount"), after: one("frozen_credit_amd", "t.new_amount"), note: "NULL" },
  { key: "credit", area: "'customers'", from: "customer_credit_limit_log t", at: "t.changed_at", user: "t.changed_by", action: "'update'", entity: "'customer'", ref: "t.customer_id", label: customerOf("t.customer_id"), amount: "t.new_limit", before: one("credit_limit_amd", "t.old_limit"), after: one("credit_limit_amd", "t.new_limit"), note: "NULL" },
  { key: "tier", area: "'customers'", from: "customer_level_audit t", at: "t.changed_at", user: "t.changed_by", action: "'update'", entity: "'customer'", ref: "t.customer_id", label: customerOf("t.customer_id"), amount: "NULL::numeric", before: one("tier", "t.old_tier"), after: one("tier", "t.new_tier"), note: "t.reason" },
  { key: "erp_code", area: "'customers'", from: "customer_erp_code_log t", at: "t.changed_at", user: "t.changed_by", action: "'update'", entity: "'customer'", ref: "t.customer_id", label: customerOf("t.customer_id"), amount: "NULL::numeric", before: one("erp_id", "t.old_code"), after: one("erp_id", "t.new_code"), note: "NULL" },
  { key: "channel", area: "'customers'", from: "customer_channel_log t", at: "t.created_at", user: "t.created_by", action: "'update'", entity: "'customer'", ref: "t.customer_id", label: customerOf("t.customer_id"), amount: "NULL::numeric", before: one("channel", "t.old_channel"), after: one("channel", "t.new_channel"), note: "t.reason" },
  // ---- products ----
  { key: "price", area: "'products'", from: "product_price_history t", at: "t.changed_at", user: "t.changed_by", action: "'update'", entity: "'product'", ref: "t.product_id", label: productOf("t.product_id"), amount: "NULL::numeric", before: "jsonb_build_object(t.price_type, t.old_value)", after: "jsonb_build_object(t.price_type, t.new_value)", note: "t.note" },
  { key: "cost", area: "'products'", from: "product_cost_log t", at: "t.changed_at", user: "t.changed_by", action: "'update'", entity: "'product'", ref: "t.product_id", label: productOf("t.product_id"), amount: "NULL::numeric", before: "jsonb_build_object(t.field, t.old_value)", after: "jsonb_build_object(t.field, t.new_value)", note: "t.source" },
  { key: "price_proposal", area: "'products'", from: "price_proposal_log t", at: "t.acted_at", user: "t.acted_by", action: "t.action", entity: "'price_proposal'", ref: "t.proposal_id", label: productOf("t.product_id"), amount: "NULL::numeric", before: "NULL::jsonb", after: "t.detail", note: "NULL" },
  { key: "purchase", area: "'products'", from: "purchase_log t", at: "t.at", user: "t.user_id", action: "t.action", entity: "'purchase'", ref: "t.invoice_id", label: "concat_ws(' · ', t.invoice_no, t.supplier)", amount: "NULL::numeric", before: "NULL::jsonb", after: "t.details", note: "NULL" },
  { key: "stock", area: "'products'", from: "stock_baseline_log t", at: "t.applied_at", user: "t.applied_by", action: "'stock_count'", entity: "'product'", ref: "t.product_id", label: productOf("t.product_id"), amount: "t.value_diff_amd", before: one("stock", "t.app_stock_before"), after: one("stock", "t.app_stock_after"), note: "t.source" },
  // ---- people ----
  { key: "staff", area: "'team'", from: "staff_audit t", at: "t.created_at", user: "t.actor_id", name: "t.actor_name", action: "t.action", entity: "'staff'", ref: "t.staff_id", label: "t.staff_name", amount: "NULL::numeric", before: "t.before", after: "t.after", note: "t.reason" },
  { key: "plan", area: "'team'", from: "perf_plan_audit t", at: "t.created_at", user: "t.actor_id", action: "t.action", entity: "'plan'", ref: "t.plan_id", label: "NULL", amount: "NULL::numeric", before: "t.before", after: "t.after", note: "t.reason" },
  { key: "bonus", area: "'team'", from: "bonus_audit_log t", at: "t.created_at", user: "t.actor_id", action: "t.action", entity: "t.entity_table", ref: "t.entity_id", label: "NULL", amount: "NULL::numeric", before: "t.before", after: "t.after", note: "t.reason" },
  { key: "channels", area: "'team'", from: "sales_channel_changes t", at: "t.created_at", user: "t.created_by", action: "t.kind", entity: "'channel'", ref: "t.channel_id", label: "concat_ws(' → ', t.old_code, t.new_code)", amount: "NULL::numeric", before: "NULL::jsonb", after: "t.counts", note: "t.reason" },
  // ---- settings with a history of their own ----
  { key: "excel_switch", area: "'settings'", from: "excel_sync_switch_log t", at: "t.changed_at", user: "t.changed_by", action: "'update'", entity: "'settings'", ref: "t.id", label: "'Excel: ' || t.key", amount: "NULL::numeric", before: "NULL::jsonb", after: one("on", "t.value"), note: "NULL" },
  { key: "excel_take", area: "'settings'", from: "excel_take_log t", at: "t.taken_at", user: "t.taken_by", action: "'update'", entity: "'settings'", ref: "t.id", label: "'Excel: ' || t.key", amount: "NULL::numeric", before: "NULL::jsonb", after: one("changes", "t.changes"), note: "NULL" },
  { key: "cost_model", area: "'settings'", from: "cost_model_log t", at: "t.changed_at", user: "t.changed_by", action: "'update'", entity: "'settings'", ref: "t.id", label: "'Cost model: ' || t.key", amount: "NULL::numeric", before: "jsonb_build_object(t.key, t.old_value)", after: "jsonb_build_object(t.key, t.new_value)", note: "t.note" },
];
export const AUDIT_SOURCES = SOURCES.map((s) => s.key);

export const AUDIT_PAGE = 50;
export const AUDIT_EXPORT_MAX = 20000;
const like = (q) => `%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * -> { rows, next }. Filters: area, userId, from / to (Yerevan days), q (what it is about, its number, the note), automatic (also what nobody
 * did by hand: the Excel, jobs). cursor: `next` of the page before.
 */
export async function auditLines({ area = null, userId = null, from = null, to = null, q = null, automatic = false, cursor = null, limit = AUDIT_PAGE } = {}, db = pool) {
  const params = [];
  const p = (v) => `$${params.push(v)}`;
  const at = cursor ? { time: p(cursor.at), key: p(cursor.key), id: p(cursor.id) } : null;
  const user = userId ? p(userId) : null;
  const since = from ? p(from) : null;
  const until = to ? p(to) : null;
  const text = q ? p(like(q)) : null;
  const exact = q ? p(String(q).trim()) : null;
  const wanted = area ? p(area) : null;
  const sources = SOURCES.filter((s) => !area || s.key === "log" || s.area === `'${area}'`);
  const take = p(limit + 1);
  const parts = sources.map((s) => {
    const where = ["TRUE"];
    // the same time in several sources, and many lines of one moment (a bulk change): the source's name and the line's number decide
    if (at) where.push(`(${s.at} < ${at.time}::timestamptz OR (${s.at} = ${at.time}::timestamptz AND ('${s.key}' < ${at.key} OR ('${s.key}' = ${at.key} AND t.id < ${at.id}::bigint))))`);
    if (user) where.push(`${s.user} = ${user}::int`);
    else if (!automatic) where.push(s.name ? `(${s.user} IS NOT NULL OR ${s.name} IS NOT NULL)` : `${s.user} IS NOT NULL`); // a person who left keeps the name
    if (since) where.push(`${s.at} >= (${since}::date::timestamp AT TIME ZONE 'Asia/Yerevan')`);
    if (until) where.push(`${s.at} < ((${until}::date + 1)::timestamp AT TIME ZONE 'Asia/Yerevan')`);
    if (text) where.push(`(${s.label} ILIKE ${text} OR (${s.ref})::text = ${exact} OR (${s.note})::text ILIKE ${text})`);
    if (wanted && s.key === "log") where.push(`t.area = ${wanted}`);
    return `(SELECT '${s.key}'::text AS source, t.id::bigint AS id, ${s.at} AS at, ${s.user} AS user_id, ${s.name ?? "NULL"}::text AS kept_name, (${s.area})::text AS area, (${s.action})::text AS action,
        (${s.entity})::text AS entity, (${s.ref})::text AS entity_id, (${s.label})::text AS label, (${s.amount})::float8 AS amount_amd, ${s.before} AS before, ${s.after} AS after, NULLIF((${s.note})::text, '') AS note, ${s.gone ? "true" : "false"} AS gone
      FROM ${s.from} WHERE ${where.join(" AND ")} ORDER BY ${s.at} DESC, t.id DESC LIMIT ${take})`;
  });
  const { rows } = await db.query(
    `SELECT x.*, x.at::text AS at_exact, COALESCE(u.name, x.kept_name) AS user_name FROM (${parts.join("\nUNION ALL\n")}) x LEFT JOIN users u ON u.id = x.user_id
     ORDER BY x.at DESC, x.source DESC, x.id DESC LIMIT ${take}`,
    params
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const next = rows.length > limit ? { at: last.at_exact, key: last.source, id: String(last.id) } : null;
  return { rows: page.map(({ kept_name, at_exact, id, ...r }) => ({ ...r, id: String(id) })), next };
}

/** Everybody who may stand in the list, for the person filter (also those who left). */
export const auditPeople = async (db = pool) => (await db.query("SELECT id, name, status FROM users ORDER BY (status <> 'active'), name")).rows;
