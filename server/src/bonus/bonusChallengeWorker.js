// Periodic driver for the Bonuses challenge engine, run hourly by the
// background job scheduler (jobs/index.js). Each tick:
//   1. Ensures the current round exists for every published template
//      (recurring templates: the current period; 'once' templates: their
//      single round, per first_round_policy).
//   2. Processes every active round (see processRound below): recomputes
//      progress and, once its validation_deadline_at has passed, finalizes
//      it and issues its watermelon awards and reward claims.
// No-ops entirely while app_settings.bonuses_enabled is false, same as
// bonusReconciliation.js.
import { pool } from "../db/pool.js";
import { getBonusesEnabled } from "./bonusSettings.js";
import { ensureCurrentRound, ensureOnceRound, listActiveRounds } from "./bonusChallengeRounds.js";
import { recomputeRoundProgress } from "./bonusChallengeProgress.js";
import { syncProductSalesContributions } from "./bonusProductContributions.js";
import { issueWatermelonAward, withdrawWatermelonAward } from "./bonusChallengeAwards.js";
import { createClaimsForFinalizedRound } from "./bonusRewardClaims.js";
import { updatePersonalBestsForWeek, lastCompletedWeekBounds } from "./bonusPersonalBests.js";
import { awardFirstBalancedBasketBadge } from "./bonusBadges.js";
import { runReconciliationSweep } from "./bonusReconciliation.js";


// Recomputes progress for one round and, once its validation_deadline_at
// has passed, finalizes it: locks in 'not_achieved', ends the round, and
// only THEN issues the watermelon awards, the balanced-basket badge and the
// cash reward claims to whoever reached target (plan 1.7, owner 2026-11-29:
// rewards at finalization after the grace days, never mid-round -- a
// mid-round "target reached" stays information only, so a payment sent
// back or an order cancelled before the deadline still takes it away).
// Exported on its own -- not just inlined in the tick loop -- so tests that
// only need "this one round, finalized" as a fixture can call it directly
// instead of runChallengeEngineTick's full sweep, which scans every
// published template/active round in the database and is therefore unsafe
// to call from a test file when others may be running concurrently against
// the same shared test database (a real flake this shape caused during
// development: one file's cleanup racing another file's global tick).
export async function processRound(round, now = new Date()) {
  if (round.snapshot_rules.type === "product_sales") await syncProductSalesContributions(round);
  const progressRows = await recomputeRoundProgress(round);

  let awardsIssued = 0;
  let finalized = false;
  let claimsCreated = 0;
  if (now >= new Date(round.validation_deadline_at)) {
    await pool.query(
      `UPDATE bonus_progress SET overall_status = 'not_achieved', updated_at = now()
       WHERE round_id = $1 AND overall_status = 'in_progress'`,
      [round.id]
    );
    for (const progress of progressRows) {
      if (progress.overall_status !== "target_reached") {
        // a watermelon issued mid-round by the old code (a round that was running when this rule shipped) is taken back when the
        // final count is below target
        await withdrawWatermelonAward(round, progress.user_id);
        continue;
      }
      const { alreadyExisted, award } = await issueWatermelonAward(round, progress.user_id);
      if (award && !alreadyExisted) awardsIssued += 1;
      if (round.snapshot_rules.type === "balanced_basket") await awardFirstBalancedBasketBadge(progress.user_id, round.id);
    }
    const { created } = await createClaimsForFinalizedRound(round);
    claimsCreated = created;
    // ended last: if anything above fails, the round stays active and the next tick finishes it (every step is idempotent)
    await pool.query("UPDATE bonus_challenge_rounds SET status = 'ended' WHERE id = $1", [round.id]);
    finalized = true;
  }

  return { awardsIssued, finalized, claimsCreated };
}

export async function runChallengeEngineTick(now = new Date()) {
  if (!(await getBonusesEnabled()))
    return { roundsCreated: 0, roundsRecomputed: 0, awardsIssued: 0, roundsFinalized: 0, claimsCreated: 0 };

  const { rows: templates } = await pool.query("SELECT * FROM bonus_challenge_templates WHERE status = 'published'");
  let roundsCreated = 0;
  for (const template of templates) {
    // One template's round creation failing (e.g. a foreign-key violation
    // if the template row was deleted between the SELECT above and this
    // template's own turn in the loop -- only possible via a direct DB
    // delete, since bonusChallengeTemplates.js never exposes one past
    // draft, but real enough under concurrent test suites) must not abort
    // the sweep for every other published template still waiting in this
    // same tick.
    try {
      const { created } = template.recurrence === "once" ? await ensureOnceRound(template, now) : await ensureCurrentRound(template, now);
      if (created) roundsCreated += 1;
    } catch (err) {
      console.error(`runChallengeEngineTick: failed to ensure a round for template ${template.id}:`, err.message);
    }
  }

  const activeRounds = await listActiveRounds();
  // a round about to close: post every approval / delivery / visit first, so work approved just before the deadline is in the
  // final count (the reconciliation job runs on its own hourly timer)
  if (activeRounds.some((r) => now >= new Date(r.validation_deadline_at))) {
    try {
      await runReconciliationSweep();
    } catch (err) {
      console.error("runChallengeEngineTick: reconciliation before finalizing failed:", err.message);
    }
  }
  let roundsRecomputed = 0;
  let awardsIssued = 0;
  let roundsFinalized = 0;
  let claimsCreated = 0;
  for (const round of activeRounds) {
    // Same reasoning as the round-creation loop above -- one round's
    // processing failing must not stop every other active round from
    // being recomputed/finalized in this tick.
    try {
      const result = await processRound(round, now);
      roundsRecomputed += 1;
      awardsIssued += result.awardsIssued;
      if (result.finalized) roundsFinalized += 1;
      claimsCreated += result.claimsCreated;
    } catch (err) {
      console.error(`runChallengeEngineTick: failed to process round ${round.id}:`, err.message);
    }
  }

  // the last six completed weeks: an order recorded weeks after its delivery adds to the delivery's week (a best only ever rises)
  let week = lastCompletedWeekBounds(now);
  for (let i = 0; i < 6; i += 1) {
    await updatePersonalBestsForWeek(week.startAt, week.endAt);
    week = lastCompletedWeekBounds(week.startAt);
  }

  return { roundsCreated, roundsRecomputed, awardsIssued, roundsFinalized, claimsCreated };
}
