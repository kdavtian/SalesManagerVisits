// Supplier price changes in Purchases (owner, 2026-12-10: "alert all changes, both up and down"). Server: products/purchasePriceAlerts.js.
// Each change is one card of short "label: value" lines: the USD price per piece before -> now (+/- %), the landing cost, the margin at the
// Silver price before -> after, and the Silver price that keeps the old margin, with Apply (canManageProducts, a second tap confirms; no
// dialogs in this app) or Keep the price. Used by the Purchases list (the "Price changes" sheet) and by an invoice's own sheet.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { icons } from "../../icons.js";
import { activateDialog, escapeHtml, formatAmd, formatDateDMY, openInfoPopup } from "../../util.js";
import { state } from "../../state.js";
import { canManageProducts } from "../../shared/roles.js";

// each amount stays on one line at 320 px ("15,700 դր" never splits; the arrow may wrap between two amounts)
const nw = (text) => `<span class="ppc-n">${text}</span>`;
const usd = (n) => nw(`$${(Math.round((Number(n) || 0) * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const pct = (m) => nw(`${Math.round(m * 1000) / 10} %`);
const amdText = (n) => formatAmd(Math.round(Number(n) || 0));
const amd = (n) => nw(amdText(n));
const fill = (key, price) => t(key).replace("{price}", () => amdText(price));
const fact = (label, value) => `<li><span class="ppc-label">${escapeHtml(label)}:</span> ${value}</li>`;

export function changePct(a) {
  return a.old_cost_usd > 0 ? ((a.new_cost_usd - a.old_cost_usd) / a.old_cost_usd) * 100 : 0;
}

function cardHtml(a) {
  const change = changePct(a);
  const up = change > 0;
  const marginOld = a.silver_amd && a.landing_old_amd ? (a.silver_amd - a.landing_old_amd) / a.silver_amd : null;
  const marginNew = a.silver_amd && a.landing_new_amd ? (a.silver_amd - a.landing_new_amd) / a.silver_amd : null;
  // the suggestion was made from the Silver price of that moment: once it changed, the server refuses it, so it is not offered
  const silverMoved = Math.round((a.silver_now_amd ?? 0) * 100) !== Math.round((a.silver_amd ?? 0) * 100);
  const canApply = !a.resolved && a.suggested_silver_amd && !silverMoved && canManageProducts(state.user.role);
  const facts = [
    fact(t("ppc_price"), `${usd(a.old_cost_usd)} → <strong>${usd(a.new_cost_usd)}</strong>`),
    a.old_day ? fact(t("ppc_before"), `${escapeHtml(formatDateDMY(a.old_day))}${a.old_supplier ? ` · ${escapeHtml(a.old_supplier)}` : ""}`) : "",
    a.landing_new_amd ? fact(t("ppc_landing"), `${a.landing_old_amd ? `${amd(a.landing_old_amd)} → ` : ""}<strong>${amd(a.landing_new_amd)}</strong>`) : "",
    marginOld !== null && marginNew !== null ? fact(t("ppc_margin"), `${pct(marginOld)} → <strong class="${marginNew < marginOld ? "ppc-worse" : "ppc-better"}">${pct(marginNew)}</strong> <span class="muted">(${amd(a.silver_amd)})</span>`) : "",
    a.suggested_silver_amd ? fact(t("ppc_suggested"), `<strong>${amd(a.suggested_silver_amd)}</strong>`) : "",
    silverMoved && !a.resolved && a.silver_now_amd ? fact(t("ppc_silver_now"), amd(a.silver_now_amd)) : "",
  ].join("");
  const done =
    a.resolved === "applied"
      ? `<p class="ppc-done">${icons.checkCircle}<span>${escapeHtml(fill("ppc_applied", a.applied_price_amd))}${a.resolved_by_name ? ` · ${escapeHtml(a.resolved_by_name)}` : ""}</span></p>`
      : a.resolved === "kept"
        ? `<p class="ppc-done muted"><span>${escapeHtml(t("ppc_kept"))}${a.resolved_by_name ? ` · ${escapeHtml(a.resolved_by_name)}` : ""}</span></p>`
        : "";
  return `<div class="ppc-card" data-alert="${a.id}">
      <div class="ppc-head"><strong class="ppc-name">${escapeHtml(a.product_name || "")}</strong><span class="badge ${up ? "badge-danger" : "badge-success"} ppc-change">${up ? "↑" : "↓"} ${up ? "+" : ""}${Math.round(change * 10) / 10} %</span></div>
      <ul class="ppc-facts">${facts}</ul>
      ${done}
      ${
        a.resolved
          ? ""
          : `<div class="ppc-actions">
              ${canApply ? `<button type="button" class="btn btn-primary" data-apply>${escapeHtml(fill("ppc_apply", a.suggested_silver_amd))}</button>` : ""}
              <button type="button" class="btn" data-keep>${escapeHtml(t("ppc_keep"))}</button>
            </div>
            <p class="form-error ppc-error" hidden></p>`
      }
    </div>`;
}

// the cards of a list of alerts, grouped by invoice when they come from several (the open list)
export function priceAlertsHtml(alerts, { grouped = false } = {}) {
  if (!grouped) return alerts.map((a) => cardHtml(a)).join("");
  const groups = new Map();
  for (const a of alerts) {
    const k = a.invoice_id ? `i${a.invoice_id}` : `k${a.invoice_key}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(a);
  }
  return [...groups.values()]
    .map((list) => {
      const h = list[0];
      return `<h3 class="section-title section-title-tight ppc-invoice">${escapeHtml(h.supplier || "—")} <span class="muted">· ${h.invoice_no ? `№ ${escapeHtml(h.invoice_no)} · ` : ""}${escapeHtml(formatDateDMY(h.invoice_date))}</span></h3>${list.map((a) => cardHtml(a)).join("")}`;
    })
    .join("");
}

