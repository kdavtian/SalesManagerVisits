// December's desks made right (docs/money-plan.md M3; owner's answer 4b, 2026-12-28). Until migration 278 the Cashflow row the app made for a
// payment stood on the cash box of the customer's sales direction, whoever had the cash. This moves each of those rows to the desk of the
// person who holds the cash: the same rule every new row follows (cash_desk_of). Nothing else of a row changes: not its day, not its amount.
// It is shown first (deskRepairPreview, nothing saved) and done by one button, ONCE: after that it never offers anything again, also when
// somebody's desk changes later (the rows say so in their history: REPAIR_NOTE).
// Never touched: rows a person typed or recorded by hand, rows a hand-over has moved since, rows from before December.
import { createHash } from "node:crypto";
import { inTransaction, pool } from "../db/pool.js";
import { logEntry, rowOf } from "./cashEntryStore.js";
import { BOOK_ROWS_SQL, withRowKeys } from "./payments2/books.js";
import { MATCH_DAYS } from "./payments2/matching.js";
import { getCutover } from "./payments2/service.js";

export const REPAIR_FROM = "2026-12-01";
const REPAIR_NOTE = "(December repair)";

// The app's old rows of December, whatever desk they stand on (`old`). Reads only.
const OLD_ROWS_SQL = `
  SELECT e.id, e.account_id AS from_id, e.amount_amd::float8 AS amount, to_char(e.entry_date, 'YYYY-MM-DD') AS date, l.payment_id, NULLIF(btrim(e.erp_customer_id), '') AS erp,
         COALESCE(p.customer_name_snapshot, '') AS customer, COALESCE(p.current_holder_id, p.sales_manager_id) AS holder_id
    FROM payment_cash_links l JOIN cash_entries e ON e.id = l.cash_entry_id JOIN payments p ON p.id = l.payment_id
   WHERE l.how = 'app' AND NOT l.by_hand AND e.origin = 'app' AND e.entry_date >= $1::date
     AND e.created_at < (SELECT m.applied_at FROM schema_migrations m WHERE m.filename = '278_payment_recording.sql')`;

// The rows to move, with the desk each belongs on. cash_desk_of makes a desk for a person without one: so only inside a transaction.
async function wrongRows(db) {
  const { rows } = await db.query(
    `WITH every_old AS MATERIALIZED (${OLD_ROWS_SQL}),
     old AS MATERIALIZED (
       SELECT o.* FROM every_old o
        WHERE NOT EXISTS (SELECT 1 FROM cash_desk_move_items i WHERE i.payment_id = o.payment_id)
          AND NOT EXISTS (SELECT 1 FROM every_old d JOIN cash_entry_log g ON g.entry_id = d.id AND g.note LIKE '%' || $2)),
     desks AS MATERIALIZED (SELECT h.holder_id, cash_desk_of(h.holder_id) AS to_id FROM (SELECT DISTINCT holder_id FROM old WHERE holder_id IS NOT NULL) h)
     SELECT o.*, d.to_id, u.name AS holder FROM old o JOIN desks d ON d.holder_id = o.holder_id JOIN users u ON u.id = o.holder_id
      WHERE d.to_id IS NOT NULL AND o.from_id IS DISTINCT FROM d.to_id ORDER BY o.date, o.id`,
    [REPAIR_FROM, REPAIR_NOTE]
  );
  return rows;
}

