// Purchases > one invoice > "Extra costs" and "Landed cost per piece" (plan step C1, owner 2026-12-20). The costs of the purchase besides
// the supplier's price (freight, customs, excise, import VAT, broker ...) are listed and typed in a sheet; below them every line shows its
// supplier price + its share of each cost = the landed cost of one piece. Once the purchase arrives it moves each product's average landed
// cost (the cost ledger, plan step C2): every line says "Average: before -> after", or "would be" while Settings keeps that switch off.
// Who: everybody who sees product costs reads (seesProductCosts); the accountant, operations director, CEO and admin type
// (canEditPurchaseCosts). The sharing rule is the server's own (shared/purchaseCostAllocation.js); the server answers the preview.
// Plan step C6 (owner 2026-12-21): each cost says whether it is paid ("Paid · account · date", a tap opens that Cashflow row; else "Not paid
// yet"); the sheet's "Paid" pays it now from an account (the Cashflow row is made), links an existing app row, or unlinks it; removing a
// paid cost asks "Delete both" / "Unlink only". Who: roles.js canLinkPurchaseCash (the server checks the same: money/purchaseCashLink.js).
import { catName } from "../../cashCategoryNames.js";
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { icons } from "../../icons.js";
import { activateDialog, escapeHtml, formatAmd, formatDateDMY, groupDigits, openInfoPopup, yerevanToday } from "../../util.js";
import { state } from "../../state.js";
import { canEditPurchaseCosts, canLinkPurchaseCash, canSeeCashflow, seesProductCosts } from "../../shared/roles.js";
import { askPartner, linkErrorText } from "../../purchaseCashLink.js";
import { COST_CURRENCIES, DEFAULT_DISTRIBUTION, DISTRIBUTIONS, cleanPurchaseCost, parseCostAmount } from "../../shared/purchaseCostAllocation.js";

// the kinds in three labelled groups (a long chip list is split into parts)
const KIND_GROUPS = [
  ["transport", ["freight", "unloading", "local_transport", "storage"]],
  ["customs", ["customs_duty", "eco_fee", "excise", "import_vat"]],
  ["docs", ["broker", "bank_fee", "certificates", "other"]],
];
const kindLabel = (k) => t(`pcost_kind_${k}`);
const distLabel = (d) => t(`pcost_dist_${d}`);
const amountText = (c) => (c.currency === "AMD" ? formatAmd(c.amount) : `${(Math.round(c.amount * 100) / 100).toLocaleString("en-US")} ${c.currency}`);
const newRef = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `pc-${Date.now()}-${Math.random().toString(36).slice(2)}`);

/** Whether this person sees the section at all. */
export const showsExtraCosts = () => seesProductCosts(state.user?.role);

/** The empty section the invoice sheet places; wireExtraCosts fills it. */
export const extraCostsHtml = () => `<section class="pcost" id="pu-costs" aria-busy="true"><p class="loading-state" role="status">${t("loading")}</p></section>`;

// "Paid · account · date" (a tap opens the Cashflow row), or "Not paid yet" in muted text (plan step C6). Only for who sees Cashflow: the
// server leaves the payment out for anyone else (products/routes/purchaseCosts.js), so they see nothing about it.
const seesPaid = () => canSeeCashflow(state.user?.role);
const paidText = (c) => t("pcl_paid_chip").replace("{account}", c.paid_account ?? "—").replace("{date}", c.paid_date ? formatDateDMY(c.paid_date) : "—");
function paidHtml(c) {
  if (!c.cash_entry_id || !seesPaid()) return "";
  return `<button type="button" class="pcost-paid" data-paid-entry="${c.cash_entry_id}" aria-label="${escapeHtml(`${t("pcl_open_cash")}: ${paidText(c)}`)}">${icons.checkCircle}<span>${escapeHtml(paidText(c))}</span></button>`;
}

