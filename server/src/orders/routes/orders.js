import { nextStatusFromDocuments, ACCOUNTING_STATUSES, WITHDRAW_WAITING_REQUEST_SQL, hasAccountingDocuments } from "../accountingStatus.js";
import { CUSTOMER_NOT_ASSIGNED, mayOpenOrderDocument, mayReachCustomerRow, ownCustomersSql, ownsCustomerRow } from "../../customers/customerAccess.js";
import { repOfCustomer } from "../../customers/owner.js";
import { addOrderSearch, productMatchesSql } from "../orderSearch.js";
import { listExcelOnlyOrders } from "../excelOnlyOrders.js";
import { accountingQueueChanged } from "../accountingEvents.js";
import { matchExistingLines, applyCorrection, isOrderChangedFlag, ORDER_CHANGED_SQL } from "../orderCorrection.js";
import { accountingBadgeCount } from "../accountingBadge.js";
import { buildOrderBlanksPdf } from "../orderBlankPdf.js";
import { getDocumentTexts } from "../../shared/documentTexts.js";
import { loadBlankOrders, previousDebts } from "../orderBlankData.js";
import { canChangeSignedOrder, SIGNED_ORDER_ERROR } from "../signedActs.js";
import { outOfStockProducts, outOfStockResponse, shortStockProducts, lockAndCheckStock } from "../orderStock.js";
import { DELIVERED_AT } from "../appStock.js";
import { excelStopped, afterExcelStopSql } from "../../erp/excelStopped.js";
import { VAGHINAK_CHECKED_SQL } from "../vaghinakChecked.js";
import { isDone, recordOrder, unrecordOrder } from "../orderRecord.js";
import { orderReturnSummary, REPLACEMENT_LOCKED_ERROR } from "../returnReplacement.js";
import { Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { uploadDirPath } from "../../shared/upload.js";
import { pdfBufferPreview } from "../../shared/pdfPreview.js";
import { pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { customerPrices, pricingDay, keepQuotedPromos } from "../../products/customerPrice.js";
import { saveSpecialPrices } from "../../customers/specialPrices.js";
import { giveErpCode, notifyErpCodeNeeded } from "../../customers/erpCode.js";
import { submitDraft, submitWaitingDrafts, historyOfOwnApproval } from "../draftSubmit.js";
import { canCorrectOrders, seesAllActivity, canConfirmOrders, canConfirmSubmittedOrders, canRequestAccountingDocs, canSetAccountingStatus, canSubmitOrdersForOthers, canAssignErpCustomerId, canRecordOrders, seesUnrecordedBadge, canMarkDeliveredWithoutRoute, seesProductCosts, seesOnlyRecentAccountingDocs, seesAmountPapers, ACCOUNTING_DOCS_RECENT_DAYS } from "../../shared/roles.js";
import { notifyTelegram, escapeHtml } from "../../shared/telegram.js";
import { notifyUser } from "../../shared/notifications.js";
import { ORDER_NOTIFY_ROLES, WAREHOUSE_NOTIFY_ROLES, DELIVERY_OUTCOME_NOTIFY_ROLES } from "../../shared/notificationPreferences.js";
import { compareProducts } from "../../../../client/public/js/productSort.js";
import { evaluateCredit } from "../creditLimit.js";
import { debtHoldInfo } from "../../money/debtAge.js";
import { autoCompleteReorderTasks } from "../../team/taskAutoComplete.js";
import { yerevanToday, yerevanDateOf } from "../../utils/yerevanDate.js";
import { decidesOwnDiscount, orderCostCheck, decideDiscountApproval, canApproveDiscountRole, AUTO_APPROVE_PCT } from "../discountPolicy.js";
import { bullets } from "../../utils/bullets.js";
import { notifyApproversOf, notifyDecisionOf } from "../../system/requests/notify.js";
import { cleanReason } from "../../system/requests/rules.js";
import { CUSTOMER_CLOSED_ERROR } from "../../customers/customerLifecycle.js";
import { syncOrderPostSoon } from "../orderGroupPost.js";
import { partnerLinkFor, priceAppOrderLines, promisedDateFor, getAppOrderSettings, firstOverLimit, contactFor } from "../appOrders.js";
import { nextOrderCode } from "../orderCode.js";
import { compareErpOrder, isCloseMatch, bestCloseMatch, compareCandidates } from "../erpTwinCompare.js";
import { hyName } from "../../team/peopleNames.js";
export { formatOrderCode } from "../orderCode.js";

export const ordersRouter = Router();

ordersRouter.use(requireAuth);

// v3 status machine (5 states): draft -> submitted -> confirmed ->
// packed_stock_out -> delivered. Every exception (director reject, WM
// stock issue, failed delivery) loops back to "draft" instead of a
// dedicated status -- see migrations/051_warehouse_delivery_v3.sql. This is
// the master map -- routes/warehouse.js and routes/delivery.js own the
// dedicated endpoints that actually perform the note-required (stock
// issue/reject) and POD-required (delivered) transitions; the generic
// PATCH below only exposes "confirmed" (see GENERIC_PATCH_TARGETS) so
// those can't be bypassed without their required extra data.
export const NEXT_STATUS = {
  draft: ["submitted"],
  submitted: ["confirmed", "draft"],
  confirmed: ["packed_stock_out", "draft"],
  packed_stock_out: ["delivered", "draft"],
  delivered: ["recorded"], // PATCH /:id/recorded (accountant / CEO / admin) or the ERP sync when the Excel shows the order (orderRecord.js)
  recorded: [],
};

// The generic PATCH /:id below only ever writes "confirmed" directly --
// draft (reject/stock-issue/delivery-failure), packed_stock_out and
// delivered all carry required extra data (a note, a mark-packed action, a
// delivery signature) that only their dedicated endpoints collect.
const GENERIC_PATCH_TARGETS = new Set(["confirmed"]);

// Snapshots each line's product name/price at build time -- shared by
// create and edit so an edited order prices its new lines exactly the same
// way a fresh order would. The price is resolved here from the customer's
// tier (never trusted from the client), except that a Gold customer can
// have individual prices: saved ones apply automatically, and a reviewer
// role (canSetPrices) can set a new one by sending unit_price_amd with
// price_override: true on the line, which is remembered for that customer.
// specialPrices: an array the typed Gold prices are collected into ([{ productId, price }]); the caller saves them (saveTypedPrices) only once
// the order itself is saved, so an order refused later (credit, downpayment, ...) changes no price.
async function buildOrderLines(items, { customerId, tier, canSetPrices = false, at = new Date(), specialPrices = null } = {}) {
  const productIds = items.map((i) => Number(i.product_id)).filter(Number.isInteger);
  const { rows: products } = productIds.length
    ? await pool.query("SELECT * FROM products WHERE id = ANY($1)", [productIds])
    : { rows: [] };
  const productById = new Map(products.map((p) => [p.id, p]));
  // A customer flagged for selling counterfeit Castrol gets no genuine Castrol until management resolves it (owner, 2026-10-24).
  if (customerId && products.some((p) => /castrol/i.test(p.brand ?? ""))) {
    const { rows: [flag] } = await pool.query("SELECT counterfeit_flag FROM customers WHERE id = $1", [customerId]);
    if (flag?.counterfeit_flag) throw new OrderValidationError("This customer is restricted from genuine Castrol until the counterfeit-product issue is resolved");
  }

  const isGold = tier === "gold" && customerId;
  // The customer's price per product: Gold special price, else the tier list price; a promo running on the order's day when it is lower
  // (plan 1.1, products/customerPrice.js). `at` = now for a new order, the order's creation for an edit.
  const prices = await customerPrices(products, { customerId, tier, day: pricingDay(at) });

  const lines = [];
  const newIndividual = [];
  for (const item of items) {
    const quantity = Number(item.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new OrderValidationError("Every item needs a positive quantity");
    }
    // Every line must resolve to a real catalog product -- no product can
    // be sold out of catalog (per decision C6). A free-text line was
    // previously allowed here for something not yet in the catalog; that
    // path is removed.
    const product = Number.isInteger(Number(item.product_id)) ? productById.get(Number(item.product_id)) : null;
    if (!product) {
      throw new OrderValidationError("Every item must be a product from the catalog");
    }
    const resolved = prices.get(product.id);
    let price = resolved.price;
    let promoId = resolved.promoId;
    if (isGold && canSetPrices && item.price_override === true && item.unit_price_amd !== undefined && item.unit_price_amd !== null) {
      const requested = Number(item.unit_price_amd);
      if (!Number.isFinite(requested) || requested < 0) {
        throw new OrderValidationError("unit_price_amd must be a non-negative number");
      }
      if (requested !== price) {
        // a price the director typed is their decision: it becomes the customer's special price, no promo on this line
        price = requested;
        promoId = null;
        if (requested !== resolved.regular) newIndividual.push([product.id, requested]);
      }
    }
    lines.push({
      product,
      product_id: product.id,
      product_name: product.name,
      brand: product.brand ?? null,
      unit_price_amd: price,
      quantity,
      line_total_amd: price * quantity,
      promo_id: promoId,
      regular_price_amd: promoId ? resolved.regular : null,
    });
  }
  if (specialPrices) for (const [productId, price] of newIndividual) specialPrices.push({ productId, price });
  // Saved in the products page's order (brand -> family -> viscosity -> spec
  // -> size), whatever order the rep tapped them in, so the order, its PDF
  // and the printed blank all read tidily. order_items are read back by id.
  lines.sort((a, b) => compareProducts(a.product, b.product));
  for (const line of lines) delete line.product;
  return lines;
}

class OrderValidationError extends Error {}

// A typed price is remembered as the customer's special price, with its history (plan 1.2, customers/specialPrices.js). After the order is saved.
async function saveTypedPrices(customerId, changes, userId) {
  if (!changes.length) return;
  try {
    await saveSpecialPrices({ customerId, changes, userId, source: "order" });
  } catch (err) {
    console.error("Saving the typed special prices failed:", err);
  }
}

// Same reviewer set as who confirms a submitted order (roles.js's
// canConfirmOrders) -- kept as one function instead of a second duplicate
// role list (B1).

// A flat-AMD discount and a percent discount are mutually exclusive on one
// order -- discount_amd wins if both are somehow nonzero (shouldn't happen,
// since the two setters below reset the other), and never goes below 0.
export function applyDiscount(subtotal, discountPct, discountAmd) {
  if (discountAmd > 0) return Math.max(0, subtotal - discountAmd);
  return subtotal * (1 - discountPct / 100);
}

// Create an order: an items array of {product_id, quantity}, every line
// resolving to a real catalog product (no free-text lines -- decision C6).
// Prices are snapshotted from the catalog at save time, not looked up live
// later -- an order is what was actually agreed, and must stay correct
// even if the catalog price changes afterward.
// Same idempotency shape GET /:id returns (order + items), used both for a
// retried submission recognized before the insert and one recognized via
// the unique-violation race below.
async function loadOrderWithItems(orderId) {
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
  const order = rows[0];
  if (!order) return null;
  const { rows: items } = await pool.query(
    "SELECT oi.*, p.unit AS size FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = $1 ORDER BY oi.id",
    [orderId]
  );
  return { ...order, items };
}

// Also mounted as POST /api/partner/orders (the KAD OS app). A KAD user account linked to a customer (partner_links) is a KAD OS
// install: its orders are forced onto that customer, take no discount from the request, and are priced by appOrders.js
// (campaigns, the app discount, the delivery promise) -- whichever of the two URLs it uses.
export async function createOrderHandler(req, res) {
  const { customer_id, checkin_id, note, items, discount_pct, discount_amd, payment_method, payment_term_days, downpayment_pct, downpayment_amd, metrics, client_ref } = req.body ?? {};
  const partner = await partnerLinkFor(req.user.id);
  const customerId = partner ? partner.customerId : Number(customer_id);
  if (!customerId || !Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: "customer_id and at least one item are required" });
  }

  // A retried submission (the offline queue's flushQueue() re-sending an
  // entry whose earlier attempt actually succeeded but whose response was
  // lost) carries the same client_ref every time -- recognize it here and
  // return the original order instead of creating a duplicate.
  if (client_ref) {
    const { rows: existingRows } = await pool.query("SELECT id FROM orders WHERE user_id = $1 AND client_ref = $2", [req.user.id, client_ref]);
    if (existingRows[0]) return res.status(201).json(await loadOrderWithItems(existingRows[0].id));
  }
  // Required going forward (item 6) -- informational only, not a
  // reintroduction of the rejected payment-approval workflow. Nullable at
  // the DB level so it doesn't break pre-existing orders; enforced here.
  if (payment_method !== "cash" && payment_method !== "invoice") {
    return res.status(400).json({ error: "payment_method must be 'cash' or 'invoice'" });
  }
  // "Payment due: N days" -- asked for both methods since 1.334.0. Cash: 0 = pay on delivery, up to 365; Invoice: 1-365.
  let paymentTermDays = null;
  if (payment_term_days !== undefined && payment_term_days !== null && payment_term_days !== "") {
    paymentTermDays = Number(payment_term_days);
    const min = payment_method === "invoice" ? 1 : 0;
    if (!Number.isInteger(paymentTermDays) || paymentTermDays < min || paymentTermDays > 365) {
      return res.status(400).json({ error: `payment_term_days must be a whole number of days between ${min} and 365` });
    }
  }
  const downpaymentPctIn = downpayment_pct === undefined || downpayment_pct === null || downpayment_pct === "" ? null : Number(downpayment_pct);
  const downpaymentAmdIn = downpayment_amd === undefined || downpayment_amd === null || downpayment_amd === "" ? null : Number(downpayment_amd);
  if (downpaymentPctIn !== null && (!Number.isFinite(downpaymentPctIn) || downpaymentPctIn < 0 || downpaymentPctIn > 100)) {
    return res.status(400).json({ error: "downpayment_pct must be a number between 0 and 100" });
  }
  if (downpaymentAmdIn !== null && (!Number.isFinite(downpaymentAmdIn) || downpaymentAmdIn < 0)) {
    return res.status(400).json({ error: "downpayment_amd must be a non-negative number" });
  }
  // How the order was made (device-side measurement, see migration 124): silently ignored when absent or odd -- it must
  // never block an order.
  const effort = {
    source: ["new", "usual", "repeat"].includes(metrics?.source) ? metrics.source : null,
    seconds: Number.isInteger(metrics?.seconds) && metrics.seconds >= 0 && metrics.seconds <= 86400 ? metrics.seconds : null,
    taps: Number.isInteger(metrics?.taps) && metrics.taps >= 0 && metrics.taps <= 10000 ? metrics.taps : null,
  };
  let discountPct = !partner && discount_pct !== undefined ? Number(discount_pct) : 0;
  if (!Number.isFinite(discountPct) || discountPct < 0 || discountPct > 100) {
    return res.status(400).json({ error: "discount_pct must be a number between 0 and 100" });
  }
  let discountAmd = !partner && discount_amd !== undefined ? Number(discount_amd) : 0;
  if (!Number.isFinite(discountAmd) || discountAmd < 0) {
    return res.status(400).json({ error: "discount_amd must be a non-negative number" });
  }
  // The two discount kinds are mutually exclusive -- a flat amount takes
  // priority if a caller somehow sent both.
  if (discountAmd > 0) discountPct = 0;

  const { rows: customerRows } = await pool.query("SELECT id, name, erp_customer_id, customer_tier, closed_at, created_by, assigned_manager_id, sales_channel, checkin_for_all FROM customers WHERE id = $1", [customerId]);
  const customer = customerRows[0];
  if (!customer) return res.status(404).json({ error: "Customer not found" });
  // A rep orders only for a customer he reaches, as at a check-in (plan D1c (d)). A KAD OS account is already held to its own customer.
  // After the client_ref check above: a resend of an order that was saved still gets it back when the customer has moved since.
  if (!partner && !(await mayReachCustomerRow(req.user, customer))) return res.status(403).json(CUSTOMER_NOT_ASSIGNED);
  // A closed customer takes no new orders (customerLifecycle.js); reopening it is one tap for the admin. After the client_ref check above,
  // so an offline resend of an order saved before the close still gets that order back.
  if (customer.closed_at) return res.status(409).json(CUSTOMER_CLOSED_ERROR);

  // An order can never be approved without its customer being linked to an
  // ERP record (see the confirm-transition guard below), so there is no
  // point letting one exist as "submitted" and waiting on a reviewer who
  // can never approve it. It lands as a draft instead -- not visible to
  // reviewers/fulfillment -- until POST /orders/:id/submit links the
  // customer (or confirms it's already linked) and moves it forward.
  const initialStatus = customer.erp_customer_id ? "submitted" : "draft";

  // A client-supplied checkin_id is otherwise unverified -- without this,
  // any rep could link their order to someone else's checkin (or one for a
  // different customer entirely), which would misattribute the order in
  // the customer's visit history.
  let linkedCheckinId = checkin_id || null;
  if (checkin_id) {
    const { rows: checkinRows } = await pool.query(
      "SELECT id FROM checkins WHERE id = $1 AND user_id = $2 AND customer_id = $3",
      [checkin_id, req.user.id, customerId]
    );
    if (!checkinRows[0]) {
      return res.status(400).json({ error: "checkin_id does not match this customer and your own check-ins" });
    }
  } else {
    // Owner, 2026-10-27: the rep ticked "Order placed" at the visit and typed the order later from the Orders page -- link the order to
    // that visit, so the visit's details open it. Only the rep's own "Order placed" visit of this customer today (Yerevan), the latest
    // one, and only while no order is linked to it yet.
    const { rows: todays } = await pool.query(
      `SELECT ch.id FROM checkins ch
       WHERE ch.user_id = $1 AND ch.customer_id = $2 AND 'order_placed' = ANY(ch.outcomes)
         AND (ch.timestamp AT TIME ZONE 'Asia/Yerevan')::date = (now() AT TIME ZONE 'Asia/Yerevan')::date
         AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.checkin_id = ch.id)
       ORDER BY ch.timestamp DESC LIMIT 1`,
      [req.user.id, customerId]
    );
    linkedCheckinId = todays[0]?.id ?? null;
  }

  // KAD OS: the most pieces of one product in one order (by pack size). Above it the customer is told to call their sales manager.
  if (partner) {
    const over = await firstOverLimit(items, await getAppOrderSettings());
    if (over) return res.status(400).json({ error: "This order is above the limit for one of its products", code: "order_limit", ...over, contact: await contactFor(customer.id) });
  }
  const outOfStock = await outOfStockProducts(items, { strictUnknown: Boolean(partner) });
  if (outOfStock.length) return outOfStockResponse(res, outOfStock);
  let lines;
  const typedPrices = [];
  try {
    lines = await buildOrderLines(items, { customerId: customer.id, tier: customer.customer_tier, canSetPrices: canConfirmOrders(req.user.role) && !partner, specialPrices: typedPrices });
  } catch (err) {
    if (err instanceof OrderValidationError) return res.status(400).json({ error: err.message });
    throw err;
  }
  // App order: campaigns first, then the flat app discount on the lines no campaign covers; plus the delivery promise.
  let appPricing = null;
  let promisedDate = null;
  if (partner) {
    appPricing = await priceAppOrderLines(customer.id, lines);
    lines = appPricing.lines;
    discountAmd = appPricing.discountAmd;
    discountPct = 0;
    promisedDate = await promisedDateFor(new Date(), appPricing.settings);
  }

  const subtotalAmd = lines.reduce((sum, l) => sum + l.line_total_amd, 0);
  const totalAmd = applyDiscount(subtotalAmd, discountPct, discountAmd);
  // Downpayment (advance), on the total AFTER discount. A flat amount wins over a percentage if both come.
  let downpaymentPct = null;
  let downpaymentAmd = null;
  if (downpaymentAmdIn !== null && (downpaymentAmdIn > 0 || downpaymentPctIn === null)) {
    if (downpaymentAmdIn > totalAmd) return res.status(400).json({ error: "downpayment_amd cannot be more than the order total" });
    downpaymentAmd = Math.round(downpaymentAmdIn);
    downpaymentPct = totalAmd > 0 ? Math.round((downpaymentAmd / totalAmd) * 10000) / 100 : 0;
  } else if (downpaymentPctIn !== null) {
    downpaymentPct = Math.round(downpaymentPctIn * 100) / 100;
    downpaymentAmd = Math.round((totalAmd * downpaymentPct) / 100);
  }
  // A discount needs a director's sign-off before the order can move past
  // "submitted" into fulfillment (see the approval_status gate in PATCH
  // below) -- no discount means nothing to approve.
  // Every discount a person types needs approval; only the KAD OS app's standing discount (up to 3 %) is automatic. See discountPolicy.js.
  const costCheck = await orderCostCheck(pool, lines, subtotalAmd, totalAmd, { customerId });
  const askedApproval = decideDiscountApproval({ discountPct, discountAmd, subtotal: subtotalAmd, belowCost: costCheck.belowCost, belowLanding: costCheck.belowLanding, autoPct: partner ? AUTO_APPROVE_PCT : 0 });
  // a director's own discount / price is approved at once, in their name (owner, 2026-11-19; discountPolicy.js decidesOwnDiscount)
  const selfApprovedDiscount = askedApproval === "pending" && !partner && decidesOwnDiscount(req.user.role, costCheck);
  const approvalStatus = selfApprovedDiscount ? "approved" : askedApproval;
  // Credit limit (migration 101): an order that pushes the customer over their
  // limit also needs a director's sign-off. A draft (no ERP link yet, so no
  // debt known) is checked later, when it is submitted.
  const credit = initialStatus === "submitted" ? await evaluateCredit(pool, customer.id, totalAmd) : null;
  // the credit-limit exception is theirs to decide too (a director or the accountant placing the order)
  const selfApprovedCredit = Boolean(credit?.exceeded) && !partner && canConfirmSubmittedOrders(req.user.role);
  const creditStatus = credit?.exceeded ? (selfApprovedCredit ? "approved" : "pending") : "not_required";

  const client = await pool.connect();
  let order;
  try {
    await client.query("BEGIN");
    const orderCode = await nextOrderCode(client);
    const { rows } = await client.query(
      `INSERT INTO orders (customer_id, user_id, checkin_id, status, total_amd, note, discount_pct, discount_amd, approval_status, order_code, payment_method, client_ref,
                           credit_status, credit_exposure_amd, credit_limit_snapshot_amd, payment_term_days, downpayment_pct, downpayment_amd,
                           order_source, build_seconds, build_taps, placed_via_app, app_discount_pct, promised_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24) RETURNING *`,
      [customerId, req.user.id, linkedCheckinId, initialStatus, totalAmd, note || null, discountPct, discountAmd, approvalStatus, orderCode, payment_method, client_ref || null,
       creditStatus, credit ? credit.exposure : null, credit ? credit.limit : null, paymentTermDays, downpaymentPct, downpaymentAmd, effort.source, effort.seconds, effort.taps,
       Boolean(partner),
       // the app discount the order was placed under, also when no line could take it (all promo / campaign lines): an edit adding a normal
       // product then gives it the same discount
       partner && appPricing.discountPct > 0 ? appPricing.discountPct : null, promisedDate]
    );
    order = rows[0];
    if (selfApprovedDiscount || selfApprovedCredit) order = await recordOwnApproval(client, order, req.user.id, { discount: selfApprovedDiscount, credit: selfApprovedCredit });
    for (const line of lines) {
      await client.query(
        `INSERT INTO order_items (order_id, product_id, product_name, brand, unit_price_amd, quantity, line_total_amd, campaign_id, list_price_amd, promo_id, regular_price_amd)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [order.id, line.product_id, line.product_name, line.brand, line.unit_price_amd, line.quantity, line.line_total_amd, line.campaign_id ?? null, line.list_price_amd ?? null, line.promo_id ?? null, line.regular_price_amd ?? null]
      );
    }
    await client.query(
      `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by)
       VALUES ($1, NULL, $2, $3, $4)`,
      [order.id, initialStatus, partner ? "Created (KAD OS app)" : "Created", req.user.id]
    );
    await historyOfOwnApproval(client, order, req.user.id, { discount: selfApprovedDiscount, credit: selfApprovedCredit });
    await client.query("COMMIT");
    await saveTypedPrices(customer.id, typedPrices, req.user.id);
  } catch (err) {
    await client.query("ROLLBACK");
    // 23505 = unique_violation -- two near-simultaneous retries of the same
    // queued entry both passed the client_ref check above before either had
    // committed; the loser here just needs the winner's row, not an error.
    if (err.code === "23505" && client_ref) {
      const { rows: existingRows } = await pool.query("SELECT id FROM orders WHERE user_id = $1 AND client_ref = $2", [req.user.id, client_ref]);
      if (existingRows[0]) return res.status(201).json(await loadOrderWithItems(existingRows[0].id));
    }
    throw err;
  } finally {
    client.release();
  }

  res.status(201).json({ ...order, items: lines });

  // An order for this customer closes their "stopped ordering" task (taskAutoComplete.js).
  if (initialStatus === "submitted") {
    autoCompleteReorderTasks({ customerId: customer.id, actorId: req.user.id, orderCode: order.order_code }).catch((err) => console.error("Task auto-complete failed:", err.message));
  }

  // A draft whose placer may not give the customer a code ("the office will give it one"; a KAD OS order too): the people who may are
  // told, once per customer per day (plan X3b review L3).
  if (initialStatus === "draft" && !canAssignErpCustomerId(req.user.role, customer.created_by, req.user.id)) {
    notifyErpCodeNeeded(pool, { customerId: customer.id, customerName: customer.name, notify: notifyUser }).catch((err) => console.error("ERP code notification failed:", err.message));
  }

  // Fire after responding -- the rep shouldn't wait on a Telegram round
  // trip for their order confirmation. Wrapped so a late DB hiccup here
  // can't throw after headers are already sent (which would otherwise
  // crash the handler with ERR_HTTP_HEADERS_SENT). Skipped entirely for a
  // draft -- reviewers/fulfillment have nothing to act on until it's
  // actually submitted.
  if (initialStatus !== "submitted") return;
  (async () => {
    try {
      const { rows: repRows } = await pool.query("SELECT name FROM users WHERE id = $1", [req.user.id]);
      const repName = repRows[0]?.name || "Someone";
      const discountSuffix =
        approvalStatus !== "pending"
          ? ""
          : discountAmd > 0
          ? ` (${discountAmd.toLocaleString()} AMD discount, pending director approval)`
          : discountPct > 0
          ? ` (${discountPct}% discount, pending director approval)`
          : "";
      // Soft credit hold: the customer's oldest unpaid invoice is far past due (warning only).
      const hold = await debtHoldInfo(pool, customer.id, yerevanToday()).catch(() => null);
      const holdSuffix = hold?.on_hold ? ` (overdue debt ${Math.round(hold.overdue_amd).toLocaleString()} AMD, oldest ${hold.oldest_due_days} days past due)` : "";
      const replaces = req.replacesOrder; // set by POST /api/partner/orders when the customer CHANGED an order: this one takes its place
      const creditSuffix = credit?.exceeded ? ` (credit limit exceeded by ${Math.round(credit.over).toLocaleString()} AMD)` : "";
      notifyTelegram(
        `${partner ? "📱" : "🛒"} <b>${partner ? (replaces ? "APP order CHANGED" : "New APP order") : "New order"}</b>\n${escapeHtml(repName)} — ${escapeHtml(customer.name)}\n${lines.length} item${lines.length === 1 ? "" : "s"}, ${Number(totalAmd).toLocaleString()} AMD${escapeHtml(discountSuffix + creditSuffix + holdSuffix)}${replaces ? escapeHtml(` (replaces ${replaces.order_code})`) : ""}`
      );

      // A discount / price that waits for approval goes to EVERY person who may approve it, as a request opening its card
      // (owner, 2026-11-08); they do not get the plain "new order" on top of it.
      // what the plain "new order" push said that the request card's lines do not: credit limit, overdue debt, the order it replaces
      const extra = [
        replaces ? `Փոխարինում է ${replaces.order_code} պատվերին (այն չեղարկված է)` : null,
        credit?.exceeded ? `Վարկային սահմանը գերազանցված է ${Math.round(credit.over).toLocaleString()} դր-ով` : null,
        hold?.on_hold ? `Ժամկետանց պարտք՝ ${Math.round(hold.overdue_amd).toLocaleString()} դր, ${hold.oldest_due_days} օր ուշացումով` : null,
      ];
      const approverIds = approvalStatus === "pending" ? await notifyApproversOf("discount", order.id, { extra }) : [];
      const { rows: notifyRecipients } = await pool.query("SELECT id FROM users WHERE role = ANY($1)", [ORDER_NOTIFY_ROLES]);
      for (const recipient of notifyRecipients) {
        if (approverIds.includes(recipient.id)) continue;
        notifyUser(recipient.id, "order_placed", {
          title: partner ? (replaces ? "Պատվերը փոխվեց (KAD OS)" : "Նոր պատվեր (KAD OS)") : "Նոր պատվեր",
          body: `${await hyName(repName)}-ը պատվեր է ձևակերպել ${customer.name}-ի համար\n${bullets([
            replaces ? `Փոխարինում է ${replaces.order_code} պատվերին (այն չեղարկված է)` : null,
            `${lines.length} ապրանք`,
            `Գումար՝ ${Number(totalAmd).toLocaleString()} դր`,
            approvalStatus !== "pending" ? null : discountAmd > 0 ? `Զեղչ՝ ${discountAmd.toLocaleString()} դր — սպասում է տնօրենի հաստատմանը` : discountPct > 0 ? `Զեղչ՝ ${discountPct}% — սպասում է տնօրենի հաստատմանը` : null,
            credit?.exceeded ? `Վարկային սահմանը գերազանցված է ${Math.round(credit.over).toLocaleString()} դր-ով${selfApprovedCredit ? "" : " — սպասում է հաստատման"}` : null,
            hold?.on_hold ? `Ժամկետանց պարտք՝ ${Math.round(hold.overdue_amd).toLocaleString()} դր, ամենահինը՝ ${hold.oldest_due_days} օր ուշացումով` : null,
          ])}`,
          url: `/#/orders?open=${order.id}`,
        });
      }
      // The sales manager who looks after this customer hears that the customer ordered through the app (and when it is promised):
      // a chance to call, thank, offer the campaign or the next product, instead of learning about it from the Excel a day later.
      // His rep = the assigned one, or the holder of the customer's channel today once the switch is on (plan D1c2, customers/owner.js).
      const repId = partner ? await repOfCustomer(pool, customer.id) : null;
      if (repId && !notifyRecipients.some((r) => r.id === repId)) {
        notifyUser(repId, "order_placed", {
          title: "Հաճախորդը պատվիրեց KAD OS-ով",
          body: `${customer.name}\n${bullets([
            `${lines.length} ապրանք`,
            `Գումար՝ ${Number(totalAmd).toLocaleString()} դր`,
            promisedDate ? `Առաքում՝ մինչև ${String(promisedDate).slice(0, 10).split("-").reverse().join("-")}` : null,
          ])}`,
          url: `/#/orders?open=${order.id}`,
        });
      }
    } catch (err) {
      console.error("Post-order notification failed:", err);
    }
  })();
}
ordersRouter.post("/", createOrderHandler);

