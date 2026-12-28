// Correcting a cash hand-over after a mistake (owner, 2026-12-27), admin only, always with a note; nothing is erased, every hand-over
// touched keeps a line in cash_handoff_corrections. Inside the caller's transaction (routes/cashHandoffs.js), which tells people after it.
//
//   one payment in it:  amount         its real amount (only a part was collected, a typing mistake)
//                       not_collected  no money was taken: the payment is refused, the customer owes it again
//                       not_handed     collected, but never given on: it leaves THIS hand-over (and any later one) and is back with its sender
//   the whole of it:    undo           confirmed by mistake: it waits for its receiver again
//
// A payment travels through several hand-overs (rep -> director -> accountant): a corrected amount or an uncollected payment reaches EVERY live one, so their totals,
// the counted amount, an open shortfall and the cash sheet keep saying the same thing. Custody then follows what is true.
import { changeOwnRowAmount, dropPaymentCashRow, ensurePaymentCashRow, takeBackInCashflow } from "./paymentCashRow.js";
import { WORKBOOK_HAS_SQL } from "./paymentExcelMatch.js";
import { correctsCashHandoffs } from "../shared/roles.js";
import { addEvent } from "./payments2/service.js";

export const PAYMENT_CORRECTIONS = ["amount", "not_collected", "not_handed"];

export class CorrectionError extends Error {
  constructor(status, message, code = null, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const note = (db, r) =>
  db.query(
    `INSERT INTO cash_handoff_corrections (handoff_id, payment_id, action, old_amd, new_amd, customer_name, reason, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [r.handoffId ?? null, r.paymentId ?? null, r.action, r.oldAmd ?? null, r.newAmd ?? null, r.customerName ?? null, r.reason, r.userId]
  );

const history = (db, paymentId, from, to, reason, userId) =>
  db.query("INSERT INTO payment_status_history (payment_id, old_status, new_status, reason, changed_by) VALUES ($1, $2, $3, $4, $5)", [paymentId, from, to, reason, userId]);

// How a shortfall closed by a correction (nobody paid it in) is told from one a person closed: only the first may open again.
const AUTO_CLOSED = "Hand-over corrected: ";
const closeShortfall = (db, handoffId, { reason, userId }) =>
  db.query("UPDATE cash_shortfalls SET status = 'written_off', closed_by = $2, closed_at = now(), close_note = $3 WHERE handoff_id = $1 AND status = 'open'", [handoffId, userId, AUTO_CLOSED + reason]);

// The sheet no longer stands. One the accounting group already has is called back there, so nobody enters its rows; the next confirmation
// makes a new sheet with a new number.
async function voidSheet(db, handoffId, reason) {
  const { rows } = await db.query("DELETE FROM cash_sheets WHERE handoff_id = $1 RETURNING id, (posted_at IS NOT NULL OR was_posted) AS posted, total_amd", [handoffId]);
  for (const s of rows.filter((r) => r.posted)) {
    const title = `Կանխիկի օրաթերթ №${s.id}`;
    // no ref_id: orders/orderGroupPost.js reads every ref_id as an order
    await db.query("INSERT INTO group_posts (kind, title, text) VALUES ('cash_sheet_void', $1, $2)", [
      title, `❌ ${title} ՉԵՂԱՐԿՎԵԼ Է · ${Math.round(Number(s.total_amd)).toLocaleString("en-US")} AMD\nԴրա տողերը մի՛ գրանցեք, իսկ եթե գրանցված են՝ հանեք։\nՊատճառ՝ ${reason}`,
    ]);
  }
}

// The hand-over after its payments changed: its total, what was counted, an open shortfall and the cash sheet.
async function settleHandoff(db, h, { reason, userId }) {
  const { rows: [now] } = await db.query(
    "SELECT COUNT(*)::int AS n, COALESCE(SUM(p.amount_amd), 0)::float8 AS amd FROM cash_handoff_items i JOIN payments p ON p.id = i.payment_id WHERE i.handoff_id = $1",
    [h.id]
  );
  if (!now.n) {
    // nothing left in it: refused, with the total it had
    await db.query("UPDATE cash_handoffs SET status = 'rejected', rejected_by = $2, rejected_at = now(), rejection_reason = $3 WHERE id = $1", [h.id, userId, reason]);
    await voidSheet(db, h.id, reason);
    await closeShortfall(db, h.id, { reason, userId });
    return;
  }
  const before = Math.round(Number(h.amount_amd));
  const after = Math.round(now.amd);
  // no difference was counted (no note of one): the count follows the corrected total. A counted difference is what lay on the table: it
  // stays whatever is corrected, and the shortfall is what is still missing of the corrected total.
  const counted = h.counted_amd === null ? null : h.discrepancy_note === null ? after : Math.round(Number(h.counted_amd));
  await db.query("UPDATE cash_handoffs SET amount_amd = $2, counted_amd = $3 WHERE id = $1", [h.id, now.amd, counted]);
  // an Excel Balance pair matched the OLD total: the corrected hand-over is free for the pair of its new one, else the sync would look for
  // other cash of that amount (excelBalanceHandoffs.js; the old pair itself stays settled)
  if (after !== before) await db.query("UPDATE excel_balance_links SET handoff_id = NULL WHERE handoff_id = $1", [h.id]);
  if (h.status !== "confirmed") return;
  const short = counted === null ? 0 : after - counted;
  const { rows: [had] } = await db.query("SELECT status, amount_amd::float8 AS amd, close_note FROM cash_shortfalls WHERE handoff_id = $1 FOR UPDATE", [h.id]);
  const settledByPerson = had && had.status !== "open" && !String(had.close_note ?? "").startsWith(AUTO_CLOSED);
  if (settledByPerson) {
    // paid in (or written off) by a person: that part is settled. More missing than that has no line of its own here, so it is said, not lost
    if (short > Math.round(had.amd)) {
      throw new CorrectionError(409, `${(short - Math.round(had.amd)).toLocaleString("en-US")} AMD would be missing, but this hand-over's shortfall was already closed: record the payment again`, "shortfall_closed");
    }
  } else if (short > 0) {
    await db.query(
      `INSERT INTO cash_shortfalls (handoff_id, user_id, amount_amd, note) VALUES ($1, $2, $3, $4)
       ON CONFLICT (handoff_id) DO UPDATE SET amount_amd = EXCLUDED.amount_amd, status = 'open', closed_by = NULL, closed_at = NULL, close_note = NULL`,
      [h.id, h.from_user_id, short, reason]
    );
  } else await closeShortfall(db, h.id, { reason, userId });
  // the accounting group has the old numbers: the sheet goes out again, marked as corrected (cashSheets.js), and is to be recorded again
  // (it closes by itself when the Excel has the new numbers)
  await db.query(
    `UPDATE cash_sheets SET total_amd = $2, counted_amd = $3, item_count = $4, was_posted = was_posted OR posted_at IS NOT NULL, posted_at = NULL, post_attempts = 0, last_post_error = NULL,
            recorded_at = NULL, recorded_by = NULL, recorded_auto = false WHERE handoff_id = $1`,
    [h.id, now.amd, counted ?? after, now.n]
  );
}

