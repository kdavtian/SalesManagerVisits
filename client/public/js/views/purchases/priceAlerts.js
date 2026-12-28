// Supplier price changes in Purchases (owner, 2026-12-10: "alert all changes, both up and down"). Server: products/purchasePriceAlerts.js.
// Used by the Purchases list (the "Price changes" sheet) and by an invoice's own sheet.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { icons } from "../../icons.js";
import { activateDialog, bindAmdInput, escapeHtml, formatAmd, formatDateDMY, openInfoPopup, parseAmd } from "../../util.js";
import { state } from "../../state.js";
import { canManageProducts } from "../../shared/roles.js";
import { openPackWeightsSheet } from "./packWeights.js";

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

const canApplyTo = (a) => !a.resolved && !a.weight_wrong && a.suggested_silver_amd && !silverMoved(a) && canManageProducts(state.user.role);
// the suggestion keeps the margin of the Silver price of that moment: once it changed, the server refuses it, so it is not offered
const silverMoved = (a) => Math.round((a.silver_now_amd ?? 0) * 100) !== Math.round((a.silver_amd ?? 0) * 100);
const opened = new Set(); // the rows opened by the person stay open when the list is drawn again

// One change: a short row (product, margin before -> after, the price now -> suggested), opened by a tap for the figures and the buttons
// (owner, 2026-12-28: with 19 changes the cards were eleven phone screens long).
function cardHtml(a) {
  const change = changePct(a);
  const up = change > 0;
  const marginOld = a.silver_amd && a.landing_old_amd ? (a.silver_amd - a.landing_old_amd) / a.silver_amd : null;
  const marginNew = a.silver_amd && a.landing_new_amd ? (a.silver_amd - a.landing_new_amd) / a.silver_amd : null;
  const manages = canManageProducts(state.user.role);
  const canApply = canApplyTo(a);
  const typing = !a.resolved && !a.weight_wrong && manages && !canApply && a.landing_new_amd && !silverMoved(a) && a.below_cost;
  const facts = [
    fact(t("ppc_price"), `${usd(a.old_cost_usd)} → <strong>${usd(a.new_cost_usd)}</strong>`),
    a.old_day ? fact(t("ppc_before"), `${escapeHtml(formatDateDMY(a.old_day))}${a.old_supplier ? ` · ${escapeHtml(a.old_supplier)}` : ""}`) : "",
    a.landing_new_amd && !a.weight_wrong ? fact(t("ppc_landing"), `${a.landing_old_amd ? `${amd(a.landing_old_amd)} → ` : ""}<strong>${amd(a.landing_new_amd)}</strong>`) : "",
    canApply && a.bronze_now_amd > 0 && a.suggested_silver_amd > a.bronze_now_amd ? fact(t("ppc_over_bronze"), amd(a.bronze_now_amd)) : "",
    silverMoved(a) && !a.resolved && a.silver_now_amd ? fact(t("ppc_silver_now"), amd(a.silver_now_amd)) : "",
  ].join("");
  const by = a.resolved_by_name ? ` · ${escapeHtml(a.resolved_by_name)}` : "";
  const state1 = a.resolved === "applied" ? `<span class="ppc-ok">${icons.checkCircle}${escapeHtml(fill("ppc_applied", a.applied_price_amd))}${by}</span>`
    : a.resolved === "kept" ? `<span class="muted">${escapeHtml(t("ppc_kept"))}${by}</span>`
    : a.weight_wrong ? `<span class="ppc-worse">${escapeHtml(t("ppc_weight_wrong"))}</span>`
    : a.below_cost && !canApply ? `<span class="ppc-worse">${escapeHtml(t("ppc_below_cost"))}</span>`
    : marginOld !== null && marginNew !== null ? `<span class="muted">${escapeHtml(t("ppc_margin"))} ${pct(marginOld)} →</span> <span class="${marginNew < marginOld ? "ppc-worse" : "ppc-better"}">${pct(marginNew)}</span>` : "";
  const price = a.resolved || a.weight_wrong || !a.silver_amd ? "" : `<span class="ppc-to"><span class="muted">${amd(a.silver_amd)}</span>${canApply || (!manages && a.suggested_silver_amd && !silverMoved(a)) ? ` → <strong>${amd(a.suggested_silver_amd)}</strong>` : ""}</span>`;
  return `<div class="ppc-card" data-alert="${a.id}">
      <div class="ppc-line">
        ${canApply ? `<label class="ppc-pick"><input type="checkbox" data-pick aria-label="${escapeHtml(a.product_name || "")}" /></label>` : ""}
        <button type="button" class="ppc-open" aria-expanded="${opened.has(a.id)}">
          <span class="ppc-main"><strong class="ppc-name">${escapeHtml(a.product_name || "")}</strong><span class="ppc-sub">${state1}</span></span>
          <span class="ppc-end"><span class="${up ? "ppc-worse" : "ppc-better"}">${up ? "+" : ""}${Math.round(change)} %</span>${price}</span>
        </button>
      </div>
      <div class="ppc-more" ${opened.has(a.id) ? "" : "hidden"}>
        <ul class="ppc-facts">${facts}</ul>
        ${typing ? `<form class="ppc-type"><input inputmode="numeric" autocomplete="off" aria-label="${escapeHtml(t("ppc_new_silver"))}" placeholder="${escapeHtml(t("ppc_new_silver"))}" /><button type="submit" class="btn btn-primary">${escapeHtml(t("save"))}</button></form>` : ""}
        ${a.resolved ? "" : `<div class="ppc-actions">
              ${a.weight_wrong && manages ? `<button type="button" class="btn btn-primary" data-weights>${escapeHtml(t("ppc_fix_weight"))}</button>` : ""}
              ${canApply ? `<button type="button" class="btn btn-primary" data-apply>${escapeHtml(fill("ppc_apply", a.suggested_silver_amd))}</button>` : ""}
              <button type="button" class="btn" data-keep>${escapeHtml(t("ppc_keep"))}</button>
            </div>`}
        <p class="form-error ppc-error" role="alert" hidden></p>
      </div>
    </div>`;
}