const PAGE_SIZE = 100;

// Price-floor preview for the New order screen: would this order need the CEO / an admin because a line sells below
// landing cost? Returns only yes/no and the product ids (never a cost), so any order-taking role can ask. Nothing is saved.
ordersRouter.post("/price-check", async (req, res) => {
  const { customer_id, items, discount_pct, discount_amd } = req.body ?? {};
  const customerId = Number(customer_id);
  if (!Number.isInteger(customerId) || !Array.isArray(items) || !items.length) return res.status(400).json({ error: "customer_id and items are required" });
  const { rows } = await pool.query("SELECT id, customer_tier, assigned_manager_id, sales_channel, checkin_for_all FROM customers WHERE id = $1", [customerId]);
  if (!rows[0] || !(await mayReachCustomerRow(req.user, rows[0]))) return res.status(404).json({ error: "Customer not found" });
  let lines;
  try {
    lines = await buildOrderLines(items, { customerId, tier: rows[0].customer_tier, canSetPrices: canConfirmOrders(req.user.role) });
  } catch (err) {
    if (err instanceof OrderValidationError) return res.status(400).json({ error: err.message });
    throw err;
  }
  const subtotal = lines.reduce((sum, l) => sum + l.line_total_amd, 0);
  const pct = Number(discount_amd) > 0 ? 0 : Math.min(100, Math.max(0, Number(discount_pct) || 0));
  const total = applyDiscount(subtotal, pct, Math.max(0, Number(discount_amd) || 0));
  const check = await orderCostCheck(pool, lines, subtotal, total, { customerId });
  res.json({ below_landing: check.belowLanding, product_ids: check.belowLandingProductIds });
});