function costRowHtml(c, canEdit) {
  const amd = c.amount_amd ?? null;
  const tail = c.currency === "AMD" ? "" : ` <span class="muted">× ${escapeHtml(Number(c.rate).toLocaleString("en-US", { maximumFractionDigits: 4 }))}</span>`;
  const main = `<span class="pcost-row-main"><strong>${escapeHtml(kindLabel(c.kind))}</strong><span class="muted">${escapeHtml(distLabel(c.distribution))}${c.note ? ` · ${escapeHtml(c.note)}` : ""}</span>${c.cash_entry_id || !seesPaid() ? "" : `<span class="pcost-unpaid">${t("pcl_unpaid")}</span>`}</span>`;
  // the amount, and on an editable row the chevron with it (it wraps under the name together at 320 px)
  const sum = (chevron) =>
    `<span class="pcost-row-sum">${escapeHtml(amountText(c))}${tail}${c.currency !== "AMD" && amd !== null ? `<span class="muted">${escapeHtml(formatAmd(amd))}</span>` : ""}${chevron}</span>`;
  const inner = main + sum("");
  const row = canEdit
    ? `<button type="button" class="pcost-row" data-cost="${c.id}" aria-label="${escapeHtml(`${kindLabel(c.kind)}, ${amountText(c)}`)}">${main}${sum(icons.chevronRight)}</button>`
    : `<div class="pcost-row">${inner}</div>`;
  return `<div class="pcost-item">${row}${paidHtml(c)}</div>`;
}

function weightText(l) {
  if (!l.weight_source) return `<span class="pcost-est">${t("pcost_weight_none")}</span>`;
  const kg = `${groupDigits(l.weight_kg)} ${t("cc_kg")}`;
  if (l.weight_source === "estimate") return `${kg} <span class="pcost-est">${t("pcost_weight_estimated")}</span>`;
  if (l.weight_source === "product") return `${kg} <span class="muted">${t("pcost_weight_product")}</span>`;
  return kg;
}

// The cost ledger (plan step C2): the line's layer moves the product's average landed cost "before -> after"; while the company switch is
// off (shadow) it says what it WOULD do. Whole AMD as the server gives them.
function averageHtml(layer) {
  if (!layer) return "";
  const text = layer.avg_before === null
    ? t(layer.applied ? "pcost_avg_first" : "pcost_avg_first_would").replace("{after}", formatAmd(layer.avg_after))
    : t(layer.applied ? "pcost_avg" : "pcost_avg_would").replace("{before}", formatAmd(layer.avg_before)).replace("{after}", formatAmd(layer.avg_after));
  return `<span class="pcost-line-avg${layer.applied ? "" : " muted"}" data-pcost-avg>${escapeHtml(text)}</span>`;
}

// What the ledger did with this purchase, said once above the lines (nothing for one that is not arrived yet)
function ledgerNote(ledger) {
  if (!ledger) return "";
  const key = { needs_rate: "pcost_ledger_needs_rate", before_ledger: "pcost_ledger_before", posted: ledger.on ? "pcost_ledger_on" : "pcost_ledger_shadow" }[ledger.state];
  if (!key) return "";
  return `<p class="pcost-ledger-note${ledger.state === "needs_rate" ? " pcost-ledger-warn" : ""}" role="note" data-pcost-ledger="${escapeHtml(ledger.state)}">${escapeHtml(t(key))}</p>`;
}

