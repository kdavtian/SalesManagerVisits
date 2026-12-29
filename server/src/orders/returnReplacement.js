// What a return does to the money (owner, 2026-12-02: "After return the total amount is not changing. It should suggest change total amount or
// schedule new product supply to fill the order."). Each return of a delivered order carries a resolution (migration 236):
//   credit      -- the total is reduced: the order sheet shows the total, the returned amount and what is left (orderReturnSummary below).
//   replacement -- the same goods are delivered again: approving the return creates ONE new order for the same customer with the returned
//                  lines at the return's own unit price (unit_credit_amd), so its total equals the return's credit_amd. The credit stays,
//                  so credit and new order cancel each other and the customer's debt does not move overall; in Excel the return line and
//                  the new sale line match the app one to one.
// orders.total_amd of the returned order is never changed: Excel stays the money truth and the ERP match compares totals.
import { nextOrderCode } from "./orderCode.js";
import { pool } from "../db/pool.js";
import { notifyUser } from "../shared/notifications.js";
import { ORDER_NOTIFY_ROLES } from "../shared/notificationPreferences.js";
import { repOnDay } from "../customers/ownerSnapshot.js";
import { yerevanToday } from "../utils/yerevanDate.js";

export const RETURN_RESOLUTIONS = ["credit", "replacement"];
export const resolutionOf = (value) => (value === "replacement" ? "replacement" : "credit");

// A replacement order's lines and prices are its return's credit, piece by piece: no edit or correction may change them, or the order and the
// credit no longer cancel each other (review 2026-12-02). It is cancelled through a cancellation request, approved like any other.
export const REPLACEMENT_LOCKED_ERROR = {
  error: "This order replaces returned goods: its lines and prices are the return's credit, so it cannot be edited, corrected or deleted here. Cancel it with a cancellation request instead.",
  code: "replacement_locked",
};

// A return's credit, per line: the unit price the customer really paid (the order discount spread over its lines), rounded to the dram, times
// the quantity -- exactly like any order line (unit x quantity), so a replacement order made of these lines totals the credit to the dram.
export const unitCredit = (unitPrice, factor) => Math.round(Number(unitPrice) * factor);
export const lineCredit = (unit, quantity) => unit * Number(quantity);

// Why a replacement cannot be sent, or null. A closed customer takes no orders (CUSTOMER_CLOSED_ERROR in POST /orders): the return is approved
// as a credit instead (the total is reduced), and the approval says so.
export async function replacementBlockedReason(client, order) {
  const { rows: [c] } = await client.query("SELECT closed_at FROM customers WHERE id = $1", [order.customer_id]);
  return c?.closed_at ? "customer_closed" : null;
}

// Who the replacement order belongs to: the original order's rep. An order the customer placed in KAD OS (placed_via_app) is in the name of the
// customer's own partner login, which must not own an office order (it would not be in the rep's list and the customer would get the staff push):
// it goes to the customer's sales manager, else to the person who approved the return. customer.assigned_manager_id here is the rep the
// caller found for the day the replacement is made (ownerSnapshot.js repOnDay: switch off = the assigned rep, as before).
export const replacementOwnerId = (order, customer, actorId) => (order.placed_via_app ? customer?.assigned_manager_id ?? actorId : order.user_id);

// Creates the replacement order of an approved return inside the caller's transaction (`client` holds the return row FOR UPDATE).
// Idempotent: a return that already has its order (an order pointing back at it -- one per return, a unique index) gets
// that one back and nothing new is made. Returns { id, order_code, created, customer_name, owner_id }.
//
// Status: the one every office order starts at, "submitted" ("draft" when the customer has no ERP id yet, like any order), so it goes
// through the normal queue: management / the accountant confirms it and asks for its document, the warehouse packs it (stock reserved and
// checked at packing as for any order), the driver delivers it. No discount (approval "not_required"); the credit-limit check is not
// required either: its whole amount is covered by the return's own credit.
export async function createReplacementOrder(client, ret, order, actorId) {
  const { rows: [existing] } = await client.query(
    "SELECT id, order_code FROM orders WHERE replacement_for_return_id = $1",
    [ret.id]
  );
  if (existing) {
    if (ret.replacement_order_id !== existing.id) await client.query("UPDATE order_returns SET replacement_order_id = $2, updated_at = now() WHERE id = $1", [ret.id, existing.id]);
    return { id: existing.id, order_code: existing.order_code, created: false };
  }
  const { rows: lines } = await client.query(
    "SELECT id, product_id, product_name, brand, quantity, unit_credit_amd, line_credit_amd FROM order_return_items WHERE return_id = $1 ORDER BY id",
    [ret.id]
  );
  if (!lines.length) throw new Error(`Return #${ret.id} has no lines to replace`);
  // every line is unit x quantity and the order total is their sum, equal to the return's credit. A return asked before this rule (its line was
  // rounded on its own, up to half a dram per piece away) is brought onto it here, in the same transaction, so credit and order stay equal.
  const priced = lines.map((l) => ({ ...l, unit: Number(l.unit_credit_amd), line: lineCredit(Number(l.unit_credit_amd), l.quantity) }));
  const total = priced.reduce((s, l) => s + l.line, 0);
  if (total !== Number(ret.credit_amd) || priced.some((l) => l.line !== Number(l.line_credit_amd))) {
    for (const l of priced) if (l.line !== Number(l.line_credit_amd)) await client.query("UPDATE order_return_items SET line_credit_amd = $2 WHERE id = $1", [l.id, l.line]);
    await client.query("UPDATE order_returns SET credit_amd = $2, updated_at = now() WHERE id = $1", [ret.id, total]);
    ret.credit_amd = total;
  }
  const { rows: [customer] } = await client.query("SELECT name, erp_customer_id, assigned_manager_id FROM customers WHERE id = $1", [order.customer_id]);
  const status = customer?.erp_customer_id ? "submitted" : "draft";
  // the customer's rep on the day the replacement is made (plan D1c3): only asked when the original order came from KAD OS
  const rep = order.placed_via_app ? await repOnDay(client, { id: order.customer_id, assigned_manager_id: customer?.assigned_manager_id }, yerevanToday()) : null;
  const ownerId = replacementOwnerId(order, { assigned_manager_id: rep }, actorId);
  const code = await nextOrderCode(client);
  const note = `Replacement for return #${ret.id} of order ${order.order_code ?? `#${order.id}`}`;
  const { rows: [made] } = await client.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, note, discount_pct, discount_amd, approval_status, order_code, payment_method,
                         credit_status, payment_term_days, replacement_for_return_id)
     VALUES ($1, $2, $3, $4, $5, 0, 0, 'not_required', $6, $7, 'not_required', $8, $9) RETURNING id, order_code`,
    [order.customer_id, ownerId, status, total, note, code, order.payment_method ?? null, order.payment_term_days ?? null, ret.id]
  );
  for (const l of priced) {
    await client.query(
      `INSERT INTO order_items (order_id, product_id, product_name, brand, unit_price_amd, quantity, line_total_amd)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [made.id, l.product_id, l.product_name, l.brand, l.unit, l.quantity, l.line]
    );
  }
  await client.query(
    "INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by) VALUES ($1, NULL, $2, $3, $4)",
    [made.id, status, `Created (replacement for return #${ret.id})`, actorId]
  );
  await client.query("UPDATE order_returns SET replacement_order_id = $2, updated_at = now() WHERE id = $1", [ret.id, made.id]);
  return { id: made.id, order_code: made.order_code, customer_name: customer?.name ?? "", owner_id: ownerId, created: true };
}