// Orders list sorting (owner, 2026-10-18: the desktop column headings sort the WHOLE history, not only the loaded rows).
// Whitelisted -- the value goes into the SQL text. Each entry is the natural order; "reverse=1" flips every term.
// date and amount are served by indexes (orders_created_at_idx, orders_total_amd_idx), so page 1 stays ~1 ms on 60k orders.
const ORDER_STATUS_FLOW = "CASE o.status WHEN 'draft' THEN 0 WHEN 'submitted' THEN 1 WHEN 'confirmed' THEN 2 WHEN 'packed_stock_out' THEN 3 WHEN 'delivered' THEN 4 WHEN 'recorded' THEN 5 ELSE 6 END";
const ORDER_SORTS = {
  date: [["o.created_at", "DESC"], ["o.id", "DESC"]],
  amount: [["o.total_amd", "DESC"], ["o.id", "DESC"]],
  customer: [["c.name", "ASC"], ["o.created_at", "DESC"], ["o.id", "DESC"]],
  status: [[ORDER_STATUS_FLOW, "ASC"], ["o.created_at", "DESC"], ["o.id", "DESC"]],
};
function ordersOrderBy(sort, reverse) {
  const terms = ORDER_SORTS[sort] ?? ORDER_SORTS.date;
  const flip = (dir) => (dir === "ASC" ? "DESC" : "ASC");
  return terms.map(([expr, dir]) => `${expr} ${reverse ? flip(dir) : dir}`).join(", ");
}

ordersRouter.get("/", async (req, res) => {
  let { customer_id, user_id, status, offset, accounting, accounting_signed, sort, reverse, from, to, q, limit } = req.query;
  const ownOnly = !seesAllActivity(req.user.role);
  if (ownOnly) user_id = undefined; // the scope condition below replaces the plain "my orders" filter

  const conditions = [];
  const params = [];
  // A sales manager sees their own orders AND the app orders (KAD OS) that their own customers placed: the customer ordering through the
  // app must not make the order invisible to the person who looks after that customer ("own": customerAccess.js, by channel once
  // owner_live is on).
  if (ownOnly) {
    params.push(req.user.id);
    const mine = `o.user_id = $${params.length}`;
    conditions.push(`(${mine} OR (o.placed_via_app AND ${await ownCustomersSql(req.user, "c", params)}))`);
  }
  if (customer_id) {
    params.push(customer_id);
    conditions.push(`o.customer_id = $${params.length}`);
  }
  if (user_id) {
    params.push(user_id);
    conditions.push(`o.user_id = $${params.length}`);
  }
  // Desktop filter bar: orders placed in a calendar period (Yerevan days), YYYY-MM-DD each.
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(String(from))) {
    params.push(from);
    conditions.push(`(o.created_at AT TIME ZONE 'Asia/Yerevan')::date >= $${params.length}::date`);
  }
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(String(to))) {
    params.push(to);
    conditions.push(`(o.created_at AT TIME ZONE 'Asia/Yerevan')::date <= $${params.length}::date`);
  }
  // Search (the Orders screen, the desktop top bar): every word must match the order code, the customer, the rep or a product on the
  // order (orders/orderSearch.js; products added 2026-12-01).
  const searchedWords = await addOrderSearch(q, params, conditions);
  if (status) {
    params.push(status);
    conditions.push(`o.status = $${params.length}`);
  }
  // "Accounting requests" group: every order that was sent to accounting
  // (accounting=any), or only those in one request status. Only the roles that
  // can see requests get this filter.
  // Everyone can open the Accounting page; what they see is already limited
  // by the visibility conditions above (a rep only gets their own orders).
  if (accounting) {
    if (accounting === "any") {
      conditions.push("o.accounting_status IS NOT NULL");
    } else if (accounting === "requests") {
      // Documents not made yet: waiting, being worked on, stuck or cancelled.
      conditions.push("o.accounting_status IN ('pending', 'in_progress', 'needs_attention', 'cancelled')");
    } else if (accounting === "waybill" || accounting === "invoice") {
      // Already-created documents of one kind; optionally only signed / not yet signed.
      params.push(accounting);
      conditions.push(`o.accounting_doc_type = $${params.length}`);
      if (accounting_signed === "signed") {
        conditions.push("o.accounting_status = 'signed'");
      } else if (accounting_signed === "unsigned") {
        conditions.push("o.accounting_status IN ('waybill_created', 'partially_created', 'exported_unsigned')");
      } else {
        conditions.push("o.accounting_status IN ('waybill_created', 'partially_created', 'exported_unsigned', 'signed')");
      }
    } else if (ACCOUNTING_STATUSES.includes(accounting)) {
      params.push(accounting);
      conditions.push(`o.accounting_status = $${params.length}`);
    }
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ") || "TRUE"}` : "";
  const offsetNum = Math.max(0, Number(offset) || 0);
  // Queue priority (KAD OS): while looking at orders still waiting for a step, app orders come first (newest app order first, then the rest).
  const waiting = status === "submitted" || status === "confirmed" || status === "packed_stock_out";
  const appFirst = waiting && (sort === undefined || sort === "date") && reverse !== "1" && reverse !== "true" && (await getAppOrderSettings()).priority_enabled;

  // Fetch one extra row to know whether there's a next page, without a
  // separate COUNT(*) query -- trimmed back to PAGE_SIZE before sending.
  // A short list (the top-bar search asks for a handful) may ask for fewer rows than a page.
  const pageSize = Math.min(PAGE_SIZE, Math.max(1, Number(limit) || PAGE_SIZE));
  const matchedProducts = productMatchesSql(searchedWords, params);
  params.push(pageSize + 1, offsetNum);
  const { rows } = await pool.query(
    `SELECT o.*, u.name AS user_name, c.name AS customer_name, c.sales_channel, c.erp_customer_id,
       -- Total liters across this order's lines: the product's litres by the one rule of migration 255 (product_liters: its size field,
       -- else its unit text; 0 for a filter or merch). A free-text line has no product and counts 0.
       (SELECT COALESCE(SUM(oi.quantity * product_liters(p.size_l, p.unit)), 0)
        FROM order_items oi JOIN products p ON p.id = oi.product_id
        WHERE oi.order_id = o.id) AS total_liters,
       (SELECT COUNT(*)::int FROM order_documents d WHERE d.order_id = o.id) AS document_count,
       ${VAGHINAK_CHECKED_SQL} AS vaghinak_checked,
       ${matchedProducts}
     FROM orders o
     JOIN users u ON u.id = o.user_id
     JOIN customers c ON c.id = o.customer_id
     ${where}
     ORDER BY ${appFirst ? "o.placed_via_app DESC, " : ""}${ordersOrderBy(sort, reverse === "1" || reverse === "true")}
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  res.json({ rows: rows.slice(0, pageSize), has_more: rows.length > pageSize });
});

// Excel-only orders (entered only in the Excel, no app order linked) for the Orders list's read-only "Excel" rows, newest first, with the
// same visibility and search as the list above (orders/excelOnlyOrders.js). Declared ahead of GET /:id.
ordersRouter.get("/excel-only", async (req, res) => {
  const { from, to, q, region, user_id, limit, offset } = req.query;
  res.json(await listExcelOnlyOrders(req.user, { from, to, q, region, userId: user_id, limit, offset }));
});

// Badge on the Accounting quick action (see accountingBadge.js for who counts what).
ordersRouter.get("/accounting-count", async (req, res) => {
  res.json({ count: await accountingBadgeCount(req.user) });
});

// Is Lily (the accounting agent) connected right now? She calls the
// integration API every few seconds (a long-poll), so "seen in the last 60 s"
// on a real (non-test) token means online. Shown as a small chip on the
// Accounting tab. Declared ahead of GET /:id.
ordersRouter.get("/accounting-agent", async (req, res) => {
  if (!canRequestAccountingDocs(req.user.role)) return res.json({ online: false, last_seen_at: null });
  const { rows } = await pool.query(
    "SELECT MAX(last_used_at) AS last_seen_at FROM integration_tokens WHERE revoked_at IS NULL AND test_mode = false AND scope = 'accounting'"
  );
  const last = rows[0].last_seen_at;
  res.json({ online: !!last && Date.now() - new Date(last).getTime() < 60 * 1000, last_seen_at: last });
});

// Signed documents Lily stored on an order. Reps see their own orders'
// documents, everyone with all-activity access sees all (same as the order).
async function canSeeOrderDocs(user, orderId) {
  const { rows } = await pool.query(
    "SELECT o.user_id, o.placed_via_app, c.assigned_manager_id, c.sales_channel FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1",
    [orderId]
  );
  if (!rows[0]) return null;
  return seesAllActivity(user.role) || rows[0].user_id === user.id || (rows[0].placed_via_app && (await ownsCustomerRow(user, rows[0])));
}

// The warehouse and drivers: only documents of orders from the last two weeks (roles.js seesOnlyRecentAccountingDocs).
const RECENT_DOC_SQL = `(SELECT o.created_at >= now() - interval '${ACCOUNTING_DOCS_RECENT_DAYS} days' FROM orders o WHERE o.id = d.order_id)`;
const docTooOld = (user, doc) => !seesAmountPapers(user.role) || (seesOnlyRecentAccountingDocs(user.role) && !doc.recent); // the warehouse manager sees none (amounts); a driver the last two weeks

ordersRouter.get("/documents/:docId/file", async (req, res) => {
  const { rows } = await pool.query(`SELECT d.order_id, d.filename, d.content_type, d.data, ${RECENT_DOC_SQL} AS recent FROM order_documents d WHERE d.id = $1`, [req.params.docId]);
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: "Document not found" });
  if (docTooOld(req.user, doc)) return res.status(403).json({ error: "Only documents of the last two weeks" });
  // Same access as the customer card, which lists these documents too (customerAccess.js): a rep opens only his customers' papers.
  if (!(await mayOpenOrderDocument(req.user, doc.order_id))) return res.status(403).json({ error: "Not allowed" });
  res.set("Content-Type", doc.content_type);
  res.set("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(doc.filename)}`);
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Cache-Control", "private, max-age=3600");
  res.send(doc.data);
});

// A signed accounting document as one JPEG (pdfPreview.js), kept in the uploads folder after the first look.
ordersRouter.get("/documents/:docId/preview", async (req, res) => {
  const id = Number(req.params.docId);
  const { rows } = await pool.query(`SELECT d.order_id, d.content_type, d.data, ${RECENT_DOC_SQL} AS recent FROM order_documents d WHERE d.id = $1`, [id]);
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: "Document not found" });
  if (docTooOld(req.user, doc)) return res.status(403).json({ error: "Only documents of the last two weeks" });
  if (!(await mayOpenOrderDocument(req.user, doc.order_id))) return res.status(403).json({ error: "Not allowed" });
  if (doc.content_type !== "application/pdf") return res.status(400).json({ error: "Not a PDF" });
  const jpg = await pdfBufferPreview(doc.data, path.join(uploadDirPath, `accdoc-${id}.preview.jpg`));
  if (!jpg) return res.status(501).json({ error: "Preview not available" });
  res.set("Content-Type", "image/jpeg").set("Cache-Control", "private, max-age=3600").send(jpg);
});