function lineHtml(l, p) {
  const name = [l.brand, l.product_name].filter(Boolean).join(" ");
  const layer = (p.ledger?.lines ?? []).find((x) => x.line_id === l.id) ?? null;
  const per = (amd) => (l.qty > 0 ? amd / l.qty : 0);
  const parts = Object.entries(l.parts)
    .filter(([, amd]) => amd > 0)
    .map(([kind, amd]) => {
      const out = kind === "import_vat" && !p.include_import_vat;
      return `<li class="${out ? "pcost-out" : ""}"><span>${escapeHtml(kindLabel(kind))}${out ? ` <span class="muted">(${t("pcost_vat_excluded")})</span>` : ""}</span><span>${escapeHtml(formatAmd(per(amd)))}</span></li>`;
    })
    .join("");
  return `<details class="pcost-line">
      <summary><span class="pcost-line-name"><span>${escapeHtml(name)}${l.size_l ? ` <span class="muted">· ${groupDigits(l.size_l)} L</span>` : ""}</span><span class="muted pcost-line-qty">${groupDigits(l.qty)} ${t("pu_total_packs").toLowerCase()}${l.weight_source === "estimate" || !l.weight_source ? ` · ${weightText(l)}` : ""}</span>${averageHtml(layer)}</span>
        <strong class="pcost-line-landed">${l.landed_unit_amd === null ? "—" : escapeHtml(formatAmd(l.landed_unit_amd))}</strong></summary>
      <ul class="pcost-parts">
        <li><span>${t("pcost_supplier_price")}</span><span>${l.supplier_unit_amd === null ? "—" : escapeHtml(formatAmd(l.supplier_unit_amd))}</span></li>
        ${parts}
        <li class="pcost-parts-total"><span>${t("pcost_landed_title")}</span><span>${l.landed_unit_amd === null ? "—" : escapeHtml(formatAmd(l.landed_unit_amd))}</span></li>
        <li class="muted"><span>${t("pcost_weight")}</span><span>${weightText(l)}</span></li>
      </ul>
    </details>`;
}

function sectionHtml(p, canEdit, canTypeWeights) {
  const notes = [];
  for (const c of p.costs) {
    if (c.fallback) notes.push(t("pcost_fallback").replace("{kind}", kindLabel(c.kind)).replace("{rule}", t(`pcost_basis_${c.fallback}`)).replace("{used}", distLabel(c.used)));
  }
  // lines without a weight took their share of a by-weight cost by value: said loudly, the figure is not exact (review 2026-12-20)
  // one warning for all such costs (the same lines miss their weight for each of them)
  const partial = p.costs.filter((c) => c.partial_fallback > 0);
  const warnings = partial.length
    ? [t("pcost_partial_weight").replace("{n}", Math.max(...partial.map((c) => c.partial_fallback))).replace("{cost}", [...new Set(partial.map((c) => kindLabel(c.kind)))].join(", "))]
    : [];
  // "Type their weight" (1.682.0): the form opens at the first line with no weight; shown whenever a by-weight cost lacked weights
  const weightMissing = partial.length > 0 || p.costs.some((c) => c.fallback === "weight");
  const typeWeight = canTypeWeights && weightMissing ? `<button type="button" class="btn pcost-type-weight" data-pcost-weights>${t("pcost_type_weight")}</button>` : "";
  if (p.costs.some((c) => c.kind === "import_vat")) notes.push(t(p.include_import_vat ? "pcost_vat_in" : "pcost_vat_out"));
  if (!(p.usd_rate > 0)) notes.push(t("pcost_no_rate"));
  return `<h3 class="section-title section-title-tight pcost-title">${t("pcost_title")}<button type="button" class="settings-hint-icon" data-pcost-hint aria-label="${t("more_info")}">!</button></h3>
    <div class="card pcost-list">
      ${p.costs.length ? p.costs.map((c) => costRowHtml(c, canEdit)).join("") : `<p class="muted pcost-none">${t("pcost_none")}</p>`}
      ${p.costs.length ? `<div class="pcost-row pcost-row-total"><span>${t("total")}</span><span class="pcost-row-sum">${escapeHtml(formatAmd(p.totals.extra_amd + p.totals.excluded_amd))}</span></div>` : ""}
    </div>
    ${canEdit ? `<button type="button" class="btn pcost-add" data-pcost-add>${icons.plus}<span>${t("pcost_add")}</span></button>` : ""}
    ${warnings.length ? `<div class="pcost-warn" role="status">${warnings.map((w) => `<p>${icons.warning}<span>${escapeHtml(w)}</span></p>`).join("")}${typeWeight}</div>` : ""}
    ${notes.length ? `<ul class="pcost-notes">${notes.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}</ul>` : ""}
    ${!warnings.length && typeWeight ? typeWeight : ""}
    ${p.lines.length ? `<h3 class="section-title section-title-tight">${t("pcost_landed_title")}</h3>${ledgerNote(p.ledger)}<div class="card pcost-lines">${p.lines.map((l) => lineHtml(l, p)).join("")}</div>` : ""}`;
}

