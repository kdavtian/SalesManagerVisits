// What returns did to an order's money (owner, 2026-12-02: "After return the total amount is not changing"), drawn under the order sheet's total
// from the order's `returns_summary` (server orders/returnReplacement.js): the returned amount and what is left (a return that reduces the total),
// the replacement order sent instead of returned goods, and on a replacement order the order whose return it replaces. Excel stays the money
// truth: the order's own total never changes.
import { t } from "./i18n.js";
import { escapeHtml, formatAmd, labelColon } from "./util.js";

const link = (orderId, code) => (orderId ? `<button type="button" class="od-rt-link" data-open-order="${Number(orderId)}">${escapeHtml(code ?? `#${orderId}`)}</button>` : escapeHtml(code ?? ""));
const amountRow = (label, amount, cls = "") => `<p${cls ? ` class="${cls}"` : ""}><span>${escapeHtml(label)}${labelColon().trim()}</span> <span class="text-amount">${amount}</span></p>`;

// `withAmounts`: the person sees order amounts (seesOrderAmounts); without it only the replacement links are shown.
export function returnSummaryHtml(summary, { withAmounts = true } = {}) {
  if (!summary) return "";
  const rows = [];
  if (withAmounts && summary.returned_amd > 0) {
    rows.push(amountRow(t("od_returned"), `−${formatAmd(summary.returned_amd)}`));
  }
  if (withAmounts && summary.pending_amd > 0) rows.push(amountRow(t("od_returned_pending"), `−${formatAmd(summary.pending_amd)}`, "muted"));
  if (withAmounts && summary.returned_amd > 0) rows.push(amountRow(t("od_net"), formatAmd(summary.net_amd), "od-rt-net"));
  for (const r of summary.replacements ?? []) {
    if (r.cancelled) {
      // the replacement order was cancelled / deleted: its credit reduces the total after all (server orderReturnSummary)
      rows.push(`<p class="muted od-rt-cancelled"><span>${escapeHtml(t("od_replacement_cancelled"))}</span></p>`);
    } else if (r.status === "requested") {
      rows.push(`<p class="muted"><span>${escapeHtml(t("od_replacement_order"))}${labelColon().trim()}</span> <span>${escapeHtml(t("od_replacement_waiting"))}</span></p>`);
    } else if (r.order_id) {
      rows.push(`<p><span>${escapeHtml(t("od_replacement_order"))}${labelColon().trim()}</span> ${link(r.order_id, r.order_code)}</p>`);
    }
  }
  if (summary.replacement_for) {
    const [before, after = ""] = t("od_replacement_for").split("{code}");
    rows.push(`<p class="od-rt-for"><span>${escapeHtml(before)}${link(summary.replacement_for.order_id, summary.replacement_for.order_code)}${escapeHtml(after)}</span></p>`);
    rows.push(`<p class="muted od-rt-locked"><span>${escapeHtml(t("od_replacement_locked"))}</span></p>`);
  }
  return rows.length ? `<div class="od-rt-sum" id="order-returns-summary">${rows.join("")}</div>` : "";
}

// The toast after a return is approved: the replacement order made, or -- the customer is closed -- that the total was reduced instead.
export function approvalToast(done, fallbackKey) {
  if (done?.replacement_skipped) return t("rt_replacement_skipped_closed");
  if (done?.replacement_order) return t("rt_done_replacement").replace("{code}", done.replacement_order.order_code ?? "");
  return t(fallbackKey);
}

// "Reduce the total" / "Send a replacement" (+ the replacement order's code) for a return card; nothing for a cancellation.
export function resolutionText(r) {
  if (r?.kind !== "return") return "";
  const label = t(r.resolution === "replacement" ? "rt_res_replacement" : "rt_res_credit");
  return r.resolution === "replacement" && r.replacement_order_code ? `${label} · ${r.replacement_order_code}` : label;
}