ordersRouter.delete("/documents/:docId", async (req, res) => {
  if (!canRequestAccountingDocs(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rowCount } = await pool.query("DELETE FROM order_documents WHERE id = $1", [req.params.docId]);
  if (rowCount) fs.unlink(path.join(uploadDirPath, `accdoc-${Number(req.params.docId)}.preview.jpg`), () => {});
  if (!rowCount) return res.status(404).json({ error: "Document not found" });
  res.json({ ok: true });
});

ordersRouter.get("/:id/documents", async (req, res) => {
  if (!seesAmountPapers(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const allowed = await canSeeOrderDocs(req.user, req.params.id);
  if (allowed === null) return res.status(404).json({ error: "Order not found" });
  if (!allowed) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    "SELECT id, order_id, hc_doc_number, kind, filename, content_type, size_bytes, created_at FROM order_documents WHERE order_id = $1 ORDER BY created_at DESC",
    [req.params.id]
  );
  res.json(rows);
});

// Print-ready "Delivery-acceptance act" blanks for one or more orders, as one
// PDF (see orderBlankPdf.js): small orders share an A4 sheet two by two, big
// ones get a whole sheet. A rep can only print their own orders. Declared
// ahead of GET /:id.
ordersRouter.post("/blank-pdf", async (req, res) => {
  if (!seesAmountPapers(req.user.role)) return res.status(403).json({ error: "Not allowed" }); // the blank carries the order's amounts
  const ids = [...new Set((Array.isArray(req.body?.order_ids) ? req.body.order_ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return res.status(400).json({ error: "order_ids is required" });
  if (ids.length > 40) return res.status(400).json({ error: "Too many orders at once (max 40)" });
  const variant = ["full", "half"].includes(req.body?.variant) ? req.body.variant : undefined; // undefined = automatic

  const { orders, blank } = await loadBlankOrders(ids);
  if (orders.length !== ids.length) return res.status(404).json({ error: "Order not found" });
  if (!seesAllActivity(req.user.role) && orders.some((o) => o.user_id !== req.user.id)) {
    return res.status(403).json({ error: "Not allowed" });
  }
  const [previous, texts] = await Promise.all([previousDebts(orders, ids), getDocumentTexts()]);
  const pdf = await buildOrderBlanksPdf(ids.map((id) => blank(id, variant, { previousDebtAmd: previous.get(id) })), { warning: texts.pdf_warning });
  const name = ids.length === 1 && orders[0].order_code ? `Order-${orders[0].order_code}.pdf` : "Order-blanks.pdf";
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
  res.send(pdf);
});

// Backs the badge on the Orders nav icon -- how many orders are sitting in
// "submitted" waiting on a confirm/reject/edit decision. Declared ahead of
// GET /:id so Express doesn't try to match "pending-count" as an :id.
ordersRouter.get("/pending-count", async (req, res) => {
  if (!canConfirmSubmittedOrders(req.user.role)) return res.json({ count: 0 });
  const { rows } = await pool.query("SELECT COUNT(*)::int AS count FROM orders WHERE status = 'submitted'");
  res.json({ count: rows[0].count });
});

// Accountant "Recorded" screen (spec section 6): every delivered order is
// listed here with its POD signature/debt/payment info until an
// accountant (or CEO/admin, who can also see the unrecorded backlog to
// catch it before it piles up) checks it off against the Excel books.
// This module never decides whether an order is "paid" -- it only tracks
// whether someone has looked at it. Declared ahead of GET /:id, same
// reason as pending-count above -- Express would otherwise try to match
// "recorded-list"/"unrecorded-count" as an :id.
ordersRouter.get("/recorded-list", async (req, res) => {
  if (!seesUnrecordedBadge(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const recorded = req.query.recorded === "true";
  const offsetNum = Math.max(0, Number(req.query.offset) || 0);
  // The "recorded" tab only ever grows (every delivered order eventually
  // lands here), so unlike the "unrecorded" backlog it can't be assumed
  // small -- same fetch-one-extra-row-for-has_more pattern as GET / above.
  const { rows } = await pool.query(
    `SELECT o.id, o.order_code, o.total_amd, ${DELIVERED_AT} AS delivered_at, o.status, o.recorded, ${VAGHINAK_CHECKED_SQL} AS vaghinak_checked, o.recorded_at, o.not_in_excel_at,
            c.id AS customer_id, c.name AS customer_name, c.erp_customer_id,
            rb.name AS recorded_by_name,
            pod.id AS pod_record_id, pod.payment_id,
            pod.debt_balance_before_amd, pod.amount_collected_amd, pod.new_balance_after_amd,
            pod.payment_method, pod.delivered_at AS pod_delivered_at
     FROM orders o
     JOIN customers c ON c.id = o.customer_id
     LEFT JOIN users rb ON rb.id = o.recorded_by
     LEFT JOIN LATERAL (
       SELECT * FROM pod_records WHERE order_id = o.id ORDER BY id DESC LIMIT 1
     ) pod ON true
     WHERE o.status = $1
     ORDER BY ${recorded ? "o.recorded_at DESC NULLS LAST, " : ""}o.updated_at DESC
     LIMIT $2 OFFSET $3`,
    [recorded ? "recorded" : "delivered", PAGE_SIZE + 1, offsetNum]
  );
  res.json({ rows: rows.slice(0, PAGE_SIZE), has_more: rows.length > PAGE_SIZE });
});

ordersRouter.get("/unrecorded-count", async (req, res) => {
  if (!seesUnrecordedBadge(req.user.role)) return res.json({ count: 0 });
  const { rows } = await pool.query("SELECT COUNT(*)::int AS count FROM orders WHERE status = 'delivered'");
  res.json({ count: rows[0].count });
});

ordersRouter.get("/:id", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT o.*, u.name AS user_name, c.name AS customer_name, c.erp_customer_id, c.customer_tier, c.assigned_manager_id AS customer_manager_id, c.created_by AS customer_created_by,
            c.sales_channel AS customer_sales_channel, ${VAGHINAK_CHECKED_SQL} AS vaghinak_checked
     FROM orders o
     JOIN users u ON u.id = o.user_id
     JOIN customers c ON c.id = o.customer_id
     WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  const ownCustomer = () => ownsCustomerRow(req.user, { assigned_manager_id: order.customer_manager_id, sales_channel: order.customer_sales_channel });
  if (!seesAllActivity(req.user.role) && order.user_id !== req.user.id && !(order.placed_via_app && (await ownCustomer()))) {
    return res.status(403).json({ error: "Not allowed" });
  }

  const { rows: items } = await pool.query(
    "SELECT oi.*, p.unit AS size FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = $1 ORDER BY oi.id",
    [order.id]
  );
  const { rows: history } = await pool.query(
    `SELECT h.*, u.name AS changed_by_name
     FROM order_status_history h
     LEFT JOIN users u ON u.id = h.changed_by
     WHERE h.order_id = $1
     ORDER BY h.changed_at ASC`,
    [order.id]
  );
  // Margin against net cost is internal: only roles that see product costs get it.
  let pricing_check = null;
  if (seesProductCosts(req.user.role)) {
    const subtotal = items.reduce((sum, l) => sum + Number(l.unit_price_amd) * Number(l.quantity), 0);
    const check = await orderCostCheck(pool, items, subtotal, Number(order.total_amd), { customerId: order.customer_id });
    pricing_check = {
      margin_pct: check.marginPct === null ? null : Math.round(check.marginPct * 10) / 10,
      below_cost: check.belowCost,
      below_landing: check.belowLanding,
      // products with no cost data at all: not checked, left out of the margin (discountPolicy.js costBasis "none"); the approver is told
      no_cost_product_ids: check.unknownCostProductIds,
      no_cost_products: [...new Set(check.unknownCostLineIndexes.map((i) => items[i].product_name))], // also a line whose product is gone
      can_approve_discount: canApproveDiscountRole(req.user.role, check.belowCost, check.belowLanding),
    };
  }
  // what returns did to the money of this order (reduced total / replacement order), and which order this one replaces (returnReplacement.js)
  const returns_summary = await orderReturnSummary(order);
  res.json({ ...order, items, history, pricing_check, returns_summary, corrections: order.corrected_at ? await orderCorrections(order.id) : [] });
});

// Moves a draft order to "submitted" -- the only path that transition can
// take (see NEXT_STATUS, where "submitted" isn't reachable from "draft" via
// the generic PATCH below). If the customer still has no ERP customer ID,
// one must be supplied here and passes through the same ownership check as
// the dedicated "assign ERP ID" sheet on the customer page.
ordersRouter.post("/:id/submit", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT o.*, c.erp_customer_id, c.created_by AS customer_created_by, c.name AS customer_name, c.closed_at AS customer_closed_at,
            c.assigned_manager_id, c.sales_channel, c.checkin_for_all
     FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.user_id !== req.user.id && req.user.role !== "admin" && !canSubmitOrdersForOthers(req.user.role)) {
    return res.status(403).json({ error: "Not allowed to submit this order" });
  }
  if (order.status !== "draft") {
    return res.status(409).json({ error: `Cannot submit an order that is already "${order.status}"` });
  }
  if (order.cancelled_at) return res.status(409).json({ error: "The customer cancelled this order in KAD OS -- it cannot be submitted", code: "cancelled_by_customer" });
  if (order.customer_closed_at) return res.status(409).json(CUSTOMER_CLOSED_ERROR); // a draft from before the customer was closed
  // A draft can wait for days: what it holds must still be on the shelf when it goes into the queue (checked before a code is given).
  const { rows: draftLines } = await pool.query("SELECT product_id, quantity FROM order_items WHERE order_id = $1", [order.id]);
  const outOfStock = await outOfStockProducts(draftLines, { excludeOrderId: order.id });
  if (outOfStock.length) return outOfStockResponse(res, outOfStock);

  let gaveCode = false;
  if (!String(order.erp_customer_id ?? "").trim()) {
    const { erp_customer_id } = req.body ?? {};
    if (!erp_customer_id || !String(erp_customer_id).trim()) {
      return res.status(400).json({ error: "This customer has no ERP customer ID -- provide one to submit the order", code: "erp_id_required" });
    }
    if (!canAssignErpCustomerId(req.user.role, order.customer_created_by, req.user.id)) {
      return res.status(403).json({ error: "Not allowed to assign an ERP customer ID to this customer" });
    }
    // his own order goes on after the customer moved, but the code is the customer's: only its rep or the office gives it (plan D1c (d))
    if (!(await mayReachCustomerRow(req.user, order))) return res.status(403).json(CUSTOMER_NOT_ASSIGNED);
    // the same rule, Bronze step-up and log as every code the app gives (customers/erpCode.js, plan X3b); a taken code answers 409
    // erp_id_taken with a fresh suggestion (only while the Excel is stopped) instead of the database error it used to be
    const given = await giveErpCode(pool, {
      customerId: order.customer_id,
      code: erp_customer_id,
      user: req.user,
      source: "order",
      orderId: order.id,
      suggested: req.body?.suggested ? String(req.body.suggested).slice(0, 32) : null,
      confirmOtherChannel: req.body?.confirm_other_channel === true,
    });
    // someone gave the customer a code meanwhile: that code serves, the order goes on
    if (!given.ok && given.body?.code !== "erp_id_already_set") return res.status(given.status).json(given.body);
    gaveCode = given.ok;
  }

  const result = await submitDraft(order.id, req.user);
  if (!result.ok) return res.status(result.status).json(result.body);
  // the customer's other drafts that waited only for this code go too (plan X3b review L3)
  const other_drafts = gaveCode ? await submitWaitingDrafts(order.customer_id, req.user, { exceptOrderId: order.id }) : [];
  res.json({ ...result.order, items: result.items, other_drafts });
});

// Edit line items (only while still "submitted", by the rep who placed it
// or an admin) and/or confirm a submitted order. Both can be sent in the
// same request. There is no "cancel" path here -- a rep who wants to
// withdraw their own submitted order asks a director to reject it (see
// POST /:id/reject); the only true dead-end is an admin's permanent
// DELETE below.
ordersRouter.patch("/:id", async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [req.params.id]);
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.cancelled_at) return res.status(409).json({ error: "The customer cancelled this order in KAD OS -- it can no longer be changed", code: "cancelled_by_customer" });
  // The customer signed the delivery-acceptance act: from then on only the admin or the CEO may change the order.
  if (order.signed_at && !canChangeSignedOrder(req.user.role)) return res.status(423).json(SIGNED_ORDER_ERROR);

  const { status, items, note, discount_pct, discount_amd, payment_method, payment_term_days } = req.body ?? {};
  if (status === undefined && items === undefined && note === undefined && discount_pct === undefined && discount_amd === undefined && payment_method === undefined && payment_term_days === undefined) {
    return res.status(400).json({ error: "status, items, note, discount_pct, discount_amd, payment_method, or payment_term_days is required" });
  }
  // a return's replacement order: its lines and prices are the return's credit (returnReplacement.js); the note, payment terms and status still change
  if (order.replacement_for_return_id && (items !== undefined || discount_pct !== undefined || discount_amd !== undefined)) return res.status(409).json(REPLACEMENT_LOCKED_ERROR);

  const isOwnerOrAdmin = order.user_id === req.user.id || req.user.role === "admin";
  // A sales director (or admin) reviewing a fresh order can confirm/reject
  // it or fix a mistake in it, same editing rights as the rep who placed it
  // -- but only while it's still "submitted"; once it's moved on, editing
  // goes back to owner/admin only.
  const canEditSubmitted = isOwnerOrAdmin || (order.status === "submitted" && canConfirmOrders(req.user.role));

  // A note-only PATCH (no status/items/discount) fell through every check
  // below untouched -- none of them run when their own field is absent --
  // so any authenticated rep could overwrite any other rep's order note
  // regardless of ownership. Same ownership rule as items/discount edits.
  if (note !== undefined && !canEditSubmitted) {
    return res.status(403).json({ error: "Not allowed to edit this order" });
  }

  // Payment terms (cash / invoice, payment due days) can be corrected while the order still waits for review -- same
  // who-and-when rule as items and discount. Same bounds as at creation: invoice 1-365 days, cash 0-365.
  let nextPaymentMethod = order.payment_method;
  let nextTermDays = order.payment_term_days;
  if (payment_method !== undefined || payment_term_days !== undefined) {
    if (!canEditSubmitted) return res.status(403).json({ error: "Not allowed to edit this order" });
    if (order.status !== "submitted" && order.status !== "draft") {
      return res.status(409).json({ error: "Only a draft or submitted order's payment terms can still be changed" });
    }
    if (payment_method !== undefined) {
      if (payment_method !== "cash" && payment_method !== "invoice") {
        return res.status(400).json({ error: "payment_method must be 'cash' or 'invoice'" });
      }
      nextPaymentMethod = payment_method;
    }
    if (payment_term_days !== undefined) {
      nextTermDays = payment_term_days === null || payment_term_days === "" ? null : Number(payment_term_days);
    }
    const minDays = nextPaymentMethod === "invoice" ? 1 : 0;
    if (nextTermDays !== null && (!Number.isInteger(nextTermDays) || nextTermDays < minDays || nextTermDays > 365)) {
      return res.status(400).json({ error: `payment_term_days must be a whole number of days between ${minDays} and 365` });
    }
  }

  let nextLines = null;
  const typedPrices = []; // Gold prices typed on this edit: saved once the edit is saved
  let nextTotal = order.total_amd;
  let nextDiscountPct = Number(order.discount_pct);
  let nextDiscountAmd = Number(order.discount_amd);
  let nextApprovalStatus = order.approval_status;
  let ownDiscountApproved = false; // this edit's own discount / price, approved by the person who made it (2026-11-19)
  let ownCreditApproved = false;

  if (discount_pct !== undefined || discount_amd !== undefined) {
    if (!canEditSubmitted) return res.status(403).json({ error: "Not allowed to edit this order" });
    // A draft is editable too, not just "submitted" -- it has no reviewer
    // yet (canEditSubmitted's director clause only ever applies once
    // status is "submitted", so this naturally stays owner/admin-only for
    // a draft), and there was previously no way at all to fix a draft
    // order's discount before submitting it short of deleting and
    // recreating the whole order.
    if (order.status !== "submitted" && order.status !== "draft") {
      return res.status(409).json({ error: "Only a draft or submitted order's discount can still be changed" });
    }
    if (discount_pct !== undefined) {
      const parsed = Number(discount_pct);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        return res.status(400).json({ error: "discount_pct must be a number between 0 and 100" });
      }
      nextDiscountPct = parsed;
      // Setting one discount kind always clears the other -- an order
      // carries at most one active discount.
      if (parsed > 0) nextDiscountAmd = 0;
    }
    if (discount_amd !== undefined) {
      const parsed = Number(discount_amd);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return res.status(400).json({ error: "discount_amd must be a non-negative number" });
      }
      nextDiscountAmd = parsed;
      if (parsed > 0) nextDiscountPct = 0;
    }
    // Changing the discount always resets any prior director decision --
    // none needs no approval, anything else needs a fresh sign-off even if
    // a previous (different) discount on this order was already approved.
    nextApprovalStatus = nextDiscountPct > 0 || nextDiscountAmd > 0 ? "pending" : "not_required";
  }

  if (items !== undefined) {
    if (!canEditSubmitted) return res.status(403).json({ error: "Not allowed to edit this order" });
    // Same draft-or-submitted allowance as the discount block above.
    if (order.status !== "submitted" && order.status !== "draft") {
      return res.status(409).json({ error: "Only a draft or submitted order's items can still be edited" });
    }
    if (!Array.isArray(items) || !items.length) {
      return res.status(400).json({ error: "At least one item is required" });
    }
    // only what the edit adds (a new product, a bigger quantity) must be on the shelf
    const { rows: prevRows } = await pool.query("SELECT product_id, SUM(quantity)::int AS qty FROM order_items WHERE order_id = $1 GROUP BY product_id", [order.id]);
    const outOfStock = await outOfStockProducts(items, { excludeOrderId: order.id, previous: new Map(prevRows.map((r) => [r.product_id, r.qty])), strictUnknown: Boolean(order.placed_via_app) });
    if (outOfStock.length) return outOfStockResponse(res, outOfStock);
    try {
      const { rows: tierRows } = await pool.query("SELECT customer_tier FROM customers WHERE id = $1", [order.customer_id]);
      nextLines = await buildOrderLines(items, { customerId: order.customer_id, tier: tierRows[0]?.customer_tier, canSetPrices: canConfirmOrders(req.user.role), at: order.created_at, specialPrices: typedPrices });
      // a promo price the customer was already quoted stays when the promo was deleted or changed since (plan 1.1, review 2026-11-29)
      const { rows: quoted } = await pool.query("SELECT product_id, unit_price_amd, promo_id, regular_price_amd FROM order_items WHERE order_id = $1 AND regular_price_amd IS NOT NULL", [order.id]);
      nextLines = keepQuotedPromos(nextLines, quoted, new Set(items.filter((i) => i.price_override === true).map((i) => Number(i.product_id))));
    } catch (err) {
      if (err instanceof OrderValidationError) return res.status(400).json({ error: err.message });
      throw err;
    }
    // An app order keeps what the customer was promised: the campaigns that were running when it was placed are applied again to the
    // new lines, and the app discount follows the new subtotal (unless this same request sets a discount itself).
    if (order.placed_via_app) {
      const re = await priceAppOrderLines(order.customer_id, nextLines, { at: order.created_at, settings: { discount_enabled: Number(order.app_discount_pct) > 0, discount_pct: Number(order.app_discount_pct) || 0 } });
      nextLines = re.lines;
      if (discount_pct === undefined && discount_amd === undefined) nextDiscountAmd = re.discountAmd;
    }
  }

  if (nextLines || discount_pct !== undefined || discount_amd !== undefined) {
    // Editing items recomputes the subtotal, but a discount already
    // approved (or awaiting approval) still applies to whatever the order
    // now totals -- it shouldn't silently vanish just because the rep
    // swapped a line.
    const subtotal = nextLines
      ? nextLines.reduce((sum, l) => sum + l.line_total_amd, 0)
      : (await pool.query("SELECT COALESCE(SUM(line_total_amd), 0) AS subtotal FROM order_items WHERE order_id = $1", [order.id])).rows[0]
          .subtotal;
    nextTotal = applyDiscount(Number(subtotal), nextDiscountPct, nextDiscountAmd);

    // Discount policy (discountPolicy.js): a changed discount is decided again (every one needs a director's approval; only the
    // KAD OS app's standing discount, left as it was, is automatic up to 3 %); changed items re-check only an automatic approval,
    // a person's decision stays.
    const discountChanged = discount_pct !== undefined || discount_amd !== undefined;
    const wasAutoApproved = order.approval_status === "approved" && order.approved_by === null;
    const discounted = nextDiscountPct > 0 || nextDiscountAmd > 0;
    const policyLines = nextLines ?? (await pool.query("SELECT product_id, unit_price_amd, quantity FROM order_items WHERE order_id = $1", [order.id])).rows;
    const check = await orderCostCheck(pool, policyLines, Number(subtotal), nextTotal, { customerId: order.customer_id });
    if (discounted) {
      if (discountChanged || wasAutoApproved || check.belowLanding) {
        nextApprovalStatus = decideDiscountApproval({ discountPct: nextDiscountPct, discountAmd: nextDiscountAmd, subtotal: Number(subtotal), belowCost: check.belowCost, belowLanding: check.belowLanding, autoPct: order.placed_via_app && !discountChanged ? AUTO_APPROVE_PCT : 0 });
      }
    } else {
      // No discount: only the price floor (a line below landing cost) can need approval. A person's earlier
      // approval stays while the items are not touched.
      const personApproved = order.approval_status === "approved" && order.approved_by !== null && !nextLines;
      nextApprovalStatus = check.belowLanding ? (personApproved ? "approved" : "pending") : "not_required";
    }
    // decided again by THIS edit and theirs to approve: approved at once, in their name (a rep's request this edit did not touch stays)
    if (nextApprovalStatus === "pending" && (order.approval_status !== "pending" || discountChanged || Boolean(nextLines)) && decidesOwnDiscount(req.user.role, check)) {
      nextApprovalStatus = "approved";
      ownDiscountApproved = true;
    }
  }

  // Credit limit: a changed total is checked again (a draft has no debt yet, it
  // is checked at submit). An approval stays valid while the total does not grow.
  let nextCreditStatus = order.credit_status;
  let nextCreditExposure = order.credit_exposure_amd;
  let nextCreditLimit = order.credit_limit_snapshot_amd;
  if (order.status === "submitted" && Number(nextTotal) !== Number(order.total_amd)) {
    const credit = await evaluateCredit(pool, order.customer_id, nextTotal, order.id);
    nextCreditExposure = credit ? credit.exposure : null;
    nextCreditLimit = credit ? credit.limit : null;
    if (!credit?.exceeded) nextCreditStatus = "not_required";
    else if (!(order.credit_status === "approved" && Number(nextTotal) <= Number(order.total_amd))) {
      ownCreditApproved = canConfirmSubmittedOrders(req.user.role); // their own change of the total: theirs to decide
      nextCreditStatus = ownCreditApproved ? "approved" : "pending";
    }
  }

  let nextStatus = order.status;
  if (status !== undefined) {
    // Only a director (or admin) reviewing a fresh "submitted" order can
    // confirm it via this generic endpoint -- see GENERIC_PATCH_TARGETS.
    const canReviewSubmitted = order.status === "submitted" && canConfirmSubmittedOrders(req.user.role);
    if (!canReviewSubmitted) {
      return res.status(403).json({ error: "Only a director confirming a submitted order can update its status here" });
    }
    // nextApprovalStatus, not order.approval_status -- a discount_pct/
    // discount_amd sent in this SAME request already recomputed it above
    // (any new discount always resets to "pending"), and checking the
    // pre-request value here let a single PATCH combining a fresh discount
    // with status: "confirmed" sail straight through: order.approval_status
    // was still "not_required" from before this request touched it, so this
    // guard passed, and the UPDATE below wrote status="confirmed" and
    // approval_status="pending" together -- an order entering the warehouse
    // queue with a discount no director had actually signed off on
    // (reported as "confirmation can leave a new discount unapproved").
    if (nextApprovalStatus === "pending" || nextApprovalStatus === "rejected") {
      return res.status(409).json({
        error:
          nextApprovalStatus === "pending"
            ? "This order's price change is awaiting director approval"
            : "This order's price change was rejected -- edit the order to remove or adjust it before it can proceed",
      });
    }
    // Credit limit gate (migration 101): like a discount, an over-limit order
    // needs a director's approval first. An order that was fine at submit time
    // is re-checked live, because the customer's debt may have grown since.
    if (status === "confirmed" && nextCreditStatus !== "approved") {
      if (nextCreditStatus === "not_required") {
        const live = await evaluateCredit(pool, order.customer_id, nextTotal, order.id);
        if (live?.exceeded) {
          await pool.query(
            "UPDATE orders SET credit_status = 'pending', credit_exposure_amd = $2, credit_limit_snapshot_amd = $3 WHERE id = $1 AND credit_status = 'not_required'",
            [order.id, live.exposure, live.limit]
          );
          nextCreditStatus = "pending";
        }
      }
      if (nextCreditStatus === "pending" || nextCreditStatus === "rejected") {
        return res.status(409).json({
          error:
            nextCreditStatus === "pending"
              ? "This order is over the customer's credit limit and needs a director's approval first"
              : "This order's credit-limit approval was rejected -- reduce the order before it can proceed",
        });
      }
    }
    if (!NEXT_STATUS[order.status]?.includes(status)) {
      return res.status(409).json({ error: `Cannot move an order from "${order.status}" to "${status}"` });
    }
    if (!GENERIC_PATCH_TARGETS.has(status)) {
      return res.status(400).json({
        error: `"${status}" requires the dedicated endpoint, not a plain status edit`,
      });
    }
    // Defense in depth: draft orders can only reach "submitted" through
    // POST /:id/submit (see NEXT_STATUS, which doesn't even list it as
    // reachable from here), but a submitted order could in principle have
    // had its customer's ERP link removed after the fact -- re-check right
    // before confirming rather than trusting the state at submit time.
    const { rows: cRows } = await pool.query("SELECT erp_customer_id FROM customers WHERE id = $1", [order.customer_id]);
    if (!cRows[0]?.erp_customer_id) {
      return res.status(409).json({ error: "This order's customer has no ERP customer ID -- link one before confirming", code: "erp_id_required", customer_id: order.customer_id });
    }
    // Submitted orders do not hold stock (owner, 2026-11-11): confirming is the moment the pieces are taken, so they must still be there.
    const short = await shortStockProducts(order.id, { lines: nextLines });
    if (short.length) {
      return res.status(409).json({
        error: `Not enough stock to confirm: ${short.map((p) => `${p.name} (${p.wanted} wanted, ${p.available} left)`).join(", ")}`,
        code: "short_stock",
        products: short,
      });
    }
    nextStatus = status;
  }

  // Confirming an order isn't a resting state -- it immediately enters the
  // Warehouse Manager's queue (spec: "order confirmed -> WM notified").
  const enteringWarehouseQueue = status !== undefined && nextStatus === "confirmed" && order.status !== "confirmed";

  const client = await pool.connect();
  let updated;
  try {
    await client.query("BEGIN");
    if (enteringWarehouseQueue) {
      // the check above again, now with the products locked: two confirmations of the last pieces cannot both pass (orderStock.js)
      const shortNow = await lockAndCheckStock(client, order.id, { lines: nextLines });
      if (shortNow.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: `Not enough stock to confirm: ${shortNow.map((p) => `${p.name} (${p.wanted} wanted, ${p.available} left)`).join(", ")}`,
          code: "short_stock",
          products: shortNow,
        });
      }
    }
    // Guarding on the status/approval_status this handler's checks above
    // were computed against closes the race with a second concurrent PATCH
    // (or a discount approve/reject) landing between our initial read and
    // this write -- the loser gets 0 rows back instead of clobbering
    // whatever the winner just set.
    const { rows: updatedRows } = await client.query(
      `UPDATE orders
       SET status = $1, total_amd = $2, note = COALESCE($3, note),
           discount_pct = $4, discount_amd = $7, approval_status = $5, updated_at = now(),
           credit_status = $10, credit_exposure_amd = $11, credit_limit_snapshot_amd = $12,
           payment_method = $13, payment_term_days = $14,
           -- the downpayment keeps its percentage when the lines (and so the total) change
           downpayment_amd = CASE WHEN downpayment_pct IS NULL THEN downpayment_amd ELSE ROUND($2::numeric * downpayment_pct / 100) END
       WHERE id = $6 AND status = $8 AND approval_status = $9 RETURNING *`,
      [nextStatus, nextTotal, note ?? null, nextDiscountPct, nextApprovalStatus, order.id, nextDiscountAmd, order.status, order.approval_status, nextCreditStatus, nextCreditExposure, nextCreditLimit, nextPaymentMethod, nextTermDays]
    );
    updated = updatedRows[0];
    if (!updated) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This order was changed by someone else -- refresh and try again" });
    }
    if (ownDiscountApproved || ownCreditApproved) {
      updated = await recordOwnApproval(client, updated, req.user.id, { discount: ownDiscountApproved, credit: ownCreditApproved });
      await historyOfOwnApproval(client, updated, req.user.id, { discount: ownDiscountApproved, credit: ownCreditApproved });
    }

    if (nextLines) {
      await client.query("DELETE FROM order_items WHERE order_id = $1", [order.id]);
      for (const line of nextLines) {
        await client.query(
          `INSERT INTO order_items (order_id, product_id, product_name, brand, unit_price_amd, quantity, line_total_amd, campaign_id, list_price_amd, promo_id, regular_price_amd)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [order.id, line.product_id, line.product_name, line.brand, line.unit_price_amd, line.quantity, line.line_total_amd, line.campaign_id ?? null, line.list_price_amd ?? null, line.promo_id ?? null, line.regular_price_amd ?? null]
        );
      }
    }
    // Only a real status transition (this endpoint doubles as a plain
    // items/discount/note editor, which never touches status) belongs in
    // the timeline.
    if (status !== undefined && nextStatus !== order.status) {
      await client.query(
        `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by)
         VALUES ($1, $2, $3, 'Confirmed', $4)`,
        [order.id, order.status, nextStatus, req.user.id]
      );
    }
    await client.query("COMMIT");
    await saveTypedPrices(order.customer_id, typedPrices, req.user.id);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  const { rows: items2 } = await pool.query("SELECT oi.*, p.unit AS size FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = $1 ORDER BY oi.id", [order.id]);
  res.json({ ...updated, items: items2 });
  // the accountants' Telegram group: a confirmed order's details at once, a changed one again (orderGroupPost.js decides from the
  // order's state; the bot posts it). First thing after the answer, apart from the notifications below, so nothing there can skip it.
  syncOrderPostSoon(order.id, { byId: req.user.id });

  // Only the rep who placed the order cares about its fulfillment moving
  // forward, and only when the status actually changed (not a pure
  // items/note edit) -- and not when they made the change themselves.
  (async () => {
    try {
      // the order now waits for a discount / price approval it did not wait for before: every approver hears it
      if (updated.approval_status === "pending" && updated.status !== "draft" && order.approval_status !== "pending") {
        await notifyApproversOf("discount", order.id);
      }
      // this edit decided a request that was waiting (a rep's): the same follow-up as the Approve button (review, 2026-11-19)
      if (ownDiscountApproved && order.approval_status === "pending") await afterDiscountApproved(order, req.user.id);
      if (ownCreditApproved && order.credit_status === "pending" && req.user.id !== order.user_id) {
        notifyUser(order.user_id, "order_status_changed", { title: "Վարկային սահմանի բացառությունը հաստատվեց", body: "Պատվերը կարող է շարունակվել։", url: `/#/orders?open=${order.id}` });
      }
      if (status !== undefined && nextStatus !== order.status && req.user.id !== order.user_id) {
        const { rows: customerRows } = await pool.query("SELECT name FROM customers WHERE id = $1", [order.customer_id]);
        notifyUser(order.user_id, "order_status_changed", {
          title: "Պատվերի թարմացում",
          body: `${customerRows[0]?.name || "Պատվերի"} կարգավիճակը այժմ՝ "${nextStatus}"։`,
          url: `/#/orders?open=${order.id}`,
        });
      }
      if (enteringWarehouseQueue) {
        const { rows: customerRows } = await pool.query("SELECT name FROM customers WHERE id = $1", [order.customer_id]);
        const customerName = customerRows[0]?.name || "Պատվերի";
        const { rows: wmRows } = await pool.query("SELECT id FROM users WHERE role = ANY($1)", [WAREHOUSE_NOTIFY_ROLES]);
        for (const wm of wmRows) {
          notifyUser(wm.id, "order_warehouse_review", {
            title: "Պատվերը պատրաստ է պահեստի համար",
            body: `${customerName}-ի պատվերը հաստատվել է և պատրաստ է հավաքման ու փաթեթավորման համար։`,
            url: "/#/warehouse",
          });
        }
      }
    } catch (err) {
      console.error("Post-order-update notification failed:", err);
    }
  })();
});

