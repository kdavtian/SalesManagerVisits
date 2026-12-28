// One Cashflow ledger row made in the app (cash_entries, origin manual / bank): insert, change, delete, each with its history line
// (cash_entry_log), and what a person may do with a row. Shared by the Cashflow routes (routes/cashflow.js) and the purchase-cost link
// (purchaseCashLink.js, plan step C6), so a row paid from a purchase is written exactly as one typed on the Cashflow screen.
import { canEditCashflow, isCashflowManagement, CASH_EDIT_WINDOW_DAYS } from "../shared/roles.js";
import { paymentTwinOf, paymentTwinRefusal } from "./cashTwins.js";

export const ENTRY_COLS = ["entry_date", "amount", "currency", "fx_rate", "amount_amd", "category_id", "account_id", "erp_customer_id", "ref", "info", "sales_rep"];

// Every change is logged (owner, 2026-10-27: "records logs are saved with date time"); a deleted row keeps its history.
export async function logEntry(db, entryId, action, userId, { before = null, after = null, note = null } = {}) {
  await db.query("INSERT INTO cash_entry_log (entry_id, action, user_id, before, after, note) VALUES ($1, $2, $3, $4, $5, $6)", [
    entryId, action, userId, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, note,
  ]);
}

const ROW_COLS = `id, entry_date::text AS date, amount::float8 AS amount, currency, fx_rate::float8 AS fx_rate, amount_amd::float8 AS amount_amd, category_id,
  account_id, erp_customer_id, ref, info, sales_rep, origin, created_by, created_at, customer_id, tender_id, tender_kept,
  (SELECT min(l.payment_id) FROM payment_cash_links l WHERE l.cash_entry_id = cash_entries.id) AS payment_id,
  (SELECT m.id FROM cash_desk_moves m WHERE m.out_entry_id = cash_entries.id OR m.in_entry_id = cash_entries.id LIMIT 1) AS desk_move_id,
  (SELECT x.id FROM cash_expenses x WHERE x.cash_entry_id = cash_entries.id) AS expense_id`;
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

// The customer an ERP id (SQL expression `erp`) names, NULL when it is empty or names nobody.
const CUSTOMER_OF_ERP_SQL = (erp) => `(SELECT c.id FROM customers c WHERE NULLIF(btrim(${erp}::text), '') IS NOT NULL AND btrim(c.erp_customer_id) = btrim(${erp}::text) ORDER BY c.id LIMIT 1)`;

// A change refused once the row is locked (plan X2, Codex on #827): the row records an app payment (from_payment), or the edit makes it
// the same money as a payment already in Cashflow (twin_of_payment). 409 with the code.
export class CashRowRefused extends Error {
  constructor(message, code, extra = {}) {
    super(message);
    this.status = 409;
    this.code = code;
    this.extra = extra;
  }
}

// Apply an update / delete with its log line, inside the caller's transaction. false = the row is gone.
// The row is locked first, then its payment links read in a statement of their own (they may have been committed while the lock was waited
// for): a linked row is refused unless the payment itself takes it back (paymentRowOk, paymentCashRow.js). guardTwin: the edit's
// "already in Cashflow from payment N" check, run again under the lock.
export async function changeIn(client, id, action, value, userId, logAction = action, note = null, { paymentRowOk = false, guardTwin = false } = {}) {
  const before = await rowOf(client, id, { lock: true });
  if (!before) return false;
  if (before.tender_kept) throw new CashRowRefused("This row belongs to a tender: undo it there", "tender_kept");
  if (!paymentRowOk) {
    const { rows: linked } = await client.query("SELECT 1 FROM payment_cash_links WHERE cash_entry_id = $1 LIMIT 1", [id]);
    if (linked.length) throw new CashRowRefused(FROM_PAYMENT_REFUSAL, "from_payment");
    if (before.desk_move_id) throw new CashRowRefused("This row moves cash between desks after a hand-over: correct the hand-over", "from_handover");
    if (before.expense_id) throw new CashRowRefused("This row records a cash expense: take the expense out of Cashflow first", "from_expense");
  }
  if (guardTwin && action === "update") {
    const paymentId = await paymentTwinOf(value, id, client);
    if (paymentId) {
      const { error, code, ...extra } = paymentTwinRefusal(paymentId);
      throw new CashRowRefused(error, code, extra);
    }
  }
  if (action === "delete") await client.query("DELETE FROM cash_entries WHERE id = $1", [id]);
  // an edited row is a new movement for the "entered twice" check: an earlier "both are right" no longer holds
  // the customer follows the ERP id typed (plan X2, second review 6): an edited row never keeps the customer of its old id
  else await client.query(`UPDATE cash_entries SET ${ENTRY_COLS.map((k, i) => `${k} = $${i + 1}`).join(", ")}, updated_at = now(), twin_checked_at = NULL, twin_checked_n = NULL,
      tender_id = CASE WHEN EXISTS (SELECT 1 FROM cash_categories c WHERE c.id = $${ENTRY_COLS.indexOf("category_id") + 1} AND lower(c.name) IN ('tender deposits', 'lost tender deposit', 'bank guarantee fee')) THEN tender_id END,
      customer_id = ${CUSTOMER_OF_ERP_SQL(`$${ENTRY_COLS.indexOf("erp_customer_id") + 1}`)} WHERE id = $${ENTRY_COLS.length + 1}`, [...ENTRY_COLS.map((k) => value[k]), id]);
  await logEntry(client, id, logAction, userId, { before, after: action === "delete" ? null : await rowOf(client, id), note });
  return true;
}

// A row that records an app payment (plan X2, paymentCashRow.js: payment_cash_links) changes only through the payment: return to pending, delete.
export const FROM_PAYMENT_REFUSAL = "This row records an app payment: change it through the payment";
export const isPaymentRow = (row) => row?.payment_id != null;

// What this user may do with a row right now: "now" = change it directly, "request" = ask management, "none" = read only.
export function changeRight(user, row) {
  // the two rows of a tender deposit that is not coming back go together, from the tender (tenders.js kept_undo)
  if (!row || row.tender_kept || row.origin === "excel" || isPaymentRow(row) || row.desk_move_id || row.expense_id || !canEditCashflow(user.role)) return "none";
  if (isCashflowManagement(user.role)) return "now";
  const ageDays = (Date.now() - new Date(row.created_at).getTime()) / 86400000;
  return ageDays <= CASH_EDIT_WINDOW_DAYS ? "now" : "request";
}

/** The customer an ERP id names, with its channel on `day` (customer_channel_on): { id, channel } or null. Plan X2: a bank statement row
 *  added as a customer payment is credited to the rep holding the customer's channel that day. */
export async function customerOnDay(db, erpCustomerId, day) {
  const erp = String(erpCustomerId ?? "").trim();
  if (!erp) return null;
  const { rows: [c] } = await db.query(
    "SELECT id, customer_channel_on(id, $2::date) AS channel FROM customers WHERE btrim(erp_customer_id) = $1 ORDER BY id LIMIT 1",
    [erp, day]
  );
  return c ?? null;
}
