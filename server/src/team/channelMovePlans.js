// Planned moves (plan D1c4 "moves", docs/data-simplification-plan.md Phase D; owner 2026-12-28 "Starts tomorrow"): a move of customers to
// another channel, or a merge of two channels, that starts tomorrow is kept in channel_moves (migration 283) until the day comes, because
// customers.sales_channel is by definition TODAY's channel. This file keeps the plans: make, replace, redirect, cancel, list, and which
// day a change starts by default. channelMovesDue.js (a job) applies them just after Yerevan midnight.
//
// One plan per customer and one planned merge per channel: a later one replaces it. Any real change of the customer's channel before then
// drops its plan (trigger customers_drop_planned_move). A rep chosen on the card with the channel stays with the customer: another plan to
// the same channel takes it over, and it is applied when he gets there any other way (SQL apply_planned_rep, migration 283).
//
// Every function runs on the caller's connection; the writing ones inside its transaction. Locks are taken in ONE order everywhere:
// channels, a plan, customers (by id), the plan's lines (by customer); so a merge made by hand and the job wait instead of deadlocking.
import { yerevanToday } from "../utils/yerevanDate.js";
import { sameChannelKey } from "../customers/channelHistoryRules.js";
import { supersedePending } from "../customers/pendingEdits.js";
import { cancelsChannelMove } from "../shared/roles.js";
import { dayAfter, cardChangeDay } from "./channelArrangeRules.js";

const FAILED_SHOWN_DAYS = 7; // a plan that could not be applied stays on the screen this long
const HELD_SQL = (codeSql, daySql) =>
  `EXISTS (SELECT 1 FROM staff_assignments a WHERE a.channel_code IS NOT NULL AND channel_key(a.channel_code) = channel_key(${codeSql})
            AND a.from_date <= ${daySql}::date AND (a.to_date IS NULL OR a.to_date >= ${daySql}::date))`;

/**
 * The day a give, a move or a merge of channel `id` starts when nobody picks one (owner 2026-12-28): TOMORROW when somebody holds the
 * channel today (he keeps today's visits, plan and pay), TODAY when nobody does (else today would belong to nobody). An unknown channel:
 * today (the action itself then answers not_found).
 */
export async function defaultStartDay(db, id, today = yerevanToday()) {
  const { rows } = await db.query(`SELECT ${HELD_SQL("c.code", "$2")} AS held FROM sales_channels c WHERE c.id = $1`, [id, today]);
  return rows[0]?.held ? dayAfter(today) : today;
}

/**
 * The same for ONE customer whose channel is changed on its card or by an approved edit request: tomorrow when somebody holds its channel
 * today. A correction of the channel the card was first given today is not a move (customer_channel_set rewrites the card's first channel
 * that day, migration 263): today. -> { today, day, channel (its channel now) } | null (no such customer)
 */
export async function defaultCustomerDay(db, customerId, today = yerevanToday()) {
  const { rows } = await db.query(
    `SELECT c.sales_channel, btrim(COALESCE(c.sales_channel, '')) <> '' AND ${HELD_SQL("c.sales_channel", "$2")} AS held,
            EXISTS (SELECT 1 FROM customer_channel_history h WHERE h.customer_id = c.id AND h.from_date = DATE '2000-01-01' AND h.to_date IS NULL
                       AND h.reason IS DISTINCT FROM 'opening'
                       AND ((h.created_at AT TIME ZONE 'Asia/Yerevan')::date = $2::date OR (c.created_at AT TIME ZONE 'Asia/Yerevan')::date = $2::date)) AS first_today
       FROM customers c WHERE c.id = $1`,
    [customerId, today]
  );
  if (!rows[0]) return null;
  return { today, day: rows[0].held && !rows[0].first_today ? dayAfter(today) : today, channel: rows[0].sales_channel };
}

// ---- making a plan -----------------------------------------------------------------------------------------------------------------

async function newPlan(db, { kind, source, from, to, day, reason, actor }) {
  const { rows } = await db.query(
    `INSERT INTO channel_moves (kind, source, from_channel_id, from_code, to_channel_id, to_code, from_date, reason, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9) RETURNING id`,
    [kind, source, from?.id ?? null, from?.code ?? null, to?.id ?? null, to?.code ?? null, day, String(reason ?? "").trim().slice(0, 500) || null, actor?.id ?? null]
  );
  return rows[0].id;
}

