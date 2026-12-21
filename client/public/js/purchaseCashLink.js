// Plan step C6 (owner 2026-12-21): the pieces both screens share for a purchase cost linked to the Cashflow row that paid it -- the
// purchase's Extra costs sheet (views/purchases/extraCosts.js) and the Cashflow screen (views/cashflow.js): the question asked before a
// linked row is deleted, the refusals of the server (money/purchaseCashLink.js) in the person's language, the "Purchase <no> · <kind>"
// line, and the purchase picker of "For purchase". Each screen keeps its own DOM; this file only builds what it is handed.
import { api } from "./api.js";
import { t } from "./i18n.js";
import { activateDialog, escapeHtml, formatDateDMY } from "./util.js";
import { CASH_EDIT_WINDOW_DAYS } from "./shared/roles.js";

/** The server's refusals of the link, each with its own text (pcl_err_<code>). */
export const LINK_CODES = Object.freeze(["excel_row", "already_linked", "needs_request", "link_not_allowed", "no_category", "not_expense", "not_goods", "link_changed", "cash_gone"]);
/** The text of a link refusal, or null when the error is not one. */
export function linkErrorText(err) {
  const code = err?.body?.code;
  return LINK_CODES.includes(code) ? t(`pcl_err_${code}`).replace("{n}", CASH_EDIT_WINDOW_DAYS) : null;
}

/** "Purchase INV-7 · Unloading" for a row that paid a cost ({ invoice_no, kind }). */
export const purchaseLineText = (link) => t("pcl_purchase_line").replace("{no}", link.invoice_no ?? `#${link.invoice_id}`).replace("{kind}", t(`pcost_kind_${link.kind}`));

/**
 * Deleting one side of a link: asks in a box placed before `before` (inside the open sheet), "Delete both" first and focused, then
 * "Unlink only" and Cancel. Resolves "delete", "unlink" or null (Cancel). questionKey: what the box says.
 */
export function askPartner(before, questionKey) {
  before.parentElement.querySelector(".pcl-del")?.remove();
  const box = document.createElement("div");
  box.className = "pcl-ask pcl-del";
  box.setAttribute("role", "alert");
  box.innerHTML = `<p>${escapeHtml(t(questionKey))}</p>
    <div class="pcl-del-actions">
      <button type="button" class="btn btn-danger" data-partner="delete">${t("pcl_del_both")}</button>
      <button type="button" class="btn" data-partner="unlink">${t("pcl_del_unlink")}</button>
      <button type="button" class="btn" data-partner="">${t("cancel")}</button>
    </div>`;
  before.before(box);
  box.querySelector('[data-partner="delete"]').focus();
  return new Promise((resolve) => {
    box.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-partner]");
      if (!b) return;
      box.remove();
      resolve(b.dataset.partner || null);
    });
  });
}

/** "For purchase": a sheet to find the purchase by number or supplier, newest first. Resolves { id, invoice_no, supplier } or null. */
export function pickPurchase() {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    overlay.innerHTML = `<div class="sheet pcl-pick-sheet" role="dialog" aria-label="${escapeHtml(t("pcl_pick_purchase"))}">
        <h2>${t("pcl_pick_purchase")}</h2>
        <input type="search" class="pcl-pick-q" placeholder="${escapeHtml(t("pcl_search_purchase"))}" aria-label="${escapeHtml(t("pcl_search_purchase"))}" autocomplete="off" />
        <div class="pcl-pick-list" role="list"><p class="loading-state" role="status">${t("loading")}</p></div>
      </div>`;
    document.body.appendChild(overlay);
    activateDialog(overlay);
    const list = overlay.querySelector(".pcl-pick-list");
    const q = overlay.querySelector(".pcl-pick-q");
    let found = [];
    let seq = 0;
    const load = async () => {
      const mine = ++seq;
      try {
        const r = await api.getCashPurchasesToLink(q.value.trim());
        if (mine !== seq) return;
        found = r.purchases;
        list.innerHTML = found.length
          ? found.map((p) => `<button type="button" class="pcl-pick" data-purchase="${p.id}"><span class="pcl-pick-main"><strong>${escapeHtml(p.invoice_no ?? `#${p.id}`)}</strong><span class="muted">${escapeHtml(p.supplier ?? "")}</span></span><span class="muted">${escapeHtml(formatDateDMY(p.date))}</span></button>`).join("")
          : `<p class="muted">${t("pcl_no_purchases")}</p>`;
      } catch (err) {
        if (mine === seq) list.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      }
    };
    let timer;
    q.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(load, 250);
    });
    const done = (v) => {
      overlay.remove();
      resolve(v);
    };
    overlay.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-purchase]");
      if (b) done(found.find((p) => p.id === Number(b.dataset.purchase)) ?? null);
      else if (ev.target === overlay) done(null);
    });
    load();
    setTimeout(() => q.focus(), 50);
  });
}