// the cards of a list of alerts, grouped by invoice when they come from several (the open list)
const SHOWN = 6; // on an invoice's own sheet; the rest behind "Show all", so its products are not pushed screens away
export function priceAlertsHtml(alerts, { grouped = false } = {}) {
  const bar = alerts.filter(canApplyTo).length > 1 ? `<div class="ppc-bar"><button type="button" class="link-btn" data-all></button><button type="button" class="btn btn-primary" data-apply-picked hidden></button></div>` : "";
  if (!grouped) {
    const sorted = [...alerts].sort((a, b) => Boolean(a.resolved) - Boolean(b.resolved));
    const rest = sorted.slice(SHOWN);
    return `${bar}<div class="ppc-rows">${sorted.slice(0, SHOWN).map(cardHtml).join("")}${rest.length ? `<div data-rest hidden>${rest.map(cardHtml).join("")}</div>` : ""}</div>${rest.length ? `<button type="button" class="link-btn ppc-show" data-show>${escapeHtml(t("ppc_show_all").replace("{n}", sorted.length))}</button>` : ""}`;
  }
  const groups = new Map();
  for (const a of alerts) {
    const k = a.invoice_id ? `i${a.invoice_id}` : `k${a.invoice_key}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(a);
  }
  return bar + [...groups.values()]
    .map((list) => {
      const h = list[0];
      return `<h3 class="section-title section-title-tight ppc-invoice">${escapeHtml(h.supplier || "—")} <span class="muted">· ${h.invoice_no ? `№ ${escapeHtml(h.invoice_no)} · ` : ""}${escapeHtml(formatDateDMY(h.invoice_date))}</span></h3>${list.map((a) => cardHtml(a)).join("")}`;
    })
    .join("");
}

// Everything on the rows inside `container`; `alerts` the list they were drawn from. onChanged() after a price was set or kept; onReload() when
// the figures themselves changed (a corrected weight) and the list has to be read again.
export function wirePriceAlerts(container, alerts, onChanged, onReload = onChanged) {
  const byId = new Map(alerts.map((a) => [String(a.id), a]));
  const q = (sel) => container.querySelector(sel);
  const picks = () => [...container.querySelectorAll("[data-pick]")];
  const cardOf = (id) => container.querySelector(`[data-alert="${id}"]`);
  const errorText = (err) => ({ silver_changed: t("ppc_silver_changed"), figures_changed: t("ppc_figures_changed"), below_cost: t("ppc_price_below"), weight_wrong: t("ppc_weight_wrong") })[err?.body?.code] ?? err.message;
  function paintBar() {
    const all = q("[data-all]");
    if (!all) return;
    const list = picks();
    const n = list.filter((c) => c.checked).length;
    all.hidden = !list.length;
    all.textContent = t(n && n === list.length ? "ppc_pick_none" : "ppc_pick_all");
    const btn = q("[data-apply-picked]");
    btn.hidden = !n;
    delete btn.dataset.armed;
    btn.textContent = t("ppc_apply_n").replace("{n}", n);
  }
  function redraw(a) {
    const card = cardOf(a.id);
    if (card) card.outerHTML = cardHtml(a);
    window.dispatchEvent(new Event("purchase-prices-changed")); // the Home tile's count follows (badges.js)
  }
  async function resolve(a, action, extra = {}) {
    const card = cardOf(a.id);
    card.querySelectorAll("button, input").forEach((b) => (b.disabled = true));
    try {
      Object.assign(a, await api.resolvePriceAlert(a.id, action, extra));
      opened.delete(a.id);
      redraw(a);
      return true;
    } catch (err) {
      opened.add(a.id);
      card.querySelectorAll("button, input").forEach((b) => (b.disabled = false));
      card.querySelector(".ppc-more").hidden = false;
      const error = card.querySelector(".ppc-error");
      error.textContent = errorText(err);
      error.hidden = false;
      return false;
    }
  }
  // one tap arms, the second does it (a price list change: never on a stray tap)
  const arm = (btn, text, go) => {
    if (btn.dataset.armed) return go();
    const was = btn.textContent;
    btn.dataset.armed = "1";
    btn.textContent = text;
    setTimeout(() => {
      if (!btn.isConnected || !btn.dataset.armed) return;
      delete btn.dataset.armed;
      btn.textContent = was;
    }, 3000);
  };
  paintBar();
  container.addEventListener("change", (e) => e.target.matches("[data-pick]") && paintBar());
  container.addEventListener("submit", async (e) => {
    const form = e.target.closest(".ppc-type");
    if (!form) return;
    e.preventDefault();
    const a = byId.get(form.closest("[data-alert]").dataset.alert);
    const price = parseAmd(form.querySelector("input").value);
    if (!price) return form.querySelector("input").focus();
    if (await resolve(a, "apply", { price })) onChanged?.();
  });
  container.addEventListener("click", async (e) => {
    const btn = e.target.closest("button");
    if (!btn || !container.contains(btn)) return;
    if (btn.matches("[data-show]")) {
      q("[data-rest]").hidden = false;
      btn.remove();
      return;
    }
    if (btn.matches("[data-all]")) {
      const list = picks();
      const on = list.some((c) => !c.checked);
      list.forEach((c) => (c.checked = on));
      if (on && q("[data-rest]")?.hidden) q("[data-show]")?.click(); // everything that will change is on the screen
      return paintBar();
    }
    if (btn.matches("[data-apply-picked]")) {
      const chosen = picks().filter((c) => c.checked).map((c) => byId.get(c.closest("[data-alert]").dataset.alert));
      return arm(btn, t("ppc_apply_n_confirm").replace("{n}", chosen.length), async () => {
        btn.disabled = true;
        for (const a of chosen) await resolve(a, "apply", { expected: a.suggested_silver_amd });
        btn.disabled = false;
        paintBar();
        onChanged?.();
      });
    }
    const card = btn.closest("[data-alert]");
    const a = card && byId.get(card.dataset.alert);
    if (!a) return;
    if (btn.matches(".ppc-open")) {
      const open = !opened.has(a.id);
      if (open) opened.add(a.id);
      else opened.delete(a.id);
      btn.setAttribute("aria-expanded", String(open));
      card.querySelector(".ppc-more").hidden = !open;
      const input = card.querySelector(".ppc-type input");
      if (open && input && !input.dataset.amd) {
        input.dataset.amd = "1";
        bindAmdInput(input);
      }
      return;
    }
    if (btn.matches("[data-weights]")) return openPackWeightsSheet({ onChanged: onReload });
    const done = async (ok) => {
      if (!(await ok)) return;
      paintBar();
      onChanged?.();
    };
    if (btn.matches("[data-keep]")) return done(resolve(a, "keep"));
    if (btn.matches("[data-apply]")) arm(btn, fill("ppc_apply_confirm", a.suggested_silver_amd), () => done(resolve(a, "apply", { expected: a.suggested_silver_amd })));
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
  async function load() {
    try {
      const alerts = await api.listPriceAlerts(invoiceId ? { invoice_id: invoiceId } : {});
      sheet.innerHTML = `${head}<div class="ppc-list">${alerts.length ? priceAlertsHtml(alerts, { grouped: !invoiceId }) : `<p class="empty-state">${t("ppc_none")}</p>`}</div>`;
      wirePriceAlerts(sheet.querySelector(".ppc-list"), alerts, () => (changed = true), () => ((changed = true), load()));
    } catch (err) {
      sheet.innerHTML = `${head}<p class="form-error">${escapeHtml(err.message)}</p>`;
    }
    wireHead();
  }
  const wireHead = () => {
    sheet.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", close));
    sheet.querySelector("[data-ppc-hint]")?.addEventListener("click", priceAlertsHint);
  };
  await load();
}