// The waiting lines of these customers, locked in customer order.
const lockLines = (db, customerIds) =>
  db.query("SELECT move_id FROM channel_move_customers WHERE state = 'pending' AND customer_id = ANY($1::int[]) ORDER BY customer_id FOR UPDATE", [customerIds]);

/**
 * Plans the move of customers (locked by the caller, in channel `from` now) to channel `to` (null = no channel) from `day`. An older plan
 * of any of them is replaced; a waiting edit request that proposes another channel is out of date, as after a move made at once (but the
 * request being approved: exceptRequest). rep = { from, to } the assigned rep chosen in the same request (undefined = not said: one chosen
 * in the replaced plan is taken over when that plan went to the same channel).
 */
export async function planMove(db, { source, customerIds, from, to, day, reason, actor, exceptRequest = 0, rep }) {
  await lockLines(db, customerIds);
  const id = await newPlan(db, { kind: "move", source, from, to, day, reason, actor });
  await db.query(
    `WITH old AS (UPDATE channel_move_customers i SET state = 'superseded' FROM channel_moves m
                   WHERE m.id = i.move_id AND i.state = 'pending' AND i.customer_id = ANY($2::int[])
                   RETURNING i.customer_id, i.set_manager AND m.to_channel_id IS NOT DISTINCT FROM $3::int AS kept, i.from_manager_id, i.to_manager_id, i.rep_by)
     INSERT INTO channel_move_customers (move_id, customer_id, state, set_manager, from_manager_id, to_manager_id, rep_by)
     SELECT $1, x, 'superseded', COALESCE(o.kept, false), CASE WHEN o.kept THEN o.from_manager_id END, CASE WHEN o.kept THEN o.to_manager_id END, CASE WHEN o.kept THEN o.rep_by END
       FROM unnest($2::int[]) x LEFT JOIN old o ON o.customer_id = x ORDER BY x`,
    [id, customerIds, to?.id ?? null]
  );
  // waiting from here on (in a statement of its own: the replaced lines have to be closed first, one waiting line per customer)
  await db.query("UPDATE channel_move_customers SET state = 'pending' WHERE move_id = $1", [id]);
  if (rep) {
    await db.query("UPDATE channel_move_customers SET set_manager = $2, from_manager_id = $3, to_manager_id = $4, rep_by = $5 WHERE move_id = $1", [id, rep.to !== rep.from, rep.from, rep.to, actor?.id ?? null]);
  }
  for (const c of customerIds) await supersedePending(db, c, exceptRequest, ["sales_channel"], actor?.id ?? null, "Auto-rejected: superseded by a direct edit");
  return id;
}

/** Plans the merge of channel `from` into `to` from `day` (both locked by the caller); an older planned merge of `from` is replaced. */
export async function planMerge(db, { from, to, day, reason, actor }) {
  await db.query("UPDATE channel_moves SET state = 'superseded', closed_at = now(), closed_by = $2 WHERE state = 'pending' AND kind = 'merge' AND from_channel_id = $1", [from.id, actor?.id ?? null]);
  return newPlan(db, { kind: "merge", source: "channels", from, to, day, reason, actor });
}

/**
 * The channel change of ONE customer from its card or an approved edit request: does it wait for tomorrow? `when` = "today" | "tomorrow" |
 * undefined (the default above). Planned here when it waits; { planned: null } = the caller writes customers.sales_channel now, as always.
 * managerId (null = nobody; undefined = not asked): the assigned rep named in the same request. While owner by channel is off that is who
 * has the customer, so it waits with the channel (planned.with_manager: the caller leaves it out too); else the old rep would lose today.
 * -> { planned: { id, to_code, from_date, with_manager } | null }
 */
