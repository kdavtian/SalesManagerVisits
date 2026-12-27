// The one Cash screen (owner, 2026-11-23: one screen per role instead of six). One answer for it:
//   me          the cash in MY hands, my hand-overs still waiting for their receiver, my open shortfall, whom I hand to next
//   to_confirm  hand-overs waiting for ME to count (admin and the CEO: everybody's, they may decide any)
//   company     (everybody who sees all payments) where the company's cash is right now, by place and by person; what reached the
//               office today; what is not in the Excel after the grace days; open shortfalls; bank lines to check
// Places are the ones of shared/cashPlace.js; "in hands" follows cashCustody.js, like the hand-over lists (a payment whose holder
// was deleted has nobody's list: it shows here as "—", so it is seen). Every number here has a list behind it built from the SAME
// condition (GET /api/payments?place= / received=today / excel=missing), so a tap never opens other payments than the number counted.
import { pool } from "../db/pool.js";
import { CASH_IN_HAND_SQL } from "./cashCustody.js";
import { handoffRecipients } from "./handoffRecipients.js";
import { CASH_PLACE_JOINS, CASH_PLACE_SQL, RECEIVED_TODAY_SQL } from "./cashPlaceSql.js";
import { EXCEL_MISSING_SQL } from "./paymentExcelMatch.js";
import { confirmsOwnDeclaredHandoff, decidesAnyHandoff, seesAllPayments, validHandoffRecipientRoles, canRecordBankPayments } from "../shared/roles.js";

const n = (v) => Math.round(Number(v) || 0);

export async function cashOverview(user, db = pool) {
  const sendsTo = validHandoffRecipientRoles(user.role);
  const [mine, waiting, short, toConfirm, next, returned] = await Promise.all([
    db.query(
      `SELECT COALESCE(SUM(p.amount_amd), 0)::float8 AS amd, count(*)::int AS n FROM payments p
       WHERE p.current_holder_id = $1 AND p.pending_handoff_id IS NULL AND ${CASH_IN_HAND_SQL}`,
      [user.id]
    ),
    db.query(
      `SELECT h.id, tu.name AS to_name, h.amount_amd::float8 AS amd, h.submitted_at FROM cash_handoffs h JOIN users tu ON tu.id = h.to_user_id
       WHERE h.from_user_id = $1 AND h.status = 'pending' ORDER BY h.submitted_at`,
      [user.id]
    ),
    db.query("SELECT COALESCE(SUM(amount_amd), 0)::float8 AS amd, count(*)::int AS n FROM cash_shortfalls WHERE user_id = $1 AND status = 'open'", [user.id]),
    db.query(
      `SELECT h.id, fu.name AS from_name, tu.name AS to_name, h.to_user_id, h.amount_amd::float8 AS amd, h.submitted_at,
              (SELECT count(*)::int FROM cash_handoff_items i WHERE i.handoff_id = h.id) AS n
       FROM cash_handoffs h JOIN users fu ON fu.id = h.from_user_id JOIN users tu ON tu.id = h.to_user_id
       WHERE h.status = 'pending' AND (h.to_user_id = $1 OR ($2 AND h.from_user_id <> $1 AND (h.submitted_by <> $1 OR $3))) ORDER BY h.submitted_at`,
      // $3: admin also those he declared for somebody else (he may confirm them, with a note)
      [user.id, decidesAnyHandoff(user.role), confirmsOwnDeclaredHandoff(user, { submitted_by: user.id, from_user_id: null })]
    ),
    handoffRecipients(user, db),
    // returned to me (or taken back): to change and send again, or to delete
    db.query(
      `SELECT h.id, h.amount_amd::float8 AS amd, h.rejection_reason AS note, rb.name AS by_name, (h.rejected_by = $1) AS by_me FROM cash_handoffs h LEFT JOIN users rb ON rb.id = h.rejected_by
       WHERE h.from_user_id = $1 AND h.status = 'rejected' AND h.deleted_at IS NULL AND h.rejected_at > now() - interval '60 days'
         AND EXISTS (SELECT 1 FROM cash_handoff_items i JOIN payments p ON p.id = i.payment_id
                      WHERE i.handoff_id = h.id AND p.current_holder_id = $1 AND p.pending_handoff_id IS NULL AND ${CASH_IN_HAND_SQL}) ORDER BY h.rejected_at`,
      [user.id]
    ),
  ]);
  const out = {
    me: {
      amd: n(mine.rows[0].amd),
      n: mine.rows[0].n,
      can_hand_over: sendsTo.length > 0,
      next: next[0] ? { id: next[0].id, name: next[0].name } : null,
      waiting: waiting.rows.map((r) => ({ id: r.id, to_name: r.to_name, amd: n(r.amd), submitted_at: r.submitted_at })),
      returned: returned.rows.map((r) => ({ id: r.id, amd: n(r.amd), note: r.note, by_name: r.by_name, by_me: r.by_me })),
      shortfall_amd: n(short.rows[0].amd),
    },
    to_confirm: toConfirm.rows.map((r) => ({ id: r.id, from_name: r.from_name, to_name: r.to_name, mine: r.to_user_id === user.id, amd: n(r.amd), n: r.n, submitted_at: r.submitted_at })),
    company: null,
  };
  if (!seesAllPayments(user.role)) return out;

  const sumOf = (sql) => db.query(`SELECT COALESCE(SUM(p.amount_amd), 0)::float8 AS amd, count(*)::int AS n FROM payments p WHERE ${sql}`);
  const [{ rows: places }, received, missing, shortOpen, toCheck] = await Promise.all([
    db.query(
      `SELECT ${CASH_PLACE_SQL} AS place, cph.id AS user_id, cph.name, SUM(p.amount_amd)::float8 AS amd, count(*)::int AS n
       FROM payments p ${CASH_PLACE_JOINS}
       WHERE ${CASH_IN_HAND_SQL} AND ${CASH_PLACE_SQL} IN ('with_rep', 'on_the_way', 'with_director')
       GROUP BY 1, 2, 3 ORDER BY amd DESC`
    ),
    sumOf(RECEIVED_TODAY_SQL),
    sumOf(EXCEL_MISSING_SQL),
    db.query("SELECT COALESCE(SUM(amount_amd), 0)::float8 AS amd, count(*)::int AS n FROM cash_shortfalls WHERE status = 'open'"),
    // bank lines to check: only for the people who work with them
    canRecordBankPayments(user.role) ? db.query("SELECT count(*)::int AS n FROM bank_statement_lines WHERE pay_state = 'unspecified'") : { rows: [{ n: null }] },
  ]);
  const of = (place) => {
    const rows = places.filter((r) => r.place === place);
    return { amd: rows.reduce((s, r) => s + n(r.amd), 0), n: rows.reduce((s, r) => s + r.n, 0), people: rows.map((r) => ({ name: r.name ?? "—", amd: n(r.amd), n: r.n })) };
  };
  out.company = {
    with_rep: of("with_rep"),
    on_the_way: of("on_the_way"),
    with_director: of("with_director"),
    office_today: { amd: n(received.rows[0].amd), n: received.rows[0].n },
    not_in_excel: { amd: n(missing.rows[0].amd), n: missing.rows[0].n },
    shortfalls_open: { amd: n(shortOpen.rows[0].amd), n: shortOpen.rows[0].n },
    to_check: toCheck.rows[0].n,
  };
  return out;
}
