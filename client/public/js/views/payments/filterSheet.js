// Payments: the filter button (owner, 2026-12-30: the small menu hid its lower rows behind the tab bar). The customer's receipt and the order
// of the list as a sheet; one tap chooses and closes.
import { t } from "../../i18n.js";
import { activateDialog } from "../../util.js";

const RECEIPTS = ["", "signed", "photo", "none"];
const receiptLabel = (c) => (c ? t(`pay_conf_${c}`) : t("filter_all"));

/** onPick({ confirmation }) or onPick({ sort: "holder" | "newest" | "oldest" }) */
export function openPaymentFilter({ confirmation, sort, canSortByHolder, onPick }) {
  const option = (kind, value, label, on) =>
    `<button type="button" class="pay-filter-option" role="radio" aria-checked="${on}" data-${kind}="${value}">
      <span>${label}</span><span class="pay-filter-check" aria-hidden="true">${on ? "✓" : ""}</span></button>`;
  const group = (title, html) => `<h3 class="pay-filter-title">${title}</h3><div class="pay-filter-options" role="radiogroup" aria-label="${title}">${html}</div>`;
  const orders = [...(canSortByHolder ? [["holder", t("sort_by_holder")]] : []), ["newest", t("pay_sort_newest")], ["oldest", t("pay_sort_oldest")]];
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.id = "payment-filter-sheet";
  overlay.innerHTML = `
    <div class="sheet">
      <h2>${t("filter")}</h2>
      ${group(t("pay_filter_receipt"), RECEIPTS.map((c) => option("confirmation", c, receiptLabel(c), c === confirmation)).join(""))}
      ${group(t("pay_filter_order"), orders.map(([v, label]) => option("sort", v, label, v === sort)).join(""))}
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) return overlay.remove();
    const btn = e.target.closest(".pay-filter-option");
    if (!btn) return;
    overlay.remove();
    if (btn.getAttribute("aria-checked") === "true") return; // already so
    onPick("sort" in btn.dataset ? { sort: btn.dataset.sort } : { confirmation: btn.dataset.confirmation });
  });
}
