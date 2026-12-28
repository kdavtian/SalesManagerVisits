// Order returns and cancellations (owner, 2026-10-24).
//   cancel: the order is not delivered yet -> approval cancels it (the KAD OS way: back to draft with cancelled_at, out of every live queue);
//           a packed order waits for the warehouse manager to put the goods back first.
//   return: the order was delivered -> approval, then the warehouse manager confirms what came back (good / damaged), then it is done.
// Money: Excel stays the truth. The return carries a provisional credit (what the customer paid per unit x quantity) that the customer card shows
// until the negative line arrives from Excel (matchReturnsToErp) or the accountant marks it recorded.
// A return is a credit (the total is reduced) or a replacement (approval creates a new order of the same goods): returnReplacement.js.
import { syncOrderPostSoon } from "./orderGroupPost.js";
import { isDone } from "./orderRecord.js";
import { WITHDRAW_WAITING_REQUEST_SQL } from "./accountingStatus.js";
import { canApproveReturns } from "../shared/roles.js";
import { ownsCustomerRow, ownCustomersSql } from "../customers/customerAccess.js";
import { createOpsTask, usersWithRole } from "../team/opsTasks.js";
import { ORDER_NOTIFY_ROLES } from "../shared/notificationPreferences.js";
import { pool } from "../db/pool.js";
import { notifyApproversOf, notifyDecisionOf } from "../system/requests/notify.js";
import { notifyUser } from "../shared/notifications.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { RETURNS_AFTER_STOP_SQL, isLiveAppOrderSql } from "../money/liveDebt.js";
import { excelStopped, returnNotBookedSql } from "../erp/excelStopped.js";
import { takeBackOrderPointsIfNoLongerEarned } from "../bonus/bonusSourceIngest.js";
import { createReplacementOrder, lineCredit, notifyReplacementOrder, replacementBlockedReason, resolutionOf, unitCredit } from "./returnReplacement.js";