// Asks accounting (Lily) for the order's document: a waybill (Բեռնագիր) for
// a cash order, a tax invoice (Հաշիվ ապրանքագիր) for an invoice order.
// Management can still change the payment method here, which decides the
// document type. Allowed again while the request is still "pending" (to
// switch method) or "needs_attention" (retry); once Lily has claimed it the
// document is her's to finish.
ordersRouter.post("/:id/accounting-request", async (req, res) => {
  if (!canRequestAccountingDocs(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `SELECT o.*, c.erp_customer_id, c.tin AS customer_tin FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (!["confirmed", "packed_stock_out", "delivered", "recorded"].includes(order.status)) {
    return res.status(409).json({ error: "Only a confirmed order can be sent to accounting" });
  }
  const method = req.body?.payment_method ?? order.payment_method;
  if (!["cash", "invoice"].includes(method)) return res.status(400).json({ error: "payment_method must be cash or invoice" });
  if (!["pending", "needs_attention", "cancelled", null].includes(order.accounting_status)) {
    return res.status(409).json({ error: "Accounting is already working on this order's document" });
  }
  // corrected after Lily's document (orderCorrection.js): asking again would wipe the documents she made and she would make a second one;
  // the accountant fixes the document and sets the request's status by hand
  if (isOrderChangedFlag(order)) {
    return res.status(409).json({ error: "This order was changed after its document -- fix the document in accounting and set its status by hand", code: "order_changed" });
  }
  if (!order.erp_customer_id) return res.status(409).json({ error: "This order's customer has no ERP customer ID" });
  if (method === "invoice" && !order.customer_tin) {
    return res.status(409).json({ error: "An invoice needs the customer's TIN -- add it on the customer page first" });
  }
  const isTest = req.user.role === "admin" && req.body?.test === true;
  const docType = method === "cash" ? "waybill" : "invoice";
  const { rows: updated } = await pool.query(
    `UPDATE orders SET payment_method = $2, accounting_doc_type = $3, accounting_status = 'pending', accounting_is_test = $4,
            accounting_requested_by = $5, accounting_requested_at = now(), accounting_claimed_at = NULL,
            accounting_documents = '[]'::jsonb, accounting_error = NULL, accounting_updated_at = now(), updated_at = now()
     WHERE id = $1 AND accounting_status IS NOT DISTINCT FROM $6 AND NOT COALESCE(${ORDER_CHANGED_SQL}, false) RETURNING *`,
    [order.id, method, docType, isTest, req.user.id, order.accounting_status]
  );
  if (!updated[0]) return res.status(409).json({ error: "This order was changed by someone else -- refresh and try again" });
  accountingQueueChanged();
  res.json(updated[0]);
  // the accountant gets "create this document" with every detail in the accounting Telegram group (owner 2026-11-27)
  syncOrderPostSoon(order.id, { byId: req.user.id }); // the order's request state decides the message (the minute job repeats it)
});

// Moves a request to another condition by hand (pending = back in the queue
// for Lily, cancelled = withdrawn, created / signed / needs attention =
// recorded by a person). Management and the accountant can do it.
ordersRouter.post("/:id/accounting-status", async (req, res) => {
  if (!canSetAccountingStatus(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const next = req.body?.status;
  if (!ACCOUNTING_STATUSES.includes(next)) return res.status(400).json({ error: "Unknown request status" });
  const { rows } = await pool.query("SELECT id, accounting_status FROM orders WHERE id = $1", [req.params.id]);
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (!order.accounting_status) return res.status(409).json({ error: "This order was never sent to accounting" });
  if (order.accounting_status === next) return res.json((await pool.query("SELECT * FROM orders WHERE id = $1", [order.id])).rows[0]);
  const error =
    next === "needs_attention"
      ? JSON.stringify({ code: "manual", message: `Marked by ${req.user.name}` })
      : null;
  const { rows: updated } = await pool.query(
    `UPDATE orders SET accounting_status = $2, accounting_error = $3::jsonb,
            accounting_claimed_at = CASE WHEN $2 = 'in_progress' THEN now() ELSE NULL END,
            -- a NEW request only when a withdrawn one is asked again: freeing a stuck claim or a retry is the same request (no second
            -- "create" in the accounting group for a document that may exist; review 2026-11-27)
            accounting_requested_at = CASE WHEN $2 = 'pending' AND $4 = 'cancelled' THEN now() ELSE accounting_requested_at END,
            accounting_updated_at = now(), updated_at = now()
     WHERE id = $1 AND accounting_status = $4 RETURNING *`,
    [order.id, next, error, order.accounting_status]
  );
  if (!updated[0]) return res.status(409).json({ error: "This request was changed by someone else -- refresh and try again" });
  if (next === "pending") accountingQueueChanged();
  res.json(updated[0]);
  syncOrderPostSoon(order.id, { byId: req.user.id }); // withdrawn (cancelled) or asked again (pending): the accounting group is told
});

// A human confirms the SRC signature in KAD (Lily never signs and may not be
// able to see it): marks one waybill (by HC document number) or all of them
// as signed.
ordersRouter.post("/:id/accounting-signed", async (req, res) => {
  if (!canSetAccountingStatus(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query("SELECT id, accounting_status, accounting_documents FROM orders WHERE id = $1", [req.params.id]);
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (!["waybill_created", "partially_created", "exported_unsigned"].includes(order.accounting_status)) {
    return res.status(409).json({ error: "Nothing to sign yet" });
  }
  const number = req.body?.number;
  const docs = order.accounting_documents.map((d) =>
    !number || d.hc_doc_number === String(number) ? { ...d, einvoicing: { status: "signed", exported_at: d.einvoicing?.exported_at ?? null, signed_by: req.user.id } } : d
  );
  const next = nextStatusFromDocuments(order.accounting_status, docs);
  const { rows: updated } = await pool.query(
    "UPDATE orders SET accounting_documents = $2::jsonb, accounting_status = $3, accounting_updated_at = now() WHERE id = $1 RETURNING *",
    [order.id, JSON.stringify(docs), next]
  );
  res.json(updated[0]);
});

// A discounted order can't reach fulfillment until a sales director (or
// admin) approves or rejects it here -- see the approval_status gate on
// the fulfillment-status branch of PATCH /:id above.
ordersRouter.post("/:id/approve-discount", async (req, res) => {
  if (!canConfirmOrders(req.user.role)) {
    return res.status(403).json({ error: "Only a sales director can approve a discount" });
  }
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [req.params.id]);
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.approval_status !== "pending") {
    return res.status(409).json({ error: "This order has no pending discount to approve" });
  }
  // The sales director may approve only while every line stays at or above net cost; the CEO and admin may approve any.
  const { rows: costItems } = await pool.query("SELECT product_id, unit_price_amd, quantity FROM order_items WHERE order_id = $1", [order.id]);
  const subtotal = costItems.reduce((sum, l) => sum + Number(l.unit_price_amd) * Number(l.quantity), 0);
  const check = await orderCostCheck(pool, costItems, subtotal, Number(order.total_amd), { customerId: order.customer_id });
  if (!canApproveDiscountRole(req.user.role, check.belowCost, check.belowLanding)) {
    return res.status(403).json({ error: check.belowLanding ? "A line is sold below landing cost -- only the sales director, the CEO or an admin can approve it" : "This discount takes a line below net cost -- only the sales director, the CEO or an admin can approve it" });
  }

  const { rows: updatedRows } = await pool.query(
    `UPDATE orders SET approval_status = 'approved', approved_by = $1, approved_at = now(), approval_reason = NULL, updated_at = now()
     WHERE id = $2 AND approval_status = 'pending' RETURNING *`,
    [req.user.id, order.id]
  );
  if (!updatedRows[0]) return res.status(409).json({ error: "This order has no pending discount to approve" });
  res.json(updatedRows[0]);

  afterDiscountApproved(order, req.user.id).catch((err) => console.error("Post-discount-approval notification failed:", err));
});

// After a waiting discount is approved (the Approve button, or a director's edit that decided it): the accountant is the next stop,
// the person who asked hears it on the request card, and the other approvers' notifications of it are closed.
async function afterDiscountApproved(order, deciderId) {
  const { rows: customerRows } = await pool.query("SELECT name FROM customers WHERE id = $1", [order.customer_id]);
  const customerName = customerRows[0]?.name || "Պատվերի";
  // same order_placed preference gate a rep's original order used
  const { rows: accountants } = await pool.query("SELECT id FROM users WHERE role = 'accountant'");
  for (const accountant of accountants) {
    notifyUser(accountant.id, "order_placed", {
      title: "Պատվերի զեղչը հաստատվեց",
      body: `${customerName}-ի զեղչված պատվերը հաստատվել է և պատրաստ է կատարման համար։`,
      url: `/#/orders?open=${order.id}`,
    });
  }
  await notifyDecisionOf("discount", order.id, { deciderId, approved: true, type: "order_status_changed" });
}

