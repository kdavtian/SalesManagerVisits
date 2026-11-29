import { pool } from "../db/pool.js";

// Cash still in someone's hands (payments redesign, release 3, owner 2026-11-02). The old rule was "status = pending", so a payment the
// Excel already shows (approved automatically from the ERP sync) dropped out of the rep's hand-over while the notes were still in his
// pocket. Now: not rejected, and not yet received by a person (a person's approval or the accountant's confirmed hand-over). Only
// payments from the cutover on: older ERP-approved ones are the archive and must not flood the hand-over cards and the custody alerts.
// `p` is the alias of payments.
export const CASH_IN_HAND_SQL = `(p.status = 'pending' OR (p.status = 'approved' AND p.approved_from_erp AND p.approved_by IS NULL
  AND p.payment_date >= (SELECT payments_cutover FROM app_settings WHERE id = 1)
  AND NOT EXISTS (SELECT 1 FROM users hu WHERE hu.id = p.current_holder_id AND hu.role = 'accountant')))`;

// One person's cash right now: in hand (not in a hand-over) and their hand-overs still waiting for the receiver to count them. The driver's
// Home (plan 1.5); the same rules as the Cash screen (cashOverview.js).
export async function holderCash(userId, db = pool) {
  const [{ rows: [inHand] }, { rows: waiting }, { rows: [short] }] = await Promise.all([
    db.query(
      `SELECT COALESCE(SUM(p.amount_amd), 0)::float8 AS amd, count(*)::int AS n FROM payments p
       WHERE p.current_holder_id = $1 AND p.pending_handoff_id IS NULL AND ${CASH_IN_HAND_SQL}`,
      [userId]
    ),
    db.query(
      `SELECT h.id, tu.name AS to_name, h.amount_amd::float8 AS amd FROM cash_handoffs h JOIN users tu ON tu.id = h.to_user_id
       WHERE h.from_user_id = $1 AND h.status = 'pending' ORDER BY h.submitted_at`,
      [userId]
    ),
    db.query("SELECT COALESCE(SUM(amount_amd), 0)::float8 AS amd FROM cash_shortfalls WHERE user_id = $1 AND status = 'open'", [userId]),
  ]);
  return { amd: Math.round(inHand.amd), n: inHand.n, shortfall_amd: Math.round(short.amd), waiting: waiting.map((w) => ({ id: w.id, to_name: w.to_name, amd: Math.round(w.amd) })) };
}

// Cash that already left the collector's sole hands (improvement plan 0.16, 2026-11-28): someone else holds it or confirmed it in a
// hand-over, someone else entered it (office cash the accountant took in for a rep; a director recording what he received), or it was
// approved at least once (by a person or from the Excel). Rejecting or reopening such a payment takes counted cash
// out of the chain, so only admin / CEO may (cashRoute.js cashDecisionBlock). `p` is the alias of payments.
export const CASH_COUNTED_SQL = `(p.current_holder_id IS DISTINCT FROM p.sales_manager_id OR p.created_by IS DISTINCT FROM p.sales_manager_id OR p.approved_at IS NOT NULL
  OR EXISTS (SELECT 1 FROM cash_handoff_items cci JOIN cash_handoffs cch ON cch.id = cci.handoff_id WHERE cci.payment_id = p.id AND cch.status = 'confirmed')
  OR EXISTS (SELECT 1 FROM payment_status_history cph WHERE cph.payment_id = p.id AND cph.new_status = 'approved'))`;