export const RETURN_REASONS = ["damaged", "wrong_product", "expired", "changed_mind", "quality", "other"];
export class ReturnError extends Error {
  constructor(message, status = 400, code = undefined) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const CANCELLABLE = ["submitted", "confirmed", "packed_stock_out"];

// What the customer really paid per unit: the order's own discount is spread over its lines.
function creditFactor(order, items) {
  const subtotal = items.reduce((s, i) => s + Number(i.line_total_amd), 0);
  return subtotal > 0 ? Number(order.total_amd) / subtotal : 1;
}

// How much of each order line was already returned (requested, approved or done; a rejected return gives nothing back). Keyed by order_items.id.
// A return line normally points at its order line. One whose line is gone (a correction before 2026-11-28 deleted and re-inserted every line,
// so its order_item_id became NULL) counts by product instead, on the order's current lines of that product -- otherwise the same goods could
// be returned and credited again (Phase 0 item 0.4).
export async function returnedQuantities(orderId, db = pool) {
  const { rows: items } = await db.query("SELECT id, product_id, quantity::float8 AS quantity FROM order_items WHERE order_id = $1 ORDER BY id", [orderId]);
  const { rows } = await db.query(
    `SELECT ri.order_item_id, ri.product_id, SUM(ri.quantity)::float8 AS qty
     FROM order_return_items ri JOIN order_returns r ON r.id = ri.return_id
     WHERE r.order_id = $1 AND r.kind = 'return' AND r.status <> 'rejected' GROUP BY ri.order_item_id, ri.product_id`,
    [orderId]
  );
  const out = new Map(items.map((i) => [i.id, 0]));
  const loose = new Map(); // product_id -> returned quantity whose order line no longer exists
  for (const r of rows) {
    if (r.order_item_id != null && out.has(r.order_item_id)) out.set(r.order_item_id, out.get(r.order_item_id) + r.qty);
    else if (r.product_id != null) loose.set(r.product_id, (loose.get(r.product_id) ?? 0) + r.qty);
  }
  for (const i of items) {
    const rest = loose.get(i.product_id);
    if (!rest) continue;
    const take = Math.min(rest, Math.max(0, i.quantity - out.get(i.id)));
    out.set(i.id, out.get(i.id) + take);
    loose.set(i.product_id, rest - take);
  }
  // more came back than the order now holds: it stays on the product's last line, so nothing of it shows as returnable
  for (const i of [...items].reverse()) {
    const rest = loose.get(i.product_id);
    if (rest > 0) {
      out.set(i.id, out.get(i.id) + rest);
      loose.set(i.product_id, 0);
    }
  }
  return out;
}

// Returned quantity per product (same returns as above): a correction may not take a product below it.
export async function returnedByProduct(orderId, db = pool) {
  const { rows } = await db.query(
    `SELECT COALESCE(ri.product_id, oi.product_id) AS product_id, MIN(ri.product_name) AS product_name, SUM(ri.quantity)::float8 AS qty
     FROM order_return_items ri JOIN order_returns r ON r.id = ri.return_id LEFT JOIN order_items oi ON oi.id = ri.order_item_id
     WHERE r.order_id = $1 AND r.kind = 'return' AND r.status <> 'rejected' GROUP BY 1`,
    [orderId]
  );
  return rows;
}

// A sales manager may act on their own orders and their own customers' orders (ownsCustomer: customers/customerAccess.js ownsCustomerRow,
// by channel once owner_live is on); everyone with an approval role on any.
export function mayRequest(user, order, ownsCustomer) {
  if (user.role === "sales_manager") return order.user_id === user.id || ownsCustomer === true;
  return ["admin", "ceo", "operations_director", "sales_director", "accountant"].includes(user.role);
}

export async function requestReturn(user, body) {
  const made = await saveReturnRequest(user, body);
  // Someone who decides returns themselves (admin, CEO, ... per the approval settings) does not wait for anybody (owner, 2026-11-14: "Admin should be
  // highest authority"): their request is approved at once. A cancel is then done (a packed order first goes back to the warehouse), a return waits
  // only for the warehouse to take the goods back. Decided after the request's own connection is released (never two connections at once), and if
  // the decision fails (the order moved on meanwhile) the request simply waits like anyone's, with the approvers told.
  // A rep's own order that management has not confirmed yet (owner, 2026-11-14): nothing has happened to it, so the rep cancels it alone too;
  // management, who were told about the order when it came in, are told it is gone.
  // (never confirmed before: an order a director reopened to change it was already approved once, so it still needs management)
  // (never a replacement order: it carries an approver's decision about a return, so cancelling it needs a decision too -- review 2026-12-02)
  const ownUnconfirmed = made.kind === "cancel" && made.orderStatus === "submitted" && made.orderUserId === user.id && !made.wasConfirmed && !made.isReplacement;
  if (canApproveReturns(user.role) || ownUnconfirmed) {
    try {
      const decided = await decideReturn(user, made.id, { approve: true, note: null, expectStatus: canApproveReturns(user.role) ? null : "submitted" });
      // the order's own rep hears that management cancelled / took back their order
      if (made.orderUserId && made.orderUserId !== user.id) {
        notifyUser(made.orderUserId, "order_status_changed", {
          title: made.kind === "cancel" ? "Պատվերը չեղարկվեց" : "Պատվերի վերադարձ",
          body: made.customerName ?? "",
          url: "/#/orders",
        }).catch(() => {});
      }
      if (ownUnconfirmed && !canApproveReturns(user.role)) {
        notifyRoles(ORDER_NOTIFY_ROLES, user.id, { title: "Պատվերը չեղարկվեց", body: made.customerName ?? "", url: "/#/orders" });
      }
      const { status, replacement_order: replacementOrder, replacement_skipped: skipped } = decided;
      return {
        id: made.id, kind: made.kind, status, self_decided: true,
        ...(replacementOrder ? { replacement_order: replacementOrder } : {}),
        ...(skipped ? { resolution: decided.resolution, replacement_skipped: skipped } : {}),
      };
    } catch (err) {
      console.error(`Return #${made.id}: deciding it at once failed, it waits for a decision:`, err.message);
    }
  }
  // every person who may decide it gets a push that opens the request card (owner, 2026-11-08)
  notifyApproversOf("return", made.id);
  return { id: made.id, kind: made.kind, status: "requested" };
}

async function saveReturnRequest(user, body) {
  const orderId = Number(body.order_id);
  const reason = String(body.reason ?? "");
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) || null : null;
  if (!RETURN_REASONS.includes(reason)) throw new ReturnError("Choose the reason");
  if (reason === "other" && !note) throw new ReturnError("Explain the \"Other\" reason");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [order] } = Number.isInteger(orderId)
      ? await client.query("SELECT o.*, c.assigned_manager_id AS customer_manager_id, c.sales_channel AS customer_sales_channel, c.name AS customer_name FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1 FOR UPDATE OF o", [orderId])
      : { rows: [] };
    if (!order) throw new ReturnError("Order not found", 404);
    const ownsCustomer = await ownsCustomerRow(user, { assigned_manager_id: order.customer_manager_id, sales_channel: order.customer_sales_channel }, client);
    if (!mayRequest(user, order, ownsCustomer)) throw new ReturnError("Not allowed", 403);
    if (order.cancelled_at) throw new ReturnError("This order is already cancelled", 409);
    const { rows: items } = await client.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [orderId]);
    const factor = creditFactor(order, items);
    let kind;
    let picked = [];
    if (isDone(order.status)) {
      kind = "return";
      const wanted = Array.isArray(body.items) ? body.items : [];
      if (!wanted.length) throw new ReturnError("Choose what is returned");
      const already = await returnedQuantities(orderId, client);
      const byId = new Map(items.map((i) => [i.id, i]));
      const seen = new Set();
      for (const w of wanted) {
        const item = byId.get(Number(w.order_item_id));
        const qty = Number(w.quantity);
        if (!item || seen.has(item.id)) throw new ReturnError("Unknown order line");
        seen.add(item.id);
        if (!(qty > 0)) throw new ReturnError("Every returned line needs a quantity");
        const left = Number(item.quantity) - (already.get(item.id) ?? 0);
        if (qty > left + 1e-9) throw new ReturnError(`Only ${left} of "${item.product_name}" can still be returned`, 409);
        picked.push({ item, qty });
      }
    } else if (CANCELLABLE.includes(order.status)) {
      kind = "cancel";
      const { rowCount } = await client.query("SELECT 1 FROM order_returns WHERE order_id = $1 AND kind = 'cancel' AND status IN ('requested', 'approved')", [orderId]);
      if (rowCount) throw new ReturnError("A cancellation of this order is already waiting", 409);
      picked = items.map((item) => ({ item, qty: Number(item.quantity) }));
    } else {
      throw new ReturnError("A draft order is simply deleted, it needs no cancellation", 400);
    }
    // each line is the unit credit (rounded to the dram) x quantity, like any order line, and the credit is their sum (returnReplacement.js)
    for (const p of picked) p.unit = unitCredit(p.item.unit_price_amd, factor);
    const credit = kind === "return" ? picked.reduce((s, p) => s + lineCredit(p.unit, p.qty), 0) : 0;
    // a return asks what happens to the money: reduce the total (default) or send the same goods again; a cancellation is always "credit"
    const resolution = kind === "return" ? resolutionOf(body.resolution) : "credit";
    const { rows: [ret] } = await client.query(
      `INSERT INTO order_returns (order_id, customer_id, kind, reason, note, order_status_at_request, credit_amd, requested_by, resolution)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [orderId, order.customer_id, kind, reason, note, order.status, credit, user.id, resolution]
    );
    for (const p of picked) {
      await client.query(
        `INSERT INTO order_return_items (return_id, order_item_id, product_id, product_name, brand, quantity, unit_credit_amd, line_credit_amd)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [ret.id, p.item.id, p.item.product_id, p.item.product_name, p.item.brand ?? null, p.qty, p.unit, lineCredit(p.unit, p.qty)]
      );
    }
    await client.query("COMMIT");
    const { rowCount: wasConfirmed } = await client.query("SELECT 1 FROM order_status_history WHERE order_id = $1 AND new_status = 'confirmed' LIMIT 1", [orderId]);
    return { id: ret.id, kind, orderUserId: order.user_id, orderStatus: order.status, customerName: order.customer_name, wasConfirmed: wasConfirmed > 0, isReplacement: order.replacement_for_return_id != null };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function notifyRoles(roles, exceptUserId, payload) {
  try {
    const { rows } = await pool.query("SELECT id FROM users WHERE role = ANY($1)", [roles]);
    for (const u of rows) if (u.id !== exceptUserId) await notifyUser(u.id, "order_status_changed", payload);
  } catch (err) {
    console.error("Return notification failed:", err);
  }
}

