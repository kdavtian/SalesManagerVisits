// December's desks made right (docs/money-plan.md M3; owner's answer 4b, 2026-12-28). Until migration 278 the Cashflow row the app made for a
// payment stood on the cash box of the customer's sales direction, whoever had the cash. This moves each of those rows to the desk of the
// person who holds the cash: the same rule every new row follows (cash_desk_of). Nothing else of a row changes: not its day, not its amount.
// It is shown first (deskRepairPreview, nothing saved) and done by one button, once: afterwards nothing is left to move.
// Never touched: rows a person typed or recorded by hand, rows a hand-over has moved since, rows from before December.
import { inTransaction, pool } from "../db/pool.js";
import { logEntry, rowOf } from "./cashEntryStore.js";

export const REPAIR_FROM = "2026-12-01";

// The rows to move, with the desk each belongs on. cash_desk_of makes a desk for a person without one: so only inside a transaction.
async function wrongRows(db) {
  const { rows } = await db.query(
    `WITH old AS MATERIALIZED (
       SELECT e.id, e.account_id AS from_id, e.amount_amd::float8 AS amount, to_char(e.entry_date, 'YYYY-MM-DD') AS date, l.payment_id,
              COALESCE(p.customer_name_snapshot, '') AS customer, COALESCE(p.current_holder_id, p.sales_manager_id) AS holder_id
         FROM payment_cash_links l JOIN cash_entries e ON e.id = l.cash_entry_id JOIN payments p ON p.id = l.payment_id
        WHERE l.how = 'app' AND NOT l.by_hand AND e.origin = 'app' AND e.entry_date >= $1::date
          AND e.created_at < (SELECT m.applied_at FROM schema_migrations m WHERE m.filename = '278_payment_recording.sql')
          AND NOT EXISTS (SELECT 1 FROM cash_desk_move_items i WHERE i.payment_id = l.payment_id)),
     desks AS MATERIALIZED (SELECT h.holder_id, cash_desk_of(h.holder_id) AS to_id FROM (SELECT DISTINCT holder_id FROM old WHERE holder_id IS NOT NULL) h)
     SELECT o.*, d.to_id, u.name AS holder FROM old o JOIN desks d ON d.holder_id = o.holder_id JOIN users u ON u.id = o.holder_id
      WHERE d.to_id IS NOT NULL AND o.from_id IS DISTINCT FROM d.to_id ORDER BY o.date, o.id`,
    [REPAIR_FROM]
  );
  return rows;
}

async function report(db, rows) {
  const ids = [...new Set(rows.flatMap((r) => [r.from_id, r.to_id]).filter(Boolean))];
  const change = new Map(ids.map((id) => [id, 0]));
  for (const r of rows) {
    if (r.from_id) change.set(r.from_id, change.get(r.from_id) - r.amount);
    change.set(r.to_id, change.get(r.to_id) + r.amount);
  }
  const { rows: desks } = await db.query(
    `SELECT a.id, a.name, COALESCE((SELECT SUM(e.amount_amd) FROM cash_entries e WHERE e.account_id = a.id AND e.entry_date <= (now() AT TIME ZONE 'Asia/Yerevan')::date), 0)::float8 AS before
       FROM cash_accounts a WHERE a.id = ANY($1::int[]) ORDER BY a.sort_order, lower(a.name)`,
    [ids]
  );
  // moves between desks somebody typed since December on one of these desks: they may already put right what this would put right again
  const { rows: typed } = await db.query(
    `SELECT e.id, to_char(e.entry_date, 'YYYY-MM-DD') AS date, e.amount_amd::float8 AS amount, a.name AS desk, e.info, k.name AS category
       FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND k.kind = 'internal' JOIN cash_accounts a ON a.id = e.account_id
      WHERE e.origin = 'manual' AND e.entry_date >= $1::date AND e.account_id = ANY($2::int[]) ORDER BY e.entry_date, e.id LIMIT 100`,
    [REPAIR_FROM, ids]
  );
  const nameOf = new Map(desks.map((d) => [d.id, d.name]));
  return {
    count: rows.length,
    amount: rows.reduce((s, r) => s + r.amount, 0),
    desks: desks.map((d) => ({ name: d.name, before: d.before, after: d.before + change.get(d.id) })),
    typed,
    rows: rows.map((r) => ({ id: r.id, payment_id: r.payment_id, date: r.date, amount: r.amount, customer: r.customer, holder: r.holder, from: nameOf.get(r.from_id) ?? null, to: nameOf.get(r.to_id) })),
  };
}

/** What the repair would do. Nothing is saved: a desk made only to answer is taken back with the transaction. */
export async function deskRepairPreview() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    return await report(client, await wrongRows(client));
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

/** How many rows are to be moved; false = the list is not the one the person saw (`ids`), nothing is done. */
export async function repairDesks(ids, userId) {
  return inTransaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('payments_books_track'))"); // no recording, correcting or matching meanwhile
    const first = await wrongRows(db);
    // the payments first (the lock order of every other change), then the list again: what an approval or a hand-over changed meanwhile
    await db.query("SELECT 1 FROM payments WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE", [first.map((r) => r.payment_id)]);
    const rows = await wrongRows(db);
    const seen = new Set((Array.isArray(ids) ? ids : []).map(Number));
    if (rows.length !== seen.size || rows.some((r) => !seen.has(r.id))) return false;
    for (const r of rows) {
      const before = await rowOf(db, r.id, { lock: true });
      await db.query("UPDATE cash_entries SET account_id = $2, updated_at = now() WHERE id = $1", [r.id, r.to_id]);
      await logEntry(db, r.id, "update", userId, { before, after: await rowOf(db, r.id), note: `Desk corrected: the cash is with ${r.holder} (December repair)` });
    }
    return rows.length;
  });
}
