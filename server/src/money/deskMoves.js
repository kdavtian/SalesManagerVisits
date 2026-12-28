// Desks follow the cash (docs/money-plan.md M2, migration 278). A payment recorded in Cashflow stands on the desk of whoever holds it. When a
// hand-over is approved, what it carries moves desk to desk: one pair of "Transfer" rows (internal: not income, not expense) per hand-over,
// with the payments inside it (cash_desk_move_items), so that correcting, returning or undoing changes the pair and nothing else.
// Only rows the app made for a payment (payment_cash_links how 'app') move: a row somebody typed stays on the desk they wrote.
// Every function works inside the caller's transaction, with the payments locked.
import { changeIn, logEntry, rowOf } from "./cashEntryStore.js";

const deskOf = async (db, userId) => (await db.query("SELECT cash_desk_of($1) AS id", [userId])).rows[0].id;

// Where each recorded payment stands now: the desk of its last move, else its row's own.
async function standing(db, paymentIds) {
  const { rows } = await db.query(
    `SELECT l.payment_id, l.cash_entry_id, l.amount_amd::float8 AS amount, e.account_id AS own_account,
            (SELECT m.to_account FROM cash_desk_move_items i JOIN cash_desk_moves m ON m.id = i.move_id WHERE i.payment_id = l.payment_id ORDER BY m.id DESC LIMIT 1) AS moved_to
       FROM payment_cash_links l JOIN cash_entries e ON e.id = l.cash_entry_id WHERE l.how = 'app' AND l.payment_id = ANY($1::int[]) ORDER BY l.payment_id`,
    [paymentIds]
  );
  return rows.map((r) => ({ ...r, desk: r.moved_to ?? r.own_account }));
}

async function insertMove(db, { handoffId = null, from, to, amount, info, actorId }) {
  let { rows: [cat] } = await db.query("SELECT id FROM cash_categories WHERE lower(name) = 'transfer' AND kind = 'internal' ORDER BY id LIMIT 1");
  if (!cat) ({ rows: [cat] } = await db.query("INSERT INTO cash_categories (name, kind, direction, section) VALUES ('Transfer', 'internal', 'transfer', 'internal') RETURNING id"));
  const ids = [];
  for (const [account, signed] of [[from, -amount], [to, amount]]) {
    const { rows: [e] } = await db.query(
      `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, info, origin, created_by)
       VALUES ((now() AT TIME ZONE 'Asia/Yerevan')::date, $1, 'AMD', $1, $2, $3, $4, 'app', $5) RETURNING id`,
      [signed, cat.id, account, info, actorId]
    );
    await logEntry(db, e.id, "create", actorId, { after: await rowOf(db, e.id), note: info });
    ids.push(e.id);
  }
  const { rows: [m] } = await db.query(
    "INSERT INTO cash_desk_moves (handoff_id, from_account, to_account, amount_amd, out_entry_id, in_entry_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
    [handoffId, from, to, amount, ids[0], ids[1], actorId]
  );
  return m.id;
}

// The pair gets a new amount; nothing left in it: both rows go (their history stays in the log).
async function resize(db, moveId, amount, actorId, note) {
  const { rows: [m] } = await db.query("SELECT * FROM cash_desk_moves WHERE id = $1 FOR UPDATE", [moveId]);
  if (!m || Number(m.amount_amd) === amount) return;
  if (amount <= 0) {
    await db.query("DELETE FROM cash_desk_moves WHERE id = $1", [moveId]);
    for (const id of [m.out_entry_id, m.in_entry_id]) await changeIn(db, id, "delete", null, actorId, "delete", note, { paymentRowOk: true });
    return;
  }
  await db.query("UPDATE cash_desk_moves SET amount_amd = $2 WHERE id = $1", [moveId, amount]);
  for (const [id, signed] of [[m.out_entry_id, -amount], [m.in_entry_id, amount]]) {
    const before = await rowOf(db, id, { lock: true });
    await db.query("UPDATE cash_entries SET amount = $2, amount_amd = $2, updated_at = now() WHERE id = $1", [id, signed]);
    await logEntry(db, id, "update", actorId, { before, after: await rowOf(db, id), note });
  }
}

/** The payments' cash is now with toUserId (an approved hand-over, or an approval that took the cash): what is recorded moves to their desk. */
export async function moveRecordedCash(db, { paymentIds, toUserId, handoffId = null, actorId }) {
  const rows = await standing(db, paymentIds);
  if (!rows.length) return;
  const to = await deskOf(db, toUserId);
  if (!to) return;
  const byDesk = new Map();
  for (const r of rows) if (r.desk && r.desk !== to) byDesk.set(r.desk, [...(byDesk.get(r.desk) ?? []), r]);
  for (const [from, list] of byDesk) {
    const { rows: [n] } = await db.query("SELECT (SELECT name FROM cash_accounts WHERE id = $1) AS a, (SELECT name FROM cash_accounts WHERE id = $2) AS b", [from, to]);
    const info = `${n.a} → ${n.b} · ${handoffId ? `hand-over ${handoffId}` : `app ${list.map((r) => r.payment_id).join(", ")}`}`.slice(0, 300);
    const id = await insertMove(db, { handoffId, from, to, amount: list.reduce((s, r) => s + r.amount, 0), info, actorId });
    for (const r of list) await db.query("INSERT INTO cash_desk_move_items (move_id, payment_id, amount_amd) VALUES ($1, $2, $3)", [id, r.payment_id, r.amount]);
  }
}

/** The payment is no longer carried by these hand-overs (null: by none at all, its record goes): their pairs get smaller or go. */
export async function takeOutOfMoves(db, paymentId, { handoffIds = null, actorId, note }) {
  // the pairs locked first: another payment leaving the same pair at this moment is waited for, and the sum below is read after it
  const { rows } = await db.query(
    `SELECT m.id FROM cash_desk_moves m WHERE m.id IN (SELECT move_id FROM cash_desk_move_items WHERE payment_id = $1) AND ($2::int[] IS NULL OR m.handoff_id = ANY($2)) ORDER BY m.id FOR UPDATE`,
    [paymentId, handoffIds]
  );
  for (const { id } of rows) {
    await db.query("DELETE FROM cash_desk_move_items WHERE move_id = $1 AND payment_id = $2", [id, paymentId]);
    const { rows: [s] } = await db.query("SELECT COALESCE(SUM(amount_amd), 0)::float8 AS amd FROM cash_desk_move_items WHERE move_id = $1", [id]);
    await resize(db, id, s.amd, actorId, note);
  }
}

/**
 * After cash went back to somebody its record must stand on their desk. Usually taking out the returned hand-overs' moves did that. Not when it
 * was recorded while a later person held it, or an approval moved it outside any hand-over: then all its moves go and its own row changes desk.
 */
export async function settleOwnDesk(db, paymentId, actorId, note) {
  const [r] = await standing(db, [paymentId]);
  if (!r) return;
  const { rows: [p] } = await db.query("SELECT COALESCE(current_holder_id, sales_manager_id) AS holder FROM payments WHERE id = $1", [paymentId]);
  const desk = p && (await deskOf(db, p.holder));
  if (!desk || desk === r.desk) return;
  if (r.moved_to) await takeOutOfMoves(db, paymentId, { actorId, note });
  if (desk === r.own_account) return;
  const before = await rowOf(db, r.cash_entry_id, { lock: true });
  await db.query("UPDATE cash_entries SET account_id = $2, updated_at = now() WHERE id = $1", [r.cash_entry_id, desk]);
  await logEntry(db, r.cash_entry_id, "update", actorId, { before, after: await rowOf(db, r.cash_entry_id), note });
}