async function applyCancel(client, order, ret, userId) {
  await client.query(
    // a document request still waiting for Lily is withdrawn with it
    `UPDATE orders SET status = 'draft', cancelled_at = now(), cancel_reason = $2, draft_reason = $3, updated_at = now(), ${WITHDRAW_WAITING_REQUEST_SQL} WHERE id = $1`,
    [order.id, ret.note ?? ret.reason, `Cancelled (request #${ret.id})`]
  );
  await client.query("DELETE FROM route_stops WHERE order_id = $1 AND completed_at IS NULL", [order.id]);
  await client.query(`INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by) VALUES ($1, $2, 'draft', $3, $4)`, [order.id, order.status, `Cancelled (request #${ret.id})`, userId]);
}

// A packed order was cancelled (owner, 2026-11-14): the warehouse manager gets a task at once to put its goods back on the shelf and confirm it on
// the Returns screen, so they are not left in the packed area; the task closes by itself when they confirm (receiveReturn).
async function putBackTask(order, returnId) {
  try {
    const { rows: [c] } = await pool.query("SELECT name FROM customers WHERE id = $1", [order.customer_id]);
    const { rows: items } = await pool.query("SELECT product_name, quantity FROM order_return_items WHERE return_id = $1 ORDER BY id", [returnId]);
    const code = order.order_code ?? `#${order.id}`;
    const lines = items.map((i) => `${code}: ${i.product_name} × ${Number(i.quantity)}`);
    // one open task per customer (a database rule): a second cancelled packed order of the same customer adds its lines to the open one
    const appendToOpen = async () => {
      const { rows: [open] } = await pool.query("SELECT id FROM tasks WHERE auto_kind = 'cancel_putback' AND customer_id = $1 AND status = 'open' LIMIT 1", [order.customer_id]);
      if (!open) return false;
      const { rows: [{ n }] } = await pool.query("SELECT COALESCE(MAX(sort_order), 0)::int AS n FROM task_items WHERE task_id = $1", [open.id]);
      for (const [i, text] of lines.entries()) await pool.query("INSERT INTO task_items (task_id, text, sort_order) VALUES ($1, $2, $3)", [open.id, text.slice(0, 300), n + 1 + i]);
      return true;
    };
    if (await appendToOpen()) return;
    const [assigneeId] = await usersWithRole("warehouse_manager");
    if (!assigneeId) return; // no warehouse manager: the push above still went to the admin
    const created = await createOpsTask({
      kind: "cancel_putback",
      title: `Հետ դիր չեղարկված պատվերի ապրանքը՝ ${c?.name ?? ""}`.trim().slice(0, 200),
      assigneeId,
      customerId: order.customer_id,
      items: ["Վերադարձներ էջում նշիր «Ապրանքը պահեստում է»", ...lines],
    });
    // two cancellations of this customer approved at the same moment: the other one made the task first, so this order's lines go onto it
    if (!created) await appendToOpen();
  } catch (err) {
    console.error(`Put-back task for return #${returnId} failed:`, err.message);
  }
}

