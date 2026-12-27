// The automatic Cashflow row of a rep's payment (plan X2, owner 2026-12-24: "when the accountant confirms payments collected from reps, it
// should automatically be recorded in her cashflow, so she doesn't record twice"). The Excel stopped, so her Cashflow is the only record of
// collected money (pay "collected", the live debt); the app records the payment the moment it is approved, whoever approves it (her
// hand-over confirm, her approve, a CEO / admin approve), in the same transaction.
// THE rule is one database function, migration 267 payment_cash_row_ensure (the backfill of the payments approved before this release ran
// the same one): money the Excel never got only; her own identical row typed after the payment is adopted (linked); anything that would
// need a guess (other rows of hers around the day) waits on the "Check with Cashflow" list for her answer; otherwise a new row.
// The links (payment_cash_links) say which rows record which payment: one row per payment, or her answer "already in Cashflow" (several
// rows for one payment, one row for several payments). The live debt pairs through them first; a linked row is read-only on Cashflow.
// The payment taken back (return to pending, reject, delete, a purged user): the row the app made goes, her own rows are only unlinked.
import { changeIn, logEntry, rowOf } from "./cashEntryStore.js";
import { settleOwnDesk, takeOutOfMoves } from "./deskMoves.js";

export const MATCH_DAYS = 5;

/** Inside the approving transaction. -> { action: 'not_eligible' | 'exists' | 'held' | 'adopted' | 'created' | 'no_category' | 'in_excel' | 'unrecorded' }.
 *  byHand: a person records it (paymentRecording.js): a payment still waiting for approval too. */
export async function ensurePaymentCashRow(db, paymentId, actorId = null, { force = false, byHand = false } = {}) {
  const { rows: [r] } = await db.query("SELECT payment_cash_row_ensure($1, $2, $3, $4) AS action", [paymentId, actorId, force, byHand]);
  return { action: r.action };
}

/**
 * Inside the transaction that takes a payment back: the row the app made for it is deleted, her own rows are unlinked (they stay hers),
 * a waiting "check" goes (keepInExcel: her answer "already in Excel" stays, the money is the same, only its way is corrected). Returns { deleted, unlinked }.
 */
export async function dropPaymentCashRow(db, paymentId, actorId = null, reason = null, { keepInExcel = false, keepOff = false } = {}) {
  const { rows: links } = await db.query(
    "SELECT l.cash_entry_id AS id, l.how FROM payment_cash_links l WHERE l.payment_id = $1 ORDER BY l.cash_entry_id FOR UPDATE",
    [paymentId]
  );
  const note = [`App payment ${paymentId} taken back`, reason].filter(Boolean).join(": ").slice(0, 300);
  await takeOutOfMoves(db, paymentId, { actorId, note }); // its part of the desk-to-desk rows first (deskMoves.js)
  if (!keepOff) await db.query("DELETE FROM payment_cash_off WHERE payment_id = $1", [paymentId]);
  let deleted = 0;
  let unlinked = 0;
  for (const l of links) {
    if (l.how === "app") {
      await changeIn(db, l.id, "delete", null, actorId, "delete", note, { paymentRowOk: true }); // its link goes with it (ON DELETE CASCADE)
      deleted += 1;
    } else {
      const before = await rowOf(db, l.id);
      await db.query("DELETE FROM payment_cash_links WHERE payment_id = $1 AND cash_entry_id = $2", [paymentId, l.id]);
      await logEntry(db, l.id, "update", actorId, { before, after: await rowOf(db, l.id), note });
      unlinked += 1;
    }
  }
  await db.query("DELETE FROM payment_cash_checks WHERE payment_id = $1 AND NOT ($2 AND decision IS NOT DISTINCT FROM 'in_excel')", [paymentId, keepInExcel]);
  return { deleted, unlinked };
}

/**
 * The cash went back to an earlier holder, or the approval was taken back; call it AFTER the payment itself was updated. A payment somebody
 * recorded by hand stays in Cashflow (the money was collected), only its desk follows the cash; a row that came with the approval goes.
 * handoffIds: the hand-overs that no longer carry it.
 */
