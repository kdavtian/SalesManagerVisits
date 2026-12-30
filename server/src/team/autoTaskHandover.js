// Open automatic tasks follow the customer's rep (plan D1c item (f), docs/data-simplification-plan.md Phase D). At most one automatic task
// of a kind is open per customer (index tasks_auto_open_customer_idx), so when the customer's rep changes, the old one kept the task and
// the new one never got it. While "owner by channel" is on, every open automatic task about a customer is brought to the person holding
// the customer's channel: the job "customer-moves" asks once a minute, whatever changed it (a give that starts at midnight, a move, a
// merge, a rep who left, a change in Staff), so a hundred changes at once are one message per person. When the switch itself is turned on or
// off, the tasks follow the new rule in the same transaction.
//
// Switch off: the rep is customers.assigned_manager_id and nothing moves here, exactly as before (a channel given to somebody else changes
// no customer's rep then; an assigned rep changed by hand leaves the open tasks where they are).
//
// Not touched: a person's own tasks, the automatic ones that are not about a customer's rep (the warehouse, the accountant), and an
// automatic one a person gave to somebody by hand, one by one or when a rep is paused (tasks.follows_rep = false: routes/tasks.js, users.js). A customer with no rep: his task goes to
// the sales director, who has to give the customer to somebody; one that management has already stays there. It moves on when a rep comes.
import { pool, inTransaction } from "../db/pool.js";
import { notifyUser } from "../shared/notifications.js";
import { bullets, bulletNames } from "../utils/bullets.js";
import { repOfCustomer, repOfCustomerSql, setOwnerLive, forgetOwnerLive } from "../customers/owner.js";

// The kinds made for "the customer's rep" (repOfCustomerSql) -- not downpayment: that one is for the person who placed the order.
export const REP_TASK_KINDS = ["debt_collection", "reorder_followup", "document_unsigned", "data_missing", "sales_step"];
const REP_ROLES = ["sales_manager", "sales_director"]; // who gets a customer's automatic task (debtCollectionTasks.js); a channel held by anybody else: as without a rep

/**
 * Brings the open automatic tasks to their customers' reps. Runs in the caller's transaction. live = which rule says who the rep is;
 * why: "rep_changed" | "switch". -> [{ task_id, customer_name, from_id, to_id, why }] (what moved; tellPeople after the commit)
 */
export async function handOverAutoTasks(db, { live, why = "rep_changed" }) {
  const params = [REP_TASK_KINDS, REP_ROLES, why];
  const rep = await repOfCustomerSql("c", params, { db, live });
  const { rows } = await db.query(
    `WITH director AS (SELECT id FROM users WHERE role = 'sales_director' AND status = 'active'
                    ORDER BY (name ILIKE '%martin%' OR name ILIKE '%մարտին%') DESC, id LIMIT 1), -- as debtCollectionTasks.js martinId
     want AS (
       SELECT t.id, t.assignee_id AS from_id, fu.name AS from_name, c.name AS customer_name, u.id IS NULL AS no_rep,
              CASE WHEN u.id IS NOT NULL THEN u.id
                   -- no rep: only from a rep (he no longer has the customer) or from somebody who left
                   WHEN fu.role = 'sales_manager' OR fu.status <> 'active' THEN (SELECT id FROM director) END AS to_id
         FROM tasks t JOIN customers c ON c.id = t.customer_id JOIN users fu ON fu.id = t.assignee_id
         ${rep.join}
         LEFT JOIN users u ON u.id = ${rep.idExpr} AND u.role = ANY($2) AND u.status = 'active'
        WHERE t.status = 'open' AND COALESCE(t.follows_rep, t.auto_kind = ANY($1), false)
          AND t.assignee_id IS DISTINCT FROM u.id
        ORDER BY t.id FOR UPDATE OF t),
     moved AS (
       UPDATE tasks t SET assignee_id = w.to_id, deadline_reminder_sent_on = NULL, updated_at = now() FROM want w
        WHERE t.id = w.id AND w.to_id IS NOT NULL AND w.to_id <> w.from_id
        RETURNING t.id, w.from_id, w.from_name, w.to_id, w.customer_name, CASE WHEN w.no_rep THEN 'no_rep' ELSE $3 END AS why),
     logged AS (
       INSERT INTO task_handovers (task_id, from_user, from_name, to_user, to_name, why)
       SELECT m.id, m.from_id, m.from_name, m.to_id, n.name, m.why FROM moved m JOIN users n ON n.id = m.to_id)
     SELECT id AS task_id, customer_name, from_id, to_id, why FROM moved ORDER BY id`,
    params
  );
  return rows;
}

