// The history of a shared purchase draft (owner, 2026-12-10: "track changes from other user"): who changed which product, when, old -> new.
// Server: GET /api/purchases/suggestion-drafts/:id/changes (products/suggestionDrafts.js listChanges), newest first.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { activateDialog, escapeHtml } from "../../util.js";
import { icons } from "../../icons.js";
import { normalizeUnitLabel } from "../../productSort.js";

const whole = (n) => Math.round(Number(n || 0)).toLocaleString("en-US");
const price = (n) => (n == null ? "—" : `${Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 })}$`);
const pad = (n) => String(n).padStart(2, "0");
function when(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** One change as a sentence: "Edge 5W-30 4 L: 20 → 40 pcs" / "…: price 5.2$ → 5.6$" / "started the draft (12 products)". */
export function changeText(c) {
  if (c.field === "created") return t("ps_change_created").replace("{n}", whole(c.new_value));
  const name = `${c.product_name ?? t("ps_change_gone_product")}${c.unit ? ` ${normalizeUnitLabel(c.unit)}` : ""}`;
  if (c.field === "price") return `${name}: ${t("ps_change_price")} ${price(c.old_value)} → ${price(c.new_value)}`;
  return `${name}: ${whole(c.old_value)} → ${whole(c.new_value)} ${t("warehouse_pcs_suffix")}`;
}

export async function openDraftChangesSheet({ draftId, supplier = "", meId = null }) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet ps-changes-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(t("ps_changes_title"))}">
      <button type="button" class="icon-btn sheet-close-x" aria-label="${escapeHtml(t("close"))}">${icons.close}</button>
      <h2>${escapeHtml(t("ps_changes_title"))}</h2>
      ${supplier ? `<p class="muted">${escapeHtml(supplier)}</p>` : ""}
      <div class="ps-changes" id="ps-changes"><p class="loading-state" role="status">${escapeHtml(t("loading"))}</p></div>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.querySelector(".sheet-close-x").addEventListener("click", close);
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  const listEl = overlay.querySelector("#ps-changes");
  try {
    const { changes } = await api.listSuggestionDraftChanges(draftId);
    listEl.innerHTML = changes.length
      ? changes
          .map(
            (c) => `<div class="ps-change ${c.user_id != null && c.user_id !== meId ? "ps-change-other" : ""}">
              <span class="ps-change-who"><strong>${escapeHtml(c.user_name || "—")}</strong><span class="muted">${escapeHtml(when(c.created_at))}</span></span>
              <span class="ps-change-what">${escapeHtml(changeText(c))}</span>
            </div>`
          )
          .join("")
      : `<p class="empty-state">${escapeHtml(t("ps_changes_none"))}</p>`;
  } catch (err) {
    listEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}
