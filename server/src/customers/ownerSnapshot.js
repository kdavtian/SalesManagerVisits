// The rep a payment or a delivery is credited to (plan D1c3, docs/data-simplification-plan.md Phase D; owner decision 2026-12-28 "Rep on
// that day"). A payment, a delivery's cash, a replacement order or a fraud finding keeps the rep it was written with: it never moves when
// the customer's channel moves later. Switch off (app_settings.channel_owner_live, owner.js): customers.assigned_manager_id, exactly as
// before D1c. Switch on: the person who held the customer's channel ON THE DAY of the payment / delivery by the dated periods only
// (migration 282 customer_rep_was_on: a rep paused or a channel closed since keeps his past days, unlike visibility's customer_rep_on);
// when nobody held it that day (no channel, no holder, not employed then, no login), the assigned rep, as today for a customer without one.
import { pool } from "../db/pool.js";
import { ownerLive } from "./owner.js";
import { yerevanDateOf } from "../utils/yerevanDate.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A day as "YYYY-MM-DD" (Yerevan): a "YYYY-MM-DD" text is taken as it is, a Date / timestamp is the Yerevan day it falls on. */
export const snapshotDay = (day) => (typeof day === "string" && DAY.test(day) ? day : yerevanDateOf(day ?? new Date()));

/** The rep (users.id) who held the customer's channel on `day` by the dated periods, or null. SQL: customer_rep_was_on(customer, day). */
export async function repWasOn(db, customerId, day) {
  const { rows } = await (db ?? pool).query("SELECT customer_rep_was_on($1, $2::date) AS rep", [customerId, snapshotDay(day)]);
  return rows[0]?.rep ?? null;
}

/**
 * The rep (users.id) to write on a payment / delivery of `customer` made on `day`, or null (nobody).
 * customer: { id, assigned_manager_id } (the caller has read the row already: with the switch off no other query runs).
 */
export async function repOnDay(db, customer, day) {
  const fallback = customer?.assigned_manager_id ?? null;
  if (!(await ownerLive(db))) return fallback;
  return (await repWasOn(db, customer.id, day)) ?? fallback;
}