export async function planCustomerChange(db, { customerId, code, managerId, when, source, reason = null, actor, exceptRequest = 0 }) {
  const { rows: [locked] } = await db.query("SELECT assigned_manager_id FROM customers WHERE id = $1 FOR NO KEY UPDATE", [customerId]);
  const now = await defaultCustomerDay(db, customerId);
  if (!now || sameChannelKey(now.channel) === sameChannelKey(code)) return { planned: null };
  const day = cardChangeDay(when, now);
  if (day <= now.today) {
    // now, with a rep said in the same request: that is the choice, not the one waiting in an older plan
    if (managerId !== undefined) await db.query("UPDATE channel_move_customers SET state = 'superseded' WHERE customer_id = $1 AND state = 'pending'", [customerId]);
    return { planned: null };
  }
  // the channels are not locked (a merge locks channels first, then customers): one closed or merged meanwhile is dealt with on the day
  const channelOf = async (text) =>
    sameChannelKey(text) ? (await db.query("SELECT id, code FROM sales_channels WHERE channel_key(code) = channel_key($1) ORDER BY active DESC, id LIMIT 1", [text])).rows[0] ?? null : null;
  const to = await channelOf(code);
  if (!to && sameChannelKey(code)) return { planned: null }; // a text that is no channel (the caller's own check refuses it)
  const from = (await channelOf(now.channel)) ?? { id: null, code: now.channel };
  const rep = managerId === undefined ? undefined : { from: locked.assigned_manager_id, to: managerId === null ? null : Number(managerId) };
  const id = await planMove(db, { source, customerIds: [customerId], from, to, day, reason, actor, exceptRequest, rep });
  return { planned: { id, to_code: to?.code ?? null, from_date: day, with_manager: Boolean(rep && rep.to !== rep.from) } };
}

// ---- a merge done today, while plans wait -------------------------------------------------------------------------------------------

/**
 * Channel `from` became `to` today: what was planned to go INTO it goes to `to` instead; its own planned merge, and a plan that would now
 * move somebody to where they already are, is dropped (the rep chosen with it is applied: the customer is there). Run after the merge moved the customers, in its transaction (which keeps the plans of
 * single customers: app.keep_channel_moves).
 */
export async function redirectPlans(db, from, to, actor) {
  await db.query("UPDATE channel_moves SET to_channel_id = $2, to_code = $3 WHERE state = 'pending' AND to_channel_id = $1", [from.id, to.id, to.code]);
  await db.query(
    "UPDATE channel_moves SET state = 'superseded', closed_at = now(), closed_by = $2 WHERE state = 'pending' AND kind = 'merge' AND (from_channel_id = $1 OR from_channel_id = to_channel_id)",
    [from.id, actor?.id ?? null]
  );
  const { rows: there } = await db.query(
    `WITH there AS (SELECT i.move_id, i.customer_id FROM channel_move_customers i JOIN channel_moves m ON m.id = i.move_id JOIN customers c ON c.id = i.customer_id
                     WHERE i.state = 'pending' AND m.to_channel_id = $1 AND channel_key(c.sales_channel) = channel_key($2) ORDER BY i.customer_id FOR UPDATE OF i),
          dropped AS (UPDATE channel_move_customers i SET state = 'superseded' FROM there t WHERE i.move_id = t.move_id AND i.customer_id = t.customer_id
                      RETURNING i.move_id, i.customer_id)
     SELECT move_id, customer_id FROM dropped`,
    [to.id, to.code]
  );
  for (const l of there) await db.query("SELECT apply_planned_rep($1, $2)", [l.move_id, l.customer_id]);
}

// ---- cancelling --------------------------------------------------------------------------------------------------------------------

/** Cancels a whole plan. -> { ok, customers } | { error: "move_not_pending" } (applied, replaced or cancelled already) */
export async function cancelPlan(db, id, actor) {
  const { rows } = await db.query("UPDATE channel_moves SET state = 'cancelled', closed_at = now(), closed_by = $2 WHERE id = $1 AND state = 'pending' RETURNING kind", [id, actor?.id ?? null]);
  if (!rows[0]) return { error: "move_not_pending" };
  await db.query("SELECT 1 FROM channel_move_customers WHERE move_id = $1 AND state = 'pending' ORDER BY customer_id FOR UPDATE", [id]);
  const { rowCount } = await db.query("UPDATE channel_move_customers SET state = 'cancelled' WHERE move_id = $1 AND state = 'pending'", [id]);
  return { ok: true, customers: rowCount };
}

/**
 * Cancels ONE customer's planned move (its card); the other customers of the same plan still move. Who may: roles.js cancelsChannelMove
 * (a rep only a plan he made himself). -> { ok } | { error: "move_not_pending" | "not_yours" }
 */
