// Recording a payment in Cashflow by hand, and taking it out again (owner, 2026-12-28; docs/money-plan.md M2). Accountant, CEO and admin, at
// any time and any age. Recorded, it counts at once as collected money for pay, on the desk of whoever holds the cash (paymentCashRow.js,
// deskMoves.js). Taking it out never touches the payment itself: only its record in Cashflow goes, with a reason. Both are lines of the
// payment's history, and so of the audit library.
import { WORKBOOK_HAS_SQL } from "./paymentExcelMatch.js";
import { PaymentCheckError, decidePaymentCheck, dropPaymentCashRow, excelNearPayment, ensurePaymentCashRow, linkRows, rowsNearPayment } from "./paymentCashRow.js";
import { changeIn } from "./cashEntryStore.js";

const LINKED_SQL = "EXISTS (SELECT 1 FROM payment_cash_links rl WHERE rl.payment_id = p.id)";
/** Payment p is in the books: a Cashflow row records it, or the old Excel holds it. A row of the same sum nobody tied to it does not count: Record asks
 *  about it. Taken out by a person: not, whatever looks alike. */
export const RECORDED_SQL = `(${LINKED_SQL} OR (NOT EXISTS (SELECT 1 FROM payment_cash_off ro WHERE ro.payment_id = p.id) AND ${WORKBOOK_HAS_SQL}))`;
/** For the list and the card: recorded, and whether Cashflow (not the Excel) holds it, so that it can be taken out here. */
export const RECORDED_SELECT = `${RECORDED_SQL} AS recorded, ${LINKED_SQL} AS cash_linked`;

// The desk a recorded payment stands on now (its last desk-to-desk move, else its row's own), its rows, and whether each one is only its own.
async function recordOf(db, paymentId) {
  const { rows } = await db.query(
    `SELECT l.cash_entry_id AS id, l.how, l.by_hand, l.created_at, u.name AS by_name, e.origin, e.sales_rep, to_char(e.entry_date, 'YYYY-MM-DD') AS date, l.amount_amd::float8 AS amount,
            a.name AS own_desk,
            (SELECT ma.name FROM cash_desk_move_items i JOIN cash_desk_moves m ON m.id = i.move_id JOIN cash_accounts ma ON ma.id = m.to_account
              WHERE i.payment_id = l.payment_id AND l.how = 'app' ORDER BY m.id DESC LIMIT 1) AS moved_desk,
            (e.origin IN ('app', 'manual') AND round(e.amount_amd) = round(l.amount_amd)
              AND NOT EXISTS (SELECT 1 FROM payment_cash_links o WHERE o.cash_entry_id = l.cash_entry_id AND o.payment_id <> l.payment_id)) AS goes
       FROM payment_cash_links l JOIN cash_entries e ON e.id = l.cash_entry_id LEFT JOIN cash_accounts a ON a.id = e.account_id LEFT JOIN users u ON u.id = l.created_by
      WHERE l.payment_id = $1 ORDER BY l.cash_entry_id`,
    [paymentId]
  );
  return rows.map(({ own_desk, moved_desk, ...r }) => ({ ...r, desk: moved_desk ?? own_desk }));
}

const excelStopped = async (db) => (await db.query("SELECT excel_stopped_at IS NOT NULL AS on FROM app_settings WHERE id = 1")).rows[0]?.on === true;

/** What the payment's card shows about its record. */
export async function recordingOf(db, payment, mayRecord) {
  const rows = payment.cash_linked ? await recordOf(db, payment.id) : [];
  return {
    recorded_desk: [...new Set(rows.map((r) => r.desk).filter(Boolean))].join(", ") || null,
    recorded_at: rows[0]?.created_at ?? null,
    recorded_by_name: rows[0]?.by_name ?? null,
    can_record: mayRecord && !payment.recorded && payment.status !== "rejected" && (await excelStopped(db)),
    can_unrecord: mayRecord && rows.length > 0,
  };
}

async function lockPayment(db, id) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('payments_books_track'))"); // the books track must not match it meanwhile
  const { rows: [p] } = await db.query("SELECT * FROM payments WHERE id = $1 FOR UPDATE", [id]);
  if (!p) throw new PaymentCheckError(404, "Payment not found");
  return p;
}
const addHistory = (db, p, reason, userId) =>
  db.query("INSERT INTO payment_status_history (payment_id, old_status, new_status, reason, changed_by) VALUES ($1, $2, $2, $3, $4)", [p.id, p.status, reason, userId]);

/**
 * Inside a transaction. -> { action, desk }. Other Cashflow rows of the customer around the day may be the same money typed by hand: then
 * nothing is saved and the error (409 "held") carries them; the answer comes with the next call: 'add_row', or 'in_cashflow' + rowIds.
 */
