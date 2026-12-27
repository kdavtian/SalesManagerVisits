// One person's cash desk, or the office's (owner, 2026-12-27: "My cash desk" inside the person cards of the Payments screen): the hand-overs
// behind his card. What he holds is the card and the list (money/wallets.js); here is what waits, what came back to him, and what was done.
import { pool } from "../db/pool.js";
import { CASH_IN_HAND_SQL } from "./cashCustody.js";
import { seesAllPayments } from "../shared/roles.js";

export const HISTORY_PAGE = 10;
export const HISTORY_MAX = 300;
const OFFICE = "tu.role IN ('accountant', 'ceo', 'admin')"; // roles.js isTerminalHandoffRole
const select = (more) => `SELECT h.id, h.from_user_id, h.to_user_id, fu.name AS from_name, tu.name AS to_name, h.amount_amd::float8 AS amd, ${more},
    (SELECT count(*)::int FROM cash_handoff_items i WHERE i.handoff_id = h.id) AS n
  FROM cash_handoffs h JOIN users fu ON fu.id = h.from_user_id JOIN users tu ON tu.id = h.to_user_id`;

/** Returned to this person (or taken back by him) and still with him: to change and send again, or to delete. */
export async function returnedTo(userId, db = pool) {
  const { rows } = await db.query(
    `SELECT h.id, h.amount_amd::float8 AS amd, h.rejection_reason AS note, rb.name AS by_name, (h.rejected_by = $1) AS by_me, h.rejected_at, tu.name AS to_name
     FROM cash_handoffs h JOIN users tu ON tu.id = h.to_user_id LEFT JOIN users rb ON rb.id = h.rejected_by
     WHERE h.from_user_id = $1 AND h.status = 'rejected' AND h.deleted_at IS NULL AND h.rejected_at > now() - interval '60 days'
       AND EXISTS (SELECT 1 FROM cash_handoff_items i JOIN payments p ON p.id = i.payment_id
                    WHERE i.handoff_id = h.id AND p.current_holder_id = $1 AND p.pending_handoff_id IS NULL AND ${CASH_IN_HAND_SQL}) ORDER BY h.rejected_at`,
    [userId]
  );
  return rows.map((r) => ({ id: r.id, amd: Math.round(r.amd), note: r.note, by_name: r.by_name, by_me: r.by_me, to_name: r.to_name, at: r.rejected_at }));
}

/** Who may look at this desk: his own, or everybody's for the people who see every payment. holder: a user id or "office". */
export const maySeeDesk = (user, holder) => seesAllPayments(user.role) || String(holder) === String(user.id);

/**
 * -> { waiting, returned, shortfall_amd, history, more }. `take`: how many of the newest finished ones (the screen asks for all it shows, so a
 * page is never put behind another that has moved).
 *   waiting   old = the cards count nothing of it (money the books have since before the payments cut-over): said apart from what is to be counted
 *   history   one closed in the clean-up (oldHandoffs.js) stands at its own day, not at the day of the clean-up, and says so; the second leg the
 *             clean-up made by itself (sent and approved in the same moment) is not shown
 */
export async function cashDesk(holder, { take = HISTORY_PAGE } = {}, db = pool) {
  const office = holder === "office";
  const args = office ? [] : [holder];
  const view = (r) => ({ id: r.id, from_id: r.from_user_id, to_id: r.to_user_id, from: r.from_name, to: r.to_name, amd: Math.round(r.amd), n: r.n, at: r.at });
  const DONE_AT = "CASE WHEN h.closed_old THEN h.submitted_at ELSE h.confirmed_at END";
  const [{ rows: past }, { rows: waiting }, returned, { rows: [short] }] = await Promise.all([
    db.query(
      `${select(`${DONE_AT} AS at, h.closed_old AS old`)} WHERE h.status = 'confirmed' AND NOT (h.closed_old AND h.submitted_at = h.confirmed_at)
         AND ${office ? OFFICE : "(h.from_user_id = $1 OR h.to_user_id = $1)"} ORDER BY ${DONE_AT} DESC, h.id DESC LIMIT ${take + 1}`,
      args
    ),
    // what waits for the office stands at the office, also when it was handed to the CEO: the same as the cards
    db.query(
      `${select(`h.submitted_at AS at, NOT EXISTS (SELECT 1 FROM cash_handoff_items i JOIN payments p ON p.id = i.payment_id WHERE i.handoff_id = h.id AND ${CASH_IN_HAND_SQL}) AS old`)}
       WHERE h.status = 'pending' AND ${office ? OFFICE : `(h.from_user_id = $1 OR (h.to_user_id = $1 AND NOT ${OFFICE}))`} ORDER BY h.submitted_at, h.id`,
      args
    ),
    office ? [] : returnedTo(holder, db),
    office ? { rows: [{ amd: 0 }] } : db.query("SELECT COALESCE(SUM(amount_amd), 0)::float8 AS amd FROM cash_shortfalls WHERE user_id = $1 AND status = 'open'", args),
  ]);
  const flagged = (r) => ({ ...view(r), ...(r.old ? { old: true } : {}) });
  return { waiting: waiting.map(flagged), returned, shortfall_amd: Math.round(short.amd), history: past.slice(0, take).map(flagged), more: past.length > take };
}
