// One Cashflow ledger row made in the app (cash_entries, origin manual / bank): insert, change, delete, each with its history line
// (cash_entry_log), and what a person may do with a row. Shared by the Cashflow routes (routes/cashflow.js) and the purchase-cost link
// (purchaseCashLink.js, plan step C6), so a row paid from a purchase is written exactly as one typed on the Cashflow screen.
import { canEditCashflow, isCashflowManagement, CASH_EDIT_WINDOW_DAYS } from "../shared/roles.js";

export const ENTRY_COLS = ["entry_date", "amount", "currency", "fx_rate", "amount_amd", "category_id", "account_id", "erp_customer_id", "ref", "info", "sales_rep"];

// Every change is logged (owner, 2026-10-27: "records logs are saved with date time"); a deleted row keeps its history.
export async function logEntry(db, entryId, action, userId, { before = null, after = null, note = null } = {}) {
  await db.query("INSERT INTO cash_entry_log (entry_id, action, user_id, before, after, note) VALUES ($1, $2, $3, $4, $5, $6)", [
    entryId, action, userId, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, note,
  ]);
}

const ROW_COLS = `id, entry_date::text AS date, amount::float8 AS amount, currency, fx_rate::float8 AS fx_rate, amount_amd::float8 AS amount_amd, category_id,
  account_id, erp_customer_id, ref, info, sales_rep, origin, created_by, created_at`;
export async function rowOf(db, id, { lock = false } = {}) {
  const { rows: [row] } = await db.query(`SELECT ${ROW_COLS} FROM cash_entries WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [id]);
  return row ?? null;
}

/** A clean row (cashflow.js cleanEntry's value) inserted as made in the app, with its "create" line. Returns its id. */
export async function insertEntry(db, value, userId, { note = null } = {}) {
  const { rows } = await db.query(
    `INSERT INTO cash_entries (${ENTRY_COLS.join(", ")}, origin, created_by) VALUES (${ENTRY_COLS.map((_, i) => `$${i + 1}`).join(", ")}, 'manual', $${ENTRY_COLS.length + 1}) RETURNING id`,
    [...ENTRY_COLS.map((k) => value[k] ?? null), userId]
  );
  await logEntry(db, rows[0].id, "create", userId, { after: await rowOf(db, rows[0].id), note });
  return rows[0].id;
}

// Apply an update / delete with its log line, inside the caller's transaction. false = the row is gone.
export async function changeIn(client, id, action, value, userId, logAction = action, note = null) {
  const before = await rowOf(client, id);
  if (!before) return false;
  if (action === "delete") await client.query("DELETE FROM cash_entries WHERE id = $1", [id]);
  // an edited row is a new movement for the "entered twice" check: an earlier "both are right" no longer holds
  else await client.query(`UPDATE cash_entries SET ${ENTRY_COLS.map((k, i) => `${k} = $${i + 1}`).join(", ")}, updated_at = now(), twin_checked_at = NULL, twin_checked_n = NULL WHERE id = $${ENTRY_COLS.length + 1}`, [...ENTRY_COLS.map((k) => value[k]), id]);
  await logEntry(client, id, logAction, userId, { before, after: action === "delete" ? null : await rowOf(client, id), note });
  return true;
}

// What this user may do with a row right now: "now" = change it directly, "request" = ask management, "none" = read only.
export function changeRight(user, row) {
  if (!row || row.origin === "excel" || !canEditCashflow(user.role)) return "none";
  if (isCashflowManagement(user.role)) return "now";
  const ageDays = (Date.now() - new Date(row.created_at).getTime()) / 86400000;
  return ageDays <= CASH_EDIT_WINDOW_DAYS ? "now" : "request";
}