async function closePutBackTask(customerId, note = "Ապրանքը պահեստում է") {
  // still another cancelled packed order of this customer waiting: its task stays
  // (one whose order moved on, e.g. delivered, can never be received: it does not keep the task open)
  const { rowCount } = await pool.query(
    "SELECT 1 FROM order_returns r JOIN orders o ON o.id = r.order_id WHERE r.customer_id = $1 AND r.kind = 'cancel' AND r.status = 'approved' AND o.status = 'packed_stock_out' AND o.cancelled_at IS NULL",
    [customerId]
  );
  if (rowCount) return;
  const { rows } = await pool.query(
    `UPDATE tasks SET status = 'done', completed_at = now(), completion_note = $2, updated_at = now()
     WHERE auto_kind = 'cancel_putback' AND customer_id = $1 AND status = 'open' RETURNING id`,
    [customerId, note]
  );
  for (const r of rows) await pool.query("UPDATE task_items SET done = true, done_at = COALESCE(done_at, now()) WHERE task_id = $1", [r.id]);
}

async function loadForUpdate(client, id) {
  const { rows: [ret] } = await client.query("SELECT * FROM order_returns WHERE id = $1 FOR UPDATE", [id]);
  if (!ret) throw new ReturnError("Not found", 404);
  const { rows: [order] } = await client.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [ret.order_id]);
  return { ret, order };
}