// Credit-limit approval (migration 101): the directors and the accountant
// decide on an order that goes over the customer's credit limit.
async function decideCredit(req, res, decision) {
  // Directors and the accountant (canConfirmSubmittedOrders) decide on credit-limit exceptions.
  if (!canConfirmSubmittedOrders(req.user.role)) {
    return res.status(403).json({ error: "Only a director or the accountant can decide on a credit-limit exception" });
  }
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [req.params.id]);
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.credit_status !== "pending") {
    return res.status(409).json({ error: "This order has no pending credit-limit decision" });
  }
  const { rows: updatedRows } = await pool.query(
    `UPDATE orders SET credit_status = $3, credit_decided_by = $1, credit_decided_at = now(), updated_at = now()
     WHERE id = $2 AND credit_status = 'pending' RETURNING *`,
    [req.user.id, order.id, decision]
  );
  if (!updatedRows[0]) return res.status(409).json({ error: "This order has no pending credit-limit decision" });
  await pool.query(
    `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by)
     VALUES ($1, $2, $2, $3, $4)`,
    [order.id, order.status, decision === "approved" ? "Credit limit exception approved" : "Credit limit exception rejected", req.user.id]
  );
  res.json(updatedRows[0]);

  (async () => {
    try {
      const { rows: customerRows } = await pool.query("SELECT name FROM customers WHERE id = $1", [order.customer_id]);
      const customerName = customerRows[0]?.name || "";
      if (req.user.id !== order.user_id) {
        notifyUser(order.user_id, "order_status_changed", {
          title: decision === "approved" ? "Վարկային սահմանի բացառությունը հաստատվեց" : "Վարկային սահմանի բացառությունը մերժվեց",
          body: `${customerName}-ի պատվերը՝ ${decision === "approved" ? "կարող է շարունակվել" : "պետք է փոքրացնել"}։`,
          url: `/#/orders?open=${order.id}`,
        });
      }
    } catch (err) {
      console.error("Post-credit-decision notification failed:", err);
    }
  })();
}
ordersRouter.post("/:id/approve-credit", (req, res) => decideCredit(req, res, "approved"));
ordersRouter.post("/:id/reject-credit", (req, res) => decideCredit(req, res, "rejected"));

ordersRouter.post("/:id/reject-discount", async (req, res) => {
  if (!canConfirmOrders(req.user.role)) {
    return res.status(403).json({ error: "Only a sales director can reject a discount" });
  }
  // a denial always says why: the person who asked reads it in their push (owner, 2026-11-08)
  const reason = cleanReason(req.body?.reason);
  if (!reason) return res.status(400).json({ error: "Write why it is rejected" });
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [req.params.id]);
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.approval_status !== "pending") {
    return res.status(409).json({ error: "This order has no pending discount to reject" });
  }

  const { rows: updatedRows } = await pool.query(
    `UPDATE orders SET approval_status = 'rejected', approved_by = $1, approved_at = now(), approval_reason = $3, updated_at = now()
     WHERE id = $2 AND approval_status = 'pending' RETURNING *`,
    [req.user.id, order.id, reason]
  );
  if (!updatedRows[0]) return res.status(409).json({ error: "This order has no pending discount to reject" });
  res.json(updatedRows[0]);

  (async () => {
    try {
      await notifyDecisionOf("discount", order.id, { deciderId: req.user.id, approved: false, reason, type: "order_status_changed" });
    } catch (err) {
      console.error("Post-discount-rejection notification failed:", err);
    }
  })();
});

// A director (or admin) rejects a freshly-submitted order -- the only way
// (besides an admin's permanent delete below) a submitted order leaves the
// review queue without being confirmed. Drops it back to "draft" with an
// optional note, same exception-loop shape as the warehouse/delivery
// reject paths (see routes/warehouse.js and routes/delivery.js).
ordersRouter.post("/:id/reject", async (req, res) => {
  if (!canConfirmOrders(req.user.role)) {
    return res.status(403).json({ error: "Only a director can reject a submitted order" });
  }
  const { note } = req.body ?? {};
  const { rows } = await pool.query(
    `SELECT o.*, c.name AS customer_name FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.signed_at && !canChangeSignedOrder(req.user.role)) return res.status(423).json(SIGNED_ORDER_ERROR);
  if (order.status !== "submitted") {
    return res.status(409).json({ error: `Cannot reject an order that is "${order.status}" -- only a submitted order can be rejected` });
  }

  const { rows: updatedRows } = await pool.query(
    "UPDATE orders SET status = 'draft', draft_reason = $1, updated_at = now() WHERE id = $2 AND status = 'submitted' RETURNING *",
    [note?.trim() || null, order.id]
  );
  if (!updatedRows[0]) return res.status(409).json({ error: "Cannot reject an order that is no longer \"submitted\"" });
  await pool.query(
    `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by)
     VALUES ($1, 'submitted', 'draft', $2, $3)`,
    [order.id, note?.trim() || "Rejected", req.user.id]
  );
  res.json(updatedRows[0]);

  (async () => {
    try {
      if (req.user.id !== order.user_id) {
        notifyUser(order.user_id, "order_status_changed", {
          title: "Պատվերը մերժվեց",
          body: `${order.customer_name}-ի պատվերը մերժվել է${note?.trim() ? `՝ ${note.trim()}` : ""} -- խմբագրեք և կրկին ուղարկեք։`,
          url: `/#/orders?open=${order.id}`,
        });
      }
    } catch (err) {
      console.error("Post-order-reject notification failed:", err);
    }
  })();
});