export async function cancelCustomerPlan(db, customerId, actor) {
  // the plan first, then its line: the same order as cancelPlan and the job
  const { rows } = await db.query(
    `SELECT m.id, m.created_by FROM channel_moves m WHERE m.state = 'pending' AND EXISTS (SELECT 1 FROM channel_move_customers i WHERE i.move_id = m.id AND i.customer_id = $1 AND i.state = 'pending') FOR UPDATE`,
    [customerId]
  );
  if (!rows[0]) return { error: "move_not_pending" };
  if (!cancelsChannelMove(actor.role, rows[0].created_by, actor.id)) return { error: "not_yours" };
  const id = rows[0].id;
  const { rowCount } = await db.query("UPDATE channel_move_customers SET state = 'cancelled' WHERE move_id = $1 AND customer_id = $2 AND state = 'pending'", [id, customerId]);
  if (!rowCount) return { error: "move_not_pending" };
  await db.query(
    `UPDATE channel_moves SET state = 'cancelled', closed_at = now(), closed_by = $2
      WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM channel_move_customers WHERE move_id = $1 AND state = 'pending')`,
    [id, actor?.id ?? null]
  );
  return { ok: true };
}

// ---- reading ----------------------------------------------------------------------------------------------------------------------

const NOW_CODES = `COALESCE(f.code, m.from_code) AS from_code, COALESCE(f.name, m.from_code) AS from_name, COALESCE(t.code, m.to_code) AS to_code, COALESCE(t.name, m.to_code) AS to_name`;
const NOW_JOINS = "LEFT JOIN sales_channels f ON f.id = m.from_channel_id LEFT JOIN sales_channels t ON t.id = m.to_channel_id";

/** What the Channels & reps screen shows: the plans waiting, and those of the last week that could not be applied (with why). */
export async function listPlans(db) {
  const { rows } = await db.query(
    `SELECT m.id, m.kind, m.state, m.problem, m.from_date::text AS from_date, m.from_channel_id, m.to_channel_id, ${NOW_CODES}, u.name AS by_name,
            i.n AS customers, i.first_name AS customer_name
       FROM channel_moves m ${NOW_JOINS} LEFT JOIN users u ON u.id = m.created_by
       CROSS JOIN LATERAL (SELECT count(*)::int AS n, min(c.name) AS first_name FROM channel_move_customers x JOIN customers c ON c.id = x.customer_id
                            WHERE x.move_id = m.id AND x.state = m.state) i
      WHERE (m.state = 'pending' OR (m.state = 'failed' AND m.closed_at > now() - make_interval(days => $1)))
        AND (m.kind = 'merge' OR i.n > 0)
      ORDER BY m.from_date, m.id`,
    [FAILED_SHOWN_DAYS]
  );
  return rows;
}

/** The planned move of one customer: its own, else the planned merge of its channel. -> { kind, to_code, to_name, from_date, created_by, set_manager, to_manager_name } | null */
export async function planOfCustomer(db, customerId) {
  const { rows } = await db.query(
    `SELECT m.kind, ${NOW_CODES}, m.from_date::text AS from_date, m.created_by, COALESCE(i.set_manager, false) AS set_manager, mu.name AS to_manager_name
       FROM channel_moves m ${NOW_JOINS} LEFT JOIN channel_move_customers i ON i.move_id = m.id AND i.customer_id = $1 AND i.state = 'pending'
       LEFT JOIN users mu ON mu.id = i.to_manager_id
      WHERE m.state = 'pending'
        AND (i.move_id IS NOT NULL
             OR (m.kind = 'merge' AND EXISTS (SELECT 1 FROM customers c WHERE c.id = $1 AND channel_key(c.sales_channel) = channel_key(f.code))))
      ORDER BY (m.kind = 'merge'), m.from_date, m.id LIMIT 1`,
    [customerId]
  );
  return rows[0] ?? null;
}

/** Map(channel id -> plans waiting that name it): such a channel is in use (it cannot be removed). */
export async function plansPerChannel(db) {
  const { rows } = await db.query(
    `SELECT id, count(*)::int AS n FROM (SELECT from_channel_id AS id FROM channel_moves WHERE state = 'pending'
       UNION ALL SELECT to_channel_id FROM channel_moves WHERE state = 'pending') x WHERE id IS NOT NULL GROUP BY 1`
  );
  return new Map(rows.map((r) => [r.id, r.n]));
}