// The payment gets its real amount, with everything that copies it: its Cashflow row, the books track's copy and links, the visit or the
// delivery it was collected at (cash reconciliation and team reports read those), and a customer check call not made yet. What was written
// first stays in the payment's history.
async function setAmount(db, payment, { amount, inExcel, reason, userId }) {
  const old = Number(payment.amount_amd);
  if (!Number.isInteger(amount) || amount <= 0 || amount >= 10_000_000_000) throw new CorrectionError(400, "Write the real amount");
  if (amount === old) throw new CorrectionError(400, "The amount is the same");
  // the Excel holds this payment with the OLD amount until the accountant corrects it there. That it is in the Excel stays written on the
  // payment (approved_from_erp), else the live debt would take the new amount off on top of the old one, and a later approval would book it
  // in Cashflow a second time. It keeps the old row (erp_match_key) while the workbook has it, so no other payment is approved from it; the
  // sync moves it to the corrected row (erp/erpAutoMatch.js).
  const held = Boolean(inExcel); // also while it still waits for approval (two payments booked as one Excel row)
  // recorded in Cashflow: the row is made again with the real amount, on the desk of whoever has the cash; taken out by a person: stays out.
  // A row the accountant typed for exactly this payment gets the real amount itself. One shared with other money (or from the bank) is only
  // untied: recordAgain says so
  const { rows: [recorded] } = await db.query("SELECT bool_or(by_hand) AS by_hand, bool_or(how = 'app') AS by_app FROM payment_cash_links WHERE payment_id = $1 HAVING count(*) > 0", [payment.id]);
  const inPlace = Boolean(recorded) && !recorded.by_app && (await changeOwnRowAmount(db, payment.id, amount, userId, reason));
  if (!inPlace) await dropPaymentCashRow(db, payment.id, userId, reason, { keepOff: true });
  await db.query(
    "UPDATE payments SET amount_amd = $2, approved_from_erp = $3, erp_match_key = CASE WHEN $3 THEN erp_match_key END WHERE id = $1",
    [payment.id, amount, held]
  );
  let recordAgain = false;
  if (!inPlace && (payment.status === "approved" || recorded)) {
    const { action } = await ensurePaymentCashRow(db, payment.id, userId, { byHand: Boolean(recorded?.by_hand), force: Boolean(recorded?.by_app) });
    recordAgain = Boolean(recorded) && !["created", "adopted", "exists"].includes(action);
  }
  const visit = /^checkin-(\d+)$/.exec(payment.client_ref ?? "");
  if (visit) await db.query("UPDATE checkins SET amount_collected_amd = $2 WHERE id = $1 AND amount_collected_amd IS NOT NULL", [Number(visit[1]), amount]);
  await db.query(
    `UPDATE pod_records SET amount_collected_amd = $2, new_balance_after_amd = new_balance_after_amd + amount_collected_amd - $2
     WHERE payment_id = $1 AND amount_collected_amd IS NOT NULL`,
    [payment.id, amount]
  );
  await db.query("UPDATE fraud_spot_checks SET amount_amd = $2 WHERE payment_id = $1 AND status IN ('todo', 'no_answer')", [payment.id, amount]);
  const { rows: copies } = await db.query("SELECT id FROM customer_payments WHERE legacy_payment_id = $1 AND voided_at IS NULL FOR UPDATE", [payment.id]);
  for (const { id } of copies) {
    await db.query("DELETE FROM payment_book_links WHERE payment_id = $1", [id]);
    await db.query("DELETE FROM payment_allocations WHERE payment_id = $1", [id]);
    await db.query("UPDATE customer_payments SET amount_amd = $2, books_state = 'open', books_note = NULL, updated_at = now() WHERE id = $1", [id, amount]);
    await addEvent(db, id, userId, "amount_corrected", { from: old, to: amount, reason });
  }
  return { recordAgain };
}

