// The rep a payment or a delivery is credited to (plan D1c3, docs/data-simplification-plan.md Phase D; owner decision 2026-12-28 "Rep on
// that day"). A payment, a delivery's cash, a replacement order or a fraud finding keeps the rep it was written with: it never moves when
// the customer's channel moves later. Switch off (app_settings.channel_owner_live, owner.js): customers.assigned_manager_id, exactly as
// before D1c. Switch on: the person holding the customer's channel ON THE DAY of the payment / delivery (migration 281 customer_rep_on);
// a customer with no channel, or a channel nobody holds that day -> null, and each writer does what it always did for "no rep".
import { ownerLive, ownerOn } from "./owner.js";
import { yerevanDateOf } from "../utils/yerevanDate.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A day as "YYYY-MM-DD" (Yerevan): a "YYYY-MM-DD" text is taken as it is, a Date / timestamp is the Yerevan day it falls on. */
export const snapshotDay = (day) => (typeof day === "string" && DAY.test(day) ? day : yerevanDateOf(day ?? new Date()));

/**
 * The rep (users.id) to write on a payment / delivery of `customer` made on `day`, or null (nobody).
 * customer: { id, assigned_manager_id } (the caller has read the row already: with the switch off no other query runs).
 */
export async function repOnDay(db, customer, day) {
  if (!(await ownerLive(db))) return customer?.assigned_manager_id ?? null;
  return ownerOn(db, customer.id, snapshotDay(day));
}