// Back to submitted (owner, 2026-10-28: "Let sales director and above change status back of already confirmed to submitted so that can
// make changes"): a CONFIRMED order (not packed yet) returns to the review queue, where the directors can edit it and confirm it again.
// Refused while accounting works on its documents or after they exist (cancel them there first); a pending accounting request is
// cancelled so Lily does not pick it up; open delivery route stops are dropped (the warehouse queue follows the status).
const ACCOUNTING_FREE_TO_UNCONFIRM = [null, "pending", "needs_attention", "cancelled"];
ordersRouter.post("/:id/unconfirm", async (req, res) => {
  if (!canConfirmOrders(req.user.role)) return res.status(403).json({ error: "Only a director can move a confirmed order back" });
  const reason = String(req.body?.reason ?? "").trim().slice(0, 300) || null;
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [req.params.id]);
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.signed_at && !canChangeSignedOrder(req.user.role)) return res.status(423).json(SIGNED_ORDER_ERROR);
  if (order.status !== "confirmed") {
    return res.status(409).json({ error: `Only a confirmed order can go back to submitted (this one is "${order.status}")`, code: "not_confirmed" });
  }
  if (!ACCOUNTING_FREE_TO_UNCONFIRM.includes(order.accounting_status ?? null) || hasAccountingDocuments(order)) {
    return res.status(409).json({ error: "Accounting is working on this order's documents -- cancel them there first", code: "accounting_busy" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: updated } = await client.query(
      `UPDATE orders SET status = 'submitted', updated_at = now(), ${WITHDRAW_WAITING_REQUEST_SQL}
       WHERE id = $1 AND status = 'confirmed' RETURNING *`,
      [order.id]
    );
    if (!updated[0]) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This order was changed by someone else -- refresh and try again" });
    }
    await client.query("DELETE FROM route_stops WHERE order_id = $1 AND completed_at IS NULL", [order.id]);
    await client.query(
      `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by) VALUES ($1, 'confirmed', 'submitted', $2, $3)`,
      [order.id, reason ?? "Back to submitted", req.user.id]
    );
    await client.query("COMMIT");
    res.json(updated[0]);
    // the accountants were told this order is confirmed: now they are told not to issue it yet (not awaited; never fails the request)
    syncOrderPostSoon(order.id, { byId: req.user.id, reason });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// Manual, route-independent packed_stock_out -> delivered transition -- for
// when there's no driver actively using the app to complete a route stop
// through delivery.js's signature-required /orders/:id/confirm. No POD/
// signature is captured here (there's no physical delivery event to attest
// to); this is purely an office-side status correction, gated to
// canMarkDeliveredWithoutRoute (driver/sales director/accountant/CEO/admin).
// Deliberately its own endpoint rather than added to GENERIC_PATCH_TARGETS
// above, for the same reason packed_stock_out/delivered are excluded from
// there -- so the normal signature-capturing path stays the only way to
// reach "delivered" for anyone NOT in this explicit override list.
// Manual twin of erpAutoMatch.autoDeliverOrdersFromErp: when the accountant
// changed the order in Excel (quantity, discount, date) the automatic match
// finds no unique twin and the order would wait for ever. These two endpoints
// list the free Excel orders of the same customer and let a person link one.
ordersRouter.get("/:id/erp-candidates", async (req, res) => {
  if (!canMarkDeliveredWithoutRoute(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `SELECT o.id, o.total_amd, o.created_at, c.erp_customer_id
     FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (!order.erp_customer_id) return res.json([]);
  const { rows: candidates } = await pool.query(
    `SELECT l.order_id AS erp_order_id, to_char(MIN(l.order_date), 'YYYY-MM-DD') AS order_date, ROUND(SUM(l.revenue_amd)) AS total_amd,
            ABS(ROUND(SUM(l.revenue_amd)) - ROUND($2::numeric)) AS diff_amd
     FROM erp_order_lines l
     WHERE l.erp_customer_id = $1
       AND NOT EXISTS (SELECT 1 FROM orders x WHERE x.erp_matched_order_id = l.order_id)
     GROUP BY l.order_id
     HAVING MIN(l.order_date) >= (($3::timestamptz AT TIME ZONE 'Asia/Yerevan')::date - 30)
     ORDER BY diff_amd ASC, MIN(l.order_date) DESC`,
    [order.erp_customer_id, order.total_amd, order.created_at]
  );
  // Same products and quantities (owner, 2026-12-11, order 26120302: the rep typed Royal Coolant, the accountant Antifreeze; once the order
  // was corrected to the Excel's products nothing offered the link, as the total still differed by the prices). An Excel order whose
  // product codes and quantities equal the app order's is a twin whatever its prices. The sheet SUGGESTS one only when the pairing is
  // unique both ways, like the automatic match (erpAutoMatch.js): this order has one twin, and no other unlinked app order of the customer
  // is a twin of it too (the same weekly order placed twice must not be linked to the wrong week).
  const { rows: others } = await pool.query(
    `SELECT o.id, o.total_amd::float8 AS total_amd, to_char(o.created_at AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS day
     FROM orders o JOIN customers c ON c.id = o.customer_id
     WHERE c.erp_customer_id = $1 AND o.id <> $2 AND o.erp_matched_order_id IS NULL AND o.cancelled_at IS NULL
       AND o.status IN ('confirmed', 'packed_stock_out', 'delivered', 'recorded')
       AND o.created_at >= $3::timestamptz - interval '60 days'`,
    [order.erp_customer_id, order.id, order.created_at]
  );
  const { keys: appKeys, items: appItems } = await orderProductKeys([order.id, ...others.map((o) => o.id)]);
  const appKey = appKeys.get(order.id) ?? null;
  const erpKeys = new Map();
  const erpItemsBy = new Map();
  if (candidates.length) {
    const { rows: erpItems } = await pool.query(
      `SELECT order_id, lower(trim(product_id)) AS pid, CASE WHEN bool_or(qty IS NULL) THEN NULL ELSE SUM(qty)::float8 END AS qty FROM erp_order_lines
       WHERE erp_customer_id = $1 AND order_id = ANY($2::text[]) AND (qty > 0 OR qty IS NULL) GROUP BY 1, 2`,
      [order.erp_customer_id, candidates.map((c) => c.erp_order_id)]
    );
    const byOrder = new Map();
    for (const r of erpItems) byOrder.set(r.order_id, [...(byOrder.get(r.order_id) ?? []), r]);
    for (const [id, items] of byOrder) erpKeys.set(id, items.some((r) => !r.pid || r.qty == null) ? null : productsKey(items));
    for (const [id, items] of byOrder) erpItemsBy.set(id, items);
  }
  const day = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  // the automatic match's window: the Excel order dated from the day before the app order to two weeks after it
  const inWindow = (createdDay, erpDay) => erpDay >= day(createdDay, -1) && erpDay <= day(createdDay, 14);
  const isTwin = (total, key, c) => Math.abs(Math.round(Number(total)) - Number(c.total_amd)) <= 1 || (key != null && erpKeys.get(c.erp_order_id) === key);
  const ownDay = yerevanDateOf(order.created_at);
  const out = candidates.map((c) => {
    const diff = Number(c.diff_amd);
    const sameProducts = appKey != null && erpKeys.get(c.erp_order_id) === appKey;
    const matches = diff <= 1 || sameProducts;
    const ambiguous = matches && others.some((o) => inWindow(o.day, c.order_date) && isTwin(o.total_amd, appKeys.get(o.id) ?? null, c));
    // the facts staff compare (products in common, quantity and total difference) and the "close match" (erpTwinCompare.js): added fields
    const cmp = compareErpOrder(appItems.get(order.id), erpItemsBy.get(c.erp_order_id), order.total_amd, c.total_amd);
    const daysApart = Math.abs(Date.parse(`${c.order_date}T00:00:00Z`) - Date.parse(`${ownDay}T00:00:00Z`)) / 86400000;
    const close = !matches && isCloseMatch(cmp);
    // both ways for a close match too: not offered when another unlinked app order (dated for it) is its exact twin or a closer close match
    const taken = close && others.some((o) => {
      if (!inWindow(o.day, c.order_date)) return false;
      if (isTwin(o.total_amd, appKeys.get(o.id) ?? null, c)) return true;
      const theirs = compareErpOrder(appItems.get(o.id), erpItemsBy.get(c.erp_order_id), o.total_amd, c.total_amd);
      return isCloseMatch(theirs) && theirs.qty_diff_raw < cmp.qty_diff_raw;
    });
    return {
      ...c, total_amd: Number(c.total_amd), diff_amd: diff, same_products: sameProducts, matches, ambiguous, in_window: inWindow(ownDay, c.order_date),
      ...cmp, close, taken, days_apart: daysApart,
    };
  });
  // both ways: this order has exactly one twin in the window (an ambiguous one still counts here: A matching X and Y is not sure of X), and
  // that one twin is not also another app order's twin (Codex review of #774)
  const own = out.filter((c) => c.matches && c.in_window);
  for (const c of out) c.suggest = own.length === 1 && own[0] === c && !c.ambiguous;
  // with no sure twin, the closest "close match" is offered on the order's sheet (grey, never suggested or linked by itself)
  // and only when no exact twin is in the window (an ambiguous twin is still a better lead than a close match)
  const best = bestCloseMatch(out);
  const twinInWindow = out.some((c) => c.matches && c.in_window);
  for (const c of out) c.closest = !twinInWindow && c === best;
  // next to the green twin, the closest close match is named as "also similar" (owner, 2026-12-13: 26111403 was suggested while 26111301
  // held the same products, 12 % other quantities)
  const suggested = out.some((c) => c.suggest);
  for (const c of out) c.also_similar = suggested && c === best;
  out.sort(compareCandidates); // the suggested or closest one first (it never falls past the 20), then in the window, the twins, the most alike
  res.json(out.slice(0, 20).map(({ qty_diff_raw, taken, ...c }) => c)); // the raw share and the claim stay inside
});

// order id -> its products key (null when a line has no Excel product code), and its { pid, qty } items
async function orderProductKeys(orderIds) {
  const { rows } = await pool.query(
    `SELECT oi.order_id, lower(trim(p.erp_product_id)) AS pid, SUM(oi.quantity)::float8 AS qty
     FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ANY($1::int[]) GROUP BY 1, 2`,
    [orderIds]
  );
  const byOrder = new Map();
  for (const r of rows) byOrder.set(r.order_id, [...(byOrder.get(r.order_id) ?? []), r]);
  const keys = new Map();
  for (const [id, items] of byOrder) keys.set(id, items.some((r) => !r.pid) ? null : productsKey(items));
  return { keys, items: byOrder };
}

// "pid:qty|pid:qty" sorted, for comparing an app order's products with an Excel order's
function productsKey(items) {
  return items
    .filter((r) => Number(r.qty) > 0)
    .map((r) => `${r.pid}:${Number(r.qty)}`)
    .sort()
    .join("|");
}

ordersRouter.post("/:id/link-erp", async (req, res) => {
  if (!canMarkDeliveredWithoutRoute(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const erpOrderId = String(req.body?.erp_order_id ?? "").trim();
  if (!erpOrderId) return res.status(400).json({ error: "erp_order_id is required" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT o.*, c.erp_customer_id FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1 FOR UPDATE OF o`,
      [req.params.id]
    );
    const order = rows[0];
    if (!order) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Order not found" });
    }
    // a delivered / recorded order the sync could not pair (owner, 2026-12-09: the rep corrected the printed blank by hand, 780,500 -> 782,500,
    // so the Excel order never matched and the debt counted the sale twice): linked as it is, its status kept
    const delivered = (order.status === "delivered" || order.status === "recorded") && !order.erp_matched_order_id && !order.cancelled_at;
    if (order.status !== "confirmed" && order.status !== "packed_stock_out" && !delivered) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: `Only a confirmed, packed or delivered order not yet in the Excel can be linked (this one is "${order.status}")` });
    }
    // Excel stopped (plan X1, third review L4): the Excel cannot hold a sale delivered after the stop (or one delivered by this link now)
    // Fourth review L-1: a confirmed / packed order made BEFORE the stop may be in the last workbook (the sync could not pair it): linking
    // it is the only way to clear it without counting the sale twice. One made after the stop cannot be in the Excel.
    const stopped = await excelStopped(client);
    if (stopped) {
      const { rows: [d] } = await client.query(
        `SELECT (${DELIVERED_AT}) > $2::timestamptz AS delivered_after, o.created_at > $2::timestamptz AS created_after FROM orders o WHERE o.id = $1`,
        [order.id, stopped.at]
      );
      if (delivered ? d?.delivered_after : d?.created_after) {
        await client.query("ROLLBACK");
        const what = delivered ? "an order delivered after the stop" : "an order made after the stop";
        return res.status(409).json({ error: `Excel is marked stopped: ${what} cannot be in the Excel`, code: "excel_stopped" });
      }
    }
    // linking a delivered sale takes it out of the counted debt and records it: the roles that record orders only
    if (delivered && !canRecordOrders(req.user.role)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Not allowed" });
    }
    const { rows: erpRows } = await client.query(
      `SELECT 1 FROM erp_order_lines l WHERE l.order_id = $1 AND l.erp_customer_id = $2
         AND NOT EXISTS (SELECT 1 FROM orders x WHERE x.erp_matched_order_id = l.order_id) LIMIT 1`,
      [erpOrderId, order.erp_customer_id]
    );
    if (!erpRows[0]) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "That Excel order is not available for this customer (wrong customer or already linked)" });
    }
    if (delivered) {
      await client.query("UPDATE orders SET erp_matched_order_id = $2, not_in_excel_at = NULL, updated_at = now() WHERE id = $1", [order.id, erpOrderId]);
      // an Excel order holding return (negative) lines holds this order's returns too: booked, as the sync does (erpAutoMatch.js), so the
      // credit is not taken off the debt again and the pieces are not added back to stock twice
      const { rows: [neg] } = await client.query("SELECT BOOL_OR(revenue_amd < 0) AS has_return FROM erp_order_lines WHERE order_id = $1 AND erp_customer_id = $2", [erpOrderId, order.erp_customer_id]);
      if (neg?.has_return) {
        await client.query(
          // Excel stopped (fourth review M-1): a return decided after the stop is not in that Excel order, whatever its negative lines
          `UPDATE order_returns SET recorded_at = now(), recorded_via = 'erp', updated_at = now() WHERE order_id = $1 AND kind = 'return' AND status IN ('approved', 'done') AND recorded_at IS NULL
             AND NOT ${afterExcelStopSql("COALESCE(decided_at, requested_at)")}`,
          [order.id]
        );
      }
      await client.query(
        `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by) VALUES ($1, $2, $2, $3, $4)`,
        [order.id, order.status, `Linked by hand to Excel order ${erpOrderId}`, req.user.id]
      );
      // a delivered one becomes Recorded (the Excel proves it); one already recorded stays as it is
      const recordedRow = await recordOrder(client, order.id, { reason: `Recorded: Excel order ${erpOrderId}` });
      const { rows: [fresh] } = await client.query("SELECT * FROM orders WHERE id = $1", [order.id]);
      await client.query("COMMIT");
      return res.json(recordedRow ?? fresh);
    }
    await client.query("UPDATE route_stops SET completed_at = now() WHERE order_id = $1 AND completed_at IS NULL", [order.id]);
    const { rows: updatedRows } = await client.query(
      "UPDATE orders SET status = 'delivered', delivered_from_erp = true, erp_matched_order_id = $2, updated_at = now() WHERE id = $1 RETURNING *",
      [order.id, erpOrderId]
    );
    await client.query(
      `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by)
       VALUES ($1, $2, 'delivered', $3, $4)`,
      [order.id, order.status, `Linked by hand to Excel order ${erpOrderId}`, req.user.id]
    );
    // the Excel proves it (no person recorded it: the accountant's digest counts only orders a person recorded)
    const recordedRow = await recordOrder(client, order.id, { reason: `Recorded: Excel order ${erpOrderId}` });
    await client.query("COMMIT");
    res.json(recordedRow ?? updatedRows[0]);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

ordersRouter.post("/:id/mark-delivered", async (req, res) => {
  if (!canMarkDeliveredWithoutRoute(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `SELECT o.*, c.name AS customer_name FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  // A confirmed order can be delivered right away (management skips the warehouse "packed" step), as can a packed one.
  if (order.status !== "packed_stock_out" && order.status !== "confirmed") {
    return res.status(409).json({ error: `Cannot mark "${order.status}" as delivered -- only a confirmed or packed order can be delivered` });
  }

  const client = await pool.connect();
  let updatedOrder;
  try {
    await client.query("BEGIN");
    // Closes out any route stop this order happened to be on (harmless
    // no-op if it was never routed) -- same bookkeeping delivery.js's own
    // confirm/fail endpoints do, so a driver's route screen doesn't keep
    // showing this order as an open stop after it's already been resolved
    // here.
    await client.query("UPDATE route_stops SET completed_at = now() WHERE order_id = $1 AND completed_at IS NULL", [order.id]);
    const { rows: updatedRows } = await client.query(
      "UPDATE orders SET status = 'delivered', updated_at = now() WHERE id = $1 AND status = $2 RETURNING *",
      [order.id, order.status]
    );
    updatedOrder = updatedRows[0];
    if (!updatedOrder) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Cannot mark as delivered -- the order changed in the meantime" });
    }
    await client.query(
      `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by)
       VALUES ($1, $2, 'delivered', 'Marked delivered (no route)', $3)`,
      [order.id, order.status, req.user.id]
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  res.json(updatedOrder);

  (async () => {
    try {
      const { rows: recipients } = await pool.query("SELECT id FROM users WHERE role = ANY($1)", [DELIVERY_OUTCOME_NOTIFY_ROLES]);
      for (const recipient of recipients) {
        if (recipient.id === req.user.id) continue;
        notifyUser(recipient.id, "order_delivered", {
          title: "Պատվերն առաքվեց",
          body: `${order.customer_name}-ի պատվերը նշվել է որպես առաքված (առանց երթուղու)։`,
          url: `/#/orders?open=${order.id}`,
        });
      }
    } catch (err) {
      console.error("Post-manual-delivery notification failed:", err);
    }
  })();
});