/** -> { payment, handoffs, inExcel, leftApproved } */
export async function correctPayment(db, { handoffId, paymentId, action, amount, reason, userId }) {
  if (!PAYMENT_CORRECTIONS.includes(action)) throw new CorrectionError(400, "Choose what to correct");
  // the books track (payments2) must not match the payment's copy while its amount changes
  await db.query("SELECT pg_advisory_xact_lock(hashtext('payments_books_track'))");
  // hand-overs first, then the payment: the order a confirmation locks them in
  let { rows: handoffs } = await db.query(
    `SELECT h.* FROM cash_handoffs h WHERE h.status <> 'rejected' AND h.id IN (SELECT handoff_id FROM cash_handoff_items WHERE payment_id = $1) ORDER BY h.id FOR UPDATE`,
    [paymentId]
  );
  if (!handoffs.some((h) => h.id === handoffId)) throw new CorrectionError(404, "This payment is not in this hand-over");
  const { rows: [payment] } = await db.query("SELECT * FROM payments WHERE id = $1 FOR UPDATE", [paymentId]);
  // handed on in the moment between the two locks: its new hand-over is not in the list above
  const { rows: now } = await db.query("SELECT h.id FROM cash_handoffs h JOIN cash_handoff_items i ON i.handoff_id = h.id WHERE i.payment_id = $1 AND h.status <> 'rejected'", [paymentId]);
  if (now.length !== handoffs.length) throw new CorrectionError(409, "This cash was handed on just now: open the hand-over again", "changed");
  if (payment.status === "rejected") throw new CorrectionError(409, "This payment was already rejected");
  const { rows: [{ in_excel: inExcel, stopped }] } = await db.query(`SELECT ${WORKBOOK_HAS_SQL} AS in_excel, (SELECT excel_stopped_at IS NOT NULL FROM app_settings WHERE id = 1) AS stopped FROM payments p WHERE p.id = $1`, [paymentId]);
  // the workbook can no longer be corrected and its balance already took this money off the customer's debt: changing only the app's record
  // would leave the debt wrong with nobody told. The accountant's Cashflow takes the difference.
  if (inExcel && stopped && action !== "not_handed") {
    throw new CorrectionError(409, "The Excel already holds this payment and has stopped: the accountant enters the difference in Cashflow instead", "in_stopped_excel");
  }
  const old = Number(payment.amount_amd);
  let status = payment.status;

  let recordAgain = false;
  if (action === "amount") {
    ({ recordAgain } = await setAmount(db, payment, { amount, inExcel, reason, userId }));
  } else if (action === "not_collected") {
    status = "rejected";
    await dropPaymentCashRow(db, paymentId, userId, reason);
    await db.query(
      `UPDATE payments SET status = 'rejected', rejected_by = $2, rejected_at = now(), rejection_reason = $3, approved_by = NULL, approved_at = NULL, approved_from_erp = false,
              erp_match_key = NULL, pending_handoff_id = NULL, current_holder_id = sales_manager_id WHERE id = $1`,
      [paymentId, userId, reason]
    );
  } else {
    // the notes never left the sender of THIS hand-over; the ones before it stand (they were handed over and counted). What the Excel approved stays approved, what a person received by this chain does not
    const { rows: [flag] } = await db.query("SELECT 1 FROM cash_handoff_items WHERE payment_id = $1 AND closing_flagged LIMIT 1", [paymentId]);
    const byExcel = Boolean(payment.approved_from_erp) && !flag; // flagged only by closing the hand-over as old: taken back with it
    if (!byExcel) status = "pending";
    // "later" by when it was sent, not by its number: a returned hand-over sent again keeps its old number
    const here = handoffs.find((h) => h.id === handoffId);
    handoffs = handoffs.filter((h) => h.id === handoffId || h.submitted_at > here.submitted_at);
    await db.query(
      `UPDATE payments SET status = $2, approved_by = NULL, approved_at = CASE WHEN $2 = 'approved' THEN approved_at END, pending_handoff_id = NULL, current_holder_id = $3, approved_from_erp = $4 WHERE id = $1`,
      [paymentId, status, here.from_user_id, byExcel]
    );
    await takeBackInCashflow(db, paymentId, userId, reason, { handoffIds: handoffs.map((h) => h.id), wasApproved: status === "pending" && payment.status === "approved" });
  }
  const said = action === "amount" ? `Amount corrected: ${Math.round(old)} -> ${amount}. ${reason}` : action === "not_collected" ? `Not collected: ${reason}` : `Not handed over: ${reason}`;
  await history(db, paymentId, payment.status, status, said, userId);

  if (action !== "amount") await db.query("DELETE FROM cash_handoff_items WHERE payment_id = $1 AND handoff_id = ANY($2::int[])", [paymentId, handoffs.map((h) => h.id)]);
  for (const h of handoffs) {
    await note(db, { handoffId: h.id, paymentId, action, oldAmd: old, newAmd: action === "amount" ? amount : null, customerName: payment.customer_name_snapshot, reason, userId });
    await settleHandoff(db, h, { reason, userId });
  }
  // inExcel = "correct it in the Excel too": never for a returned payment -- the customer paid what the Excel says, only the cash is elsewhere
  return { payment, handoffs, recordAgain, inExcel: inExcel && action !== "not_handed", leftApproved: payment.status === "approved" && status !== "approved" ? [paymentId] : [] };
}