// The people who hear about a new order hear about this one too, and the order's owner (made.owner_id: the rep it is in the name of; never the
// customer's KAD OS login). Never throws.
export async function notifyReplacementOrder(made, { customerName = "", actorId = null } = {}) {
  const repId = made.owner_id ?? null;
  try {
    const { rows } = await pool.query("SELECT id FROM users WHERE role = ANY($1)", [ORDER_NOTIFY_ROLES]);
    const ids = new Set(rows.map((r) => r.id));
    if (repId) ids.add(repId);
    ids.delete(actorId);
    for (const id of ids) {
      await notifyUser(id, "order_placed", { title: "Փոխարինող պատվեր", body: `${customerName}\nՊատվեր՝ ${made.order_code}`, url: `/#/orders?open=${made.id}` });
    }
  } catch (err) {
    console.error(`Replacement order ${made.id}: notification failed:`, err.message);
  }
}

// For the order sheet: what the returns did to this order, and which order this one replaces.
//   returned_amd  approved / received returns that reduce the total (credit); net_amd = total - returned_amd
//                 An approved replacement whose order was cancelled or deleted counts here too: no goods went out again, so its credit
//                 (still pending on the customer card) does reduce the total -- and replacement_cancelled says so on the sheet.
//   pending_amd   credit returns still waiting for a decision (not in the net yet)
//   replacements  the orders sent instead of returned goods: [{ return_id, status, order_id, order_code, amount_amd, cancelled }]
//   replacement_for  { return_id, order_id, order_code } when this order is itself a replacement
export async function orderReturnSummary(order, db = pool) {
  const { rows } = await db.query(
    `SELECT r.id, r.status, r.resolution, r.credit_amd::float8 AS credit_amd, r.replacement_order_id, ro.order_code AS replacement_order_code,
            ro.cancelled_at IS NOT NULL AS replacement_cancelled
     FROM order_returns r LEFT JOIN orders ro ON ro.id = r.replacement_order_id
     WHERE r.order_id = $1 AND r.kind = 'return' AND r.status <> 'rejected' ORDER BY r.id`,
    [order.id]
  );
  const decided = (r) => r.status === "approved" || r.status === "done";
  // a decided replacement whose order is gone (deleted: the link is NULL) or cancelled is a credit after all
  const replacementGone = (r) => r.resolution === "replacement" && decided(r) && (!r.replacement_order_id || r.replacement_cancelled);
  const credit = rows.filter((r) => r.resolution === "credit" || replacementGone(r));
  const returned = credit.filter(decided).reduce((s, r) => s + r.credit_amd, 0);
  const pending = credit.filter((r) => r.status === "requested").reduce((s, r) => s + r.credit_amd, 0);
  let replacementFor = null;
  if (order.replacement_for_return_id) {
    const { rows: [src] } = await db.query(
      "SELECT r.id AS return_id, o.id AS order_id, o.order_code FROM order_returns r JOIN orders o ON o.id = r.order_id WHERE r.id = $1",
      [order.replacement_for_return_id]
    );
    replacementFor = src ?? null;
  }
  if (!rows.length && !replacementFor) return null;
  return {
    returned_amd: Math.round(returned),
    pending_amd: Math.round(pending),
    net_amd: Math.round(Number(order.total_amd) - returned),
    replacements: rows
      .filter((r) => r.resolution === "replacement")
      .map((r) => ({ return_id: r.id, status: r.status, order_id: r.replacement_order_id, order_code: r.replacement_order_code, amount_amd: Math.round(r.credit_amd), cancelled: replacementGone(r) })),
    replacement_cancelled: rows.some(replacementGone),
    replacement_for: replacementFor,
  };
}