/**
 * Fills the section with the costs and the preview; onChanged after a cost is saved or removed (the history in the sheet grows).
 * onTypeWeights: opens the purchase form at the first line with no weight (the warning's "Type their weight"); no button without it.
 */
export async function wireExtraCosts(section, app, { onChanged, onTypeWeights } = {}) {
  const canEdit = canEditPurchaseCosts(state.user?.role);
  async function load() {
    section.setAttribute("aria-busy", "true");
    try {
      const p = await api.getPurchaseLandedPreview(app.id);
      section.innerHTML = sectionHtml(p, canEdit, canEdit && Boolean(onTypeWeights));
      section.querySelector("[data-pcost-weights]")?.addEventListener("click", () => onTypeWeights());
      section.querySelector("[data-pcost-hint]").addEventListener("click", () => openInfoPopup(`<p>${escapeHtml(t("pcost_hint"))}</p>`));
      section.querySelector("[data-pcost-add]")?.addEventListener("click", () => openCostSheet(app, null, { onSaved: changed }));
      // the Cashflow row that paid a cost (C6): the Cashflow screen opens it
      // (the router closes the purchase sheet on the way)
      section.querySelectorAll("[data-paid-entry]").forEach((b) => b.addEventListener("click", () => (location.hash = `#/cashflow?entry=${b.dataset.paidEntry}`)));
      section.querySelectorAll("[data-cost]").forEach((b) =>
        b.addEventListener("click", () => openCostSheet(app, p.costs.find((c) => c.id === Number(b.dataset.cost)), { onSaved: changed }))
      );
    } catch (err) {
      section.innerHTML = `<h3 class="section-title section-title-tight">${t("pcost_title")}</h3><p class="form-error">${escapeHtml(navigator.onLine === false ? t("pcost_offline") : err.message || t("pcost_unavailable"))}</p>`;
    } finally {
      section.removeAttribute("aria-busy");
    }
  }
  async function changed() {
    await load();
    onChanged?.();
  }
  await load();
}