/** Several payments that do not belong to this hand-over, in one go with one note: all of them go back, or none. -> the same shape */
export async function returnPayments(db, { handoffId, paymentIds, reason, userId }) {
  const ids = [...new Set((Array.isArray(paymentIds) ? paymentIds : []).map(Number))].sort((a, b) => a - b);
  if (!ids.length || ids.length > 500 || ids.some((id) => !Number.isInteger(id))) throw new CorrectionError(400, "Choose the payments to return");
  const out = { payment: null, returned: 0, returnedAmd: 0, collectors: [], handoffs: [], inExcel: false, leftApproved: [] };
  for (const paymentId of ids) {
    const one = await correctPayment(db, { handoffId, paymentId, action: "not_handed", reason, userId });
    out.returned += 1;
    out.returnedAmd += Number(one.payment.amount_amd);
    out.collectors.push(one.payment.sales_manager_id);
    out.handoffs.push(...one.handoffs);
    out.leftApproved.push(...one.leftApproved);
  }
  return out;
}

/** The confirmation was a mistake: the hand-over waits for its receiver again, the cash is back with its sender. -> the same shape */
export async function undoConfirmation(db, { handoffId, reason, userId }) {
  const { rows: [h] } = await db.query("SELECT * FROM cash_handoffs WHERE id = $1 FOR UPDATE", [handoffId]);
  if (!h) throw new CorrectionError(404, "Handoff not found");
  if (h.status !== "confirmed") throw new CorrectionError(409, "Only a confirmed hand-over can be undone");
  const { rows: payments } = await db.query(
    "SELECT p.*, i.closing_flagged FROM payments p JOIN cash_handoff_items i ON i.payment_id = p.id WHERE i.handoff_id = $1 AND p.status <> 'rejected' ORDER BY p.id FOR UPDATE OF p",
    [handoffId]
  );
  const { rows: [later] } = await db.query(
    `SELECT h.id FROM cash_handoffs h JOIN cash_handoff_items i ON i.handoff_id = h.id
     WHERE i.payment_id = ANY($1::int[]) AND h.id <> $2 AND h.submitted_at > $3 AND h.status <> 'rejected' ORDER BY h.submitted_at DESC LIMIT 1`,
    [payments.map((p) => p.id), handoffId, h.submitted_at]
  );
  if (later) throw new CorrectionError(409, `This cash was handed on in hand-over #${later.id}: undo that one first`, "handed_on", { handoff_id: later.id });
  if (payments.some((p) => p.current_holder_id !== h.to_user_id)) throw new CorrectionError(409, "Some of this cash is no longer with the receiver: correct its payments one by one", "moved_on");
  const { rows: [short] } = await db.query("SELECT id, status, close_note FROM cash_shortfalls WHERE handoff_id = $1 FOR UPDATE", [handoffId]);
  if (short && short.status !== "open" && !String(short.close_note ?? "").startsWith(AUTO_CLOSED)) throw new CorrectionError(409, "The shortfall of this hand-over was already closed: correct its payments one by one", "shortfall_closed");
  if (short) await db.query("DELETE FROM cash_shortfalls WHERE id = $1", [short.id]);
  await voidSheet(db, handoffId, reason);
  await db.query(
    "UPDATE cash_handoffs SET status = 'pending', confirmed_by = NULL, confirmed_at = NULL, counted_amd = NULL, discrepancy_note = NULL, confirm_note = NULL, from_excel = false, closed_old = false WHERE id = $1",
    [handoffId]
  );
  const leftApproved = [];
  for (const p of payments) {
    // approved because a person received it: not received any more. Approved by the Excel: the books still have it.
    const byExcel = p.approved_from_erp && !p.closing_flagged; // flagged only by closing it as old (oldHandoffs.js): taken back with it
    const status = p.status === "approved" && !byExcel ? "pending" : p.status;
    if (status !== p.status) {
      await history(db, p.id, p.status, status, `Hand-over #${handoffId} confirmation undone: ${reason}`, userId);
      leftApproved.push(p.id);
    }
    await db.query(
      "UPDATE payments SET status = $2, approved_by = NULL, approved_at = CASE WHEN $2 = 'approved' THEN approved_at END, current_holder_id = $3, pending_handoff_id = $4, approved_from_erp = $5 WHERE id = $1",
      [p.id, status, h.from_user_id, handoffId, byExcel]
    );
    await takeBackInCashflow(db, p.id, userId, reason, { handoffIds: [handoffId], wasApproved: status !== p.status });
  }
  await db.query("UPDATE cash_handoff_items SET closing_flagged = false WHERE payment_id = ANY($1::int[])", [payments.map((p) => p.id)]);
  await note(db, { handoffId, action: "undo", oldAmd: Number(h.amount_amd), reason, userId });
  return { payment: null, handoffs: [h], inExcel: false, leftApproved };
}

