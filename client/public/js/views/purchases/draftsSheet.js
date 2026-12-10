// The shared purchase drafts, from the Purchases page (owner, 2026-12-10: "Also have there Drafts button"): one per supplier, with who
// changed it last and how many people work on it. Open goes to the supplier's order screen with the draft live (views/purchaseSuggestions.js);
// Changes shows its history; Delete removes it for everybody.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { activateDialog, escapeHtml } from "../../util.js";
import { icons } from "../../icons.js";
import { openDraftChangesSheet } from "./draftChangesSheet.js";

const whole = (n) => Math.round(Number(n || 0)).toLocaleString("en-US");
const usd = (n) => `${Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}$`;
const pad = (n) => String(n).padStart(2, "0");
function when(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${String(d.getFullYear()).slice(2)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** Where a draft opens: its supplier's order screen (every product it sells us), the draft live. */
export const draftHash = (d) => (d.supplier ? `#/purchases/suggestions?supplier=${encodeURIComponent(d.supplier)}&all=1&draft=${d.id}` : `#/purchases/suggestions?draft=${d.id}`);

export function openDraftsSheet({ drafts, meId = null, onOpen, onChanged }) {
  let list = drafts;
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet pu-drafts-sheet" role="dialog" aria-modal="true" aria-labelledby="pu-drafts-title">
      <button type="button" class="icon-btn sheet-close-x" aria-label="${escapeHtml(t("close"))}">${icons.close}</button>
      <h2 id="pu-drafts-title">${escapeHtml(t("pu_drafts"))}</h2>
      <p class="muted">${escapeHtml(t("pu_drafts_hint"))}</p>
      <div id="pu-drafts-list"></div>
      <p class="form-error" id="pu-drafts-err" hidden></p>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.querySelector(".sheet-close-x").addEventListener("click", close);
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  const listEl = overlay.querySelector("#pu-drafts-list");
  const errEl = overlay.querySelector("#pu-drafts-err");
  function paint() {
    listEl.innerHTML = list.length
      ? list
          .map(
            (d) => `<div class="pu-draft">
              <div class="pu-draft-text">
                <strong>${escapeHtml(d.supplier || t("ps_no_supplier"))}</strong>
                <span class="muted">${escapeHtml(`${whole(d.products)} ${t("warehouse_reorder_products")} · ${whole(d.pieces)} ${t("warehouse_pcs_suffix")}${d.total_usd != null ? ` · ${usd(d.total_usd)}` : ""}`)}</span>
                <span class="muted">${escapeHtml(t("pu_draft_last").replace("{who}", () => d.updated_by_name || d.saved_by || "—").replace("{when}", when(d.updated_at)))}${d.editors > 1 ? ` · ${escapeHtml(t("pu_draft_people").replace("{n}", d.editors))}` : ""}</span>
              </div>
              <div class="pu-draft-actions">
                <button type="button" class="btn btn-primary" data-open="${d.id}">${escapeHtml(t("ps_draft_open"))}</button>
                <button type="button" class="btn" data-changes="${d.id}">${escapeHtml(t("ps_live_changes"))}</button>
                <button type="button" class="icon-btn icon-btn-danger" data-delete="${d.id}" aria-label="${escapeHtml(`${t("ps_draft_delete")}: ${d.supplier || t("ps_no_supplier")}`)}">${icons.trash}</button>
              </div>
            </div>`
          )
          .join("")
      : `<p class="empty-state">${escapeHtml(t("pu_drafts_none"))}</p>`;
  }
  paint();
  listEl.addEventListener("click", async (e) => {
    const open = e.target.closest("[data-open]");
    const changes = e.target.closest("[data-changes]");
    const del = e.target.closest("[data-delete]");
    errEl.hidden = true;
    if (open) {
      const d = list.find((x) => x.id === Number(open.dataset.open));
      close();
      if (d) onOpen(d);
    } else if (changes) {
      const d = list.find((x) => x.id === Number(changes.dataset.changes));
      openDraftChangesSheet({ draftId: Number(changes.dataset.changes), supplier: d?.supplier ?? "", meId });
    } else if (del) {
      // a second tap deletes: the draft is everybody's (the first tap arms the button and says so)
      if (del.dataset.armed !== "1") {
        del.dataset.armed = "1";
        del.classList.add("pu-draft-armed");
        errEl.textContent = t("pu_draft_delete_confirm");
        errEl.hidden = false;
        return;
      }
      del.disabled = true;
      try {
        await api.deleteSuggestionDraft(Number(del.dataset.delete));
        list = list.filter((x) => x.id !== Number(del.dataset.delete));
        paint();
        onChanged?.(list);
      } catch (err) {
        del.disabled = false;
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
    }
  });
}