// The sheet of one cost: what for (three labelled groups), amount, currency, the rate (USD: the invoice's rate offered), how it is shared
// (the kind's default until the person picks another), note, and how it was paid (C6). Save / Remove. Checked here by the server's own
// rule first; a refusal is shown next to the field or the button and everything typed stays.
function openCostSheet(app, cost, { onSaved }) {
  const editing = Boolean(cost);
  const ref = newRef(); // one id for this sheet's add: a retry after a lost answer makes no second cost (nor a second Cashflow row)
  let kind = cost?.kind ?? null;
  let currency = cost?.currency ?? "AMD";
  let distribution = cost?.distribution ?? null;
  let distTouched = editing;
  // C6: "keep" (linked, stays), "none" (not paid yet / unlink), "now" (paid now from an account), "link" (an existing Cashflow row)
  const linked = Boolean(cost?.cash_entry_id);
  const canPay = canLinkPurchaseCash(state.user?.role);
  let payMode = linked ? "keep" : "none";
  let pickedRow = null;
  let confirmTwin = false;
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  const chip = (attr, value, label, on) => `<button type="button" class="pu-chip ${on ? "pu-chip-on" : ""}" role="radio" aria-checked="${on}" ${attr}="${value}"><strong>${escapeHtml(label)}</strong></button>`;
  const rateValue = cost?.rate ?? (currency === "USD" ? app.usd_rate ?? "" : "");
  const payModes = linked ? [["keep", paidText(cost)], ["none", t("pcl_unpaid")]] : [["none", t("pcl_unpaid")], ["now", t("pcl_mode_now")], ["link", t("pcl_mode_link")]];
  const paidBlock = canPay
    ? `<fieldset class="pu-block pcl-block">
        <legend>${t("pcl_paid")}</legend>
        <div class="pu-supplier-pick pcl-modes" role="radiogroup" aria-label="${escapeHtml(t("pcl_paid"))}">${payModes.map(([m, label]) => chip("data-pay", m, label, m === payMode)).join("")}</div>
        ${linked ? `<p class="muted pcl-hint">${t("pcl_linked_hint")}</p>` : ""}
        <div class="pcl-now" id="pcl-now" hidden>
          <div class="pcl-now-grid">
            <div class="pu-field"><label for="pcl-account">${t("pcl_account")}</label><select id="pcl-account"><option value="">…</option></select>
              <p class="pu-field-err" data-err="paid_account" role="alert" hidden></p></div>
            <div class="pu-field"><label for="pcl-date">${t("pcl_date")}</label><input type="date" id="pcl-date" value="${yerevanToday()}" />
              <p class="pu-field-err" data-err="paid_date" role="alert" hidden></p></div>
          </div>
          <p class="muted pcl-hint">${t("pcl_now_hint")}</p>
        </div>
        <div class="pcl-link" id="pcl-link" hidden>
          <p class="muted pcl-hint">${t("pcl_link_hint")}</p>
          <div class="pcl-cands" id="pcl-cands" role="radiogroup" aria-label="${escapeHtml(t("pcl_mode_link"))}"></div>
        </div>
        <p class="pu-field-err" data-err="paid" role="alert" hidden></p>
      </fieldset>`
    : linked
      ? `<div class="pu-block pcl-block"><p class="pcl-static">${icons.checkCircle}<span>${escapeHtml(paidText(cost))}</span></p><p class="muted pcl-hint">${t("pcl_linked_hint")}</p></div>`
      : "";
  overlay.innerHTML = `<div class="sheet pcost-sheet" role="dialog" aria-label="${t(editing ? "pcost_edit_title" : "pcost_new_title")}">
      <button type="button" class="icon-btn sheet-close-x" data-close aria-label="${t("close")}">${icons.close}</button>
      <h2>${t(editing ? "pcost_edit_title" : "pcost_new_title")}</h2>
      <form class="pcost-form" novalidate>
        <fieldset class="pu-block">
          <legend>${t("pcost_kind")}</legend>
          ${KIND_GROUPS.map(([g, kinds]) => `<p class="muted pcost-group">${t(`pcost_group_${g}`)}</p><div class="pu-supplier-pick" role="radiogroup" aria-label="${escapeHtml(t(`pcost_group_${g}`))}">${kinds.map((k) => chip("data-kind", k, kindLabel(k), k === kind)).join("")}</div>`).join("")}
          <p class="pu-field-err" data-err="kind" role="alert" hidden></p>
        </fieldset>
        <div class="pcost-grid">
          <div class="pu-field">
            <label for="pcost-amount">${t("pcost_amount")}</label>
            <input id="pcost-amount" name="amount" inputmode="decimal" autocomplete="off" value="${cost ? escapeHtml(String(cost.amount)) : ""}" />
            <p class="pu-field-err" data-err="amount" role="alert" hidden></p>
          </div>
          <div class="pu-field">
            <span class="pcost-label" id="pcost-cur-label">${t("pcost_currency")}</span>
            <div class="pu-supplier-pick pcost-seg" role="radiogroup" aria-labelledby="pcost-cur-label">${COST_CURRENCIES.map((c) => chip("data-cur", c, c, c === currency)).join("")}</div>
            <p class="pu-field-err" data-err="currency" role="alert" hidden></p>
          </div>
        </div>
        <div class="pu-field" id="pcost-rate-wrap" ${currency === "AMD" ? "hidden" : ""}>
          <label for="pcost-rate" id="pcost-rate-label">${t("pcost_rate").replace("{cur}", currency)}</label>
          <input id="pcost-rate" name="rate" inputmode="decimal" autocomplete="off" value="${escapeHtml(String(rateValue))}" />
          <p class="pu-field-err" data-err="rate" role="alert" hidden></p>
        </div>
        <p class="muted pcost-amd" id="pcost-amd" aria-live="polite"></p>
        <div class="pu-field">
          <span class="pcost-label" id="pcost-dist-label">${t("pcost_dist")}</span>
          <div class="pu-supplier-pick pcost-seg" id="pcost-dist" role="radiogroup" aria-labelledby="pcost-dist-label"></div>
          <p class="pu-field-err" data-err="distribution" role="alert" hidden></p>
        </div>
        <div class="pu-field">
          <label for="pcost-note">${t("pcost_note")}</label>
          <input id="pcost-note" name="note" maxlength="500" autocomplete="off" value="${escapeHtml(cost?.note ?? "")}" />
        </div>
        ${paidBlock}
        <p class="form-error" data-err="form" role="alert" hidden></p>
        <div class="pcl-ask" data-twin hidden role="alert"><p>${escapeHtml(t("pcl_twin_q"))}</p><button type="button" class="btn" data-twin-yes>${t("pcl_twin_yes")}</button></div>
        <div class="sheet-actions">
          ${editing ? `<button type="button" class="btn btn-danger" data-del>${t("pcost_delete")}</button>` : ""}
          <button type="submit" class="btn btn-primary" data-save>${t("save")}</button>
        </div>
      </form>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  overlay.querySelector("[data-close]").addEventListener("click", close);
  const form = overlay.querySelector("form");
  const amountEl = form.querySelector("#pcost-amount");
  const rateEl = form.querySelector("#pcost-rate");
  const showErr = (field, text) => {
    const el = form.querySelector(`[data-err="${field}"]`) ?? form.querySelector('[data-err="form"]');
    el.textContent = text || "";
    el.hidden = !text;
  };
  const clearErrs = () => form.querySelectorAll("[data-err]").forEach((el) => {
    el.textContent = "";
    el.hidden = true;
  });
  const paintDist = () => {
    const d = distribution ?? (kind ? DEFAULT_DISTRIBUTION[kind] : null);
    form.querySelector("#pcost-dist").innerHTML = DISTRIBUTIONS.map((x) => chip("data-dist", x, distLabel(x), x === d)).join("");
  };
  const paintAmd = () => {
    // always echoed, AMD too: the person sees what was read ("150,000" = 150,000 dr, never 150) before saving
    const a = parseCostAmount(amountEl.value);
    const r = currency === "AMD" ? 1 : parseCostAmount(rateEl.value);
    form.querySelector("#pcost-amd").textContent = Number.isFinite(a) && a > 0 && Number.isFinite(r) && r > 0 ? `= ${formatAmd(Math.round(a * r))}` : "";
  };
  const pick = (attr, value) => form.querySelectorAll(`[${attr}]`).forEach((b) => {
    const on = b.getAttribute(attr) === value;
    b.classList.toggle("pu-chip-on", on);
    b.setAttribute("aria-checked", String(on));
  });
  const setCurrency = (c) => {
    currency = c;
    pick("data-cur", currency);
    form.querySelector("#pcost-rate-wrap").hidden = currency === "AMD";
    form.querySelector("#pcost-rate-label").textContent = t("pcost_rate").replace("{cur}", currency);
  };
  paintDist();
  paintAmd();

  // ---- "Paid" (C6) ----
  let accountsLoaded = false;
  async function loadAccounts() {
    if (accountsLoaded) return;
    accountsLoaded = true;
    const sel = form.querySelector("#pcl-account");
    try {
      const m = await api.getCashMeta();
      const list = (m.accounts ?? []).filter((a) => a.active !== false);
      const usual = list.find((a) => a.name.toLowerCase() === "cash") ?? list[0];
      sel.innerHTML = list.map((a) => `<option value="${a.id}" ${a === usual ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("");
    } catch (err) {
      accountsLoaded = false;
      showErr("paid", navigator.onLine === false ? t("pcost_offline") : err.message);
    }
  }
  const candHtml = (r) => {
    const amount = r.currency === "USD" ? `${Math.abs(r.amount).toLocaleString("en-US")} USD` : formatAmd(Math.abs(r.amount));
    const on = pickedRow?.id === r.id;
    return `<button type="button" class="pcl-cand" role="radio" aria-checked="${on}" data-cand="${r.id}">
        <span class="pcl-cand-main"><strong>${escapeHtml(formatDateDMY(r.date))} · ${escapeHtml(r.account ?? "—")}</strong><span class="muted">${escapeHtml([catName(r.category), r.info].filter(Boolean).join(" · "))}</span></span>
        <span class="pcl-cand-amt">−${escapeHtml(amount)}</span></button>`;
  };
  let cands = [];
  async function loadCandidates() {
    const box = form.querySelector("#pcl-cands");
    box.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
    const a = parseCostAmount(amountEl.value);
    const r = currency === "AMD" ? 1 : parseCostAmount(rateEl.value);
    try {
      cands = (await api.getPurchaseCashCandidates(app.id, Number.isFinite(a) && a > 0 && r > 0 ? Math.round(a * r) : null)).entries;
      box.innerHTML = cands.length ? cands.map(candHtml).join("") : `<p class="muted">${t("pcl_link_none")}</p>`;
    } catch (err) {
      box.innerHTML = "";
      showErr("paid", navigator.onLine === false ? t("pcost_offline") : err.message);
    }
  }
  const paintPay = () => {
    if (!canPay) return;
    pick("data-pay", payMode);
    form.querySelector("#pcl-now").hidden = payMode !== "now";
    form.querySelector("#pcl-link").hidden = payMode !== "link";
  };
  paintPay();

  form.addEventListener("click", (e) => {
    const cand = e.target.closest("button[data-cand]");
    if (cand) {
      // the row is what was paid: its amount (and currency) fill the cost
      pickedRow = cands.find((r) => r.id === Number(cand.dataset.cand)) ?? null;
      form.querySelectorAll("[data-cand]").forEach((b) => b.setAttribute("aria-checked", String(b === cand)));
      if (pickedRow) {
        amountEl.value = String(Math.abs(pickedRow.amount));
        setCurrency(pickedRow.currency === "USD" ? "USD" : "AMD");
        if (pickedRow.currency === "USD" && pickedRow.amount_amd) rateEl.value = String(Math.round((pickedRow.amount_amd / pickedRow.amount) * 10000) / 10000);
        paintAmd();
      }
      showErr("paid", "");
      return;
    }
    const b = e.target.closest("button[data-kind], button[data-cur], button[data-dist], button[data-pay]");
    if (!b) return;
    confirmTwin = false;
    form.querySelector("[data-twin]").hidden = true;
    if (b.dataset.pay) {
      payMode = b.dataset.pay;
      paintPay();
      showErr("paid", "");
      if (payMode === "now") loadAccounts();
      if (payMode === "link") loadCandidates();
    } else if (b.dataset.kind) {
      kind = b.dataset.kind;
      pick("data-kind", kind);
      if (!distTouched) distribution = DEFAULT_DISTRIBUTION[kind];
      paintDist();
      showErr("kind", "");
    } else if (b.dataset.cur) {
      setCurrency(b.dataset.cur);
      // USD: the invoice's own rate is offered; EUR: the person types it
      if (currency === "USD" && !rateEl.value && app.usd_rate) rateEl.value = String(app.usd_rate);
      if (currency === "EUR" && String(rateEl.value) === String(app.usd_rate ?? "")) rateEl.value = "";
      paintAmd();
    } else if (b.dataset.dist) {
      distribution = b.dataset.dist;
      distTouched = true;
      pick("data-dist", distribution);
      showErr("distribution", "");
    }
  });
  amountEl.addEventListener("input", paintAmd);
  rateEl.addEventListener("input", paintAmd);
  if (!editing) setTimeout(() => form.querySelector("[data-kind]")?.focus(), 50);

  // A refusal next to its field, or above the buttons (C6 codes in the person's language); nothing typed is lost
  const showFailure = (err) => {
    const code = err.body?.code;
    const f = err.body?.field;
    if (navigator.onLine === false) return showErr("form", t("pcost_offline"));
    if (code === "excel_twin") {
      form.querySelector("[data-twin]").hidden = false;
      return;
    }
    if (f === "paid_date" || f === "paid_account") return showErr(f, t(`pcl_err_${f}`));
    const linkText = linkErrorText(err);
    if (linkText) return showErr(canPay ? "paid" : "form", linkText);
    showErr(f ?? "form", f ? t(`pcost_err_${f}`) : err.message);
  };

  let busy = false;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    clearErrs();
    form.querySelector("[data-twin]").hidden = true;
    const amount = parseCostAmount(amountEl.value);
    const rateTyped = currency === "AMD" ? null : parseCostAmount(rateEl.value);
    const typed = { kind, amount: Number.isFinite(amount) ? amount : "x", currency, rate: rateTyped === null || Number.isFinite(rateTyped) ? rateTyped : "x", distribution: distribution ?? (kind ? DEFAULT_DISTRIBUTION[kind] : null), note: form.querySelector("#pcost-note").value };
    const { error, field } = cleanPurchaseCost(typed);
    if (error) {
      showErr(field, t(error));
      return;
    }
    let paid = null;
    if (payMode === "now") {
      const accountId = Number(form.querySelector("#pcl-account").value);
      const date = form.querySelector("#pcl-date").value;
      if (!accountId) return showErr("paid_account", t("pcl_err_paid_account"));
      if (!date) return showErr("paid_date", t("pcl_err_paid_date"));
      paid = { mode: "now", account_id: accountId, date, ...(confirmTwin ? { confirm_twin: true } : {}) };
    } else if (payMode === "link") {
      if (!pickedRow) return showErr("paid", t("pcl_err_pick_row"));
      paid = { mode: "link", cash_entry_id: pickedRow.id };
    } else if (payMode === "none" && linked) paid = { mode: "none" };
    busy = true;
    const btn = form.querySelector("[data-save]");
    btn.classList.add("is-busy");
    btn.disabled = true;
    try {
      const body = paid ? { ...typed, paid } : typed;
      if (editing) await api.updatePurchaseCost(app.id, cost.id, body);
      else await api.addPurchaseCost(app.id, { ...body, client_ref: ref });
      close();
      await onSaved?.();
    } catch (err) {
      showFailure(err);
    } finally {
      busy = false;
      confirmTwin = false;
      btn.classList.remove("is-busy");
      btn.disabled = false;
    }
  });
  // Excel already has the same movement: saved as a second one only when the person says so
  form.querySelector("[data-twin-yes]").addEventListener("click", () => {
    confirmTwin = true;
    form.querySelector("[data-twin]").hidden = true;
    form.requestSubmit();
  });

  let removing = false;
  async function remove(btn, partner) {
    if (removing) return; // a third tap while the first remove is on its way sends nothing more
    removing = true;
    btn.classList.add("is-busy");
    btn.disabled = true;
    try {
      await api.deletePurchaseCost(app.id, cost.id, partner);
      close();
      await onSaved?.();
    } catch (err) {
      showFailure(err);
    } finally {
      removing = false;
      btn.classList.remove("is-busy");
      btn.disabled = false;
    }
  }
  form.querySelector("[data-del]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    // a paid cost (C6): the sheet asks what happens to its Cashflow row; "Delete both" first
    if (linked && canPay) {
      const partner = await askPartner(form.querySelector(".sheet-actions"), "pcl_del_q");
      if (partner) await remove(btn, partner);
      return;
    }
    // one tap arms, the second removes; a paid cost removed by who may not touch Cashflow leaves the row, unlinked
    if (!btn.dataset.armed) {
      btn.dataset.armed = "1";
      btn.textContent = t("pcost_delete_sure");
      if (linked) showErr("form", t("pcl_del_stays"));
      setTimeout(() => {
        delete btn.dataset.armed;
        btn.textContent = t("pcost_delete");
      }, 3000);
      return;
    }
    await remove(btn, linked ? "unlink" : null);
  });
}

/** What a cost entry of the purchase history says ("Freight 1,500 USD -> 1,800 USD"), for the history list of the invoice sheet. */
export function costLogBits(g) {
  const d = g.details ?? {};
  const one = (c) => (c ? `${kindLabel(c.kind)} ${amountText(c)}` : "");
  if (g.action === "cost_edit" && d.before && d.after) return [`${escapeHtml(one(d.before))} → ${escapeHtml(one(d.after))}`];
  if (d.cost) return [escapeHtml(one(d.cost))];
  return [];
}
