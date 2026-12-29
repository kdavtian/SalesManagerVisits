// Moving a draft order to "submitted" (POST /orders/:id/submit, and -- plan X3b review L3 -- the drafts that waited only for their
// customer's ERP code, submitted the moment someone gives the code). One rule for both: the customer must have a code and be open, the
// draft's products must still be on the shelf, the credit limit is checked live, and a discount still waiting stays waiting for its
// approver. Who may submit is the caller's check (by hand: POST /orders/:id/submit; for waiting drafts: submitWaitingDrafts below).
import { pool } from "../db/pool.js";
import { outOfStockProducts } from "./orderStock.js";
import { evaluateCredit } from "./creditLimit.js";
import { CUSTOMER_CLOSED_ERROR } from "../customers/customerLifecycle.js";
import { canConfirmSubmittedOrders, canSubmitOrdersForOthers } from "../shared/roles.js";
import { notifyTelegram, escapeHtml } from "../shared/telegram.js";
import { notifyUser } from "../shared/notifications.js";
import { ORDER_NOTIFY_ROLES } from "../shared/notificationPreferences.js";
import { notifyApproversOf } from "../system/requests/notify.js";
import { hyName } from "../team/peopleNames.js";

const fail = (status, body) => ({ ok: false, status, body });

// The person who decided their own credit-limit exception / discount: one history line each (also used by orders.js).
export async function historyOfOwnApproval(db, order, userId, { discount = false, credit = false }) {
  const reasons = [discount ? "Discount approved by the person who set it" : null, credit ? "Credit limit exception approved by the person who placed it" : null].filter(Boolean);
  for (const reason of reasons) {
    await db.query(
      `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by) VALUES ($1, $2, $2, $3, $4)`,
      [order.id, order.status, reason, userId]
    );
  }
}

// { ok: true, order, items } or { ok: false, status, body } (the same answers POST /orders/:id/submit always gave).
// selfApproveCredit: a person who may decide credit exceptions approves their own over-limit submit at once (by hand, 2026-11-19); never
// for a waiting draft sent when someone gave the code (review X3b-final 1: it is not that person's order, it goes to the credit queue).
// attribution: { placerName, giverName } for the notifications of a draft sent on the code-giver's action.
export async function submitDraft(orderId, user, { reason = "Submitted", selfApproveCredit = true, attribution = null } = {}) {
  const { rows: [order] } = await pool.query(
    `SELECT o.*, c.erp_customer_id, c.name AS customer_name, c.closed_at AS customer_closed_at
     FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`,
    [orderId]
  );
  if (!order) return fail(404, { error: "Order not found" });
  if (order.status !== "draft") return fail(409, { error: `Cannot submit an order that is already "${order.status}"` });
  if (order.cancelled_at) return fail(409, { error: "The customer cancelled this order in KAD OS -- it cannot be submitted", code: "cancelled_by_customer" });
  if (order.customer_closed_at) return fail(409, CUSTOMER_CLOSED_ERROR); // a draft from before the customer was closed
  if (!String(order.erp_customer_id ?? "").trim()) {
    return fail(400, { error: "This customer has no ERP customer ID -- provide one to submit the order", code: "erp_id_required" });
  }
  // A draft can wait for days: what it holds must still be on the shelf when it goes into the queue.
  const { rows: draftLines } = await pool.query("SELECT product_id, quantity FROM order_items WHERE order_id = $1", [order.id]);
  const outOfStock = await outOfStockProducts(draftLines, { excludeOrderId: order.id });
  if (outOfStock.length) {
    return fail(409, { error: `Out of stock: ${outOfStock.map((p) => p.name).join(", ")}. Remove ${outOfStock.length > 1 ? "them" : "it"} from the order.`, code: "out_of_stock", products: outOfStock });
  }

  // Guarded by status = 'draft': a concurrent submit of the same order (a double tap, two tabs) gets 0 rows and a 409.
  const credit = await evaluateCredit(pool, order.customer_id, order.total_amd, order.id);
  const ownCredit = selfApproveCredit && Boolean(credit?.exceeded) && canConfirmSubmittedOrders(user.role); // theirs to decide (2026-11-19)
  const { rows: [updated] } = await pool.query(
    `UPDATE orders SET status = 'submitted', updated_at = now(),
            credit_status = $2, credit_exposure_amd = $3, credit_limit_snapshot_amd = $4,
            credit_decided_by = CASE WHEN $5 THEN $6::int ELSE credit_decided_by END, credit_decided_at = CASE WHEN $5 THEN now() ELSE credit_decided_at END
     WHERE id = $1 AND status = 'draft' RETURNING *`,
    [order.id, credit?.exceeded ? (ownCredit ? "approved" : "pending") : "not_required", credit ? credit.exposure : null, credit ? credit.limit : null, ownCredit, user.id]
  );
  if (!updated) return fail(409, { error: "This order was already submitted (or changed) by another request" });
  if (ownCredit) await historyOfOwnApproval(pool, updated, user.id, { credit: true });
  await pool.query(
    `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by) VALUES ($1, 'draft', 'submitted', $2, $3)`,
    [order.id, reason, user.id]
  );
  const { rows: items } = await pool.query("SELECT oi.*, p.unit AS size FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = $1 ORDER BY oi.id", [order.id]);
  notifySubmitted({ ...updated, customer_name: order.customer_name }, user, attribution).catch((err) => console.error("Post-order-submit notification failed:", err));
  return { ok: true, order: { ...updated, erp_customer_id: order.erp_customer_id }, items };
}