// `resolution` (optional, a return only): the approver may change what the requester chose (reduce the total / send a replacement).
export async function decideReturn(user, id, { approve, note, expectStatus = null, resolution = undefined }) {
  const text = typeof note === "string" ? note.trim().slice(0, 500) || null : null;
  if (!approve && !text) throw new ReturnError("Write why it is rejected");
  if (resolution !== undefined && resolution !== null && resolution !== "credit" && resolution !== "replacement") throw new ReturnError("Unknown resolution");
  const client = await pool.connect();
  let outcome;
  let replacement = null;
  let replacementSkipped = null;
  try {
    await client.query("BEGIN");
    const { ret, order } = await loadForUpdate(client, id);
    if (ret.status !== "requested") throw new ReturnError("Already decided", 409);
    // a rep's own cancel decided alone: only while the order is still the unconfirmed one it was when asked (a director may have confirmed it since)
    if (expectStatus && order.status !== expectStatus) throw new ReturnError("The order has changed since the request", 409);
    if (!approve) {
      await client.query("UPDATE order_returns SET status = 'rejected', decided_by = $2, decided_at = now(), decision_note = $3, updated_at = now() WHERE id = $1", [id, user.id, text]);
      outcome = "rejected";
    } else if (ret.kind === "cancel") {
      if (order.cancelled_at || !CANCELLABLE.includes(order.status)) throw new ReturnError("The order has changed since the request (it may be delivered now): reject this one and request a return", 409);
      if (order.status === "packed_stock_out") {
        await client.query("UPDATE order_returns SET status = 'approved', decided_by = $2, decided_at = now(), decision_note = $3, updated_at = now() WHERE id = $1", [id, user.id, text]);
        outcome = "approved_waiting_warehouse";
      } else {
        await applyCancel(client, order, ret, user.id);
        await client.query("UPDATE order_returns SET status = 'done', decided_by = $2, decided_at = now(), decision_note = $3, updated_at = now() WHERE id = $1", [id, user.id, text]);
        outcome = "done";
      }
    } else {
      if (resolution) ret.resolution = resolution;
      // a replacement that cannot be sent (the customer is closed) is approved as a credit: the total is reduced instead, and the answer says so
      if (ret.resolution === "replacement") {
        replacementSkipped = await replacementBlockedReason(client, order);
        if (replacementSkipped) ret.resolution = "credit";
      }
      await client.query("UPDATE order_returns SET status = 'approved', decided_by = $2, decided_at = now(), decision_note = $3, resolution = $4, updated_at = now() WHERE id = $1", [id, user.id, text, ret.resolution]);
      // the same goods are sent again: the new order is made in this same transaction (one per return: returnReplacement.js)
      if (ret.resolution === "replacement") replacement = await createReplacementOrder(client, ret, order, user.id);
      outcome = "approved_waiting_warehouse";
    }
    await client.query("COMMIT");
    // cancelled, or every piece returned: the order's delivery bonus point is taken back (plan 1.7; never fails this request)
    // (not awaited: this transaction's connection is still held here; the call never throws)
    if (outcome !== "rejected") takeBackOrderPointsIfNoLongerEarned(order.id, { reason: `Order ${ret.kind} #${id}`, actorId: user.id });
    notifyDecisionOf("return", id, { deciderId: user.id, approved: outcome !== "rejected", reason: text, type: "order_status_changed" });
    // a confirmed order cancelled outright: the accountants' group is told not to issue its document (orderGroupPost.js; not awaited)
    if (outcome === "done" && ret.kind === "cancel") syncOrderPostSoon(order.id, { byId: user.id, reason: ret.note ?? null });
    // the new order is told like any new order (not awaited: this transaction's connection is still held here; never throws)
    if (replacement?.created) notifyReplacementOrder(replacement, { customerName: replacement.customer_name, actorId: user.id });
    if (outcome === "approved_waiting_warehouse") {
      // every warehouse manager and the admin get the push as before; a cancelled packed order also gets a task (not awaited: this
      // transaction's connection is still held here)
      notifyRoles(["warehouse_manager", "admin"], user.id, { title: "Վերադարձ՝ ապրանքը ստանալու համար", body: "", url: "/#/returns" });
      if (ret.kind === "cancel") putBackTask(order, id);
    }
    return {
      status: outcome === "rejected" ? "rejected" : outcome === "done" ? "done" : "approved",
      ...(replacement ? { replacement_order: { id: replacement.id, order_code: replacement.order_code } } : {}),
      ...(replacementSkipped ? { resolution: "credit", replacement_skipped: replacementSkipped } : {}),
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// An approved cancel waits for the packed goods to come back. Once the order is delivered or cancelled another way it never will: closed
// as rejected with this note (the order itself is left as it is).
const STALE_CANCEL_TASK_NOTE = "Պատվերը առաքվել կամ չեղարկվել է. վերադարձնելու բան չկա";
const STALE_CANCEL_SET = "status = 'rejected', decision_note = 'Փակվել է. պատվերը առաքվել կամ չեղարկվել է մինչ ապրանքի վերադարձը', updated_at = now()";
export async function closeStaleCancels(db = pool) {
  const { rows } = await db.query(
    `UPDATE order_returns r SET ${STALE_CANCEL_SET}
     FROM orders o WHERE o.id = r.order_id AND r.kind = 'cancel' AND r.status = 'approved' AND (o.cancelled_at IS NOT NULL OR o.status <> 'packed_stock_out')
     RETURNING r.customer_id`
  );
  // their "put the goods back" tasks too (kept while another packed cancel of the customer still waits)
  for (const customerId of new Set(rows.map((r) => r.customer_id))) await closePutBackTask(customerId, STALE_CANCEL_TASK_NOTE);
  return rows.length;
}

// The warehouse manager: the goods are back. Each returned line is good (back to stock) or damaged (written off).
export async function receiveReturn(user, id, body = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { ret, order } = await loadForUpdate(client, id);
    if (ret.status !== "approved") throw new ReturnError("This return is not waiting for the warehouse", 409);
    // a cancel whose order moved on after the approval (delivered, or cancelled another way): nothing comes back to the warehouse, so the
    // request is closed instead of staying in the warehouse's list for ever (owner, 2026-12-09: order 26112311 delivered the next day)
    if (ret.kind === "cancel" && (order.cancelled_at || order.status !== "packed_stock_out")) {
      await client.query(`UPDATE order_returns SET ${STALE_CANCEL_SET} WHERE id = $1`, [id]);
      await client.query("COMMIT");
      await closePutBackTask(ret.customer_id, STALE_CANCEL_TASK_NOTE).catch((err) => console.error("Closing the put-back task failed:", err.message));
      return { status: "closed", reason: "order_moved_on" };
    }
    const { rows: items } = await client.query("SELECT id FROM order_return_items WHERE return_id = $1", [id]);
    const conditions = new Map((Array.isArray(body.items) ? body.items : []).map((i) => [Number(i.id), i.condition === "damaged" ? "damaged" : "good"]));
    for (const it of items) await client.query("UPDATE order_return_items SET condition = $2 WHERE id = $1", [it.id, conditions.get(it.id) ?? "good"]);
    if (ret.kind === "cancel") await applyCancel(client, order, ret, user.id);
    await client.query("UPDATE order_returns SET status = 'done', received_by = $2, received_at = now(), updated_at = now() WHERE id = $1", [id, user.id]);
    await client.query("COMMIT");
    takeBackOrderPointsIfNoLongerEarned(order.id, { reason: `Order ${ret.kind} #${id}`, actorId: user.id }); // not awaited (connection held); never throws
    if (ret.kind === "cancel") syncOrderPostSoon(order.id, { byId: user.id, reason: ret.note ?? null });
    if (ret.requested_by) notifyUser(ret.requested_by, "order_status_changed", { title: ret.kind === "return" ? "Վերադարձը ստացվել է պահեստում" : "Պատվերը չեղարկվեց", body: "", url: "/#/returns" }).catch(() => {});
    // (not once Excel is stopped: there is no Excel to enter it in, plan X1)
    if (ret.kind === "return") excelStopped().then((stopped) => stopped || notifyRoles(["accountant"], user.id, { title: "Վերադարձ՝ մուտքագրել Excel-ում", body: "", url: "/#/returns" })).catch(() => {});
    else closePutBackTask(ret.customer_id).catch((err) => console.error("Closing the put-back task failed:", err.message)); // not awaited (connection held)
    return { status: "done" };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function markRecorded(user, id) {
  // Excel stopped (plan X1, third review H1): "Recorded in Excel" would erase the credit the live debt takes off -- there is no Excel to book it
  if (await excelStopped()) throw new ReturnError("Excel is marked stopped: a return is no longer recorded in Excel (the live debt takes its credit off)", 409, "excel_stopped");
  const { rowCount, rows } = await pool.query(
    "UPDATE order_returns SET recorded_at = now(), recorded_by = $2, recorded_via = 'manual', updated_at = now() WHERE id = $1 AND kind = 'return' AND status IN ('approved', 'done') AND recorded_at IS NULL RETURNING id",
    [id, user.id]
  );
  if (!rowCount) throw new ReturnError("Nothing to record", 409);
  return { id: rows[0].id };
}

// After an ERP sync: a return whose goods appear as negative lines of the same customer and product (at least the returned quantity, dated from the day it was
// requested) is recorded in Excel. Best effort: the accountant can always mark it by hand.
export async function matchReturnsToErp(db = pool) {
  const { rows: open } = await db.query(
    `SELECT r.id, r.requested_at, c.erp_customer_id FROM order_returns r JOIN customers c ON c.id = r.customer_id
     WHERE r.kind = 'return' AND r.status IN ('approved', 'done') AND r.recorded_at IS NULL AND c.erp_customer_id IS NOT NULL`
  );
  let matched = 0;
  for (const r of open) {
    const { rows: items } = await db.query(
      `SELECT ri.quantity::float8 AS qty, lower(p.erp_product_id) AS erp_product FROM order_return_items ri LEFT JOIN products p ON p.id = ri.product_id WHERE ri.return_id = $1`,
      [r.id]
    );
    if (!items.length || items.some((i) => !i.erp_product)) continue;
    const since = yerevanToday(new Date(r.requested_at));
    const { rows: lines } = await db.query(
      `SELECT lower(product_id) AS erp_product, SUM(-qty)::float8 AS qty FROM erp_order_lines WHERE erp_customer_id = $1 AND qty < 0 AND order_date >= $2::date GROUP BY 1`,
      [r.erp_customer_id, since]
    );
    const have = new Map(lines.map((l) => [l.erp_product, l.qty]));
    const need = new Map();
    for (const i of items) need.set(i.erp_product, (need.get(i.erp_product) ?? 0) + i.qty);
    if ([...need].every(([p, q]) => (have.get(p) ?? 0) + 1e-9 >= q)) {
      await db.query("UPDATE order_returns SET recorded_at = now(), recorded_via = 'erp', updated_at = now() WHERE id = $1 AND recorded_at IS NULL", [r.id]);
      matched++;
    }
  }
  return matched;
}

export async function listReturns(user, { status, orderId, customerId, limit = 100 } = {}) {
  const params = [];
  const where = [];
  if (status) where.push(`r.status = $${params.push(status)}`);
  if (orderId) where.push(`r.order_id = $${params.push(Number(orderId))}`);
  if (customerId) where.push(`r.customer_id = $${params.push(Number(customerId))}`);
  if (user.role === "sales_manager") where.push(`(r.requested_by = $${params.push(user.id)} OR ${await ownCustomersSql(user, "c", params)})`);
  const { rows } = await pool.query(
    `SELECT r.id, r.order_id, r.customer_id, r.kind, r.status, r.reason, r.note, r.order_status_at_request, r.credit_amd::float8 AS credit_amd,
            r.requested_at, r.decided_at, r.decision_note, r.received_at, r.recorded_at, r.recorded_via,
            r.resolution, r.replacement_order_id, ro.order_code AS replacement_order_code,
            o.order_code, c.name AS customer_name, ru.name AS requested_by_name, du.name AS decided_by_name,
            (SELECT COALESCE(json_agg(json_build_object('id', i.id, 'product_name', i.product_name, 'brand', i.brand, 'quantity', i.quantity::float8, 'unit_credit_amd', i.unit_credit_amd::float8, 'line_credit_amd', i.line_credit_amd::float8, 'condition', i.condition) ORDER BY i.id), '[]')
               FROM order_return_items i WHERE i.return_id = r.id) AS items
     FROM order_returns r
     JOIN orders o ON o.id = r.order_id JOIN customers c ON c.id = r.customer_id LEFT JOIN orders ro ON ro.id = r.replacement_order_id
     LEFT JOIN users ru ON ru.id = r.requested_by LEFT JOIN users du ON du.id = r.decided_by
     ${where.length ? `WHERE ${where.join(" AND ") || "TRUE"}` : ""}
     ORDER BY (r.status IN ('requested', 'approved')) DESC, r.requested_at DESC LIMIT ${Math.min(300, Math.max(1, Number(limit) || 100))}`,
    params
  );
  return rows;
}

// The credit shown on a customer until Excel has the negative lines: approved / done returns not yet recorded. A return of an app order the
// Excel does not hold yet is left out when the customer has a live debt (an Excel debt figure): it already counts that order less its
// returns (liveDebt.js LIVE_APP_ORDERS_SQL).
// Excel stopped (plan X1): every customer has a live debt (no Excel row = 0), and the returns the live debt takes off after the stop
// (liveDebt.js RETURNS_AFTER_STOP_SQL) are not shown again.
export async function pendingCreditFor(customerId, db = pool) {
  const stopped = Boolean(await excelStopped(db));
  const { rows: [r] } = await db.query(
    `SELECT COALESCE(SUM(credit_amd), 0)::float8 AS amd, COUNT(*)::int AS n FROM order_returns
     WHERE customer_id = $2 AND kind = 'return' AND status IN ('approved', 'done') AND ${returnNotBookedSql("order_returns")}
       AND NOT (${isLiveAppOrderSql("order_returns.order_id")} AND ($3::boolean OR EXISTS (
         SELECT 1 FROM customers c JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id WHERE c.id = $2 AND erp.debt_amd IS NOT NULL)))
       AND NOT ($3::boolean AND id IN (SELECT x.id FROM (${RETURNS_AFTER_STOP_SQL}) x))
       -- answered by the one-off Excel-stop review: "Already in Excel" (in the Excel's last debt) or "Not in Excel" (taken off above)
       AND NOT ($3::boolean AND EXISTS (SELECT 1 FROM excel_stop_reviews xr WHERE xr.return_id = order_returns.id))`,
    [[Number(customerId)], Number(customerId), stopped]
  );
  return { amd: r.amd, count: r.n };
}

// For the nav / home badges: what is waiting for this user.
export async function returnCounts(user) {
  if (["admin", "ceo", "operations_director", "sales_director", "accountant"].includes(user.role)) {
    const { rows: [r] } = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'requested')::int AS to_decide,
              COUNT(*) FILTER (WHERE kind = 'return' AND status = 'done' AND recorded_at IS NULL)::int AS to_record
       FROM order_returns`
    );
    // nothing to record in Excel once it is stopped (plan X1)
    const stopped = Boolean(await excelStopped());
    const recording = (user.role === "accountant" || user.role === "admin") && !stopped;
    return { to_decide: r.to_decide, to_record: recording ? r.to_record : 0, to_receive: 0, excel_stopped: stopped };
  }
  if (user.role === "warehouse_manager") {
    const { rows: [r] } = await pool.query("SELECT COUNT(*) FILTER (WHERE status = 'approved')::int AS to_receive FROM order_returns");
    return { to_decide: 0, to_record: 0, to_receive: r.to_receive };
  }
  return { to_decide: 0, to_record: 0, to_receive: 0 };
}