// Correct an order after it left review (owner, 2026-11-07: "let admin change the order in all stages, even packed or delivered ... keep the
// records"): admin, CEO and the accountant change the lines (products, quantities), the discount and the payment terms of a confirmed,
// packed or delivered order. A reason is required; the order before and after is kept in order_corrections; the rep who placed it and the
// accountants are told (an order already in the Excel must be fixed there too). Lines already on the order keep their price; a product
// added now gets the customer's price, the way a new order would. Stock and live debt follow by themselves: both are read from the lines.
// Phase 0 (2026-11-28): lines are changed IN PLACE (a kept product keeps its line id, so returns and Lily's ln_<id> still point at it); a
// product may not go below what the customer already returned of it; a signed order only by the admin or the CEO (like Edit); an order whose
// document Lily is making or made is flagged "needs attention" (the document no longer matches the order).
ordersRouter.post("/:id/correct", async (req, res) => {
  if (!canCorrectOrders(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query("SELECT * FROM orders WHERE id = $1", [req.params.id]);
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  const mayChangeSigned = canChangeSignedOrder(req.user.role);
  if (order.signed_at && !mayChangeSigned) return res.status(423).json(SIGNED_ORDER_ERROR);
  if (order.cancelled_at) return res.status(409).json({ error: "This order was cancelled -- it can no longer be changed", code: "cancelled_by_customer" });
  if (order.replacement_for_return_id) return res.status(409).json(REPLACEMENT_LOCKED_ERROR); // its lines are the return's credit (returnReplacement.js)
  if (!["confirmed", "packed_stock_out", "delivered", "recorded"].includes(order.status)) {
    return res.status(409).json({ error: "A draft or submitted order is changed with Edit, not corrected", code: "use_edit" });
  }
  const reason = String(req.body?.reason ?? "").trim();
  if (reason.length < 3) return res.status(400).json({ error: "Say why the order is corrected", code: "reason_required" });
  const { items, discount_pct, discount_amd, payment_method, payment_term_days } = req.body ?? {};
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: "At least one item is required" });

  const { rows: before } = await pool.query("SELECT id, product_id, product_name, brand, unit_price_amd, quantity, line_total_amd, campaign_id, list_price_amd, promo_id, regular_price_amd FROM order_items WHERE order_id = $1 ORDER BY id", [order.id]);
  let lines;
  let goneLineIds;
  try {
    const { rows: tierRows } = await pool.query("SELECT customer_tier FROM customers WHERE id = $1", [order.customer_id]);
    const priced = await buildOrderLines(
      items.map((i) => ({ product_id: i.product_id, quantity: i.quantity })),
      { customerId: order.customer_id, tier: tierRows[0]?.customer_tier, at: order.created_at }
    );
    const match = matchExistingLines(before, priced);
    goneLineIds = match.goneLineIds; // lines whose product is no longer on the order (or fewer times)
    lines = match.matched.map(({ line: l, was }) => {
      const price = was ? Number(was.unit_price_amd) : l.unit_price_amd;
      // a kept line keeps its price and whatever made it (campaign, promo); an added product gets the customer's price on the order's day
      const promoId = was ? was.promo_id ?? null : l.promo_id ?? null;
      const regular = was ? (was.regular_price_amd != null ? Number(was.regular_price_amd) : null) : l.regular_price_amd ?? null;
      return { ...l, keepLineId: was?.id ?? null, unit_price_amd: price, line_total_amd: price * l.quantity, campaign_id: was?.campaign_id ?? null, list_price_amd: was?.list_price_amd ?? l.list_price_amd ?? null, promo_id: promoId, regular_price_amd: regular };
    });
  } catch (err) {
    if (err instanceof OrderValidationError) return res.status(400).json({ error: err.message });
    throw err;
  }
  let pct = Number(order.discount_pct) || 0;
  let amd = Number(order.discount_amd) || 0;
  if (discount_pct !== undefined || discount_amd !== undefined) {
    pct = Number(discount_pct) || 0;
    amd = Number(discount_amd) || 0;
    if (pct < 0 || pct > 100 || amd < 0) return res.status(400).json({ error: "discount_pct must be 0-100 and discount_amd not negative" });
    if (pct > 0) amd = 0;
  }
  let method = order.payment_method;
  let term = order.payment_term_days;
  if (payment_method !== undefined) {
    if (payment_method !== "cash" && payment_method !== "invoice") return res.status(400).json({ error: "payment_method must be 'cash' or 'invoice'" });
    method = payment_method;
  }
  if (payment_term_days !== undefined) {
    term = payment_term_days === null || payment_term_days === "" ? null : Number(payment_term_days);
    const minDays = method === "invoice" ? 1 : 0;
    if (term !== null && (!Number.isInteger(term) || term < minDays || term > 365)) return res.status(400).json({ error: `payment_term_days must be a whole number of days between ${minDays} and 365` });
  }
  // A correction of an order that already holds its pieces (confirmed / packed) may not add pieces the shelf does not have (owner,
  // 2026-11-11: confirming checks the real stock; a correction must not get around it). A quantity kept or lowered always passes.
  const holdsStock = order.status === "confirmed" || order.status === "packed_stock_out";
  const had = new Map();
  for (const b of before) had.set(b.product_id, (had.get(b.product_id) ?? 0) + Number(b.quantity));
  if (holdsStock) {
    const short = (await shortStockProducts(order.id, { lines })).filter((p) => p.wanted > (had.get(p.id) ?? 0));
    if (short.length) {
      return res.status(409).json({ error: `Not enough stock: ${short.map((p) => `${p.name} (${p.wanted} wanted, ${p.available} left)`).join(", ")}`, code: "short_stock", products: short });
    }
  }
  const subtotal = lines.reduce((sum, l) => sum + l.line_total_amd, 0);
  const total = applyDiscount(subtotal, pct, amd);
  const snapshot = (ls, o) => ({
    items: ls.map((l) => ({ product_id: l.product_id, product_name: l.product_name, quantity: Number(l.quantity), unit_price_amd: Number(l.unit_price_amd) })),
    total_amd: Number(o.total_amd),
    discount_pct: Number(o.discount_pct) || 0,
    discount_amd: Number(o.discount_amd) || 0,
    payment_method: o.payment_method,
    payment_term_days: o.payment_term_days,
  });
  // the order really changes (not a correction back to exactly what it was): a started document no longer matches it
  // (by product, quantity and price: a product renamed in the catalogue since is not a change of the order)
  const comparable = (snap) =>
    JSON.stringify({ ...snap, items: snap.items.map(({ product_name: _name, ...i }) => i).sort((a, b) => a.product_id - b.product_id || a.quantity - b.quantity) });
  const changed = comparable(snapshot(before, order)) !== comparable(snapshot(lines, { total_amd: total, discount_pct: pct, discount_amd: amd, payment_method: method, payment_term_days: term }));

  const client = await pool.connect();
  let updated;
  try {
    await client.query("BEGIN");
    if (holdsStock) {
      // the check above again with the products locked (orderStock.js lockAndCheckStock)
      const shortNow = (await lockAndCheckStock(client, order.id, { lines })).filter((p) => p.wanted > (had.get(p.id) ?? 0));
      if (shortNow.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: `Not enough stock: ${shortNow.map((p) => `${p.name} (${p.wanted} wanted, ${p.available} left)`).join(", ")}`, code: "short_stock", products: shortNow });
      }
    }
    const { rows: up } = await client.query(
      `UPDATE orders SET total_amd = $2, discount_pct = $3, discount_amd = $4, payment_method = $5, payment_term_days = $6, corrected_at = now(), updated_at = now(),
              downpayment_amd = CASE WHEN downpayment_pct IS NULL THEN downpayment_amd ELSE ROUND($2::numeric * downpayment_pct / 100) END
        WHERE id = $1 AND status = $7 AND cancelled_at IS NULL AND (signed_at IS NULL OR $8) RETURNING *`,
      [order.id, total, pct, amd, method, term, order.status, mayChangeSigned]
    );
    updated = up[0];
    if (!updated) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This order was changed by someone else -- refresh and try again" });
    }
    // lines in place, the returned-goods floor, the "order changed after the document" flag (orders/orderCorrection.js)
    const applied = await applyCorrection(client, { orderId: order.id, before, lines, goneLineIds, changed });
    if (applied.error) {
      await client.query("ROLLBACK");
      return res.status(applied.error.status).json(applied.error.body);
    }
    if (applied.order) updated = applied.order;
    await client.query(
      "INSERT INTO order_corrections (order_id, corrected_by, reason, before, after) VALUES ($1, $2, $3, $4, $5)",
      [order.id, req.user.id, reason.slice(0, 1000), JSON.stringify(snapshot(before, order)), JSON.stringify(snapshot(lines, updated))]
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  const { rows: items2 } = await pool.query("SELECT oi.*, p.unit AS size FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = $1 ORDER BY oi.id", [order.id]);
  res.json({ ...updated, items: items2, corrections: await orderCorrections(order.id) });
  syncOrderPostSoon(order.id, { byId: req.user.id }); // the accountants' group gets the corrected details (orderGroupPost.js)

  // the rep who placed it and the accountants hear about it (not the person who made the change)
  (async () => {
    try {
      const { rows: [c] } = await pool.query("SELECT name FROM customers WHERE id = $1", [order.customer_id]);
      const inExcel = Boolean(order.erp_matched_order_id || order.delivered_from_erp || order.status === "recorded"); // recorded = booked in the Excel
      const body = `${c?.name || ""} · ${order.order_code || `#${order.id}`}: ${Math.round(Number(order.total_amd)).toLocaleString("en-US")} → ${Math.round(Number(total)).toLocaleString("en-US")} դր։ Պատճառ՝ ${reason}${inExcel ? "։ Ուղղեք նաև Excel-ում։" : ""}`;
      const { rows: people } = await pool.query("SELECT id FROM users WHERE status = 'active' AND (role = 'accountant' OR id = $1) AND id <> $2", [order.user_id, req.user.id]);
      for (const p of people) notifyUser(p.id, "order_corrected", { title: "Պատվերն ուղղվել է", body, url: `/#/orders?open=${order.id}` });
    } catch (err) {
      console.error("Order correction notification failed:", err);
    }
  })();
});

// Who corrected the order, when, why, and the total before and after: newest first (shown on the order).
async function orderCorrections(orderId) {
  const { rows } = await pool.query(
    `SELECT oc.id, oc.corrected_at, oc.reason, oc.before, oc.after, u.name AS corrected_by_name
       FROM order_corrections oc LEFT JOIN users u ON u.id = oc.corrected_by WHERE oc.order_id = $1 ORDER BY oc.corrected_at DESC, oc.id DESC`,
    [orderId]
  );
  return rows;
}

// Recorded = the final status (owner, 2026-11-11): the accountant, the CEO or the admin checked the delivered order. { recorded: false } undoes
// a mistake (back to delivered). The old client sends the same body, so it keeps working.
ordersRouter.patch("/:id/recorded", async (req, res) => {
  if (!canRecordOrders(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const orderId = Number(req.params.id);
  if (!Number.isInteger(orderId) || orderId <= 0 || orderId > 2147483647) return res.status(404).json({ error: "Order not found" });
  const { recorded } = req.body ?? {};
  if (typeof recorded !== "boolean") return res.status(400).json({ error: "recorded (boolean) is required" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
    const order = rows[0];
    if (!order) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Order not found" });
    }
    // already where it was asked to be (a double tap, or a retry after a lost answer): nothing to do
    if (order.status === (recorded ? "recorded" : "delivered") && isDone(order.status)) {
      await client.query("ROLLBACK");
      return res.json(order);
    }
    if (!isDone(order.status)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Only a delivered order can be marked recorded", code: "not_delivered" });
    }
    const updated = recorded
      ? await recordOrder(client, orderId, { userId: req.user.id, reason: "Recorded" })
      : await unrecordOrder(client, orderId, { userId: req.user.id });
    await client.query("COMMIT");
    res.json(updated);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// Permanent removal (not the same as rejecting, which keeps the order as a record), for a duplicate or
// mistaken order that shouldn't appear in reports at all. order_items cascades with it. Admin: any order.
// A sales manager: their OWN order, only until management confirms it (draft / submitted). Every deletion
// is written to deleted_orders_log (the order's own history goes with it), and management is told when a
// submitted order -- one they were already notified about -- is deleted by the rep.
ordersRouter.delete("/:id", async (req, res) => {
  const orderId = Number(req.params.id);
  if (!Number.isInteger(orderId)) return res.status(400).json({ error: "Invalid order id" });
  const { rows } = await pool.query(
    `SELECT o.id, o.order_code, o.status, o.total_amd, o.user_id, o.customer_id, o.signed_at, o.replacement_for_return_id, c.name AS customer_name
     FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`,
    [orderId]
  );
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.signed_at && !canChangeSignedOrder(req.user.role)) return res.status(423).json(SIGNED_ORDER_ERROR);
  const isAdmin = req.user.role === "admin";
  const repDeletesOwn = req.user.role === "sales_manager" && order.user_id === req.user.id;
  // a return's replacement order carries an approver's decision: the rep does not delete it alone (a cancellation request does; the admin may)
  if (!isAdmin && repDeletesOwn && order.replacement_for_return_id) return res.status(409).json(REPLACEMENT_LOCKED_ERROR);
  if (!isAdmin && !repDeletesOwn) return res.status(403).json({ error: "Not allowed" });
  if (!isAdmin && !["draft", "submitted"].includes(order.status)) {
    return res.status(403).json({ error: "This order was already approved by management and can no longer be deleted" });
  }

  const client = await pool.connect();
  let releaseErr;
  try {
    await client.query("BEGIN");
    const { rows: items } = await client.query(
      "SELECT product_name, brand, unit_price_amd, quantity, line_total_amd FROM order_items WHERE order_id = $1 ORDER BY id",
      [orderId]
    );
    await client.query(
      `INSERT INTO deleted_orders_log (order_id, order_code, customer_id, customer_name, order_user_id, status, total_amd, items, deleted_by, history)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, (SELECT jsonb_agg(to_jsonb(h) ORDER BY h.id) FROM order_status_history h WHERE h.order_id = $1))`,
      [order.id, order.order_code, order.customer_id, order.customer_name, order.user_id, order.status, order.total_amd, JSON.stringify(items), req.user.id]
    );
    // Guard against a confirm racing this delete: only an order still in the allowed status goes.
    const { rowCount } = await client.query(
      isAdmin ? "DELETE FROM orders WHERE id = $1" : "DELETE FROM orders WHERE id = $1 AND status IN ('draft', 'submitted')",
      [orderId]
    );
    if (!rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This order was just approved by management and can no longer be deleted" });
    }
    await client.query("COMMIT");
    syncOrderPostSoon(orderId, { byId: req.user.id }); // the group had its details: told it is gone (orderGroupPost.js)
  } catch (err) {
    releaseErr = err;
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release(releaseErr);
  }
  res.status(204).end();

  if (!isAdmin && order.status === "submitted") {
    (async () => {
      try {
        const { rows: repRows } = await pool.query("SELECT name FROM users WHERE id = $1", [req.user.id]);
        const repName = repRows[0]?.name || "Someone";
        notifyTelegram(`🗑 <b>Order deleted by the rep</b>\n${escapeHtml(repName)} — ${escapeHtml(order.customer_name)}\n${Number(order.total_amd).toLocaleString()} AMD`);
        const { rows: recipients } = await pool.query("SELECT id FROM users WHERE role = ANY($1)", [ORDER_NOTIFY_ROLES]);
        for (const recipient of recipients) {
          notifyUser(recipient.id, "order_placed", {
            title: "Պատվերը ջնջվել է",
            body: `${await hyName(repName)}-ը ջնջել է իր պատվերը ${order.customer_name}-ի համար — ${Number(order.total_amd).toLocaleString()} դր։`,
            url: "/#/orders",
          });
        }
      } catch (err) {
        console.error("Order-deleted notification failed:", err);
      }
    })();
  }
});

// The person who made the change may decide it (owner, 2026-11-19): their discount / credit-limit exception is recorded as approved
// by them, as if they had pressed Approve (approved_by / credit_decided_by), so the order history and reports say who decided.
async function recordOwnApproval(db, order, userId, { discount = false, credit = false }) {
  const { rows } = await db.query(
    `UPDATE orders SET
       approved_by = CASE WHEN $3 THEN $2::int ELSE approved_by END, approved_at = CASE WHEN $3 THEN now() ELSE approved_at END,
       approval_reason = CASE WHEN $3 THEN NULL ELSE approval_reason END,
       credit_decided_by = CASE WHEN $4 THEN $2::int ELSE credit_decided_by END, credit_decided_at = CASE WHEN $4 THEN now() ELSE credit_decided_at END
     WHERE id = $1 RETURNING *`,
    [order.id, userId, discount, credit]
  );
  return rows[0] ?? order;
}