export async function takeBackInCashflow(db, paymentId, actorId, reason, { handoffIds = [], wasApproved = false, keepInExcel = true } = {}) {
  const { rows: links } = await db.query("SELECT by_hand FROM payment_cash_links WHERE payment_id = $1", [paymentId]);
  if (wasApproved && !links.some((l) => l.by_hand)) return dropPaymentCashRow(db, paymentId, actorId, reason, { keepInExcel });
  if (wasApproved) await db.query("DELETE FROM payment_cash_checks WHERE payment_id = $1 AND decision IS DISTINCT FROM 'in_excel'", [paymentId]);
  if (!links.length) return null;
  const note = [`App payment ${paymentId} back with its earlier holder`, reason].filter(Boolean).join(": ").slice(0, 300);
  if (handoffIds.length) await takeOutOfMoves(db, paymentId, { handoffIds, actorId, note });
  await settleOwnDesk(db, paymentId, actorId, note);
  return null;
}

// her rows that may record the payment (alias p, its customer c): the customer's "Oil order" rows made in the app, 5 days either side, each
// with what is still free of it (its amount less what its links hold). The list offers the rows with something free.
const ROWS_NEAR_SQL = `
  SELECT e.id, to_char(e.entry_date, 'YYYY-MM-DD') AS date, e.amount_amd::float8 AS amount, e.info, e.origin, a.name AS account,
         (round(e.amount_amd) - round(COALESCE((SELECT SUM(l.amount_amd) FROM payment_cash_links l WHERE l.cash_entry_id = e.id), 0)))::float8 AS free
    FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND lower(k.name) = 'oil order'
    LEFT JOIN cash_accounts a ON a.id = e.account_id
   WHERE e.origin <> 'excel' AND e.amount_amd > 0
     AND e.entry_date BETWEEN (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date - ${MATCH_DAYS} AND (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date + ${MATCH_DAYS}
     AND (e.customer_id = p.customer_id OR (e.customer_id IS NULL AND NULLIF(btrim(c.erp_customer_id), '') IS NOT NULL AND btrim(e.erp_customer_id) = btrim(c.erp_customer_id)))`;
const CANDIDATES_SQL = `${ROWS_NEAR_SQL}
     AND round(e.amount_amd) > round(COALESCE((SELECT SUM(l.amount_amd) FROM payment_cash_links l WHERE l.cash_entry_id = e.id), 0))`;
// whole AMD everywhere the free part is decided (third review 2: 150,000.40 holding 100,000 + 50,000 is full)

/** A payment (alias `a`) held on the "Check with Cashflow" list: approved, her answer still open, no row linked yet. */
export const heldForCashflowCheckSql = (a) => `(${a}.status = 'approved'
    AND EXISTS (SELECT 1 FROM payment_cash_checks k WHERE k.payment_id = ${a}.id AND k.decision IS NULL)
    AND NOT EXISTS (SELECT 1 FROM payment_cash_links l WHERE l.payment_id = ${a}.id))`;
/** A payment (alias `a`) no Cashflow row holds yet: waiting for approval and not recorded, held for her check, or taken out by a person. */
export const waitingForCashflowSql = (a) => `(${a}.status IN ('pending', 'approved') AND NOT EXISTS (SELECT 1 FROM payment_cash_links l WHERE l.payment_id = ${a}.id)
    AND (${a}.status = 'pending' OR EXISTS (SELECT 1 FROM payment_cash_checks k WHERE k.payment_id = ${a}.id AND k.decision IS NULL)
         OR EXISTS (SELECT 1 FROM payment_cash_off f WHERE f.payment_id = ${a}.id)))`;
/** The same for alias p. */
export const HELD_FOR_CASHFLOW_CHECK_SQL = heldForCashflowCheckSql("p");
/** The customer's Cashflow rows that may hold a payment's money (alias p, its customer c): the "Check with Cashflow" candidates -- "Oil
 *  order" rows made in the app (hand-typed, bank, app), 5 days either side, with a part still free of links. Columns id, date, amount,
 *  info, origin, account, free. Plan X5a: team results net a customer's waiting payments against them (reports/teamActuals.js). */
export const CANDIDATE_ROWS_SQL = CANDIDATES_SQL;

