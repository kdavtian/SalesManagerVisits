// Progress computation for an active round (bonus_progress --
// migrations/076_bonuses_schema.sql). Rebuildable projection only, per the
// table's own migration comment ("never the sole financial authority") --
// recomputed from the ledger/contributions on every worker tick, never
// itself the source of what a reward pays out. A balanced_basket or
// product_sales round only reaches "target_reached" when EVERY configured
// component is met, per the brief's "requires ALL configured components,
// not an average or sum."
//
// Plan 1.7 (owner, 2026-11-29): a round counts the work DONE inside its
// window (bonus_point_ledger.activity_at -- the visit / collection /
// delivery time), posted any time up to its grace deadline. Money collected
// on 31 Oct and approved on 2 Nov counts for October while October is in its
// grace days; a reversal carries its original's activity_at, so taking
// points back lowers the same round. Anything posted after the deadline is
// left out, so the final recompute at finalization is the same whenever the
// hourly tick happens to run.
import { pool } from "../db/pool.js";

//
// "Posted before the deadline" is judged by when the work QUALIFIED, not by
// when the hourly sweep happened to write the ledger row: a payment by its
// approval time, a visit or an office arrival by when the check-in reached the server, an order
// by when the accountant recorded it (a point given on delivery, before that rule: by when it was posted). A take-back counts by when it was posted. The round's
// own watermelons never count toward the round itself.
async function confirmedForMetric(userId, metric, round) {
  const column = metric === "points" ? "points_delta_scaled" : "collectible_delta_scaled";
  const activityFilter = metric === "points" ? "" : "AND l.activity = $6";
  const base = [userId, round.start_at, round.end_at, round.validation_deadline_at, round.id];
  const params = metric === "points" ? base : [...base, metric];
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(l.${column}), 0) AS total
     FROM bonus_point_ledger l
     LEFT JOIN bonus_source_contributions sc ON sc.id = l.source_contribution_id
     LEFT JOIN payments p ON sc.source_table = 'payment' AND p.id = sc.source_id
     LEFT JOIN checkins ch ON sc.source_table = 'checkin' AND ch.id = sc.source_id
     LEFT JOIN bonus_attendance_records ar ON ar.id = l.attendance_id
     LEFT JOIN checkins ach ON ach.id = ar.checkin_id
     WHERE l.user_id = $1 AND l.activity_at >= $2 AND l.activity_at < $3 ${activityFilter}
       AND (CASE WHEN l.reversal_of_id IS NULL AND sc.id IS NOT NULL
                 THEN LEAST(l.created_at, COALESCE(p.approved_at, ch.created_at, CASE WHEN sc.source_table = 'order' THEN (SELECT MIN(h.changed_at) FROM order_status_history h WHERE h.order_id = sc.source_id AND h.new_status = 'recorded') END, l.created_at))
                 WHEN l.reversal_of_id IS NULL AND ar.id IS NOT NULL
                 THEN LEAST(l.created_at, COALESCE(ach.created_at, l.created_at))
                 ELSE l.created_at END) < $4
       AND (l.challenge_award_id IS NULL
            OR l.challenge_award_id NOT IN (SELECT a.id FROM bonus_challenge_awards a WHERE a.round_id = $5))`,
    params
  );
  return Math.max(0, Number(rows[0].total));
}

async function confirmedForProductTarget(roundId, userId, productTargetId) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(net_pieces), 0) AS total FROM bonus_product_challenge_contributions
     WHERE round_id = $1 AND user_id = $2 AND product_target_id = $3 AND status = 'qualifying'`,
    [roundId, userId, productTargetId]
  );
  return Math.max(0, Number(rows[0].total));
}

// Computes and upserts one participant's progress for one round. Returns
// the updated bonus_progress row.
export async function recomputeParticipantProgress(round, userId) {
  const rules = round.snapshot_rules;
  const componentProgress = {};
  let allReached = true;

  if (rules.type === "product_sales") {
    for (const target of rules.productTargets) {
      const confirmedScaled = await confirmedForProductTarget(round.id, userId, target.id);
      const reached = confirmedScaled >= target.target_pieces;
      componentProgress[`product:${target.id}`] = { confirmed_scaled: confirmedScaled, target_scaled: target.target_pieces, label: target.product_name_snapshot };
      if (!reached) allReached = false;
    }
  } else {
    for (const target of rules.targets) {
      const confirmedScaled = await confirmedForMetric(userId, target.metric, round);
      const reached = confirmedScaled >= target.target_scaled;
      componentProgress[target.metric] = { confirmed_scaled: confirmedScaled, target_scaled: target.target_scaled };
      if (!reached) allReached = false;
    }
  }

  const { rows: existingRows } = await pool.query("SELECT * FROM bonus_progress WHERE round_id = $1 AND user_id = $2", [round.id, userId]);
  const existing = existingRows[0];
  const overallStatus = allReached ? "target_reached" : "in_progress";
  const reachedAt = allReached ? (existing?.reached_at ?? new Date()) : null;

  const { rows } = await pool.query(
    `INSERT INTO bonus_progress (round_id, user_id, component_progress, overall_status, reached_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (round_id, user_id) DO UPDATE SET
       component_progress = EXCLUDED.component_progress,
       overall_status = EXCLUDED.overall_status,
       reached_at = COALESCE(bonus_progress.reached_at, EXCLUDED.reached_at),
       updated_at = now()
     RETURNING *`,
    [round.id, userId, JSON.stringify(componentProgress), overallStatus, reachedAt]
  );
  // "target reached" mid-round is information only; the watermelon, the badge and the cash claim are issued when the round is
  // finalized after its grace days (bonusChallengeWorker.js), from the progress as it stands then.
  return rows[0];
}

export async function recomputeRoundProgress(round) {
  const { rows } = await pool.query("SELECT user_id FROM bonus_round_participants WHERE round_id = $1", [round.id]);
  const results = [];
  for (const { user_id: userId } of rows) {
    results.push(await recomputeParticipantProgress(round, userId));
  }
  return results;
}

export async function getProgress(roundId, userId) {
  const { rows } = await pool.query("SELECT * FROM bonus_progress WHERE round_id = $1 AND user_id = $2", [roundId, userId]);
  return rows[0] ?? null;
}