/**
 * Why this person may not correct the amount now, or null. The one who collected the money, while it is still with him and in no waiting
 * hand-over (owner, 2026-12-27) -- and only what he recorded himself: a sum his director or the accountant wrote down for him is not his to
 * lower. Admin whoever holds it. What the Excel holds already is admin's: the workbook has to change too. Cash
 * somebody received is corrected in its hand-over (correctPayment). payment: with OWN_AMOUNT_SELECT.
 */
export const OWN_AMOUNT_SELECT = `${WORKBOOK_HAS_SQL} AS in_workbook, EXISTS (SELECT 1 FROM payment_cash_links ol WHERE ol.payment_id = p.id) AS cash_linked,
  EXISTS (SELECT 1 FROM cash_handoff_items oi JOIN cash_handoffs oh ON oh.id = oi.handoff_id WHERE oi.payment_id = p.id AND oh.status = 'confirmed') AS in_confirmed,
  (SELECT excel_stopped_at IS NOT NULL FROM app_settings WHERE id = 1) AS excel_stopped`;
export function ownAmountBlock(payment, user) {
  const admin = correctsCashHandoffs(user.role);
  if (!admin && !(payment.sales_manager_id === user.id && payment.current_holder_id === user.id)) return { status: 403, error: "Only the person who collected this money can correct it while he still has it", code: "not_yours" };
  if (!admin && payment.created_by !== user.id) return { status: 403, error: "Somebody else recorded this payment: ask admin to correct it", code: "recorded_by_other" };
  if (payment.pending_handoff_id) return { status: 409, error: "It is in a hand-over waiting for approval: take the hand-over back first", code: "in_handover" };
  if (payment.status === "rejected" || payment.approved_by || (payment.status === "approved" && !payment.approved_from_erp)) return { status: 409, error: "This money was already received or the payment was refused", code: "received" };
  // its hand-over, count and cash sheet have the old amount: corrected there, all of them together
  if (payment.in_confirmed) return { status: 409, error: "It went through an approved hand-over: admin corrects it there", code: "in_confirmed" };
  if (payment.cash_linked && !admin) return { status: 409, error: "This payment is already recorded in Cashflow: ask admin to correct it", code: "recorded" };
  if (payment.in_workbook && !admin) return { status: 409, error: "The Excel already has this payment: ask admin to correct it", code: "in_excel" };
  if (payment.in_workbook && payment.excel_stopped) return { status: 409, error: "The Excel already holds this payment and has stopped: the accountant enters the difference in Cashflow instead", code: "in_stopped_excel" };
  return null;
}

