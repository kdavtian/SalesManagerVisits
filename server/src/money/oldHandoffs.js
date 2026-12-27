// Old hand-overs nobody confirmed (owner, 2026-12-27: "clean up the old ones"). Since September directors recorded cash and never came back
// to confirm it; the money is long in the books. Admin sees every hand-over waiting more than a week with how much of it the Excel holds, and
// closes those the Excel holds COMPLETELY together, with one note: received by the accountant, payments approved, no cash sheet to the
// Telegram group (its rows are in the Excel already) and nothing in today's numbers. The others stay: somebody has to look.
import { pool } from "../db/pool.js";
import { usersWithRole } from "../team/opsTasks.js";
import { isTerminalHandoffRole } from "../shared/roles.js";
import { confirmHandoffInTx } from "./handoffConfirm.js";
import { CorrectionError } from "./handoffCorrections.js";
import { BOOKS_BOOKED_SQL, EXCEL_MATCH_DAYS, FROM_EXCEL_SQL, WORKBOOK_OLD_AMOUNT_SQL, WORKBOOK_ROW_LINK_SQL } from "./paymentExcelMatch.js";
import { PAYMENT_AFTER_EXCEL_STOP_SQL } from "../erp/excelStopped.js";

export const OLD_AFTER_DAYS = 7;
const DAY = "(p.payment_date AT TIME ZONE 'Asia/Yerevan')::date";
// The books track booked it with workbook rows for its WHOLE amount: one payment may be booked partly from the workbook and partly from the
// accountant's own Cashflow row, and that part is not in the Excel (closing it would raise the customer's debt).
const FULLY_LINKED_SQL = `COALESCE((SELECT ROUND(SUM(wl.amount_amd)) FROM customer_payments wk JOIN payment_book_links wl ON wl.payment_id = wk.id
  WHERE wk.legacy_payment_id = p.id AND wk.voided_at IS NULL AND wl.excel_row IS NOT NULL), 0) >= ROUND(p.amount_amd)`;
const dayNo = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000);

/**
 * Which payments the Excel's cashflow lines cover, each line used ONCE (pure): two equal payments of a customer and one line = one covered.
 * payments: [{ id, group, day, key_day }] every live app payment of the customer and amount (group), not only the ones asked about;
 * lines: [{ group, day, n }]. A payment already matched to a line (key_day) keeps it; the rest take the earliest free line within the window.
 */
export function coveredByLines(payments, lines, days = EXCEL_MATCH_DAYS) {
  const free = new Map();
  for (const l of lines) free.set(l.group, [...(free.get(l.group) ?? []), ...Array(l.n).fill(dayNo(l.day))].sort((a, b) => a - b));
  const covered = new Set();
  const take = (p, fits) => {
    const list = free.get(p.group) ?? [];
    const i = list.findIndex(fits);
    if (i < 0) return;
    list.splice(i, 1);
    covered.add(p.id);
  };
  for (const p of payments) if (p.key_day) take(p, (d) => d === dayNo(p.key_day));
  const rest = payments.filter((p) => !covered.has(p.id)).sort((a, b) => dayNo(a.day) - dayNo(b.day) || a.id - b.id);
  for (const p of rest) take(p, (d) => Math.abs(d - dayNo(p.day)) <= days);
  return covered;
}

