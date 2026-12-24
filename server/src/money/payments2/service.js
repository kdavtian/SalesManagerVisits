// Shared rules of the redesigned payments (owner, 2026-11-02): the cutover date, the history trail, and voiding.
import { pool } from "../../db/pool.js";
import { canVoidCountedPayment } from "../../shared/roles.js";

export async function getCutover(db = pool) {
  const { rows } = await db.query("SELECT to_char(payments_cutover, 'YYYY-MM-DD') AS d FROM app_settings WHERE id = 1");
  return rows[0]?.d ?? "2026-11-01";
}

// One books-track run at a time (the 10-minute job, the admin's "run now", the run right after an Excel push): two overlapping runs could
// book the same payment twice or reopen one the other just booked. Waits for a run in progress, then runs `fn(client)` with the
// connection that holds the lock: the run's own queries go through it, so waiters holding connections cannot starve the lock holder.
export async function withBooksLock(fn, db = pool) {
  const lock = await db.connect();
  try {
    await lock.query("SELECT pg_advisory_lock(hashtext('payments_books_track'))");
    try {
      return await fn(lock);
    } finally {
      await lock.query("SELECT pg_advisory_unlock(hashtext('payments_books_track'))").catch(() => {});
    }
  } finally {
    lock.release();
  }
}

export async function isLive(db = pool) {
  const { rows } = await db.query("SELECT payments_v2_live FROM app_settings WHERE id = 1");
  return Boolean(rows[0]?.payments_v2_live);
}

export function addEvent(db, paymentId, actorId, kind, detail = {}) {
  return db.query("INSERT INTO customer_payment_events (payment_id, actor_id, kind, detail) VALUES ($1, $2, $3, $4)", [paymentId, actorId, kind, JSON.stringify(detail)]);
}

/**
 * Void a payment (a mistake): it stays in the history with the reason, it no longer counts anywhere, and the Excel rows it used are free
 * again. Owner's answer 7: once the cash is counted (or for a card / bank payment), only admin and CEO; before that, the person who took
 * it may fix their own mistake while the cash is still with them.
 * Returns { payment } or { status, error }.
 */
export const VOID_IN_PAYMENTS = "This payment is recorded in Cashflow: void it in Payments (return it to pending or delete it there)";
export async function voidPayment(db, user, paymentId, reasonRaw) {
  const reason = String(reasonRaw ?? "").trim().slice(0, 300);
  if (reason.length < 3) return { status: 400, error: "Write why the payment is voided" };
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT * FROM customer_payments WHERE id = $1 FOR UPDATE", [paymentId]);
    const p = rows[0];
    if (!p) {
      await client.query("ROLLBACK");
      return { status: 404, error: "Payment not found" };
    }
    if (p.voided_at) {
      await client.query("ROLLBACK");
      return { status: 409, error: "Already voided" };
    }
    // a copy of an old-module payment (bridge.js) is the books track's view of a payment that is still live in the old module: only admin /
    // CEO may void it (plan 1.6), the rep's "my own cash, still in my hands" exception does not apply. Everyone else rejects it in the old
    // Payments module, and the bridge voids the copy.
    if (p.source === "bridge" && !canVoidCountedPayment(user.role)) {
      await client.query("ROLLBACK");
      return { status: 403, error: "This payment comes from the Payments module: reject it there (only admin or CEO can void it here)" };
    }
    // plan X2: the old-module payment is recorded in Cashflow (or waits on "Check with Cashflow"): voiding only this copy would leave the
    // payment approved and its row standing. It is taken back in Payments (return to pending / delete), which takes the row with it.
    if (p.legacy_payment_id) {
      const { rows: inCash } = await client.query(
        "SELECT 1 FROM payment_cash_links WHERE payment_id = $1 UNION ALL SELECT 1 FROM payment_cash_checks WHERE payment_id = $1 AND decision IS NULL LIMIT 1",
        [p.legacy_payment_id]
      );
      if (inCash.length) {
        await client.query("ROLLBACK");
        return { status: 409, error: VOID_IN_PAYMENTS, code: "void_in_payments" };
      }
    }
    const ownStillHeld = p.method === "cash" && p.cash_state === "collected" && p.collected_by === user.id && p.holder_id === user.id;
    if (!canVoidCountedPayment(user.role) && !ownStillHeld) {
      await client.query("ROLLBACK");
      return { status: 403, error: "Only admin or CEO can void a payment once its cash is counted" };
    }
    await client.query("DELETE FROM payment_book_links WHERE payment_id = $1", [p.id]);
    await client.query("DELETE FROM payment_allocations WHERE payment_id = $1", [p.id]);
    const { rows: done } = await client.query(
      `UPDATE customer_payments SET voided_at = now(), voided_by = $2, void_reason = $3, books_state = 'open', books_note = NULL, bank_line_id = NULL, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [p.id, user.id, reason]
    );
    // the bank statement line it held is money that still arrived: it waits in Unspecified for the accountant's answer again
    if (p.bank_line_id) {
      await client.query("UPDATE bank_statement_lines SET pay_state = 'unspecified', pay_reason = 'unknown_payer', pay_decided_by = NULL WHERE id = $1", [p.bank_line_id]);
    }
    await addEvent(client, p.id, user.id, "voided", { reason });
    await client.query("COMMIT");
    return { payment: done[0] };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
