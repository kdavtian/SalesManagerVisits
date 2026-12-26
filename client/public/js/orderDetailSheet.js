// The full order-detail sheet (status, line items, timeline, and every
// role-gated action: confirm/reject, edit, discount approval, mark
// delivered, delete). Originally lived only inside views/orders.js's list
// closure; extracted so other screens that know an order id -- the Activity
// tab's "Order placed" outcome row, for one -- can open the exact same
// sheet without re-implementing it.
import { api } from "./api.js";
import { dockSheet } from "./dockSheet.js";
import { reorderHash } from "./reorder.js";
import { escapeHtml, formatAmd, formatPriceOrFree, activateDialog, formatDateTime, formatDateDMY, customerNameLinkHtml, activateCustomerNameLinks, leaveSheetTo, labelColon, tierBadgeHtml, noCostNoteHtml, showToast, openInfoPopup } from "./util.js";
import { t } from "./i18n.js";
import { icons } from "./icons.js";
import { state } from "./state.js";
import { canCorrectOrders, canConfirmOrders, canConfirmSubmittedOrders, canMarkDeliveredWithoutRoute, canSetAccountingStatus, canApproveReturns, canRecordOrders, canManageSignedDocuments, approvesOwnOrderChanges, seesOrderAmounts, seesAmountPapers, canAssignErpCustomerId } from "./shared/roles.js";
import { openErpCodeSheet, draftsOutcome } from "./erpCodeSheet.js";
import { getProductCatalog } from "./productCatalog.js";
import { packQty, packStepUp, packStepDown, bindStepperButton } from "./stepper.js";
import { searchProducts, debounce } from "./productSearch.js";
import { compareProducts } from "./productSort.js";
import { promoTagHtml } from "./promoTag.js";
import { documentsSectionHtml, bindDocumentRows } from "./accountingFiles.js";
import { openFileViewer, fileKindLabel } from "./fileViewer.js";
import { openPrintBlankSheet } from "./orderBlankPrint.js";
import { openErpLinkSheet, erpMatchFacts } from "./erpLinkSheet.js";
import { openReturnSheet } from "./returnSheet.js";
import { returnSummaryHtml, resolutionText } from "./orderReturnSummary.js";
import { openAccountingDocSheet, accountingDocShort, accountingStatusLabel, ACCOUNTING_STATUS_BADGE } from "./accountingDocSheet.js";
import { installInlineClearButton } from "./searchBar.js";
import { notInExcelBadgeHtml, vaghinakCheckedBadgeHtml, isDone } from "./orderFlags.js";
import { canonicalSpelling, sameName } from "./shared/nameKey.js";
export { notInExcelBadgeHtml, vaghinakCheckedBadgeHtml };

// v3 5-state machine (see migrations/051_warehouse_delivery_v3.sql):
// draft -> submitted -> confirmed -> packed_stock_out -> delivered, every
// exception looping back to draft. `iconTint` picks the shared
// .list-row-icon-* tint variant (see styles.css) so a list row's leading
// icon color always matches its trailing status badge's color family.
export const STATUS_META = {
  draft: { key: "order_status_draft", cls: "badge-warning", iconTint: "warning" },
  submitted: { key: "order_status_submitted", cls: "badge-neutral", iconTint: "neutral" },
  confirmed: { key: "order_status_confirmed", cls: "badge-success", iconTint: "success" },
  packed_stock_out: { key: "order_status_packed_stock_out", cls: "badge-info", iconTint: "info" },
  delivered: { key: "order_status_delivered", cls: "badge-success", iconTint: "success" },
  // the final stage (owner, 2026-11-11): the accountant / CEO / admin checked the delivered order, or the Excel already shows it
  recorded: { key: "order_status_recorded", cls: "badge-recorded", iconTint: "success" },
};

// A KAD OS order the customer cancelled (it sits in "draft" on the server, marked cancelled_at): a red "Cancelled" chip instead of "Draft".
export const CANCELLED_META = { key: "kos_cancelled_badge", cls: "badge-danger", iconTint: "danger" };
export const orderStatusMeta = (order) => (order?.cancelled_at ? CANCELLED_META : STATUS_META[order?.status] ?? STATUS_META.submitted);

// "Invoice · 45 days" / "Cash · on delivery": the terms a reviewer approves, spelled out (the small chips under the
// customer name are easy to miss).
export function termsLabel(order) {
  const method = order.payment_method ? t(order.payment_method === "cash" ? "payment_method_cash" : "payment_method_invoice") : "";
  const days = order.payment_term_days;
  const due = days == null ? "" : Number(days) === 0 ? t("oc_due_on_delivery") : `${days} ${t("oc_days_unit")}`;
  return escapeHtml([method, due].filter(Boolean).join(" · "));
}

// Payment-method chip: cash = yellow, invoice = blue (same everywhere).
export function paymentMethodBadgeHtml(method) {
  if (!method) return "";
  const cash = method === "cash";
  return `<span class="badge ${cash ? "badge-warning" : "badge-info"}">${t(cash ? "payment_method_cash" : "payment_method_invoice")}</span>`;
}

// "APP": the order came from a customer's KAD OS (it gets queue priority and a delivery promise).
export function appBadgeHtml(order) {
  return order?.placed_via_app ? `<span class="badge badge-accent app-badge">${t("kos_badge_app")}</span>` : "";
}

const APPROVAL_META = {
  pending: { key: "approval_status_pending", cls: "badge-warning" },
  approved: { key: "approval_status_approved", cls: "badge-success" },
  rejected: { key: "approval_status_rejected", cls: "badge-danger" },
};

// Fulfillment status changes (packed_stock_out/delivered) go through the
// dedicated Warehouse and Delivery screens (see views/warehouse.js and
// views/deliveryRoute.js), which collect the required extra data (pick
// confirmation, route stop, signature). This sheet only drives confirm and
// director-reject.
const sortProducts = (list) => [...list].sort(compareProducts);
// Who may do what on an order comes from js/shared/roles.js (the rules the server enforces): canConfirmOrders = the directors review a
// submitted order (edit, reject, approve a discount); canConfirmSubmittedOrders = they and the accountant confirm it, decide a credit-limit
// exception and send it to accounting; canMarkDeliveredWithoutRoute = move a packed order to delivered without a planned route (the driver
// role is not completing routes in the app yet, see views/deliveryRoute.js).

// Full created -> submitted -> confirmed -> packed -> delivered timeline
// (server/src/orders/routes/orders.js's order_status_history, populated at every
// real transition -- see migration 070). A draft-exception loop (rejected/
// stock-issue/delivery-failure) shows up here too since it's a real status
// change, not something to hide -- it's exactly the kind of thing this was
// asked to make visible.
const ACCOUNTING_ELIGIBLE = new Set(["confirmed", "packed_stock_out", "delivered", "recorded"]);
const ACCOUNTING_STATUS_OPTIONS = ["pending", "in_progress", "waybill_created", "partially_created", "exported_unsigned", "signed", "needs_attention", "cancelled"];

// Where the order stands with accounting (Lily): which document, its
// status, the created document numbers, or what went wrong.
function accountingSectionHtml(order) {
  if (!order.accounting_status) return "";
  const docs = Array.isArray(order.accounting_documents) ? order.accounting_documents : [];
  const err = order.accounting_error;
  return `
    <h3 class="list-group-heading">${t("acc_section_title")}</h3>
    <p><span class="badge badge-neutral">${accountingDocShort(order.accounting_doc_type)}</span>
      <span class="badge ${ACCOUNTING_STATUS_BADGE[order.accounting_status] ?? "badge-neutral"}">${accountingStatusLabel(order.accounting_status, order.accounting_doc_type)}</span></p>
    ${docs
      .map(
        (d) =>
          `<p class="muted">№ ${escapeHtml(d.hc_doc_number)}${d.brand ? ` · ${escapeHtml(d.brand)}` : ""} · ${escapeHtml(d.date)}${
            d.einvoicing?.status ? ` · ${t(`acc_einv_${d.einvoicing.status}`)}` : ""
          }</p>`
      )
      .join("")}
    ${err ? `<p class="form-error">${escapeHtml(err.message || err.code)}</p>` : ""}
    ${
      // Management and the accountant can move the request to another
      // condition by hand (pending = back in the queue, cancelled, created...).
      canSetAccountingStatus(state.user.role)
        ? `<div class="acc-status-control">
             <label for="acc-status-select">${t("acc_request_status")}</label>
             <div class="acc-status-control-row">
               <select id="acc-status-select">
                 ${ACCOUNTING_STATUS_OPTIONS.map((s) => `<option value="${s}" ${s === order.accounting_status ? "selected" : ""}>${accountingStatusLabel(s, order.accounting_doc_type)}</option>`).join("")}
               </select>
               <button type="button" class="btn btn-sm" data-action="accounting-set-status">${t("acc_save_status")}</button>
             </div>
           </div>`
        : ""
    }`;
}

// Plain-language "what happens next" for statuses that wait on someone else.
// Shown with the matching timeline step instead of as a huge disabled button.
const WAITING_HINT = { confirmed: "confirmed_awaiting_warehouse", packed_stock_out: "packed_awaiting_route" };

// The order's corrections after confirmation (owner, 2026-11-07): who, when, why, and the total before -> after. Newest first.
function correctionsHtml(order) {
  const list = Array.isArray(order.corrections) ? order.corrections : [];
  if (!list.length) return "";
  return `<div class="order-corrections">
    <h3 class="section-title section-title-tight">${t("ocr_title")}</h3>
    ${list
      .map(
        (c) => `<div class="order-correction">
          <div class="order-correction-head"><strong>${escapeHtml(c.corrected_by_name || "")}</strong><span class="muted">${escapeHtml(formatDateTime(c.corrected_at))}</span></div>
          <p class="order-correction-reason">${escapeHtml(c.reason)}</p>
          ${showsAmounts() ? `<p class="muted order-correction-total">${formatAmd(Number(c.before?.total_amd) || 0)} → ${formatAmd(Number(c.after?.total_amd) || 0)}</p>` : ""}
        </div>`
      )
      .join("")}
  </div>`;
}