// For a payment approved before the stop (reason before_stop): what the Excel itself holds for the customer around the day, shown to her as
// information only -- its Cash table rows and its cashflow lines (by the customer's ERP id or the payment's snapshot).
const EXCEL_NEAR_SQL = `
  SELECT 'cash' AS source, to_char(x.entry_date, 'YYYY-MM-DD') AS date, x.amount_amd::float8 AS amount
    FROM cash_entries x
   WHERE x.origin = 'excel' AND x.amount_amd > 0 AND btrim(x.erp_customer_id) IN (btrim(c.erp_customer_id), btrim(p.erp_customer_id_snapshot))
     AND x.entry_date BETWEEN (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date - 10 AND (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date + 20
  UNION ALL
  SELECT 'cashflow', to_char(f.cashflow_date, 'YYYY-MM-DD'), f.amount_amd::float8
    FROM erp_cashflow_lines f
   WHERE f.amount_amd > 0 AND btrim(f.erp_customer_id) IN (btrim(c.erp_customer_id), btrim(p.erp_customer_id_snapshot))
     AND f.cashflow_date BETWEEN (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date - 10 AND (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date + 20`;

/** The "Check with Cashflow" list: payments waiting for her answer, each with her candidate rows. */
export async function paymentChecks(db) {
  const { rows } = await db.query(
    `SELECT p.id, p.amount_amd::float8 AS amount, to_char(p.payment_date AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS date,
            p.customer_id, c.name AS customer_name, c.erp_customer_id, p.sales_manager_name_snapshot AS rep_name, k.reason,
            COALESCE((SELECT json_agg(x ORDER BY x.date, x.id) FROM (${CANDIDATES_SQL}) x), '[]') AS rows,
            CASE WHEN k.reason = 'before_stop' THEN COALESCE((SELECT json_agg(y ORDER BY y.date) FROM (${EXCEL_NEAR_SQL}) y), '[]') ELSE '[]' END AS excel
       FROM payment_cash_checks k JOIN payments p ON p.id = k.payment_id JOIN customers c ON c.id = p.customer_id
      WHERE k.decision IS NULL AND p.status = 'approved' AND NOT EXISTS (SELECT 1 FROM payment_cash_links l WHERE l.payment_id = p.id)
      ORDER BY p.payment_date, p.id`
  );
  return rows;
}