/** The amount of a payment still with its collector. Returned hand-overs it is in show the new sum at once. -> { payment, old, inExcel } */
export async function correctOwnAmount(db, { paymentId, amount, reason, user }) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('payments_books_track'))");
  // hand-overs first, then the payment (the lock order of a confirmation); whatever their status: one being returned at this very moment is
  // waited for, and is then read as returned (Codex on #842)
  const { rows: handoffs } = await db.query(
    `SELECT h.* FROM cash_handoffs h WHERE h.id IN (SELECT handoff_id FROM cash_handoff_items WHERE payment_id = $1) ORDER BY h.id FOR UPDATE`,
    [paymentId]
  );
  const { rows: [payment] } = await db.query(`SELECT p.*, ${OWN_AMOUNT_SELECT} FROM payments p WHERE p.id = $1 FOR UPDATE OF p`, [paymentId]);
  if (!payment) throw new CorrectionError(404, "Payment not found");
  const blocked = ownAmountBlock(payment, user);
  if (blocked) throw new CorrectionError(blocked.status, blocked.error, blocked.code);
  const returned = handoffs.filter((h) => h.status === "rejected" && !h.deleted_at);
  const old = Number(payment.amount_amd);
  await setAmount(db, payment, { amount, inExcel: payment.in_workbook, reason, userId: user.id });
  await history(db, paymentId, payment.status, payment.status, `Amount corrected: ${Math.round(old)} -> ${amount}. ${reason}`, user.id);
  const line = { paymentId, action: "amount", oldAmd: old, newAmd: amount, customerName: payment.customer_name_snapshot, reason, userId: user.id };
  if (!returned.length) await note(db, line);
  for (const h of returned) {
    // sent again meanwhile: the payment would be inside it, and refused above
    await note(db, { ...line, handoffId: h.id });
    await settleHandoff(db, h, { reason, userId: user.id });
  }
  return { payment, old, inExcel: Boolean(payment.in_workbook) };
}
