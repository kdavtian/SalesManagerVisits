// A customer's sales channel by date, and the rep of a channel by date (plan D1a; owner decisions 2026-12-22): the store.
// customer_channel_history (migration 263) is the single source; customers.sales_channel is its value for today. Every writer of
// customers.sales_channel is kept in step by a database trigger (a change made elsewhere starts today), and a dated change goes through
// setCustomerChannel. Visibility reads it through customers/owner.js (D1c, migration 281); reports (D1d) will, through customer_channel_on.
import { pool } from "../db/pool.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { fromDateProblem } from "./channelHistoryRules.js";

/** The customer's channel on a day (null = none). SQL users: customer_channel_on(customer_id, day). */
export async function channelOn(db, customerId, day) {
  const { rows } = await (db ?? pool).query("SELECT customer_channel_on($1, $2::date) AS channel", [customerId, day]);
  return rows[0]?.channel ?? null;
}

/** The customer's periods, oldest first. */
export async function channelPeriods(db, customerId) {
  const { rows } = await (db ?? pool).query(
    `SELECT channel_code, from_date::text AS from_date, to_date::text AS to_date, reason, created_by
       FROM customer_channel_history WHERE customer_id = $1 ORDER BY from_date`,
    [customerId]
  );
  return rows;
}

/**
 * "From fromDate on, the customer is in channelCode" (null / "" = in no channel). Run inside the caller's transaction.
 * The period covering fromDate ends the day before, later periods are replaced, the new one stays open; the change is logged
 * (customer_channel_log: old, new, day, reason, actor); customers.sales_channel follows the period covering today.
 * The caller checks the right to change the channel, that the code is a known channel, and who may go back before today (D1b).
 * -> { changed, channel } | { error: "not_found" | "bad_date" | "future_date" }
 */
export async function setCustomerChannel(client, { customerId, channelCode, fromDate, reason, actor }) {
  const today = yerevanToday();
  const from = fromDate ?? today;
  const problem = fromDateProblem(from, today);
  if (problem) return { error: problem };
  // NO KEY: other changes of the customer wait, but an order or a visit for it (a foreign key to its id) does not -- a move of thousands
  // holds these locks until its end
  const { rows } = await client.query("SELECT id, sales_channel FROM customers WHERE id = $1 FOR NO KEY UPDATE", [customerId]);
  if (!rows[0]) return { error: "not_found" };
  const { rows: set } = await client.query("SELECT customer_channel_set($1, $2, $3::date, $4, $5) AS changed", [
    customerId,
    channelCode ?? null,
    from,
    reason ?? null,
    actor?.id ?? null,
  ]);
  const channel = await channelOn(client, customerId, today);
  const stored = String(rows[0].sales_channel ?? "").trim() === "" ? null : rows[0].sales_channel;
  // the history already says it for today, so the customers trigger finds nothing to do
  if (channel !== stored) await client.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [customerId, channel]);
  return { changed: set[0].changed, channel };
}

/**
 * The holder of a channel on a day, from the ONE SQL definition (migration 281 channel_holders_on; channel_key: case, outer and double
 * spaces ignored). Two reps on one day exist only from before the one-rep rule (the "To sort out" list shows them): the later-started one
 * holds it. owner_user_id is the login that owns the channel's customers under the owner rule of plan D1c (customers/owner.js): NULL when
 * the staff member is inactive, has no login, the login is not active, or the channel is not an active sales channel.
 * -> { staff_id, name, user_id, owner_user_id, from_date, to_date } | null
 */
export async function repOn(db, channelCode, day) {
  const { rows } = await (db ?? pool).query(
    `SELECT a.staff_id, s.name, s.user_id, h.owner_user_id, a.from_date::text AS from_date, a.to_date::text AS to_date
       FROM channel_holders_on($2::date) h
       JOIN staff_assignments a ON a.id = h.assignment_id
       JOIN staff_members s ON s.id = a.staff_id
      WHERE h.channel_key = channel_key($1)`,
    [String(channelCode ?? ""), day]
  );
  return rows[0] ?? null;
}
