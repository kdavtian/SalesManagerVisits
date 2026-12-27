// A hand-over that is not approved yet (owner, 2026-12-27): its sender takes it back while it waits; a returned one is changed and sent again,
// or deleted. While it is returned its payments are simply the sender's cash again (nothing is locked): they may also go into another
// hand-over, and sending this one again takes only what is still his. Inside the caller's transaction (routes/cashHandoffs.js).
import { CASH_IN_HAND_SQL } from "./cashCustody.js";

export class ReviseError extends Error {
  constructor(status, message, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The person whose cash it is, or who sent it for them; admin for everybody. */
export const mayRevise = (user, h) => h.from_user_id === user.id || h.submitted_by === user.id || user.role === "admin";

export const addHandoffEvent = (db, handoff, kind, userId, note = null) =>
  db.query(
    `INSERT INTO cash_handoff_events (handoff_id, kind, amount_amd, payments, to_user_id, note, user_id)
     VALUES ($1, $2, $3, (SELECT count(*) FROM cash_handoff_items WHERE handoff_id = $1), $4, $5, $6)`,
    [handoff.id, kind, handoff.amount_amd, handoff.to_user_id, note || null, userId]
  );

export async function handoffEvents(db, id) {
  const { rows } = await db.query(
    `SELECT e.id, e.kind, e.amount_amd::float8 AS amount_amd, e.payments, e.note, e.created_at, u.name AS by_name, r.name AS to_name
     FROM cash_handoff_events e LEFT JOIN users u ON u.id = e.user_id LEFT JOIN users r ON r.id = e.to_user_id WHERE e.handoff_id = $1 ORDER BY e.id`,
    [id]
  );
  return rows;
}

/** The chosen payments of the sender's cash, locked: all of them his and free, or an error. `ids` null = everything he holds. */
export async function takeCash(db, senderId, ids) {
  const { rows } = await db.query(
    `SELECT p.id, p.amount_amd, p.sales_channel FROM payments p
     WHERE p.current_holder_id = $1 AND p.pending_handoff_id IS NULL AND ($2::int[] IS NULL OR p.id = ANY($2)) AND ${CASH_IN_HAND_SQL}
     ORDER BY p.id FOR UPDATE OF p`,
    [senderId, ids]
  );
  if (!rows.length) throw new ReviseError(409, "Nothing available to hand off");
  // some requested payment is not (or no longer) this sender's to give: the whole batch, never a silent part of what he saw
  if (ids && rows.length !== new Set(ids).size) throw new ReviseError(409, "Some of those payments are no longer available to hand off");
  return rows;
}

async function lock(db, id, user) {
  const { rows: [h] } = await db.query("SELECT * FROM cash_handoffs WHERE id = $1 FOR UPDATE", [id]);
  if (!h || h.deleted_at) throw new ReviseError(404, "Handoff not found");
  if (!mayRevise(user, h)) throw new ReviseError(403, "Only its sender can change this hand-over");
  return h;
}

/** Nothing waits for this receiver any more: the 20:00 "confirm today's hand-over" task (cashSheets.js) is done. */
export const closeWaitingTask = (db, receiverId) =>
  db.query(
    `UPDATE tasks SET status = 'done', completed_at = now(), updated_at = now() WHERE auto_kind = 'cash_handoff_unconfirmed' AND assignee_id = $1 AND status = 'open'
       AND NOT EXISTS (SELECT 1 FROM cash_handoffs WHERE to_user_id = $1 AND status = 'pending')`,
    [receiverId]
  );

/** Back to its sender: the receiver returned it (kind 'returned', with a note) or the sender took it back ('taken_back'). */
export async function giveBack(db, h, { kind, note, userId }) {
  await db.query("UPDATE cash_handoffs SET status = 'rejected', rejected_by = $2, rejected_at = now(), rejection_reason = $3 WHERE id = $1", [h.id, userId, note || null]);
  await db.query("UPDATE payments SET pending_handoff_id = NULL WHERE pending_handoff_id = $1", [h.id]);
  await addHandoffEvent(db, h, kind, userId, note);
  await closeWaitingTask(db, h.to_user_id);
}

export async function takeBack(db, { id, user, note }) {
  const h = await lock(db, id, user);
  if (h.status !== "pending") throw new ReviseError(409, "This handoff has already been resolved", "resolved");
  await giveBack(db, h, { kind: "taken_back", note, userId: user.id });
  return h;
}

export async function deleteHandoff(db, { id, user, note }) {
  const h = await lock(db, id, user);
  if (h.status !== "rejected") throw new ReviseError(409, h.status === "pending" ? "Take it back first" : "An approved hand-over is not deleted", "not_returned");
  await db.query("UPDATE cash_handoffs SET deleted_at = now() WHERE id = $1", [h.id]);
  await addHandoffEvent(db, h, "deleted", user.id, note);
  return h;
}

/** A returned one, changed and sent again. `recipient` was checked by the caller (who may receive this sender's cash). */
export async function sendAgain(db, { id, user, recipientId, paymentIds, note }) {
  const h = await lock(db, id, user);
  if (h.status !== "rejected") throw new ReviseError(409, "Only a returned hand-over can be changed", "not_returned");
  const cash = await takeCash(db, h.from_user_id, paymentIds);
  const total = cash.reduce((s, p) => s + Number(p.amount_amd), 0);
  await db.query("DELETE FROM cash_handoff_items WHERE handoff_id = $1", [h.id]);
  await db.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) SELECT $1, unnest($2::int[])", [h.id, cash.map((p) => p.id)]);
  await db.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = ANY($2::int[])", [h.id, cash.map((p) => p.id)]);
  // everything of an earlier round goes: who confirmed or refused it stands in the events
  const { rows: [now] } = await db.query(
    `UPDATE cash_handoffs SET status = 'pending', to_user_id = $2, amount_amd = $3, note = $4, submitted_by = $5, submitted_at = now(), rejected_by = NULL, rejected_at = NULL,
            rejection_reason = NULL, confirmed_by = NULL, confirmed_at = NULL, counted_amd = NULL, discrepancy_note = NULL, confirm_note = NULL, from_excel = false, closed_old = false
     WHERE id = $1 RETURNING *`,
    [h.id, recipientId, total, note || null, user.id]
  );
  // an Excel Balance pair matched the OLD total: free for the pair of the new one (as handoffCorrections.js does)
  if (Math.round(Number(h.amount_amd)) !== Math.round(total)) await db.query("UPDATE excel_balance_links SET handoff_id = NULL WHERE handoff_id = $1", [h.id]);
  await addHandoffEvent(db, now, "sent_again", user.id, note);
  return now;
}