const LISTED = 100;
async function report(db, rows) {
  const ids = [...new Set(rows.flatMap((r) => [r.from_id, r.to_id]).filter(Boolean))];
  const change = new Map(ids.map((id) => [id, 0]));
  for (const r of rows) {
    if (r.from_id) change.set(r.from_id, change.get(r.from_id) - r.amount);
    change.set(r.to_id, change.get(r.to_id) + r.amount);
  }
  const { rows: desks } = await db.query(
    `SELECT a.id, a.name, COALESCE((SELECT SUM(e.amount) FROM cash_entries e WHERE e.account_id = a.id AND e.currency = 'AMD' AND e.entry_date <= (now() AT TIME ZONE 'Asia/Yerevan')::date), 0)::float8 AS before
       FROM cash_accounts a WHERE a.id = ANY($1::int[]) ORDER BY a.sort_order, lower(a.name)`,
    [ids]
  );
  // moves of cash between desks since December on one of these desks: they may already put right what this would put right again. Typed in
  // the app (it can be deleted there), or the Excel's "Balance" (it cannot). Not the bank, currency or tender rows
  const { rows: moves } = await db.query(
    `SELECT e.id, to_char(e.entry_date, 'YYYY-MM-DD') AS date, e.amount_amd::float8 AS amount, a.name AS desk, e.info, k.name AS category, e.origin
       FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND lower(k.name) IN ('transfer', 'balance') JOIN cash_accounts a ON a.id = e.account_id
      WHERE e.origin IN ('manual', 'excel') AND e.entry_date >= $1::date AND e.account_id = ANY($2::int[]) ORDER BY e.entry_date DESC, e.id DESC`,
    [REPAIR_FROM, ids]
  );
  const typed = moves.filter((m) => m.origin === "manual");
  const inExcel = moves.filter((m) => m.origin === "excel");
  const nameOf = new Map(desks.map((d) => [d.id, d.name]));
  // what the person agrees to: every row with its amount, from which desk to which (by name: a desk not made yet has no number), and the moves
  // they were warned about
  const seen = createHash("sha256").update(rows.map((r) => [r.id, r.amount, nameOf.get(r.from_id), nameOf.get(r.to_id)].join("|")).concat(moves.map((m) => `move ${m.id}|${m.amount}`)).join("\n")).digest("hex");
  return {
    seen,
    count: rows.length,
    amount: rows.reduce((s, r) => s + r.amount, 0),
    desks: desks.map((d) => ({ name: d.name, before: d.before, after: d.before + change.get(d.id) })),
    typed: typed.slice(0, LISTED), typed_n: typed.length,
    in_excel: inExcel.slice(0, LISTED), in_excel_n: inExcel.length,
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

/** The numbers are not the ones the person was shown any more: thrown, so nothing at all is saved (not even a desk made on the way). */
export class RepairChanged extends Error {}

/** `seen`: the preview's own answer to what would move. -> how many rows were moved. */
export async function repairDesks(seen, userId) {
  return inTransaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('payments_books_track'))"); // no recording, correcting or matching meanwhile
    // the payments first, before any desk is looked up or made (the lock order of an approval and a hand-over), then the list
    await db.query(`SELECT 1 FROM payments WHERE id IN (SELECT o.payment_id FROM (${OLD_ROWS_SQL}) o) ORDER BY id FOR UPDATE`, [REPAIR_FROM]);
    const rows = await wrongRows(db);
    if (!rows.length || (await report(db, rows)).seen !== seen) throw new RepairChanged("The December repair changed meanwhile");
    const erps = [...new Set(rows.map((r) => r.erp).filter(Boolean))];
    const keys = async () => new Map(withRowKeys((await db.query(BOOK_ROWS_SQL, [await getCutover(db), MATCH_DAYS, erps])).rows).map((k) => [k.id, k.key]));
    const oldKeys = await keys();
    for (const r of rows) {
      const before = await rowOf(db, r.id, { lock: true });
      await db.query("UPDATE cash_entries SET account_id = $2, updated_at = now() WHERE id = $1", [r.id, r.to_id]);
      await logEntry(db, r.id, "update", userId, { before, after: await rowOf(db, r.id), note: `Desk corrected: the cash is with ${r.holder} ${REPAIR_NOTE}` });
    }
    // the books track names a row by customer, day, amount and desk: its bookings follow, or each one would be opened and booked again
    const changed = [...(await keys())].filter(([id, key]) => oldKeys.has(id) && oldKeys.get(id) !== key);
    await db.query(
      `UPDATE payment_book_links l SET entry_key = x.new_key, account_name = a.name
         FROM unnest($1::text[], $2::text[], $3::int[]) AS x(old_key, new_key, entry_id) JOIN cash_entries e ON e.id = x.entry_id LEFT JOIN cash_accounts a ON a.id = e.account_id
        WHERE l.entry_key = x.old_key`,
      [changed.map(([id]) => oldKeys.get(id)), changed.map(([, key]) => key), changed.map(([id]) => id)]
    );
    return rows.length;
  });
}
