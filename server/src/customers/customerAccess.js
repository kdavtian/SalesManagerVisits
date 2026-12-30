// "May this user reach this customer?" -- ONE rule for every route that takes a customer id or lists customers (improvement plan 0.11 /
// 0.12, owner rule 2026-11-04: "a rep sees only the customers assigned to him"; plan D1c, owner 2026-12-24: the rep of a customer is the
// person holding its channel). A role that sees all activity (roles.js seesAllActivity: everyone but the sales manager) reaches every
// customer; a sales manager reaches his own customers and the offices every rep checks in at (checkin_for_all). "His own" =
// customers.assigned_manager_id while app_settings.channel_owner_live is off (the default), the customers of the channels he holds today
// once it is on (owner.js; a customer without a channel or whose channel has no rep is then nobody's). Nothing else: no unassigned /
// prospect exception.
import { pool } from "../db/pool.js";
import { seesAllActivity } from "../shared/roles.js";
import { plainId } from "../shared/ids.js";
import { accessScope, mineScope, scopeSql, ownSql } from "./owner.js";
import { ownsRow, reachesRow } from "./ownerRules.js";

export { accessScope };

/**
 * The answer to a write a rep may not make because the customer is not (or no longer) his. 403 + this code, not 404: a visit, order or
 * payment waiting in the phone's offline queue then stays there as "needs attention" with the reason (client offlineQueue.js, core.js),
 * so money already collected is not lost. A refused READ answers 404 "Customer not found" (its existence is not revealed).
 */
export const CUSTOMER_NOT_ASSIGNED = { error: "This customer is not assigned to you", code: "customer_not_assigned" };

/** The rule on a customer row that carries assigned_manager_id, sales_channel and checkin_for_all. */
export async function mayReachCustomerRow(user, customer, db = pool) {
  if (seesAllActivity(user.role)) return true;
  return reachesRow(await accessScope(user, db), customer);
}

/** The customer is the user's own (the office exception not included): ERP data, potential, own-pin edits. */
export async function ownsCustomerRow(user, customer, db = pool) {
  if (seesAllActivity(user.role)) return true;
  return ownsRow(await accessScope(user, db), customer);
}

/**
 * "ok" | "missing" (no such customer, or not a plain id) | "denied". Only "ok" may go on: the query after the check gets the id as it was
 * sent, and what this check cannot read Postgres may ("1_2" is customer 12 there; shared/ids.js). Callers answer the rest with 404 (the
 * card does: existence not revealed) or 403.
 */
export async function customerAccess(user, customerId, db = pool) {
  const id = plainId(customerId);
  if (!id) return "missing";
  if (seesAllActivity(user.role)) return "ok";
  const { rows: [c] } = await db.query("SELECT assigned_manager_id, sales_channel, checkin_for_all FROM customers WHERE id = $1", [id]);
  if (!c) return "missing";
  return reachesRow(await accessScope(user, db), c) ? "ok" : "denied";
}

/**
 * SQL condition limiting customer alias `alias` to what the user reaches (own + offices); pushes its parameter onto `params`.
 * "" when unrestricted.
 */
export async function reachableCustomersSql(user, alias, params, db = pool) {
  if (seesAllActivity(user.role)) return "";
  return scopeSql(await accessScope(user, db), alias, params);
}

/** SQL condition: customer alias `alias` is the user's own (no office exception); pushes onto `params`. "" when unrestricted. */
export async function ownCustomersSql(user, alias, params, db = pool) {
  if (seesAllActivity(user.role)) return "";
  return ownSql(await accessScope(user, db), alias, params);
}

/** SQL condition: customer alias `alias` is the user's own, whatever his role (a director included: never ""); pushes onto `params`. */
export async function mineCustomersSql(user, alias, params, db = pool) {
  return ownSql(await mineScope(user, db), alias, params);
}

/**
 * A signed accounting document of an order (order_documents): the people who see all activity, the rep who placed the order, and anyone who
 * reaches the order's customer -- exactly what the customer card's Documents list shows them, so every listed paper also opens.
 * Returns null when the order does not exist (checked only for a sales manager; the callers already found the document).
 */
export async function mayOpenOrderDocument(user, orderId, db = pool) {
  if (seesAllActivity(user.role)) return true;
  const { rows: [o] } = await db.query(
    "SELECT o.user_id, c.assigned_manager_id, c.sales_channel, c.checkin_for_all FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1",
    [orderId]
  );
  if (!o) return null;
  return o.user_id === user.id || (await mayReachCustomerRow(user, o, db));
}
