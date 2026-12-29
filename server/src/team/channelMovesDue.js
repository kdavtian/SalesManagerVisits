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
import { notifyUser } from "../shared/notifications.js";
import { bulletNames } from "../utils/bullets.js";
import { handOverAutoTasksJob } from "./autoTaskHandover.js";
import { freezeDaysBeforeMoves } from "../field/plannedCustomers.js";

const lockPlan = async (db, id) => (await db.query(
  `SELECT m.*, m.from_date::text AS day, COALESCE((SELECT code FROM sales_channels c WHERE c.id = m.from_channel_id), m.from_code) AS from_code
     FROM channel_moves m WHERE m.id = $1 AND m.state = 'pending' FOR UPDATE OF m`, [id])).rows[0] ?? null;
const closePlan = (db, id, state, { counts = {}, problem = null } = {}) =>
  db.query("UPDATE channel_moves SET state = $2, counts = $3, problem = $4, closed_at = now() WHERE id = $1", [id, state, JSON.stringify(counts), problem]);

// The customers still on the plan (one deleted, changed or cancelled since is not) go to the target from the plan's day.
async function applyMove(db, plan, to) {
  const actor = { id: plan.created_by };
  if (plan.to_channel_id && !to?.active) {
    await db.query("UPDATE channel_move_customers SET state = 'failed' WHERE move_id = $1 AND state = 'pending'", [plan.id]);
    await closePlan(db, plan.id, "failed", { problem: to ? "target_inactive" : "target_not_found" });
    return {};
  }
  await setActor(db, actor);
  await db.query("SELECT set_config('app.keep_channel_moves', 'on', true)"); // this IS the planned change
  const { rows } = await db.query("SELECT customer_id FROM channel_move_customers WHERE move_id = $1 AND state = 'pending' ORDER BY customer_id", [plan.id]);
  const why = plan.reason || `moved from ${plan.from_code ?? "-"} to ${to?.code ?? "-"}`;
  let moved = 0;
  for (const { customer_id: customerId } of rows) {
    // the customer first, then its line: the order every other change of a channel takes (the trigger). Cancelled in between -> skipped
    await db.query("SELECT 1 FROM customers WHERE id = $1 FOR NO KEY UPDATE", [customerId]);
    const { rowCount } = await db.query("UPDATE channel_move_customers SET state = 'done' WHERE move_id = $1 AND customer_id = $2 AND state = 'pending'", [plan.id, customerId]);
    if (!rowCount) continue;
    const out = await setCustomerChannel(db, { customerId, channelCode: to?.code ?? null, fromDate: plan.day, reason: why, actor });
    if (out.error) throw new Error(`planned move ${plan.id}, customer ${customerId}: ${out.error}`);
    if (out.changed) moved += 1;
    await db.query("SELECT apply_planned_rep($1, $2)", [plan.id, customerId]); // the assigned rep the card named with it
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
    // the channels before the plan: the order a merge made by hand locks them in (channelMovePlans.js)
    const channels = kind === "merge" ? await lockForMerge(db, fromId, toId) : null;
    const to = kind === "move" && toId ? (await db.query("SELECT id, code, active FROM sales_channels WHERE id = $1 FOR SHARE", [toId])).rows[0] : null;
    const plan = await lockPlan(db, id);
    if (!plan || plan.to_channel_id !== toId) return {}; // done, cancelled, or sent elsewhere this very moment: the next run
    return kind === "merge" ? applyMerge(db, plan, channels, today) : applyMove(db, plan, to);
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
    "SELECT id, kind, from_date::text AS day FROM channel_moves WHERE state = 'pending' AND from_date <= $1::date ORDER BY from_date, (kind = 'merge'), id",
    [today]
  );
  // the finished days' plans are pay: frozen with the old rep first. If that fails nothing moves, and the next run tries again
  if (rows.length) await freezeDaysBeforeMoves(rows[0].day, today);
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

// What could not be done, told once to who decided it: a plan that failed to the person who made it, a rep that was not applied to the
// person who chose him. The reason stays on the row (channel_moves.problem, channel_move_customers.rep_problem).
const WHY = {
  target_inactive: "մյուս ուղղությունը փակված է",
  target_not_found: "մյուս ուղղությունն այլևս չկա",
  not_found: "ուղղությունն այլևս չկա",
  merge_self: "երկու ուղղություններն արդեն մեկն են",
  rep_left: "ընտրված մենեջերն այլևս չի աշխատում",
  rep_changed: "մինչ այդ ընտրվել է այլ մենեջեր",
};
export async function tellProblems() {
  const { rows: failed } = await pool.query(
    `UPDATE channel_moves m SET told = true WHERE m.state = 'failed' AND NOT m.told
     RETURNING m.id, m.kind, m.problem, m.from_code, m.to_code, m.created_by,
       (SELECT json_agg(json_build_object('id', c.id, 'name', c.name) ORDER BY c.name) FROM channel_move_customers i JOIN customers c ON c.id = i.customer_id
         WHERE i.move_id = m.id AND i.state = 'failed') AS customers`
  );
  const { rows: reps } = await pool.query(
    `UPDATE channel_move_customers i SET rep_told = true FROM customers c WHERE c.id = i.customer_id AND i.rep_problem IS NOT NULL AND NOT i.rep_told
     RETURNING i.rep_problem, i.rep_by, c.id, c.name`
  );
  const say = (userId, title, reason, customers) =>
    userId && notifyUser(userId, "channel_move_problem", { title, body: `${WHY[reason] ?? reason}\n${bulletNames(customers.map((c) => c.name))}`.trim(), url: customers.length === 1 ? `/#/customers/${customers[0].id}` : "/#/channels" })
      .catch((err) => console.error("Planned move problem not told:", err.message));
  for (const f of failed) await say(f.created_by, `${f.kind === "merge" ? "Միավորումը" : "Տեղափոխումը"} չկատարվեց՝ ${f.from_code ?? "—"} → ${f.to_code ?? "—"}`, f.problem, f.customers ?? []);
  const byPerson = new Map(); // one message per person and reason
  for (const r of reps) byPerson.set(`${r.rep_by}|${r.rep_problem}`, [...(byPerson.get(`${r.rep_by}|${r.rep_problem}`) ?? []), r]);
  for (const list of byPerson.values()) await say(list[0].rep_by, "Պատասխանատու մենեջերը չփոխվեց", list[0].rep_problem, list);
  return { failed: failed.length, reps: reps.length };
}

/** The job. The tasks are handed over even when a move failed: gives made in Staff or on Channels & reps start at midnight too. */
export async function runCustomerMoves(now = new Date()) {
  try {
    return await applyDueMoves(now);
  } finally {
    await tellProblems().catch((err) => console.error("Planned move problems not told:", err.message));
    await handOverAutoTasksJob();
  }
}