// Apply / Keep on the cards inside `container`; `alerts` the list the cards were drawn from. onChanged(alert) after a card was resolved.
export function wirePriceAlerts(container, alerts, onChanged) {
  const byId = new Map(alerts.map((a) => [String(a.id), a]));
  container.querySelectorAll("[data-alert]").forEach((card) => {
    const a = byId.get(card.dataset.alert);
    if (!a) return;
    const error = card.querySelector(".ppc-error");
    const run = async (btn, call) => {
      card.querySelectorAll(".ppc-actions button").forEach((b) => (b.disabled = true));
      try {
        const updated = await call();
        Object.assign(a, updated);
        card.outerHTML = cardHtml(a);
        window.dispatchEvent(new Event("purchase-prices-changed")); // the Home tile's count follows (badges.js)
        onChanged?.(a);
      } catch (err) {
        if (err?.body?.silver_now_amd !== undefined) a.silver_now_amd = err.body.silver_now_amd;
        error.textContent = err?.body?.code === "silver_changed" ? t("ppc_silver_changed") : err.message;
        error.hidden = false;
        card.querySelectorAll(".ppc-actions button").forEach((b) => (b.disabled = false));
        if (err?.body?.code === "silver_changed") card.querySelector("[data-apply]")?.remove();
      }
    };
    const apply = card.querySelector("[data-apply]");
    apply?.addEventListener("click", () => {
      // one tap arms, the second applies (a price list change: never on a stray tap)
      if (!apply.dataset.armed) {
        apply.dataset.armed = "1";
        apply.textContent = fill("ppc_apply_confirm", a.suggested_silver_amd);
        setTimeout(() => {
          if (!apply.isConnected) return;
          delete apply.dataset.armed;
          apply.textContent = fill("ppc_apply", a.suggested_silver_amd);
        }, 3000);
        return;
      }
      run(apply, () => api.resolvePriceAlert(a.id, "apply"));
    });
    const keep = card.querySelector("[data-keep]");
    keep?.addEventListener("click", () => run(keep, () => api.resolvePriceAlert(a.id, "keep")));
  });
}

// The "!" text of the price changes, shared by both sheets
export function priceAlertsHint() {
  openInfoPopup(`<p>${escapeHtml(t("ppc_hint"))}</p>`);
}

/** The sheet of price changes: the open ones (no invoice), or every one of an app invoice (invoiceId). onChanged after Apply / Keep. */
export async function openPriceAlertsSheet({ invoiceId = null, onChanged, onClose } = {}) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `<div class="sheet ppc-sheet"><p class="loading-state" role="status">${t("loading")}</p></div>`;
  document.body.appendChild(overlay);
  let changed = false;
  const close = () => {
    overlay.remove();
    onClose?.();
    if (changed) onChanged?.();
  };
  activateDialog(overlay, { onEscape: close }); // Esc too refreshes the list behind after Apply / Keep
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  const sheet = overlay.querySelector(".sheet");
  const head = `<button type="button" class="icon-btn sheet-close-x" data-close aria-label="${t("close")}">${icons.close}</button>
    <h2 class="ppc-title">${t("ppc_title")}<button type="button" class="settings-hint-icon" data-ppc-hint aria-label="${t("more_info")}">!</button></h2>`;
  try {
    const alerts = await api.listPriceAlerts(invoiceId ? { invoice_id: invoiceId } : {});
    sheet.innerHTML = `${head}<div class="ppc-list">${alerts.length ? priceAlertsHtml(alerts, { grouped: !invoiceId }) : `<p class="empty-state">${t("ppc_none")}</p>`}</div>`;
    wirePriceAlerts(sheet, alerts, () => {
      changed = true;
    });
  } catch (err) {
    sheet.innerHTML = `${head}<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
  sheet.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", close));
  sheet.querySelector("[data-ppc-hint]")?.addEventListener("click", priceAlertsHint);
}
