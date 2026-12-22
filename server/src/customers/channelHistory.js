// A customer's sales channel by date, and the rep of a channel by date (plan D1a; owner decisions 2026-12-22): the store.
// customer_channel_history (migration 263) is the single source; customers.sales_channel is its value for today. Every writer of
// customers.sales_channel is kept in step by a database trigger (a change made elsewhere starts today), and a dated change goes through
// setCustomerChannel. Nothing reads the history yet: visibility (D1c) and reports (D1d) will, through channelOn / customer_channel_on.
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
  const { rows } = await client.query("SELECT id, sales_channel FROM customers WHERE id = $1 FOR UPDATE", [customerId]);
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
 * The rep holding a channel on a day, from the channel rows of staff_assignments (channel_key: case, outer and double spaces ignored). Nothing reads it yet (D1c).
 * Two reps on one day exist only from before the one-rep rule (the "To sort out" list shows them): the later-started one is returned.
 * -> { staff_id, name, user_id, from_date, to_date } | null
 */
export async function repOn(db, channelCode, day) {
  const { rows } = await (db ?? pool).query(
    `SELECT a.staff_id, s.name, s.user_id, a.from_date::text AS from_date, a.to_date::text AS to_date
       FROM staff_assignments a JOIN staff_members s ON s.id = a.staff_id
      WHERE a.channel_code IS NOT NULL AND channel_key(a.channel_code) = channel_key($1)
        AND a.from_date <= $2::date AND (a.to_date IS NULL OR a.to_date >= $2::date)
      ORDER BY a.from_date DESC, a.id DESC LIMIT 1`,
    [String(channelCode ?? ""), day]
  );
  return rows[0] ?? null;
}