async function paymentsInExcel(db, ids) {
  const { rows } = await db.query(
    `SELECT p.id, ${FROM_EXCEL_SQL} AS decided, ${FULLY_LINKED_SQL} AS linked, ${WORKBOOK_OLD_AMOUNT_SQL} AS old_amount, ${BOOKS_BOOKED_SQL} AS booked, ${PAYMENT_AFTER_EXCEL_STOP_SQL} AS after_stop
     FROM payments p WHERE p.id = ANY($1::int[])`,
    [ids]
  );
  const { rows: all } = await db.query(
    `SELECT p.id, p.erp_customer_id_snapshot || '|' || ROUND(p.amount_amd)::text AS "group", ${DAY}::text AS day,
            CASE WHEN split_part(p.erp_match_key, '|', 3) = ROUND(p.amount_amd)::text THEN split_part(p.erp_match_key, '|', 2) END AS key_day
     FROM payments p WHERE p.status <> 'rejected' AND NOT ${WORKBOOK_ROW_LINK_SQL} AND (p.erp_customer_id_snapshot, ROUND(p.amount_amd)) IN
       (SELECT erp_customer_id_snapshot, ROUND(amount_amd) FROM payments WHERE id = ANY($1::int[]) AND erp_customer_id_snapshot IS NOT NULL)`,
    [ids]
  );
  const { rows: lines } = await db.query(
    // less the rows the books track used, whatever it booked with them (one 50,000 row for 30,000 + 20,000): they prove those payments, which
    // answer by their links above, and nobody else's. entry_key = erp id | day | amount | account | n (payments2/books.js)
    `SELECT l."group", l.day, (l.n - COALESCE(u.n, 0))::int AS n FROM
       (SELECT erp_customer_id || '|' || ROUND(amount_amd)::text AS "group", cashflow_date::text AS day, COUNT(*) AS n FROM erp_cashflow_lines
        WHERE amount_amd > 0 AND erp_customer_id || '|' || ROUND(amount_amd)::text = ANY($1::text[]) GROUP BY 1, 2) l
     LEFT JOIN
       (SELECT split_part(k.entry_key, '|', 1) || '|' || ROUND(k.entry_amount_amd)::text AS "group", k.entry_date::text AS day, COUNT(DISTINCT k.entry_key) AS n
        FROM payment_book_links k JOIN customer_payments c ON c.id = k.payment_id AND c.voided_at IS NULL WHERE k.excel_row IS NOT NULL
          AND split_part(k.entry_key, '|', 1) || '|' || ROUND(k.entry_amount_amd)::text = ANY($1::text[]) GROUP BY 1, 2) u
     ON u."group" = l."group" AND u.day = l.day WHERE l.n > COALESCE(u.n, 0)`,
    [[...new Set(all.map((p) => p.group))]]
  );
  const covered = coveredByLines(all, lines);
  // the books track's "open" is an answer (the row is another payment's); no answer yet = the lines decide
  // (true without the whole amount linked = booked with an app row, which is no proof either). A corrected amount the Excel does not show yet: no.
  return new Set(rows.filter((r) => !r.old_amount && (r.decided || r.linked || (covered.has(r.id) && r.booked === null && !r.after_stop))).map((r) => r.id));
}

/** The hand-overs waiting more than a week, oldest first; `ids` + lock: only those, for closing. */
export async function oldHandoffs(db = pool, { ids = null, lock = false, userId = null } = {}) {
  const { rows: list } = await db.query(
    `SELECT h.*, fu.name AS from_name, tu.name AS to_name, tu.role AS to_role FROM cash_handoffs h JOIN users fu ON fu.id = h.from_user_id JOIN users tu ON tu.id = h.to_user_id
     WHERE h.status = 'pending' AND (h.submitted_at AT TIME ZONE 'Asia/Yerevan')::date < (now() AT TIME ZONE 'Asia/Yerevan')::date - $1::int
       AND ($2::int[] IS NULL OR h.id = ANY($2)) ORDER BY h.submitted_at, h.id ${lock ? "FOR UPDATE OF h" : ""}`,
    [OLD_AFTER_DAYS, ids]
  );
  const { rows: items } = await db.query(
    `SELECT i.handoff_id, p.id, p.amount_amd::float8 AS amd, ${DAY}::text AS day, COALESCE(c.name, p.customer_name_snapshot) AS customer_name
     FROM cash_handoff_items i JOIN payments p ON p.id = i.payment_id LEFT JOIN customers c ON c.id = p.customer_id
     WHERE i.handoff_id = ANY($1::int[]) ORDER BY p.payment_date, p.id`,
    [list.map((h) => h.id)]
  );
  const inExcel = items.length ? await paymentsInExcel(db, items.map((p) => p.id)) : new Set();
  return list.map((h) => {
    const mine = items.filter((p) => p.handoff_id === h.id);
    const missing = mine.filter((p) => !inExcel.has(p.id));
    // never one of their own cash (roles.js confirmsOwnDeclaredHandoff): somebody else says it arrived
    const own = h.from_user_id === userId;
    return { handoff: h, n: mine.length, missing, own, ready: mine.length > 0 && missing.length === 0 && !own };
  });
}