export async function recordPayment(db, { paymentId, userId, answer = null, rowIds = [] }) {
  const p = await lockPayment(db, paymentId);
  if (p.status === "rejected") throw new PaymentCheckError(409, "A rejected payment is not recorded", "rejected");
  if (!(await excelStopped(db))) throw new PaymentCheckError(409, "The Excel is still in charge: it records the payments", "excel_live");
  if ((await db.query("SELECT 1 FROM payment_cash_links WHERE payment_id = $1", [p.id])).rows.length) throw new PaymentCheckError(409, "This payment is already recorded", "recorded");
  const { rows: [check] } = await db.query("SELECT decision FROM payment_cash_checks WHERE payment_id = $1", [p.id]);
  let action;
  if (answer === "in_cashflow") {
    if (check && !check.decision && p.status === "approved") ({ action } = await decidePaymentCheck(db, p.id, userId, { decision: answer, rowIds }));
    else {
      await linkRows(db, p.id, Number(p.amount_amd), userId, rowIds, { byHand: true });
      action = "linked";
    }
  } else {
    // the Excel holds it: the same rule as the card's "Recorded" (one rule: the button is never offered and then refused)
    const { rows: [{ held }] } = await db.query(`SELECT ${WORKBOOK_HAS_SQL} AS held FROM payments p WHERE p.id = $1`, [p.id]);
    if (held) throw new PaymentCheckError(409, "The Excel already holds this payment", "in_excel");
    // money from before the stop: the Excel may hold it under another day or amount, or for another payment of the same sum -- whatever it has
    // of this customer around the day is shown, and the person answers
    const excel = answer ? [] : await excelNearPayment(db, p.id);
    const ask = (rows) => Object.assign(new PaymentCheckError(409, "Cashflow has other rows of this customer around that day", "held"), { rows, excel });
    if (excel.length) throw ask(await rowsNearPayment(db, p.id));
    ({ action } = await ensurePaymentCashRow(db, p.id, userId, { byHand: true, force: answer === "add_row" }));
    if (action === "held") {
      const near = await rowsNearPayment(db, p.id);
      if (near.length) throw ask(near);
      // it only waited for a person's word (approved just before the stop), and nothing looks like it: this is that word
      ({ action } = await ensurePaymentCashRow(db, p.id, userId, { byHand: true, force: true }));
    }
    if (action === "in_excel" || action === "not_eligible") throw new PaymentCheckError(409, "The Excel already holds this payment", "in_excel");
    if (action !== "created" && action !== "adopted") throw new PaymentCheckError(409, "The row could not be made for this payment", action);
    if (check && !check.decision) await db.query("UPDATE payment_cash_checks SET decision = 'add_row', decided_by = $2, decided_at = now() WHERE payment_id = $1", [p.id, userId]);
  }
  await db.query("UPDATE payment_cash_links SET by_hand = true WHERE payment_id = $1", [p.id]);
  await db.query("DELETE FROM payment_cash_off WHERE payment_id = $1", [p.id]);
  const [row] = await recordOf(db, p.id);
  await addHistory(db, p, `Recorded in Cashflow: ${row?.desk ?? "-"}`, userId);
  return { action, desk: row?.desk ?? null };
}

/** What taking it out would change, for the warning: the desk, the amount, and the collected money of the rep in that month. */
export async function unrecordPreview(db, paymentId) {
  const { rows: [p] } = await db.query("SELECT id, amount_amd::float8 AS amount, status FROM payments WHERE id = $1", [paymentId]);
  if (!p) throw new PaymentCheckError(404, "Payment not found");
  const rows = await recordOf(db, paymentId);
  if (!rows.length) throw new PaymentCheckError(409, "This payment is not recorded in Cashflow", "not_recorded");
  const gone = rows.filter((r) => r.goes).reduce((s, r) => s + r.amount, 0);
  const { sales_rep: rep, date } = rows[0];
  const { rows: [m] } = rep
    ? await db.query(
        `SELECT COALESCE(SUM(e.amount_amd), 0)::float8 AS amd FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND lower(k.name) = 'oil order'
          WHERE e.sales_rep = $1 AND e.entry_date >= date_trunc('month', $2::date) AND e.entry_date < date_trunc('month', $2::date) + interval '1 month'`,
        [rep, date]
      )
    : { rows: [null] };
  return {
    amount: p.amount, status: p.status, desk: [...new Set(rows.map((r) => r.desk).filter(Boolean))].join(", ") || null, date,
    stays: rows.some((r) => !r.goes), // a bank row, or one that holds other money too: it stays in Cashflow, only no longer tied to this payment
    rep, month: date.slice(0, 7), collected_before: m?.amd ?? null, collected_after: m ? m.amd - gone : null,
  };
}

/** Inside a transaction. `amount`: what the warning showed. -> { desk } */
export async function unrecordPayment(db, { paymentId, userId, reason, amount = null }) {
  const why = String(reason ?? "").trim().slice(0, 300);
  if (why.length < 3) throw new PaymentCheckError(400, "Write why it is taken out of Cashflow", "reason_required");
  const p = await lockPayment(db, paymentId);
  if (amount !== null && Math.round(Number(amount)) !== Math.round(Number(p.amount_amd))) throw new PaymentCheckError(409, "The amount changed meanwhile: look at the payment again", "changed");
  const rows = await recordOf(db, p.id);
  if (!rows.length) throw new PaymentCheckError(409, "This payment is not recorded in Cashflow", "not_recorded");
  await dropPaymentCashRow(db, p.id, userId, why);
  // a row typed by hand for exactly this payment goes too: the money must leave Cashflow, not only the tie between them
  for (const r of rows) if (r.goes && r.how !== "app") await changeIn(db, r.id, "delete", null, userId, "delete", `App payment ${p.id} taken out of Cashflow: ${why}`.slice(0, 300), { paymentRowOk: true });
  // approved: nothing may put it back by itself. Still waiting: the approval of its cash records it again, as for any other payment.
  if (p.status === "approved") await db.query("INSERT INTO payment_cash_off (payment_id, reason, by_id) VALUES ($1, $2, $3) ON CONFLICT (payment_id) DO UPDATE SET reason = EXCLUDED.reason, by_id = EXCLUDED.by_id, at = now()", [p.id, why, userId]);
  await addHistory(db, p, `Taken out of Cashflow (${rows[0].desk ?? "-"}): ${why}`, userId);
  return { desk: rows[0].desk ?? null };
}