// After answering: Telegram, the discount approvers, the people told of every new order. A draft sent when someone gave the code names its
// placer: "<placer>'s order (sent when <giver> gave the code)" (review X3b-final 3).
async function notifySubmitted(order, user, attribution) {
  const { rows: repRows } = await pool.query("SELECT name FROM users WHERE id = $1", [user.id]);
  const repName = repRows[0]?.name || "Someone";
  const amount = Number(order.total_amd).toLocaleString();
  const who = attribution ? `${attribution.placerName}'s order (sent when ${attribution.giverName} gave the code)` : repName;
  notifyTelegram(`🛒 <b>New order</b>\n${escapeHtml(who)} — ${escapeHtml(order.customer_name)}\n${amount} AMD`);
  const approverIds = order.approval_status === "pending" ? await notifyApproversOf("discount", order.id) : [];
  const { rows: notifyRecipients } = await pool.query("SELECT id FROM users WHERE role = ANY($1)", [ORDER_NOTIFY_ROLES]);
  const body = attribution
    ? `${await hyName(attribution.placerName)}-ի պատվերը (ուղարկվեց, երբ ${await hyName(attribution.giverName)}-ը տվեց Excel կոդը)՝ ${order.customer_name} — ${amount} դր։`
    : `${await hyName(repName)}-ը պատվեր է ուղարկել ${order.customer_name}-ի համար — ${amount} դր։`;
  for (const recipient of notifyRecipients) {
    if (approverIds.includes(recipient.id)) continue;
    notifyUser(recipient.id, "order_placed", { title: "Նոր պատվեր", body, url: `/#/orders?open=${order.id}` });
  }
}

// The drafts of this customer that waited only for its code: never submitted and no draft reason (a draft a director rejected or the
// warehouse sent back waits for its own fix), not cancelled. Review X3b-final 1: only the drafts the code-giver could submit by hand go
// (their own; any draft for the admin and canSubmitOrdersForOthers); a credit-limit exception is never self-approved here. Every other
// draft stays a draft and its placer is told the customer now has a code. A draft that fails never fails the code (review item 5).
// -> [{ id, order_code, submitted, status, credit_status, approval_status, waiting_for_placer, error, code }]
export async function submitWaitingDrafts(customerId, giver, { exceptOrderId = null } = {}) {
  const { rows } = await pool.query(
    `SELECT o.id, o.order_code, o.user_id, u.name AS placer_name, c.name AS customer_name, c.erp_customer_id
       FROM orders o JOIN customers c ON c.id = o.customer_id LEFT JOIN users u ON u.id = o.user_id
      WHERE o.customer_id = $1 AND o.status = 'draft' AND o.cancelled_at IS NULL AND o.draft_reason IS NULL AND o.id IS DISTINCT FROM $2::int
        AND NOT EXISTS (SELECT 1 FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = 'submitted')
      ORDER BY o.id`,
    [customerId, exceptOrderId]
  );
  if (!rows.length) return [];
  const { rows: [g] } = await pool.query("SELECT name FROM users WHERE id = $1", [giver.id]);
  const giverName = g?.name || "Someone";
  const results = [];
  const placersToTell = new Map(); // placer id -> the row (one notification per placer)
  for (const d of rows) {
    const mayByHand = d.user_id === giver.id || giver.role === "admin" || canSubmitOrdersForOthers(giver.role);
    if (!mayByHand) {
      results.push({ id: d.id, order_code: d.order_code, submitted: false, waiting_for_placer: true, error: "Waits for its placer to submit it", code: "waits_for_placer" });
      if (d.user_id && !placersToTell.has(d.user_id)) placersToTell.set(d.user_id, d);
      continue;
    }
    try {
      const own = d.user_id === giver.id;
      const r = await submitDraft(d.id, giver, {
        reason: "Submitted when the customer was given its ERP code",
        selfApproveCredit: false,
        attribution: own ? null : { placerName: d.placer_name || "Someone", giverName },
      });
      if (r.ok) {
        results.push({ id: d.id, order_code: d.order_code, submitted: true, status: r.order.status, credit_status: r.order.credit_status, approval_status: r.order.approval_status });
        if (!own && d.user_id) {
          notifyUser(d.user_id, "order_status_changed", {
            title: "Պատվերն ուղարկվեց",
            body: `${d.customer_name}-ը ստացավ Excel կոդ ${d.erp_customer_id}․ ${await hyName(giverName)}-ը ուղարկեց ձեր պատվերը ${d.order_code}։`,
            url: `/#/orders?open=${d.id}`,
          }).catch(() => {});
        }
      } else {
        results.push({ id: d.id, order_code: d.order_code, submitted: false, error: r.body.error, code: r.body.code ?? null });
      }
    } catch (err) {
      console.error(`Submitting waiting draft ${d.id} failed:`, err);
      results.push({ id: d.id, order_code: d.order_code, submitted: false, error: "Could not be submitted; submit it by hand", code: "submit_failed" });
    }
  }
  for (const [placerId, d] of placersToTell) {
    notifyUser(placerId, "order_status_changed", {
      title: "Excel կոդ տրված է",
      body: `${d.customer_name}-ն այժմ ունի Excel կոդ ${d.erp_customer_id}․ կարող եք ուղարկել ձեր պատվերը։`,
      url: `/#/orders?open=${d.id}`,
    }).catch(() => {});
  }
  return results;
}
