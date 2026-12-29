// The job "customer-moves" (jobs/index.js, every minute): applies the planned moves and merges whose day has come (channelMovePlans.js),
// then hands the open automatic tasks to the customers' reps (autoTaskHandover.js, only while owner by channel is on).
//
// Each plan is one transaction, so a restart in the middle leaves it whole: done or still waiting. However late the run is, the history
// says the day that was chosen (from_date), not the moment the job ran. A plan is read again under its lock, so a second run (or a second
// server copy) finds it done. Single customers' moves go before merges of the same day: somebody going to another channel is not caught by
// the merge of the old one, and somebody coming into a merged channel goes on with it.
import { pool } from "../db/pool.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { setCustomerChannel } from "../customers/channelHistory.js";
import { tx, setActor, mergeInto, lockForMerge, logChannelChange } from "./channelArrange.js";
import { handOverAutoTasksJob } from "./autoTaskHandover.js";

const lockPlan = async (db, id) => (await db.query(
  `SELECT m.*, m.from_date::text AS day, COALESCE((SELECT code FROM sales_channels c WHERE c.id = m.from_channel_id), m.from_code) AS from_code
     FROM channel_moves m WHERE m.id = $1 AND m.state = 'pending' FOR UPDATE OF m`, [id])).rows[0] ?? null;
const closePlan = (db, id, state, { counts = {}, problem = null } = {}) =>
  db.query("UPDATE channel_moves SET state = $2, counts = $3, problem = $4, closed_at = now() WHERE id = $1", [id, state, JSON.stringify(counts), problem]);

// The customers still on the plan (one deleted, changed or cancelled since is not) go to the target from the plan's day.
async function applyMove(db, plan) {
  const actor = { id: plan.created_by };
  let to = null;
  if (plan.to_channel_id) {
    ({ rows: [to] } = await db.query("SELECT id, code, active FROM sales_channels WHERE id = $1 FOR SHARE", [plan.to_channel_id]));
    if (!to?.active) {
      await db.query("UPDATE channel_move_customers SET state = 'failed' WHERE move_id = $1 AND state = 'pending'", [plan.id]);
      await closePlan(db, plan.id, "failed", { problem: to ? "target_inactive" : "target_not_found" });
      return {};
    }
  }
  await setActor(db, actor);
  await db.query("SELECT set_config('app.keep_channel_moves', 'on', true)"); // this IS the planned change
  const { rows } = await db.query("SELECT customer_id FROM channel_move_customers WHERE move_id = $1 AND state = 'pending' ORDER BY customer_id", [plan.id]);
  const why = plan.reason || `moved from ${plan.from_code ?? "-"} to ${to?.code ?? "-"}`;
  let moved = 0;
  for (const { customer_id: customerId } of rows) {
    // the customer first, then its line: the order every other change of a channel takes (the trigger). Cancelled in between -> skipped
    await db.query("SELECT 1 FROM customers WHERE id = $1 FOR UPDATE", [customerId]);
    const { rowCount } = await db.query("UPDATE channel_move_customers SET state = 'done' WHERE move_id = $1 AND customer_id = $2 AND state = 'pending'", [plan.id, customerId]);
    if (!rowCount) continue;
    const out = await setCustomerChannel(db, { customerId, channelCode: to?.code ?? null, fromDate: plan.day, reason: why, actor });
    if (out.error) throw new Error(`planned move ${plan.id}, customer ${customerId}: ${out.error}`);
    if (out.changed) moved += 1;
    if (plan.set_manager) {
      // the assigned rep the card named with it: not over a newer choice, and not to somebody who left since
      await db.query(
        `UPDATE customers SET assigned_manager_id = $2 WHERE id = $1 AND assigned_manager_id IS NOT DISTINCT FROM $3
           AND ($2::int IS NULL OR EXISTS (SELECT 1 FROM users WHERE id = $2 AND status = 'active'))`,
        [customerId, plan.to_manager_id, plan.from_manager_id]
      );
    }
  }
  const counts = { customers: moved };
  await closePlan(db, plan.id, "done", { counts });
  if (plan.source === "channels" && rows.length) {
    await logChannelChange(db, { kind: "move_customers", channelId: plan.from_channel_id, oldCode: plan.from_code, newCode: to?.code ?? null, from: plan.day, reason: plan.reason, counts: { ...counts, planned: true }, actor });
  }
  return {};
}

async function applyMerge(db, plan, channels, today) {
  const [a, b] = channels;
  const { synced, ...out } = await mergeInto(db, { a, b, from: plan.day, reason: plan.reason, actor: { id: plan.created_by }, today });
  await closePlan(db, plan.id, "done", { counts: { customers: out.customers } });
  return { synced };
}

// One plan, in its own transaction (tx: a refusal comes back as { error }; the channel rules in memory are read again after the commit).
async function applyPlan(id, today) {
  // read now, not with the list: an earlier merge of this run may have sent it to another channel
  const { rows: [head] } = await pool.query("SELECT kind, from_channel_id, to_channel_id FROM channel_moves WHERE id = $1 AND state = 'pending'", [id]);
  if (!head) return;
  const { kind, from_channel_id: fromId, to_channel_id: toId } = head;
  const out = await tx(async (db) => {
    // the channels before the plan: the order a merge made by hand locks them in
    const channels = kind === "merge" ? await lockForMerge(db, fromId, toId) : null;
    const plan = await lockPlan(db, id);
    if (!plan || plan.to_channel_id !== toId) return {}; // done, cancelled, or sent elsewhere this very moment: the next run
    return kind === "merge" ? applyMerge(db, plan, channels, today) : applyMove(db, plan);
  });
  if (out?.error) {
    if (kind !== "merge" || !["target_inactive", "target_not_found", "not_found", "merge_self"].includes(out.error)) throw new Error(`planned ${kind} ${id}: ${out.error}`);
    await pool.query("UPDATE channel_moves SET state = 'failed', problem = $2, closed_at = now() WHERE id = $1 AND state = 'pending'", [id, out.error]);
  }
}

/** Applies every plan whose day has come. -> { due }; one that breaks waits for the next run and the rest go on (then the job fails). */
export async function applyDueMoves(now = new Date()) {
  const today = yerevanToday(now);
  const { rows } = await pool.query(
    "SELECT id, kind FROM channel_moves WHERE state = 'pending' AND from_date <= $1::date ORDER BY from_date, (kind = 'merge'), id",
    [today]
  );
  const errors = [];
  for (const plan of rows) {
    try {
      await applyPlan(plan.id, today);
    } catch (err) {
      console.error(`Planned ${plan.kind} ${plan.id} not applied:`, err.message);
      errors.push(err);
    }
  }
  if (errors.length) throw errors[0];
  return { due: rows.length };
}

/** The job. The tasks are handed over even when a move failed: gives made in Staff or on Channels & reps start at midnight too. */
export async function runCustomerMoves(now = new Date()) {
  try {
    return await applyDueMoves(now);
  } finally {
    await handOverAutoTasksJob();
  }
}