export class PaymentCheckError extends Error {
  constructor(status, message, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Her answer for one waiting payment, inside a transaction:
 *   'in_cashflow' + rowIds: these rows of hers hold the money (taken in the order given, up to what is free of each; together they must hold
 *                           the whole payment);
 *   'add_row': the app makes the payment's row now;
 *   'in_excel' (a payment approved before the stop only): the Excel already holds it, nothing is made.
 */
export async function decidePaymentCheck(db, paymentId, userId, { decision, rowIds = [] }) {
  // the payment first, then its check: the same order as an approval (payment_cash_row_ensure) -- third review 6
  await db.query("SELECT 1 FROM payments WHERE id = $1 FOR UPDATE", [paymentId]);
  const { rows: [k] } = await db.query(
    `SELECT k.payment_id, k.decision, k.reason, p.status, p.amount_amd::float8 AS amount FROM payment_cash_checks k JOIN payments p ON p.id = k.payment_id
      WHERE k.payment_id = $1 FOR UPDATE OF k`,
    [paymentId]
  );
  if (!k) throw new PaymentCheckError(404, "This payment is not waiting for a check");
  if (k.decision || k.status !== "approved") throw new PaymentCheckError(409, "This payment was already decided");
  if ((await db.query("SELECT 1 FROM payment_cash_links WHERE payment_id = $1", [paymentId])).rows.length) throw new PaymentCheckError(409, "This payment was already decided");
  if (decision === "add_row") {
    await db.query("UPDATE payment_cash_checks SET decision = 'add_row', decided_by = $2, decided_at = now() WHERE payment_id = $1", [paymentId, userId]);
    const { action } = await ensurePaymentCashRow(db, paymentId, userId, { force: true });
    if (action !== "created") throw new PaymentCheckError(409, "The row could not be made for this payment", action);
    return { action };
  }
  if (decision === "in_excel") {
    if (k.reason !== "before_stop") throw new PaymentCheckError(400, "Only a payment approved before the Excel stopped can be in the Excel");
    await db.query("UPDATE payment_cash_checks SET decision = 'in_excel', decided_by = $2, decided_at = now() WHERE payment_id = $1", [paymentId, userId]);
    return { action: "in_excel" };
  }
  if (decision !== "in_cashflow") throw new PaymentCheckError(400, "Choose an answer");
  const links = await linkRows(db, paymentId, k.amount, userId, rowIds);
  await db.query("UPDATE payment_cash_checks SET decision = 'in_cashflow', decided_by = $2, decided_at = now() WHERE payment_id = $1", [paymentId, userId]);
  return { action: "linked", rows: links };
}

/** A row somebody typed for exactly this payment (nothing else in it) gets the payment's corrected amount. false = there is no such row. */
export async function changeOwnRowAmount(db, paymentId, amount, actorId, reason) {
  const { rows } = await db.query(
    `SELECT l.cash_entry_id AS id, (e.origin = 'manual' AND round(e.amount_amd) = round(l.amount_amd) AND e.currency = 'AMD'
            AND NOT EXISTS (SELECT 1 FROM payment_cash_links o WHERE o.cash_entry_id = l.cash_entry_id AND o.payment_id <> l.payment_id)) AS own
       FROM payment_cash_links l JOIN cash_entries e ON e.id = l.cash_entry_id WHERE l.payment_id = $1`,
    [paymentId]
  );
  if (rows.length !== 1 || !rows[0].own) return false;
  const { id } = rows[0];
  const before = await rowOf(db, id, { lock: true });
  await db.query("UPDATE cash_entries SET amount = $2, amount_amd = $2, updated_at = now() WHERE id = $1", [id, amount]);
  await db.query("UPDATE payment_cash_links SET amount_amd = $2 WHERE payment_id = $1", [paymentId, amount]);
  await logEntry(db, id, "update", actorId, { before, after: await rowOf(db, id), note: `App payment ${paymentId} corrected: ${reason}`.slice(0, 300) });
  return true;
}

/** Her rows near the payment that may hold its money, for the question when somebody records it by hand. */
export async function rowsNearPayment(db, paymentId) {
  const { rows } = await db.query(`SELECT x.* FROM payments p JOIN customers c ON c.id = p.customer_id, LATERAL (${CANDIDATES_SQL}) x WHERE p.id = $1 ORDER BY x.date, x.id`, [paymentId]);
  return rows;
}
/** For money from before the stop: what the old Excel holds for the customer around the day, any amount. */
export async function excelNearPayment(db, paymentId) {
  const { rows } = await db.query(
    `SELECT DISTINCT y.date, y.amount FROM payments p JOIN customers c ON c.id = p.customer_id CROSS JOIN app_settings s, LATERAL (${EXCEL_NEAR_SQL}) y
      WHERE p.id = $1 AND s.id = 1 AND p.payment_date <= s.excel_stopped_at ORDER BY y.date`,
    [paymentId]
  );
  return rows;
}

/** The chosen rows hold this payment's money, up to what is free of each; together they must hold all of it. -> how many rows. The payment is locked. */
export async function linkRows(db, paymentId, amount, userId, rowIds, { byHand = false } = {}) {
  const ids = [...new Set((Array.isArray(rowIds) ? rowIds : []).map(Number))].filter(Number.isInteger);
  if (!ids.length) throw new PaymentCheckError(400, "Choose her row(s) that hold this payment");
  // the rows locked FIRST, then what is free of them read: two answers at once on one row never both take it (second review 2)
  await db.query("SELECT 1 FROM cash_entries WHERE id = ANY($1) ORDER BY id FOR UPDATE", [ids]);
  const { rows: near } = await db.query(
    `SELECT x.* FROM payments p JOIN customers c ON c.id = p.customer_id, LATERAL (${ROWS_NEAR_SQL}) x WHERE p.id = $1`,
    [paymentId]
  );
  const byId = new Map(near.map((c) => [c.id, c]));
  if (ids.some((id) => !byId.has(id))) throw new PaymentCheckError(400, "A chosen row is not one of this customer's rows around the payment day");
  if (ids.some((id) => Math.round(byId.get(id).free) <= 0)) throw new PaymentCheckError(409, "A chosen row already holds other payments in full", "row_used");
  let left = Math.round(amount);
  const links = [];
  for (const id of ids) {
    if (left <= 0) break;
    const take = Math.min(left, Math.round(byId.get(id).free));
    if (take > 0) links.push({ id, take });
    left -= take;
  }
  if (left > 0) throw new PaymentCheckError(400, `The chosen rows hold ${Math.round(amount) - left} of ${Math.round(amount)}`, "not_enough");
  for (const l of links) {
    const before = await rowOf(db, l.id);
    await db.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how, created_by, by_hand) VALUES ($1, $2, $3, 'confirmed', $4, $5)", [paymentId, l.id, l.take, userId, byHand]);
    await logEntry(db, l.id, "update", userId, { before, after: await rowOf(db, l.id), note: `Holds app payment ${paymentId} (${l.take})` });
  }
  return links.length;
}
