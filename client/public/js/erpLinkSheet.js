// Manual link between an app order and its Excel order. The automatic match
// (server/src/erp/erpAutoMatch.js) only acts on a unique customer + date + total
// twin; when the accountant changed the order in Excel it finds none and the
// order would wait for ever. This sheet lists the free Excel orders of the
// same customer (in the date window and most alike first) and links the one the user taps; every row says how alike it is
// (products in common, quantity and total difference; owner, 2026-12-13) so near-identical daily orders can be told apart.
import { api } from "./api.js";
import { activateDialog, escapeHtml, formatAmd, formatDateDMY } from "./util.js";
import { t } from "./i18n.js";

export function openErpLinkSheet(order) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    overlay.innerHTML = `
      <div class="sheet erp-link-sheet" role="dialog" aria-modal="true">
        <h2>${t("erp_link_title")}</h2>
        <p class="muted">${t("erp_link_hint")}</p><p><strong>${formatAmd(order.total_amd)}</strong></p>
        <div id="erp-link-list" class="erp-link-list"><p class="muted">${t("loading")}</p></div>
        <p class="form-error" id="erp-link-error" hidden></p>
        <div class="acc-actions"><button type="button" class="btn" id="erp-link-close">${t("cancel")}</button></div>
      </div>`;
    document.body.appendChild(overlay);
    activateDialog(overlay);
    const close = (result) => {
      overlay.remove();
      resolve(result);
    };
    overlay.addEventListener("click", (e) => e.target === overlay && close(false));
    overlay.querySelector("#erp-link-close").addEventListener("click", () => close(false));
    const listEl = overlay.querySelector("#erp-link-list");
    const errorEl = overlay.querySelector("#erp-link-error");

    api
      .getErpCandidates(order.id)
      .then((rows) => {
        if (!rows.length) {
          listEl.innerHTML = `<p class="muted">${t("erp_link_none")}</p>`;
          return;
        }
        listEl.innerHTML = rows
          .map(
            (r) => `
          <button type="button" class="btn erp-link-row" data-id="${escapeHtml(String(r.erp_order_id))}" style="width:100%;min-height:44px;text-align:left;margin-bottom:8px">
            <span class="erp-link-main"><strong>${escapeHtml(String(r.erp_order_id))}</strong> · ${formatDateDMY(r.order_date)}${r.matches ? ` <span class="badge badge-success">${t("erp_link_match")}</span>` : r.close ? ` <span class="badge badge-neutral">${t("erp_link_close")}</span>` : ""}</span>
            <span class="erp-link-amount">${formatAmd(r.total_amd)}${r.diff_amd ? ` <span class="muted">(${r.diff_amd > 0 ? "±" : ""}${formatAmd(r.diff_amd)})</span>` : ""}</span>
            ${erpMatchFacts(r) ? `<span class="erp-match-facts">${escapeHtml(erpMatchFacts(r))}</span>` : ""}
          </button>`
          )
          .join("");
        listEl.querySelectorAll(".erp-link-row").forEach((btn) =>
          btn.addEventListener("click", async () => {
            if (!confirm(`${t("erp_link_confirm")} ${btn.dataset.id}`)) return;
            listEl.querySelectorAll("button").forEach((b) => (b.disabled = true));
            try {
              await api.linkOrderToErp(order.id, btn.dataset.id);
              close(true);
            } catch (err) {
              errorEl.textContent = err.message;
              errorEl.hidden = false;
              listEl.querySelectorAll("button").forEach((b) => (b.disabled = false));
            }
          })
        );
      })
      .catch((err) => {
        listEl.innerHTML = "";
        errorEl.textContent = err.message;
        errorEl.hidden = false;
      });
  });
}

// "Products: 12 of 12 the same · quantities differ 12% · total differs 0.4%" for one candidate of GET /orders/:id/erp-candidates; empty
// for a server that does not send the facts yet. Shared by this list and the twin / close-match card on the order's sheet.
export function erpMatchFacts(r) {
  if (r?.products_total == null) return "";
  const qty = r.qty_diff_pct == null ? t("erp_facts_qty_unknown") : r.qty_diff_pct === 0 ? t("erp_facts_qty_same") : t("erp_facts_qty_diff").replace("{pct}", String(r.qty_diff_pct));
  const parts = [t("erp_facts_products").replace("{same}", String(r.products_same)).replace("{total}", String(r.products_total)), qty];
  if (r.total_diff_pct != null) parts.push(r.diff_amd <= 1 ? t("erp_facts_total_same") : t("erp_facts_total_diff").replace("{pct}", String(r.total_diff_pct)));
  return parts.join(" · ");
}