const RETURN_REASON_CODES = ["damaged", "wrong_product", "expired", "changed_mind", "quality", "other"];
// Why a cancelled order was cancelled: the customer's own words (KAD OS) or the reason chosen in the app (a code -> its label).
function cancelReasonHtml(order) {
  if (!order.cancelled_at || !order.cancel_reason) return "";
  const byCustomer = (order.history ?? []).some((h) => /by the customer \(KAD OS\)/.test(h.reason ?? ""));
  const code = String(order.cancel_reason);
  const text = RETURN_REASON_CODES.includes(code) ? t(`rt_reason_${code}`) : code;
  return `<p class="muted order-cancel-reason">${t(byCustomer ? "kos_cancel_reason" : "cancel_reason_label")}${labelColon()}${escapeHtml(text)}</p>`;
}

// The server writes each timeline step's note in English (order_status_history.reason). The known notes are shown in the reader's language;
// a note that only repeats the step's own status ("Confirmed" on the Confirmed step) is left out; a person's own words (a rejection note,
// a correction reason) stay as they were typed.
const SAME_AS_STATUS = new Set(["Submitted", "Confirmed", "Packed", "Recorded", "Recorded (the earlier Recorded tick)"]);
const HISTORY_EXACT = {
  Created: "od_hist_created",
  "Created (KAD OS app)": "od_hist_created_app",
  Rejected: "od_hist_rejected",
  "Back to submitted": "od_hist_back_to_submitted",
  "Credit limit exception approved": "od_hist_credit_approved",
  "Credit limit exception rejected": "od_hist_credit_rejected",
  "Discount approved by the person who set it": "od_hist_discount_self",
  "Credit limit exception approved by the person who placed it": "od_hist_credit_self",
  "Marked delivered (no route)": "od_hist_delivered_no_route",
  "Delivered (signature captured)": "od_hist_delivered_signed",
  "Delivery attempt failed -- back to packed": "od_hist_delivery_failed",
  "Recorded status removed": "od_hist_unrecorded",
  "Cancelled by the customer (KAD OS)": "od_hist_cancelled_customer",
  "Recorded: found in the Excel": "od_hist_recorded_excel_plain",
};
const HISTORY_PATTERNS = [
  [/^Created \(replacement for return #(\d+)\)$/, "od_hist_created_replacement"],
  [/^Cancelled \(request #(\d+)\)$/, "od_hist_cancelled_request"],
  [/^Recorded: found in the Excel \(order (.+)\)$/, "od_hist_recorded_excel"],
  [/^Recorded: Excel order (.+)$/, "od_hist_recorded_excel_hand"],
  [/^From ERP \(order (.+) in the workbook\)$/, "od_hist_from_erp"],
  [/^Linked by hand to Excel order (.+)$/, "od_hist_linked_erp"],
  [/^Delivered - reported on check-in #(\d+)$/, "od_hist_checkin_delivered"],
  [/^Changed by the customer \(KAD OS\) - replaced by (.+)$/, "od_hist_replaced_customer"],
];
export function historyReasonText(reason) {
  const text = String(reason ?? "").trim();
  if (!text || SAME_AS_STATUS.has(text)) return "";
  if (HISTORY_EXACT[text]) return t(HISTORY_EXACT[text]);
  // the customer's own reason after the fixed words stays as typed
  const byCustomer = "Cancelled by the customer (KAD OS): ";
  if (text.startsWith(byCustomer)) return `${t("od_hist_cancelled_customer")}: ${text.slice(byCustomer.length)}`;
  for (const [re, key] of HISTORY_PATTERNS) {
    const m = text.match(re);
    if (m) return t(key).replace("{n}", () => m[1]);
  }
  return text;
}

function orderTimelineHtml(history, currentStatus) {
  if (!history?.length) return "";
  // A row whose status did not change (a discount approved, a hand link to Excel) is an event, not a step: it is titled by its own
  // note, so the timeline no longer shows "Sent" twice (owner, 2026-12-11).
  const isEvent = (h) => h.old_status != null && h.old_status === h.new_status && Boolean(historyReasonText(h.reason));
  const lastIdx = history.map((h) => (isEvent(h) ? null : h.new_status)).lastIndexOf(currentStatus);
  return `
    <h3 class="list-group-heading">${t("order_timeline_title")}</h3>
    <div class="order-timeline">
      ${history
        .map((h, idx) => {
          // The step where the customer cancelled (or replaced) a KAD OS order is "Cancelled", not "Draft".
          // An order cancelled in the app (a cancellation request, server orderReturns.js) is "Cancelled" too.
          const meta = h.new_status === "draft" && /by the customer \(KAD OS\)|^Cancelled \(request #/.test(h.reason ?? "") ? CANCELLED_META : STATUS_META[h.new_status];
          const hint = idx === lastIdx && WAITING_HINT[currentStatus] ? `<span class="order-step-hint">${t(WAITING_HINT[currentStatus])}</span>` : "";
          const event = isEvent(h);
          const label = event ? escapeHtml(historyReasonText(h.reason)) : meta ? t(meta.key) : escapeHtml(h.new_status);
          const note = event ? "" : historyReasonText(h.reason);
          return `
        <div class="order-timeline-step">
          <span class="order-timeline-dot ${event ? "badge-neutral" : meta ? meta.cls : "badge-neutral"}"></span>
          <div class="order-timeline-body">
            <strong>${label}</strong>
            <span class="order-line-meta">${formatDateTime(h.changed_at)}${h.changed_by_name ? ` · ${escapeHtml(h.changed_by_name)}` : ""}${note ? ` · ${escapeHtml(note)}` : ""}</span>
            ${hint}
          </div>
        </div>`;
        })
        .join("")}
    </div>`;
}

// A manager's order can mix e.g. Lotos 5W-30 1L and Royal 5W-30 1L -- the
// brand line (small, muted) keeps those from reading as duplicate rows.
// Unit price sits in the same small font next to the quantity, sum stays
// bold, so a multi-line order still fits on one screen.
// the warehouse manager sees quantities only: the server sends him no amounts (middleware/roleRedaction.js), the sheet shows none
const showsAmounts = () => seesOrderAmounts(state.user?.role);
// A line charged at a "special period" promo price (plan 1.1): the regular price struck through and a "Promo" tag, so the rep and the accountant
// see why it is lower.
const isPromoLine = (i) => i.regular_price_amd != null && Number(i.regular_price_amd) > Number(i.unit_price_amd);
function orderLineHtml(i) {
  return `
    <div class="order-line-row">
      ${i.brand ? `<span class="order-line-brand">${escapeHtml(i.brand)}</span>` : ""}
      <div class="order-line-top">
        <span class="order-line-name">${escapeHtml(i.product_name)}${i.size ? ` · ${escapeHtml(i.size)}` : ""}</span>
        ${showsAmounts() ? `<strong class="text-amount">${formatPriceOrFree(Number(i.line_total_amd))}</strong>` : `<strong>&times; ${Number(i.quantity)}</strong>`}
      </div>
      ${showsAmounts() ? `<span class="order-line-meta">${isPromoLine(i) ? `<s>${formatAmd(Number(i.regular_price_amd))}</s> ` : ""}${formatPriceOrFree(Number(i.unit_price_amd))} &times; ${Number(i.quantity)}${isPromoLine(i) ? promoTagHtml() : ""}</span>` : ""}
    </div>`;
}

function notifyOrdersChanged() {
  window.dispatchEvent(new Event("orders-changed"));
}

// `onChanged` is called after any action that alters the order (confirm,
// reject, submit, edit, mark delivered, delete) -- callers with their own
// list to refresh (views/orders.js) pass their `load()`; callers with
// nothing to refresh (a read-mostly detail popup opened from elsewhere)
// can omit it. `orders-changed` still fires globally either way, for the
// nav badge and other passive listeners.
// `navigate` is the app router's own navigate(hash) (see app.js) -- tapping
// the customer name inside the sheet closes it and routes there. Falls back
// to setting location.hash directly for a caller that doesn't have one handy.
const isSignedLocked = (order) => Boolean(order.signed_at) && !canManageSignedDocuments(state.user.role);

export async function openOrderDetailSheet(orderId, { onChanged, navigate } = {}) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `<div class="sheet"><p class="loading-state" role="status">${t("loading")}</p></div>`;
  document.body.appendChild(overlay);
  dockSheet(overlay, `order:${orderId}`);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());

  let order;
  try {
    order = await api.getOrder(orderId);
  } catch (err) {
    overlay.querySelector(".sheet").innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    return;
  }

  renderView(order);
  // the replacement order of a return / the order a replacement replaces (orderReturnSummary.js): this sheet gives way to that order's sheet
  overlay.addEventListener("click", (e) => {
    const link = e.target.closest("[data-open-order]");
    if (!link) return;
    overlay.remove();
    openOrderDetailSheet(Number(link.dataset.openOrder), { onChanged, navigate });
  });

  function renderView(order) {
    const meta = orderStatusMeta(order);
    const isOwnerOrAdmin = order.user_id === state.user.id || state.user.role === "admin";
    // A director/admin reviewing a fresh order gets confirm/reject/edit;
    // the rep who placed it (or an admin) can still edit it too while
    // it's waiting on that review.
    const canReviewSubmitted = canConfirmOrders(state.user.role) && order.status === "submitted";
    const canConfirmSubmitted = canConfirmSubmittedOrders(state.user.role) && order.status === "submitted";
    // plan X3b: no Excel code = no Submit and no Confirm (the server refuses both); who may give the code (roles.js canAssignErpCustomerId)
    const noErpCode = !String(order.erp_customer_id ?? "").trim();
    const mayGiveCode = noErpCode && canAssignErpCustomerId(state.user.role, order.customer_created_by, state.user.id);
    // A draft is editable too (server/src/orders/routes/orders.js's PATCH /:id
    // already accepted this -- this button just never offered it), owner/
    // admin only since canReviewSubmitted is always false for a draft (a
    // director has nothing to review yet).
    const canEditThisOrder = !order.cancelled_at && (order.status === "submitted" || order.status === "draft") && (isOwnerOrAdmin || canReviewSubmitted);
    const discountAmd = Number(order.discount_amd) || 0;
    const discountPct = Number(order.discount_pct) || 0;
    const hasDiscount = discountAmd > 0 || discountPct > 0;
    const approvalMeta = APPROVAL_META[order.approval_status];
    // A pending or rejected discount blocks fulfillment server-side too --
    // don't offer a forward-status button that would just 409.
    const canApproveDiscount = canConfirmOrders(state.user.role) && order.approval_status === "pending";
    // Credit limit exception (migration 101): directors and the accountant decide.
    const creditMeta = { pending: ["credit_status_pending", "badge-warning"], approved: ["credit_status_approved", "badge-success"], rejected: ["credit_status_rejected", "badge-danger"] }[order.credit_status];
    const canApproveCredit = canConfirmSubmittedOrders(state.user.role) && order.credit_status === "pending";
    // What still stands between this order and "Confirm" (the same checks as the server's PATCH): the text says what to decide first.
    const confirmBlock =
      order.approval_status === "pending" ? "od_confirm_after_price_PENDING" : order.approval_status === "rejected" ? "od_confirm_after_price_rejected"
        : order.credit_status === "pending" ? "od_confirm_after_credit" : order.credit_status === "rejected" ? "od_confirm_after_credit_rejected" : "";
    // Below net cost only the CEO / admin may approve (server: discountPolicy.js).
    const mayApprovePrice = canApproveDiscount && order.pricing_check?.can_approve_discount !== false;
    // one tap for both when the price change is the only thing left (owner, 2026-12-07)
    const canApproveBoth = mayApprovePrice && canConfirmSubmitted && !["pending", "rejected"].includes(order.credit_status);
    // a pending price change this person cannot approve (the accountant; below net cost for a director): it waits for someone else
    const waitKey = confirmBlock === "od_confirm_after_price_PENDING" ? (mayApprovePrice ? "od_confirm_after_price" : "od_confirm_wait_price_other") : confirmBlock;

    // products of this order with no cost data at all (the server could not check them: pricing_check.no_cost_product_ids, plan step B2)
    const noCostNames = () => {
      if (order.pricing_check?.no_cost_products) return order.pricing_check.no_cost_products;
      const ids = new Set(order.pricing_check?.no_cost_product_ids ?? []);
      return ids.size ? order.items.filter((i) => ids.has(Number(i.product_id))).map((i) => i.product_name) : [];
    };
    // "Price change waiting for you" (owner, 2026-12-07): what the rep asks for, in numbers, with the decision right under it.
    function decisionCardsHtml() {
      let html = "";
      if (canApproveDiscount) {
        const subtotal = order.items.reduce((sum, l) => sum + Number(l.unit_price_amd) * Number(l.quantity), 0);
        const total = Number(order.total_amd) || 0;
        const off = Math.max(0, subtotal - total);
        const pct = subtotal > 0 ? Math.round((off / subtotal) * 1000) / 10 : 0;
        const margin = order.pricing_check?.margin_pct;
        const marginBad = order.pricing_check?.below_cost || (margin != null && margin < 0);
        const row = (label, value, cls = "") => `<div class="od-decide-row${cls}"><span>${escapeHtml(label)}</span>${value}</div>`;
        html += `<section class="od-decide" aria-label="${escapeHtml(t("od_price_waiting"))}">
          <h3 class="od-decide-title">${escapeHtml(t("od_price_waiting"))}</h3>
          ${showsAmounts() && off > 0 ? `${row(t("req_subtotal"), `<span class="text-amount">${formatAmd(subtotal)}</span>`)}
          ${row(t("req_discount"), `<strong class="od-decide-off text-amount">−${formatAmd(off)} (${pct}%)</strong>`)}` : ""}
          ${showsAmounts() ? row(t("total"), `<strong class="text-amount">${formatAmd(total)}</strong>`, off > 0 ? " od-decide-total" : "") : ""}
          ${margin != null ? row(t("req_margin"), `<strong class="${marginBad ? "od-decide-bad" : ""}">${margin}%</strong>`) : ""}
          ${order.pricing_check?.below_landing ? `<p class="od-decide-warn" role="note">⚠ ${escapeHtml(t("req_below_landing"))}</p>` : order.pricing_check?.below_cost ? `<p class="od-decide-warn" role="note">⚠ ${escapeHtml(t("below_cost_warning"))}</p>` : ""}
          ${noCostNoteHtml(noCostNames(), { withMargin: margin != null })}
          <p class="od-decide-who">${escapeHtml(t("od_asked_by"))}${labelColon()}<strong>${escapeHtml(order.user_name || "")}</strong>${order.note ? `<br /><span class="od-decide-note">${escapeHtml(order.note)}</span>` : ""}</p>
          <div class="od-decide-acts">
            ${canApproveBoth ? `<button type="button" class="btn btn-primary od-decide-both" data-action="approve-both">${escapeHtml(t("od_approve_both"))}</button>` : ""}
            <button type="button" class="btn btn-danger" data-action="reject-discount">${escapeHtml(t("rt_reject"))}</button>
            ${mayApprovePrice ? `<button type="button" class="btn${canApproveBoth ? "" : " btn-primary"}" data-action="approve-discount">${escapeHtml(t(canApproveBoth ? "od_approve_price_only" : "rt_approve"))}</button>` : ""}
          </div>
        </section>`;
      }
      if (canApproveCredit) {
        html += `<section class="od-decide" aria-label="${escapeHtml(t("od_credit_waiting"))}">
          <h3 class="od-decide-title">${escapeHtml(t("od_credit_waiting"))}</h3>
          <p class="od-decide-who">${escapeHtml(t("credit_status_pending_hint"))}</p>
          <div class="od-decide-acts">
            <button type="button" class="btn btn-danger" data-action="reject-credit">${escapeHtml(t("rt_reject"))}</button>
            <button type="button" class="btn btn-primary" data-action="approve-credit">${escapeHtml(t("rt_approve"))}</button>
          </div>
        </section>`;
      }
      return html;
    }

    overlay.querySelector(".sheet").classList.add("order-detail-sheet");
    overlay.querySelector(".sheet").classList.remove("sheet-adding");
    // Send to the accountant (owner, 2026-11-12): a paper-plane icon next to Print / Close instead of a full-width button. Its label (send /
    // send again / change the document) stays as the accessible name and tooltip.
    // not once the order was corrected after its document (server: 409 order_changed -- asking again would make a second document)
    const canSendToAccounting = canConfirmSubmittedOrders(state.user.role) && ACCOUNTING_ELIGIBLE.has(order.status) && ["pending", "needs_attention", "cancelled", null].includes(order.accounting_status ?? null) && order.accounting_error?.code !== "order_changed";
    const sendLabel = order.accounting_status === "needs_attention" || order.accounting_status === "cancelled" ? t("acc_send_again") : order.accounting_status === "pending" ? t("acc_change_document") : t("acc_send_to_accounting");
    overlay.querySelector(".sheet").innerHTML = `
      <div class="sheet-head-actions">
        ${canSendToAccounting ? `<button type="button" class="icon-btn${order.accounting_status === "needs_attention" ? " icon-btn-alert" : ""}" data-action="accounting-document" aria-label="${escapeHtml(sendLabel)}" title="${escapeHtml(sendLabel)}">${icons.paperPlane}</button>` : ""}
        ${seesAmountPapers(state.user.role) ? `<button type="button" class="icon-btn" data-action="print-blank" aria-label="${t("print_blank")}" title="${t("print_blank")}">${icons.printer}</button>` : ""}
        <button type="button" class="icon-btn sheet-close-x" data-action="close-sheet" aria-label="${t("close")}">${icons.close}</button>
      </div>
      <div class="order-detail-head">
      <div class="order-detail-ids">
        <span>${t("customer_id_label")}${labelColon()}${escapeHtml(order.erp_customer_id || String(order.customer_id))}</span>
        ${order.order_code ? `<span>${t("order_id_label")}${labelColon()}${escapeHtml(order.order_code)}</span>` : ""}
      </div>
      <h2 class="order-detail-customer">${customerNameLinkHtml(order.customer_name, order.customer_id)}</h2>
      <p>${appBadgeHtml(order)} <span class="badge ${meta.cls}">${t(meta.key)}</span> ${vaghinakCheckedBadgeHtml(order)} ${notInExcelBadgeHtml(order)}${
      order.delivered_from_erp ? ` <span class="badge badge-info">${t("from_erp")}</span>` : ""
    }${
      // Payment method and due days are not chips here (owner, 2026-12-07): the "Payment due" line below spells them out.
      // The customer's tier (Silver / Gold ...) decides which price list the order was priced from.
      order.customer_tier ? ` ${tierBadgeHtml(order.customer_tier)}` : ""
    }${
      hasDiscount && approvalMeta ? ` <span class="badge ${approvalMeta.cls}">${t(approvalMeta.key)}</span>` : ""
    }${creditMeta ? ` <span class="badge ${creditMeta[1]}">${t(creditMeta[0])}</span>` : ""}</p>
      </div>
      <div class="order-detail-body">
      <div class="order-detail-main card-list" style="margin:12px 0;">
        ${order.items.map((i) => orderLineHtml(i)).join("")}
      </div>
      <div class="order-detail-side">
      ${
        hasDiscount && !canApproveDiscount
          ? `<p class="muted">${order.placed_via_app && Number(order.app_discount_pct) > 0 && discountAmd > 0 ? `${t("kos_app_discount")} ${Number(order.app_discount_pct)}%${labelColon()}` : `${t("price_change_label")}${labelColon()}`}${discountAmd > 0 ? formatAmd(discountAmd) : `${discountPct}%`}</p>`
          : ""
      }
      ${order.placed_via_app && order.promised_date ? `<p class="muted">${t("kos_promise_date")}${labelColon()}${formatDateDMY(order.promised_date)}</p>` : ""}
      ${
        order.payment_method || order.payment_term_days != null
          ? `<p class="order-terms-line"><span class="muted">${t("oc_payment_due")}${labelColon()}</span> <strong>${termsLabel(order)}</strong></p>`
          : ""
      }
      ${
        order.downpayment_amd != null && Number(order.downpayment_amd) > 0
          ? `<p class="muted">${t("oc_downpayment")}${labelColon()}${formatAmd(Number(order.downpayment_amd))}${order.downpayment_pct != null ? ` (${Number(order.downpayment_pct)}%)` : ""}</p>`
          : ""
      }
      ${
        order.pricing_check && order.pricing_check.margin_pct !== null && !canApproveDiscount
          ? `<p class="muted">${t("margin_label")}${labelColon()}${order.pricing_check.margin_pct}%</p>`
          : ""
      }
      ${order.pricing_check?.below_cost && !canApproveDiscount ? `<p class="order-stock-warning order-stock-danger">${t("below_cost_warning")}</p>` : ""}
      ${!canApproveDiscount ? noCostNoteHtml(noCostNames(), { withMargin: order.pricing_check?.margin_pct != null }) : ""}
      ${showsAmounts() ? `<p class="order-detail-total"><span>${t("total")}${labelColon().trim()}</span> <span class="text-amount">${formatAmd(Number(order.total_amd))}</span></p>` : ""}
      ${returnSummaryHtml(order.returns_summary, { withAmounts: showsAmounts() })}
      ${order.credit_status === "pending" && !canApproveCredit ? `<p class="muted">${t("credit_status_pending_hint")}</p>` : ""}
      ${order.note && !canApproveDiscount && !(order.replacement_for_return_id && order.note.startsWith("Replacement for return #")) ? `<p class="muted">${escapeHtml(order.note)}</p>` : ""}
      ${accountingSectionHtml(order)}
      ${order.signed_at ? `<p class="order-signed-note">${t("signature_signed_on")} · ${escapeHtml(formatDateTime(order.signed_at))}${isSignedLocked(order) ? `<br />${t("signature_locked")}` : ""}</p>` : ""}
      <div id="order-signed-docs"></div>
      <div id="order-files-slot"></div>
      ${cancelReasonHtml(order)}
      ${!order.cancelled_at && order.status === "draft" && order.draft_reason ? `<p class="muted order-cancel-reason">${t("draft_reason_label")}${labelColon()}${escapeHtml(order.draft_reason)}</p>` : ""}
      <div id="order-returns-slot"></div>
      <div id="erp-twin-slot"></div>
      ${correctionsHtml(order)}
      ${orderTimelineHtml(order.history, order.status)}
      </div>
      </div>
      <p class="form-error" id="order-detail-error" hidden></p>
      <div class="sheet-actions od-actions" id="order-detail-actions"></div>
    `;

    const actionsEl = overlay.querySelector("#order-detail-actions");
    const errorEl = overlay.querySelector("#order-detail-error");
    // The one Excel order that is this order's twin (the same total, or the same products and quantities whatever the prices; server
    // GET /orders/:id/erp-candidates), offered as one tap: link it and mark the order Recorded (owner, 2026-12-11, order 26120302: after
    // its products were corrected to the Excel's, nothing said it now matched). Only a unique twin dated from the day before the order to
    // two weeks after it; anything else stays with the "Link to Excel" list.
    // With no sure twin, the closest "close match" (the same products, quantities off by at most 15 %; owner, 2026-12-13: the shop buys
    // the same assortment almost daily) is shown in a grey card: never linked by itself, the same confirm and link, or "Compare all".
    // Both cards say how alike the orders are (products in common, quantity and total difference); the green one also names the closest
    // close match ("Also similar: X · quantities differ 12%"), a tap opens the list to compare.
    const suggestErpTwin = (o) => {
      const slot = overlay.querySelector("#erp-twin-slot");
      if (!slot) return;
      api
        .getErpCandidates(o.id)
        .then((rows) => {
          // the server marks the one sure twin (unique both ways, dated from the day before the order to two weeks after it)
          const twins = (rows ?? []).filter((r) => r.suggest);
          const closest = twins.length ? null : (rows ?? []).find((r) => r.closest && r.close);
          if ((twins.length !== 1 && !closest) || !slot.isConnected) return;
          const twin = twins[0] ?? closest;
          const why = closest ? "" : ` · ${escapeHtml(twin.diff_amd <= 1 ? t("erp_twin_same_total") : t("erp_twin_same_products"))}`;
          const facts = erpMatchFacts(twin);
          // next to the green twin: the closest Excel order with the same products and other quantities, one tap to compare in the list
          const similar = closest ? null : rows.find((r) => r.also_similar && r.close);
          const similarText = similar ? `${t("erp_also_similar").replace("{id}", String(similar.erp_order_id))} · ${t("erp_facts_qty_diff").replace("{pct}", String(similar.qty_diff_pct))}` : "";
          slot.innerHTML = `
            <div class="erp-twin-card${closest ? " erp-close-card" : ""}" role="note">
              <p><strong>${escapeHtml(t(closest ? "erp_close_title" : "erp_twin_title").replace("{id}", String(twin.erp_order_id)))}</strong></p>
              <p class="muted">${escapeHtml(formatDateDMY(twin.order_date))} · ${formatAmd(twin.total_amd)}${why}</p>
              ${facts ? `<p class="erp-match-facts">${escapeHtml(facts)}</p>` : ""}
              ${closest ? `<p class="muted">${escapeHtml(t("erp_close_hint"))}</p>` : ""}
              ${similar ? `<button type="button" class="link-btn erp-also-similar" data-erp-compare>${escapeHtml(similarText)}</button>` : ""}
              <div class="${closest ? "erp-close-actions" : ""}">
                <button type="button" class="btn ${closest ? "" : "btn-primary btn-block"}" data-erp-twin="${escapeHtml(String(twin.erp_order_id))}">${t("erp_twin_link")}</button>
                ${closest ? `<button type="button" class="btn" data-erp-compare>${t("erp_close_compare")}</button>` : ""}
              </div>
            </div>`;
          const linked = () => {
            overlay.remove();
            window.dispatchEvent(new Event("delivery-changed"));
            notifyOrdersChanged();
            onChanged?.();
          };
          slot.querySelector("[data-erp-twin]").addEventListener("click", async (e) => {
            const btn = e.currentTarget;
            if (!confirm(`${t("erp_link_confirm")} ${btn.dataset.erpTwin}`)) return;
            btn.disabled = true;
            try {
              await api.linkOrderToErp(o.id, btn.dataset.erpTwin);
              linked();
            } catch (err) {
              errorEl.textContent = err.message;
              errorEl.hidden = false;
              btn.disabled = false;
            }
          });
          slot.querySelector("[data-erp-compare]")?.addEventListener("click", async () => {
            if (await openErpLinkSheet(o)) linked();
          });
        })
        .catch(() => {}); // the suggestion is a shortcut; the "Link to Excel" button stays
    };

    activateCustomerNameLinks(overlay, (hash) => {
      leaveSheetTo(overlay, navigate || ((h) => (location.hash = h)), hash);
    });

    const buttons = [];
    if (order.cancelled_at) {
      // Closed by the customer in KAD OS: nothing to submit or fix; the red chip and the timeline say it, only the customer's reason is added.
      // (its reason is a line above the buttons, not a grey button: cancelReasonHtml)
    } else if (order.status === "draft" && (isOwnerOrAdmin || state.user.role === "accountant")) {
      // no Excel code: the draft cannot be submitted (server 400 erp_id_required) -- "Give a code" does both (plan X3b)
      if (!noErpCode) buttons.push({ label: t("submit_order"), action: "submit-order", cls: "btn btn-primary" });
    }
    // The price change and the credit limit are decided in their own cards above the buttons (decisionCardsHtml). "Confirm order" is offered
    // only once both are settled: the server refuses it before (409), so the button must not be there (owner, 2026-12-07).
    // Nor without the customer's Excel code (server 409 erp_id_required, plan X3b): the reason and "Give a code" stand in its place.
    if (canConfirmSubmitted && !confirmBlock && !noErpCode) {
      buttons.push({ label: t("confirm_order"), status: "confirmed", cls: "btn btn-primary" });
    }
    if (canReviewSubmitted) {
      buttons.push({ label: t("reject_order"), action: "reject-order", cls: "btn btn-danger" });
    }
    if (canConfirmSubmittedOrders(state.user.role) && ["waybill_created", "partially_created", "exported_unsigned"].includes(order.accounting_status)) {
      buttons.push({ label: t("acc_mark_signed"), action: "accounting-signed", cls: "btn" });
    }
    // also a delivered one the Excel holds under another total (a blank corrected by hand): linking it stops the sale counting twice
    const linkable = order.status === "confirmed" || order.status === "packed_stock_out" || ((order.status === "delivered" || order.status === "recorded") && !order.erp_matched_order_id && !order.cancelled_at && canRecordOrders(state.user.role));
    if (linkable && order.erp_customer_id && canMarkDeliveredWithoutRoute(state.user.role)) {
      buttons.push({ label: t("erp_link_btn"), action: "link-erp", cls: "btn" });
      suggestErpTwin(order);
    }
    if (order.status === "packed_stock_out" || order.status === "confirmed") {
      // No route/signature required here -- see canMarkDeliveredWithoutRoute
      // in server/src/shared/roles.js for why this manual override exists. A CONFIRMED order can be marked delivered
      // right away too (management skips the warehouse "packed" step).
      if (canMarkDeliveredWithoutRoute(state.user.role)) {
        buttons.push({ label: t("mark_delivered_no_route"), action: "mark-delivered", cls: "btn btn-primary order-action-lead" });
      }
    }
    // A delivered order (owner, 2026-11-12): one big "Mark recorded" for the accountant / CEO / admin, Correct and Return under it.
    if (order.status === "delivered" && !order.cancelled_at && canRecordOrders(state.user.role)) {
      buttons.push({ label: t("recorded_mark_recorded"), action: "record-order", cls: "btn btn-primary order-action-lead" });
    }
    // One tap to order the same lines again -- only for a finished order (owner, 2026-10-16: never for one still on its way). Not on a
    // Delivered one any more (owner, 2026-11-12: that sheet is the accountant's "record it" step); a Recorded order keeps it.
    if (order.status === "recorded") {
      buttons.push({ label: t("reorder_btn"), action: "reorder-order", cls: buttons.some((b) => b.cls.includes("btn-primary")) ? "btn" : "btn btn-primary" });
    }
    // Print-ready delivery-acceptance act: the printer icon next to the close button (any order the viewer can open).
    // ONE Edit button (owner, 2026-11-14: "Reopen to edit" and "Correct" merged), whatever the stage:
    //   draft / submitted -> edit it directly;
    //   confirmed and later -> admin, CEO and the accountant correct it with a reason that is kept (it stays where it is);
    //   confirmed, for a director who does not correct -> it goes back to submitted and the editor opens at once (then confirm again). Not once
    //   the warehouse packed it, and not while accounting works on its documents (server: POST /orders/:id/unconfirm).
    const editLabel = `${icons.pencil}${t("order_edit_btn")}`;
    if (canEditThisOrder) {
      buttons.push({ label: editLabel, action: "edit-order", cls: "btn btn-has-icon" });
    } else if (!order.cancelled_at && ["confirmed", "packed_stock_out", "delivered", "recorded"].includes(order.status) && canCorrectOrders(state.user.role)) {
      buttons.push({ label: editLabel, action: "correct-order", cls: "btn btn-has-icon" });
    } else if (order.status === "confirmed" && !order.cancelled_at && canConfirmOrders(state.user.role) && ["pending", "needs_attention", "cancelled", null].includes(order.accounting_status ?? null) && !(order.accounting_documents?.length > 0)) {
      buttons.push({ label: editLabel, action: "unconfirm-edit", cls: "btn btn-has-icon" });
    }
    // Permanent delete (distinct from a director's reject, which keeps
    // the order as a record back at draft) -- admin only, for a
    // duplicate or mistaken order.
    // A sales manager may also delete their OWN order until management confirms it (draft / submitted).
    // Return (delivered) / cancel (not delivered yet): the rep asks, management decides (views/returns.js).
    if (!order.cancelled_at && order.status !== "draft" && (order.user_id === state.user.id || canApproveReturns(state.user.role))) {
      buttons.push({ label: `${isDone(order.status) ? icons.undo : icons.close}${t(isDone(order.status) ? "rt_btn_return" : "rt_btn_cancel")}`, action: "order-return", cls: "btn btn-has-icon" });
    }
    if (state.user.role === "admin" || (state.user.role === "sales_manager" && order.user_id === state.user.id && ["draft", "submitted"].includes(order.status))) {
      buttons.push({ label: `${icons.trash}${t("delete_order")}`, action: "delete-order", cls: "btn btn-danger btn-has-icon" });
    }

    // The customer signed the delivery-acceptance act: from then on only the admin or the CEO may edit, correct, reject or delete the order
    // (owner, 2026-10-26; correct too, Phase 0 item 0.18). Returns stay open: they are a request, decided by management.
    if (isSignedLocked(order)) {
      for (let i = buttons.length - 1; i >= 0; i--) if (["edit-order", "correct-order", "delete-order", "reject-order", "unconfirm-order", "unconfirm-edit"].includes(buttons[i].action)) buttons.splice(i, 1);
    }
    // A return's replacement order: its lines and prices are the return's credit (server REPLACEMENT_LOCKED_ERROR): no edit or correction, and
    // the rep does not delete it alone; it is cancelled through the normal cancellation request (the admin may still delete it).
    if (order.replacement_for_return_id) {
      const locked = ["edit-order", "correct-order", "unconfirm-edit", ...(state.user.role === "admin" ? [] : ["delete-order"])];
      for (let i = buttons.length - 1; i >= 0; i--) if (locked.includes(buttons[i].action)) buttons.splice(i, 1);
    }

    // One order on every sheet (owner, 2026-12-07): the step forward first, then the paperwork, Edit, and the ways to stop the order last.
    const RANK = { "reorder-order": 1, "accounting-signed": 2, "link-erp": 2, "edit-order": 3, "correct-order": 3, "unconfirm-edit": 3, "reject-order": 4, "order-return": 5, "delete-order": 6 };
    buttons.sort((a, b) => (RANK[a.action] ?? 0) - (RANK[b.action] ?? 0));
    const waitHint = canConfirmSubmitted && confirmBlock ? `<p class="od-confirm-wait" role="note">${escapeHtml(t(waitKey))}</p>` : "";
    // plan X3b: an order whose customer has no Excel code says so next to where Submit / Confirm would be, with "Give a code" for those who may
    const erpBlocked = noErpCode && !order.cancelled_at && ((order.status === "draft" && (isOwnerOrAdmin || state.user.role === "accountant")) || canConfirmSubmitted);
    const erpBlockHtml = erpBlocked
      ? `<div class="erp-code-blocked" role="note"><p class="od-confirm-wait">${escapeHtml(t(order.status === "draft" ? (mayGiveCode ? "erp_code_submit_blocked" : "erp_code_office_will_give") : "erp_code_confirm_blocked"))}</p>${
          mayGiveCode ? `<button type="button" class="btn btn-primary" data-action="give-erp-code">${escapeHtml(t("erp_code_give_action"))}</button>` : ""
        }</div>`
      : "";
    actionsEl.innerHTML = decisionCardsHtml() + waitHint + erpBlockHtml + buttons
      .map(
        (b) =>
          `<button type="button" class="${b.cls}" ${b.disabledDisplay ? "disabled" : ""} ${
            b.action ? `data-action="${b.action}"` : `data-status="${b.status}"`
          }>${b.label}</button>`
      )
      .join("");
    overlay.querySelector('[data-action="close-sheet"]')?.addEventListener("click", () => overlay.remove());
    overlay.querySelector('.sheet-head-actions [data-action="accounting-document"]')?.addEventListener("click", async () => {
      overlay.remove();
      await openAccountingDocSheet(order);
      notifyOrdersChanged();
      onChanged?.();
    });
    overlay.querySelector('.sheet-head-actions [data-action="print-blank"]')?.addEventListener("click", () => openPrintBlankSheet([{ id: order.id, order_code: order.order_code }]));
    // Returns / cancellation requests on this order (loaded after the sheet is up). The slot of THIS drawing: if the sheet was drawn again
    // meanwhile, this answer is for a page that is gone.
    const returnsSlot = overlay.querySelector("#order-returns-slot");
    api
      .listReturns({ order_id: orderId })
      .then((list) => {
        const slot = returnsSlot;
        if (!slot?.isConnected || !list.length) return;
        // a cancellation already waits: a second one would be refused, so the button goes (client rule = server rule); a delivered order's Return stays
        if (!isDone(order.status) && list.some((r) => r.kind === "cancel" && ["requested", "approved"].includes(r.status))) actionsEl.querySelector('[data-action="order-return"]')?.remove();
        const decides = canApproveReturns(state.user.role);
        const chip = { requested: ["rt_status_requested", "badge-warning"], approved: ["rt_status_approved", "badge-info"], rejected: ["rt_status_rejected", "badge-danger"], done: ["rt_status_done", "badge-success"] };
        slot.innerHTML = list
          .map((r) => {
            const [key, cls] = chip[r.status];
            const what = r.items.map((i) => `${escapeHtml(i.product_name)} × ${Number(i.quantity)}`).join(", ");
            // a request still waiting: who decides it, and (for them) Approve / Reject right here, no trip to the Returns screen
            const waiting = r.status === "requested";
            const decide = waiting && decides
              ? `<div class="rt-order-decide" data-return-id="${r.id}"><button type="button" class="btn btn-primary" data-rt="approve">${escapeHtml(t("rt_approve"))}</button><button type="button" class="btn btn-danger" data-rt="reject">${escapeHtml(t("rt_reject"))}</button></div>`
              : waiting ? `<div class="muted">${escapeHtml(t("rt_waiting_by"))}</div>` : "";
            const outcome = resolutionText(r);
            return `<div class="rt-order-row"><div><strong>${escapeHtml(t(r.kind === "return" ? "rt_kind_return" : "rt_kind_cancel"))}</strong> <span class="badge ${cls}">${escapeHtml(t(key))}</span></div><div class="muted">${what}</div>${outcome ? `<div class="rt-outcome">${escapeHtml(outcome)}</div>` : ""}${r.decision_note ? `<div class="muted">${escapeHtml(r.decision_note)}</div>` : ""}${decide}</div>`;
          })
          .join("");
        slot.addEventListener("click", async (e) => {
          const btn = e.target.closest("[data-rt]");
          if (!btn) return;
          const box = btn.closest("[data-return-id]");
          const id = Number(box.dataset.returnId);
          errorEl.hidden = true;
          if (btn.dataset.rt === "reject" && !box.querySelector("[data-rt-note]")) {
            // a rejection needs a reason (server): an inline field, no dialog
            box.insertAdjacentHTML("beforeend", `<input data-rt-note maxlength="500" placeholder="${escapeHtml(t("rt_reject_reason"))}" aria-label="${escapeHtml(t("rt_reject_reason"))}" />`);
            const noteEl = box.querySelector("[data-rt-note]");
            noteEl.addEventListener("keydown", (ev) => ev.key === "Enter" && btn.click()); // Enter sends the rejection
            noteEl.focus();
            return;
          }
          box.querySelectorAll("button").forEach((b) => (b.disabled = true));
          try {
            if (btn.dataset.rt === "approve") await api.approveReturn(id, "");
            else {
              const note = box.querySelector("[data-rt-note]").value.trim();
              if (!note) throw new Error(t("rt_reject_reason"));
              await api.rejectReturn(id, note);
            }
            notifyOrdersChanged();
            onChanged?.();
            renderView(await api.getOrder(orderId));
          } catch (err) {
            errorEl.textContent = err.message;
            errorEl.hidden = false;
            box.querySelectorAll("button").forEach((b) => (b.disabled = false));
          }
        });
      })
      .catch(() => {});
    // Signed copies Lily stored on this order (loaded after the sheet is up).
    if (order.accounting_status) {
      api
        .listOrderDocuments(orderId)
        .then((docs) => {
          const slot = overlay.querySelector("#order-signed-docs");
          if (!slot || !docs.length) return;
          slot.innerHTML = documentsSectionHtml(docs);
          bindDocumentRows(slot);
        })
        .catch(() => {});
    }
    // The photographed order blanks, signed acts and payment slips linked to this order.
    const loadOrderFiles = () =>
      api
        .orderFiles(orderId)
        .then((files) => {
          const slot = overlay.querySelector("#order-files-slot");
          if (!slot) return;
          if (!files.length) {
            slot.innerHTML = "";
            return;
          }
          slot.innerHTML = `<h3 class="visit-detail-section-title">${t("files_documents")}</h3><div class="files-blank-grid">${files
            .map(
              (f, i) =>
                `<button type="button" class="files-blank" data-order-file="${i}">${f.mime === "application/pdf" ? `<span class="files-blank-pdf">PDF</span>` : `<img src="${api.fileUrl(f, { thumb: true })}" alt="" loading="lazy" decoding="async" />`}<span class="files-blank-cap">${escapeHtml(fileKindLabel(f.kind))}</span></button>`
            )
            .join("")}</div>`;
          slot.querySelectorAll("[data-order-file]").forEach((btn) =>
            btn.addEventListener("click", () => openFileViewer(files, Number(btn.dataset.orderFile), { onChanged: loadOrderFiles }))
          );
        })
        .catch(() => {});
    loadOrderFiles();
    actionsEl.querySelectorAll("[data-status]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        actionsEl.querySelectorAll("button").forEach((b) => (b.disabled = true));
        try {
          const updatedOrder = await api.updateOrderStatus(orderId, btn.dataset.status);
          if (btn.dataset.status === "confirmed") window.dispatchEvent(new Event("warehouse-changed"));
          overlay.remove();
          // Confirmed: offer the waybill / invoice right away, on top of
          // the screen the director is already looking at.
          if (btn.dataset.status === "confirmed") {
            await openAccountingDocSheet({ id: orderId, payment_method: updatedOrder?.payment_method ?? order.payment_method });
          }
          notifyOrdersChanged();
          onChanged?.();
        } catch (err) {
          errorEl.textContent = err.message;
          errorEl.hidden = false;
          actionsEl.querySelectorAll("button").forEach((b) => (b.disabled = false));
        }
      });
    });
    overlay.querySelector('[data-action="accounting-set-status"]')?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const status = overlay.querySelector("#acc-status-select").value;
      if (status === order.accounting_status) return;
      btn.disabled = true;
      try {
        await api.setAccountingStatus(orderId, status);
        renderView(await api.getOrder(orderId));
        notifyOrdersChanged();
        onChanged?.();
      } catch (err) {
        errorEl.textContent = err.message;
        errorEl.hidden = false;
        btn.disabled = false;
      }
    });
    actionsEl.querySelectorAll("[data-action]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.dataset.action === "give-erp-code") {
          // a draft: the code and the submit in one call; a submitted order: the code only, then "Confirm order" is there
          let drafts = [];
          const code = await openErpCodeSheet({
            save: async (value, opts) => {
              if (order.status === "draft") {
                const r = await api.submitOrder(orderId, value, opts);
                drafts = r.other_drafts;
                return r.erp_customer_id;
              }
              const c = await api.giveErpCode(order.customer_id, { code: value, ...opts, orderId, source: "order" });
              drafts = c.submitted_drafts;
              return c.erp_customer_id;
            },
          });
          if (!code) return;
          const outcome = draftsOutcome(drafts);
          showToast([t("erp_code_saved").replace("{code}", code), outcome.text].filter(Boolean).join(" · "));
          if (outcome.stayedHtml) openInfoPopup(outcome.stayedHtml);
          notifyOrdersChanged();
          onChanged?.();
          try {
            renderView(await api.getOrder(orderId));
          } catch {
            overlay.remove();
          }
          return;
        }
        if (btn.dataset.action === "record-order") {
          btn.disabled = true;
          try {
            renderView(await api.setOrderRecorded(orderId, true).then(() => api.getOrder(orderId)));
            window.dispatchEvent(new Event("recorded-changed"));
            notifyOrdersChanged();
            onChanged?.();
          } catch (err) {
            errorEl.textContent = err.message;
            errorEl.hidden = false;
            btn.disabled = false;
          }
          return;
        }
        if (btn.dataset.action === "reorder-order") {
          leaveSheetTo(overlay, navigate || ((h) => (location.hash = h)), reorderHash(order.customer_id, `app:${orderId}`));
          return;
        }
        if (btn.dataset.action === "edit-order") {
          renderEditMode(order);
          return;
        }
        if (btn.dataset.action === "correct-order") {
          renderEditMode(order, { correct: true });
          return;
        }
        if (btn.dataset.action === "unconfirm-edit") {
          // back to submitted, then straight into the editor (one tap instead of two); Confirm again afterwards
          actionsEl.querySelectorAll("button").forEach((b) => (b.disabled = true));
          try {
            await api.unconfirmOrder(orderId);
            notifyOrdersChanged();
            onChanged?.();
            renderEditMode(await api.getOrder(orderId));
          } catch (err) {
            // draw the order as it really is now (it may already be back to submitted), then say what went wrong
            try {
              renderView(await api.getOrder(orderId));
            } catch {
              /* keep the current view */
            }
            const el = overlay.querySelector("#order-detail-error");
            if (el) {
              el.textContent = err.message;
              el.hidden = false;
            }
            overlay.querySelectorAll("#order-detail-actions button").forEach((b) => (b.disabled = false));
          }
          return;
        }
        if (btn.dataset.action === "order-return") {
          openReturnSheet(orderId, async () => {
            renderView(await api.getOrder(orderId));
            onChanged?.();
          });
          return;
        }
        if (btn.dataset.action === "print-blank") {
          openPrintBlankSheet([{ id: order.id, order_code: order.order_code }]);
          return;
        }
        if (btn.dataset.action === "accounting-signed") {
          if (!confirm(t("acc_confirm_signed"))) return;
          try {
            await api.markAccountingSigned(orderId);
            renderView(await api.getOrder(orderId));
            notifyOrdersChanged();
            onChanged?.();
          } catch (err) {
            errorEl.textContent = err.message;
            errorEl.hidden = false;
          }
          return;
        }
        if (btn.dataset.action === "link-erp") {
          const linked = await openErpLinkSheet(order);
          if (linked) {
            overlay.remove();
            window.dispatchEvent(new Event("delivery-changed"));
            notifyOrdersChanged();
            onChanged?.();
          }
          return;
        }
        if (btn.dataset.action === "delete-order" && !confirm(t("confirm_delete_order"))) return;
        if (btn.dataset.action === "mark-delivered" && !confirm(t("confirm_mark_delivered_no_route"))) return;
        // Rejecting a discount / price opens the request card: a denial needs a written reason, which the rep receives (owner, 2026-11-08)
        if (btn.dataset.action === "reject-discount") {
          overlay.remove();
          location.hash = `#/requests/discount/${orderId}`;
          return;
        }
        if (btn.dataset.action === "reject-order") {
          if (!confirm(t("confirm_reject_order"))) return;
          const note = prompt(t("reject_order_note_prompt")) || "";
          actionsEl.querySelectorAll("button").forEach((b) => (b.disabled = true));
          try {
            await api.rejectOrder(orderId, note.trim());
            overlay.remove();
            notifyOrdersChanged();
            onChanged?.();
          } catch (err) {
            errorEl.textContent = err.message;
            errorEl.hidden = false;
            actionsEl.querySelectorAll("button").forEach((b) => (b.disabled = false));
          }
          return;
        }
        actionsEl.querySelectorAll("button").forEach((b) => (b.disabled = true));
        // A decided price change / credit limit keeps the sheet open on the order as it is now, so "Confirm order" is one tap away.
        if (["approve-discount", "approve-credit", "reject-credit"].includes(btn.dataset.action)) {
          try {
            if (btn.dataset.action === "approve-discount") await api.approveOrderDiscount(orderId);
            else if (btn.dataset.action === "approve-credit") await api.approveOrderCredit(orderId);
            else await api.rejectOrderCredit(orderId);
            notifyOrdersChanged();
            onChanged?.();
            renderView(await api.getOrder(orderId));
          } catch (err) {
            // someone else may have decided meanwhile: draw the order as it now is, then say why
            try {
              renderView(await api.getOrder(orderId));
            } catch {
              /* keep the current view */
            }
            const el = overlay.querySelector("#order-detail-error");
            if (el) {
              el.textContent = err.message;
              el.hidden = false;
            }
            overlay.querySelectorAll("#order-detail-actions button").forEach((b) => (b.disabled = false));
          }
          return;
        }
        // Approve the price change and confirm the order in one tap (owner, 2026-12-07). Two server steps: if the confirm is refused (stock,
        // a credit limit found on the live re-check), the price change stays approved and the sheet shows the order as it now is, with why.
        if (btn.dataset.action === "approve-both") {
          let priceDone = false;
          try {
            await api.approveOrderDiscount(orderId);
            priceDone = true;
            const updatedOrder = await api.updateOrderStatus(orderId, "confirmed");
            window.dispatchEvent(new Event("warehouse-changed"));
            overlay.remove();
            await openAccountingDocSheet({ id: orderId, payment_method: updatedOrder?.payment_method ?? order.payment_method });
            notifyOrdersChanged();
            onChanged?.();
          } catch (err) {
            if (priceDone) {
              notifyOrdersChanged();
              onChanged?.();
            }
            try {
              renderView(await api.getOrder(orderId));
            } catch {
              /* keep the current view */
            }
            const el = overlay.querySelector("#order-detail-error");
            if (el) {
              el.textContent = err.message;
              el.hidden = false;
            }
            overlay.querySelectorAll("#order-detail-actions button").forEach((b) => (b.disabled = false));
          }
          return;
        }
        try {
          if (btn.dataset.action === "submit-order") await api.submitOrder(orderId);
          else if (btn.dataset.action === "mark-delivered") {
            await api.markOrderDeliveredWithoutRoute(orderId);
            window.dispatchEvent(new Event("delivery-changed"));
          } else await api.deleteOrder(orderId);
          overlay.remove();
          notifyOrdersChanged();
          onChanged?.();
        } catch (err) {
          errorEl.textContent = err.message;
          errorEl.hidden = false;
          actionsEl.querySelectorAll("button").forEach((b) => (b.disabled = false));
        }
      });
    });
  }

  // A lightweight in-place editor for a still-"submitted" order: adjust
  // each line's quantity, drop a line entirely, add a product, and switch the
  // price change between percent and a flat AMD amount.
  //
  // The sheet is built ONCE and then updated in place: the lines list, the
  // total and the product results are re-rendered individually. (It used to
  // rebuild the whole sheet on every tap and every search keystroke, which
  // was slow, dropped the keyboard focus and reset the scroll position.)
  function renderEditMode(order, { correct = false } = {}) {
    const lines = order.items.map((i) => ({ ...i }));
    let discountType = Number(order.discount_amd) > 0 ? "amd" : "pct";
    let discountValue = discountType === "amd" ? Number(order.discount_amd) : Number(order.discount_pct);
    // ceo/operations director/admin approve price changes themselves, so
    // the "request ... needs director approval" wording only applies to
    // everyone else.
    const selfApproves = approvesOwnOrderChanges(state.user.role);
    let productCatalog = null;
    let catalogLoading = false;
    // Started with the sheet, not on the "+ Add product" tap, and answered from the copy at hand (productCatalog.js `fast`): the list is
    // there at once; the server's fresh catalog replaces it quietly when it lands.
    const catalogReady = getProductCatalog({
      fast: true,
      onFresh: (fresh) => {
        productCatalog = fresh;
        if (!panelEl.hidden && panelEl.isConnected) {
          renderBrandChips();
          renderResults();
        }
      },
    }).catch(() => null); // failed with nothing saved: the panel asks again when it opens
    let addProductQuery = "";
    // Payment terms (cash / invoice + payment due days) are editable too while the order is still waiting for review.
    let paymentMethod = order.payment_method === "cash" ? "cash" : "invoice";
    let dueDays = order.payment_term_days != null ? Number(order.payment_term_days) : paymentMethod === "cash" ? 0 : 30;
    const minDue = () => (paymentMethod === "cash" ? 0 : 1);
    const dueValid = () => Number.isInteger(dueDays) && dueDays >= minDue() && dueDays <= 365;

    const subtotal = () => lines.reduce((sum, l) => sum + Number(l.unit_price_amd) * Number(l.quantity), 0);
    const total = () => {
      const sub = subtotal();
      return discountType === "amd" ? Math.max(0, sub - discountValue) : sub * (1 - discountValue / 100);
    };

    // Two zones: a scrolling body (lines + add-product list) and a footer
    // (price change, total, buttons) that stays pinned to the bottom, also
    // while the add-product list is open.
    overlay.querySelector(".sheet").innerHTML = `
     <div class="edit-sheet" id="edit-sheet">
      <h2 class="edit-sheet-header">${t(correct ? "ocr_sheet_title" : "edit_order")}</h2>
      ${correct ? `<p class="muted oc-correct-note">${t("ocr_note")}</p>` : ""}
      <div class="edit-sheet-scroll">
      <div class="card-list" id="edit-order-lines" style="margin:12px 0;"></div>
      <button type="button" class="btn btn-block" id="edit-add-product-btn" aria-expanded="false">${t("add_product_to_order")}</button>
      <div class="oc-terms edit-terms" id="edit-terms">
        <div class="oc-terms-row">
          <span class="oc-terms-label">${t("order_payment_method_label")}</span>
          <div class="oc-seg oc-seg-wide" id="edit-method" role="group" aria-label="${t("order_payment_method_label")}">
            <button type="button" class="${paymentMethod === "cash" ? "is-on" : ""}" data-method="cash">${t("payment_method_cash")}</button>
            <button type="button" class="${paymentMethod === "invoice" ? "is-on" : ""}" data-method="invoice">${t("payment_method_invoice")}</button>
          </div>
        </div>
        <div class="oc-terms-row">
          <label class="oc-terms-label" for="edit-due-days">${t("oc_payment_due")}</label>
          <span class="oc-due"><input id="edit-due-days" class="oc-field oc-field-days" inputmode="numeric" value="${dueDays}" /> <span class="muted" id="edit-due-unit"></span></span>
        </div>
      </div>
      ${
        // the reason sits under the terms, in the scrolling part (owner, 2026-12-11: in the pinned footer it took the room of the lines)
        correct ? `<label class="oc-correct-reason">${t("ocr_reason")}<textarea id="edit-correct-reason" rows="2" maxlength="1000" placeholder="${t("ocr_reason_hint")}"></textarea></label>` : ""
      }
      <div id="edit-add-product-panel" hidden>
        <div class="edit-add-toolbar">
          <input type="search" id="edit-add-product-search" placeholder="${t("add_product_search_placeholder")}" aria-label="${t("add_product_search_placeholder")}" autocomplete="off" />
          <div class="edit-brand-chips" id="edit-brand-chips" role="group"></div>
        </div>
        <div class="card-list edit-add-results" id="edit-add-product-results"></div>
      </div>
      </div>
      <div class="edit-sheet-footer">
      <div class="edit-price-change">
        <span class="edit-price-label">${t(selfApproves || correct ? "discount_pct_label" : "request_price_change")}</span>
        <div class="edit-price-controls">
          <input type="number" id="edit-discount-input" min="0" step="1" value="${discountValue || 0}" inputmode="numeric" aria-label="${t(selfApproves ? "discount_pct_label" : "request_price_change")}" />
          <div class="unit-toggle" id="edit-discount-type" role="group" aria-label="${t("discount_pct_label")}">
            <button type="button" data-type="pct" aria-pressed="${discountType === "pct"}">${t("discount_type_pct")}</button>
            <button type="button" data-type="amd" aria-pressed="${discountType === "amd"}">${t("discount_type_amd")}</button>
          </div>
        </div>
      </div>
      ${selfApproves || correct ? "" : `<p class="muted price-change-hint">${t("price_change_hint")}</p>`}
      <p>${t("total")}${labelColon()}<span id="edit-order-total" class="text-amount"></span></p>
      <p class="form-error" id="order-detail-error" hidden></p>
      <div class="sheet-actions">
        <button type="button" class="btn" id="edit-order-cancel">${t("cancel_edit")}</button>
        <button type="button" class="btn btn-primary" id="edit-order-save">${t("save_changes")}</button>
      </div>
      </div>
     </div>
    `;

    const linesEl = overlay.querySelector("#edit-order-lines");
    const totalEl = overlay.querySelector("#edit-order-total");
    const panelEl = overlay.querySelector("#edit-add-product-panel");
    const searchEl = overlay.querySelector("#edit-add-product-search");
    installInlineClearButton(searchEl);
    const sheetEl = overlay.querySelector("#edit-sheet");
    const brandChipsEl = overlay.querySelector("#edit-brand-chips");
    let activeBrand = null; // null = all brands
    const resultsEl = overlay.querySelector("#edit-add-product-results");
    const addBtn = overlay.querySelector("#edit-add-product-btn");
    const errorEl = overlay.querySelector("#order-detail-error");

    const updateTotal = () => {
      totalEl.textContent = formatAmd(total());
    };

    function renderLines() {
      linesEl.innerHTML = lines
        .map(
          (l, i) => `
        <div class="order-product-row order-edit-row ${`${l.product_name}${l.size ?? ""}`.length > 34 ? "order-edit-row-long" : ""}" data-line-index="${i}">
          <div class="order-product-info">
            <strong>${escapeHtml(l.product_name)}${l.size ? ` · ${escapeHtml(l.size)}` : ""}</strong>
            <span class="muted">${[l.brand, formatAmd(Number(l.unit_price_amd))].filter(Boolean).map(escapeHtml).join(" · ")}${isPromoLine(l) ? ` ${promoTagHtml()}` : ""}</span>
          </div>
          <div class="order-edit-controls">
            <div class="order-qty-stepper">
              <button type="button" class="icon-btn" data-action="dec" aria-label="${t("decrease")}">&minus;</button>
              <span>${l.quantity}</span>
              <button type="button" class="icon-btn" data-action="inc" aria-label="${t("increase")}">&plus;</button>
            </div>
            <button type="button" class="icon-btn icon-btn-danger order-remove-btn" data-action="remove" aria-label="${t("remove_item")}" title="${t("remove_item")}">${icons.trash}</button>
          </div>
        </div>`
        )
        .join("");
      // + / - : a tap is 1, a long press one pack (stepper.js)
      linesEl.querySelectorAll("[data-line-index]").forEach((row) => {
        const i = Number(row.dataset.lineIndex);
        const pack = packQty(lines[i].size ?? lines[i].unit ?? lines[i].product_unit);
        const apply = (qty) => {
          lines[i].quantity = Math.max(1, qty); // a line is removed with the bin button, never by stepping to 0
          renderLines();
          if (!panelEl.hidden) renderResults();
        };
        bindStepperButton(row.querySelector('[data-action="inc"]'), {
          onTap: () => apply(lines[i].quantity + 1),
          onHold: () => apply(packStepUp(lines[i].quantity, pack)),
        });
        bindStepperButton(row.querySelector('[data-action="dec"]'), {
          onTap: () => apply(lines[i].quantity - 1),
          onHold: () => apply(packStepDown(lines[i].quantity, pack)),
        });
      });
      updateTotal();
    }

    // One delegated listener for every line control (no per-row listeners to
    // rebuild on each change).
    linesEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-action]");
      const row = btn?.closest("[data-line-index]");
      if (!btn || !row) return;
      const i = Number(row.dataset.lineIndex);
      if (btn.dataset.action !== "remove") return; // + / - are bound per row (long press support)
      lines.splice(i, 1);
      renderLines();
      if (!panelEl.hidden) renderResults();
    });

    // --- add-product panel ---------------------------------------------
    function renderResults() {
      if (catalogLoading) {
        resultsEl.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
        return;
      }
      // Every product of the chosen brand (or all), not a truncated top-30;
      // rows use content-visibility so a long list still scrolls smoothly.
      const pool = activeBrand ? (productCatalog || []).filter((p) => sameName(p.brand, activeBrand)) : productCatalog || [];
      const matches = sortProducts(searchProducts(pool, addProductQuery));
      const qtyInOrder = new Map(lines.map((l) => [l.product_id, l.quantity]));
      resultsEl.innerHTML =
        matches
          .map((p) => {
            const inOrder = qtyInOrder.get(p.id);
            return `
          <div class="order-product-row order-add-row" data-add-product-id="${p.id}">
            <div class="order-product-info">
              <strong>${escapeHtml(p.name)}</strong>
              <span class="muted">${[p.brand, p.unit].filter(Boolean).map(escapeHtml).join(" · ")} ${formatAmd(Number(p.unit_price_amd))}</span>
            </div>
            ${inOrder ? `<span class="badge badge-success">×${inOrder}</span>` : ""}
            <button type="button" class="btn btn-sm" data-action="add-product">${t("add")}</button>
          </div>`;
          })
          .join("") || `<p class="empty-state">${t("no_products_found")}</p>`;
    }

    function renderBrandChips() {
      // one chip per brand: "Castrol" and "CASTROL" are one (owner, 2026-12-11)
      const brands = [...canonicalSpelling((productCatalog || []).map((p) => p.brand)).values()];
      brandChipsEl.innerHTML = [null, ...brands]
        .map((b) => `<button type="button" class="edit-brand-chip" data-brand="${b == null ? "" : escapeHtml(b)}" aria-pressed="${b === activeBrand}">${b == null ? t("all_brands") : escapeHtml(b)}</button>`)
        .join("");
    }
    brandChipsEl.addEventListener("click", (e) => {
      const chip = e.target.closest("[data-brand]");
      if (!chip) return;
      activeBrand = chip.dataset.brand || null;
      brandChipsEl.querySelectorAll("[data-brand]").forEach((c) => c.setAttribute("aria-pressed", String((c.dataset.brand || null) === activeBrand)));
      renderResults();
    });

    resultsEl.addEventListener("click", (e) => {
      const btn = e.target.closest('[data-action="add-product"]');
      const row = btn?.closest("[data-add-product-id]");
      if (!btn || !row) return;
      const product = (productCatalog || []).find((p) => p.id === Number(row.dataset.addProductId));
      if (!product) return;
      const existing = lines.find((l) => l.product_id === product.id);
      if (existing) existing.quantity += 1;
      else
        lines.push({
          product_id: product.id,
          product_name: product.name,
          brand: product.brand || null,
          unit_price_amd: Number(product.unit_price_amd),
          quantity: 1,
        });
      renderLines();
      renderResults();
    });

    // Typing only re-renders the (at most 30) results -- never the sheet --
    // and waits for a short pause so a fast typist does not trigger a
    // re-filter per letter.
    searchEl.addEventListener(
      "input",
      debounce(() => {
        addProductQuery = searchEl.value;
        renderResults();
      }, 150)
    );

    addBtn.addEventListener("click", async () => {
      panelEl.hidden = !panelEl.hidden;
      sheetEl.classList.toggle("adding", !panelEl.hidden);
      // The sheet gets a definite height while picking products (a class on the sheet itself, not only :has()), so the
      // list always has room -- Safari collapsed it to just the header and the buttons.
      overlay.querySelector(".sheet").classList.toggle("sheet-adding", !panelEl.hidden);
      // While picking products the order lines fold away (the list gets the
      // room); the button turns into "Done" to bring them back.
      addBtn.textContent = panelEl.hidden ? t("add_product_to_order") : t("done");
      addBtn.setAttribute("aria-expanded", String(!panelEl.hidden));
      if (panelEl.hidden) return;
      if (!productCatalog) {
        catalogLoading = true;
        renderResults();
        // a prefetch that failed (offline when the sheet opened) is retried now, and again on the next open while it keeps failing
        let loaded = await catalogReady;
        if (loaded == null) loaded = await getProductCatalog().catch(() => null);
        productCatalog = loaded;
        catalogLoading = false;
      }
      // every open: a fresh catalog may have landed while the panel was hidden (onFresh skips hidden panels)
      renderBrandChips();
      renderResults();
      searchEl.focus({ preventScroll: true });
    });

    // --- payment terms ---------------------------------------------------
    const dueUnitEl = overlay.querySelector("#edit-due-unit");
    const dueInputEl = overlay.querySelector("#edit-due-days");
    const paintDueUnit = () => {
      dueUnitEl.textContent = paymentMethod === "cash" && dueDays === 0 ? t("oc_due_on_delivery") : t("oc_days_unit");
    };
    paintDueUnit();
    overlay.querySelectorAll("#edit-method [data-method]").forEach((btn) =>
      btn.addEventListener("click", () => {
        paymentMethod = btn.dataset.method;
        overlay.querySelectorAll("#edit-method [data-method]").forEach((b) => b.classList.toggle("is-on", b === btn));
        // An invoice needs at least 1 day; switching to it from "0 = on delivery" proposes a normal term.
        if (paymentMethod === "invoice" && dueDays < 1) {
          dueDays = 30;
          dueInputEl.value = "30";
        }
        paintDueUnit();
      })
    );
    dueInputEl.addEventListener("input", (e) => {
      const digits = e.target.value.replace(/\D/g, "").slice(0, 3);
      e.target.value = digits;
      dueDays = digits === "" ? 0 : Number(digits);
      paintDueUnit();
    });

    // --- price change ----------------------------------------------------
    overlay.querySelector("#edit-discount-input").addEventListener("input", (e) => {
      const n = Number(e.target.value);
      discountValue = Number.isFinite(n) && n > 0 ? n : 0;
      updateTotal();
    });
    overlay.querySelectorAll("#edit-discount-type [data-type]").forEach((btn) => {
      btn.addEventListener("click", () => {
        discountType = btn.dataset.type;
        overlay.querySelectorAll("#edit-discount-type [data-type]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
        updateTotal();
      });
    });

    overlay.querySelector("#edit-order-cancel").addEventListener("click", () => renderView(order));
    overlay.querySelector("#edit-order-save").addEventListener("click", async () => {
      if (!lines.length) {
        errorEl.textContent = t("no_products_found");
        errorEl.hidden = false;
        return;
      }
      if (!dueValid()) {
        errorEl.textContent = t("oc_due_invalid");
        errorEl.hidden = false;
        dueInputEl.focus();
        return;
      }
      const reasonEl = overlay.querySelector("#edit-correct-reason");
      if (correct && reasonEl.value.trim().length < 3) {
        errorEl.textContent = t("ocr_reason_needed");
        errorEl.hidden = false;
        if (!panelEl.hidden) addBtn.click(); // the reason is folded away while picking products: bring it back first
        reasonEl.focus();
        return;
      }
      errorEl.hidden = true;
      const saveBtn = overlay.querySelector("#edit-order-save");
      saveBtn.disabled = true;
      saveBtn.textContent = t("saving");
      try {
        const updated = await (correct ? (payload) => api.correctOrder(orderId, { ...payload, reason: reasonEl.value.trim() }) : (payload) => api.updateOrder(orderId, payload))({
          items: lines.map((l) => ({
            product_id: l.product_id,
            product_name: l.product_name,
            brand: l.brand,
            unit_price_amd: l.unit_price_amd,
            quantity: l.quantity,
          })),
          discount_pct: discountType === "pct" ? discountValue : 0,
          discount_amd: discountType === "amd" ? discountValue : 0,
          payment_method: paymentMethod,
          payment_term_days: dueDays,
        });
        notifyOrdersChanged();
        renderView(updated);
        onChanged?.();
      } catch (err) {
        errorEl.textContent = err.message;
        errorEl.hidden = false;
        saveBtn.disabled = false;
        saveBtn.textContent = t("save_changes");
      }
    });

    // the "write a reason" message goes away as soon as one is typed
    overlay.querySelector("#edit-correct-reason")?.addEventListener("input", () => {
      overlay.querySelector("#order-detail-error").hidden = true;
    });
    renderLines();
  }
}