// What the screen gets.
export const oldHandoffView = ({ handoff: h, n, missing, ready, own }) => ({
  id: h.id, from_name: h.from_name, to_name: h.to_name, submitted_at: h.submitted_at, own, amd: Math.round(Number(h.amount_amd)), n, ready,
  missing_n: missing.length, missing_amd: Math.round(missing.reduce((s, p) => s + p.amd, 0)),
  missing: missing.slice(0, 20).map((p) => ({ customer_name: p.customer_name, amd: Math.round(p.amd), day: p.day })),
});

/** Closes the chosen ones, all or none, inside the caller's transaction. -> [{ handoff, payments }] */
export async function closeOldHandoffs(db, { handoffIds, reason, userId }) {
  const ids = [...new Set((Array.isArray(handoffIds) ? handoffIds : []).map(Number))];
  if (!ids.length || ids.length > 500 || ids.some((id) => !Number.isInteger(id))) throw new CorrectionError(400, "Choose the hand-overs to close");
  const found = await oldHandoffs(db, { ids, lock: true, userId });
  if (found.length !== ids.length) throw new CorrectionError(409, "Some of these hand-overs no longer wait: open the list again", "changed");
  if (found.some((f) => f.own)) throw new CorrectionError(403, "Your own cash: its receiver confirms it", "own_cash");
  const open = found.filter((f) => !f.ready);
  if (open.length) throw new CorrectionError(409, `The Excel does not hold all payments of hand-over ${open.map((f) => `#${f.handoff.id}`).join(", ")}`, "not_all_in_excel");
  const [accountantId] = await usersWithRole("accountant", db);
  if (!accountantId && found.some((f) => !isTerminalHandoffRole(f.handoff.to_role))) throw new CorrectionError(409, "There is no accountant to receive the cash");
  const close = async (handoff, day) => {
    await confirmHandoffInTx(db, handoff, { confirmerId: userId });
    await db.query("UPDATE payments SET approved_at = $2 WHERE approved_by = $3 AND approved_at = now() AND id IN (SELECT payment_id FROM cash_handoff_items WHERE handoff_id = $1)", [handoff.id, day, userId]);
    await db.query("UPDATE cash_handoffs SET closed_old = true, confirm_note = $2 WHERE id = $1", [handoff.id, reason]);
    // never sent: its rows are in the Excel already, a sheet with today's date would have them entered twice
    await db.query("DELETE FROM cash_sheets WHERE handoff_id = $1", [handoff.id]);
  };
  for (const { handoff } of found) {
    // that the Excel holds them stays written on the payments: never taken off a debt again, never booked in Cashflow a second time
    await db.query(
      `UPDATE cash_handoff_items i SET closing_flagged = true FROM payments p WHERE i.handoff_id = $1 AND p.id = i.payment_id AND NOT COALESCE(p.approved_from_erp, false)`,
      [handoff.id]
    );
    // approved as of the hand-over's own day, not today: months-old money is not "collected this week" (scorecard, daily trend, digests)
    await db.query(
      `UPDATE payments SET approved_from_erp = true, approved_at = COALESCE(approved_at, $2) WHERE id IN (SELECT payment_id FROM cash_handoff_items WHERE handoff_id = $1)`,
      [handoff.id, handoff.submitted_at]
    );
    await close(handoff, handoff.submitted_at);
    if (isTerminalHandoffRole(handoff.to_role)) continue;
    const { rows: [onward] } = await db.query(
      `INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by, note) VALUES ($1, $2, $3, 'pending', $4, $5) RETURNING *`,
      [handoff.to_user_id, accountantId, handoff.amount_amd, userId, reason]
    );
    await db.query("INSERT INTO cash_handoff_items (handoff_id, payment_id, closing_flagged) SELECT $1, payment_id, closing_flagged FROM cash_handoff_items WHERE handoff_id = $2", [onward.id, handoff.id]);
    await close(onward, handoff.submitted_at);
  }
  return { closed: found.map((f) => f.handoff), accountantId };
}