/** One message per person: what came to him (a push), with what left him in the same message; only losing tasks is a quiet inbox line. */
export async function tellPeople(moved) {
  const people = new Map();
  const of = (id) => people.get(id) ?? people.set(id, { got: [], gave: 0 }).get(id);
  for (const m of moved) {
    of(m.to_id).got.push(m);
    of(m.from_id).gave += 1;
  }
  for (const [id, { got, gave }] of people) {
    const left = gave ? `Քեզնից փոխանցվել է ${gave} առաջադրանք` : null;
    const names = [...new Set(got.map((m) => m.customer_name))];
    const message = got.length
      ? {
          title: got.every((m) => m.why === "no_rep") ? `${got.length} առաջադրանք՝ առանց ներկայացուցչի հաճախորդների` : `Քեզ փոխանցվեց ${got.length} առաջադրանք`,
          body: [bulletNames(names, 3), bullets([left])].filter(Boolean).join("\n"),
          url: got.length === 1 ? `/#/tasks?open=${got[0].task_id}` : "/#/tasks",
        }
      : { title: left, body: "Հաճախորդների ներկայացուցիչը փոխվել է", url: "/#/tasks", push: null };
    await notifyUser(id, "task_assigned", message).catch((err) => console.error("Task hand-over notification failed:", err.message));
  }
}

/** The job's part: only while the switch is on, read in the same transaction (a switch being turned waits, and is then followed). */
export async function handOverAutoTasksJob() {
  const moved = await inTransaction(async (db) => {
    const { rows } = await db.query("SELECT channel_owner_live AS live FROM app_settings WHERE id = 1 FOR SHARE");
    return rows[0]?.live ? handOverAutoTasks(db, { live: true }) : [];
  });
  await tellPeople(moved);
  return moved;
}

/** "Owner by channel" on / off (the caller checked who may, and that it may go on): the switch and the open tasks in one transaction. */
export async function switchOwnerLive(on, actor) {
  const { out, moved } = await inTransaction(async (db) => {
    const done = await setOwnerLive(db, on, actor);
    return { out: done, moved: done.changed ? await handOverAutoTasks(db, { live: Boolean(on), why: "switch" }) : [] };
  });
  forgetOwnerLive(); // again after the commit: a request in between may have read the old value
  await tellPeople(moved);
  return { ...out, tasks_moved: moved.length };
}

/**
 * tasks.follows_rep after a manager gives an automatic task to somebody by hand: it stays with that person (false); given to the customer's
 * own rep it follows the customer again. undefined = nothing to change (a person's own task).
 */
export async function followsAfterHandPick(task, assigneeId) {
  if (!task.customer_id || (task.follows_rep === null && !REP_TASK_KINDS.includes(task.auto_kind))) return undefined;
  return (await repOfCustomer(pool, task.customer_id)) === assigneeId;
}

/**
 * The same for tasks handed over in one go when somebody is paused or switched off (routes/users.js), in its transaction: an automatic task
 * now with somebody who is not its customer's rep was given to that person on purpose and stays there.
 */
export async function keepHandedTasks(db, taskIds) {
  if (!taskIds.length) return;
  const params = [taskIds, REP_TASK_KINDS];
  const rep = await repOfCustomerSql("c", params, { db });
  await db.query(
    `UPDATE tasks t SET follows_rep = x.is_rep
       FROM (SELECT t2.id, t2.assignee_id IS NOT DISTINCT FROM ${rep.idExpr} AS is_rep FROM tasks t2 JOIN customers c ON c.id = t2.customer_id ${rep.join}
              WHERE t2.id = ANY($1::int[]) AND (t2.follows_rep IS NOT NULL OR t2.auto_kind = ANY($2))) x
      WHERE t.id = x.id`,
    params
  );
}

/** The last hand-over of a task, for its sheet: { from_name, to_name, why, day } | null */
export async function lastHandover(taskId) {
  const { rows } = await pool.query(
    "SELECT from_name, to_name, why, to_char(created_at AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS day FROM task_handovers WHERE task_id = $1 ORDER BY id DESC LIMIT 1",
    [taskId]
  );
  return rows[0] ?? null;
}
