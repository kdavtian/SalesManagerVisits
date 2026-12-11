// Purchases > What to order, the PRODUCT-BY-PRODUCT view (owner, 2026-12-10): one large card per product with all its sizes together
// (1 L, 4 L ... 208 L), each card holding what management needs to decide how much to order: stock in pieces and litres and the days
// it lasts, goods on the way, average sales (a day / a month / a year), the exact sales of the last 6 closed months, bought and sold in
// 12 months, what is on the shelf after receiving, the order in dollars and its cost with customs (landing cost). The price of a piece
// is typed right on the card; − / + change the quantity by one step, as in the list. Each size folds out "Why this quantity" (the same
// reasons as the list row's details, owner 2026-12-11).
// Only markup here: the numbers come from shared/purchaseFamily.js, the screen (views/purchaseSuggestions.js) owns the lines and the taps
// (the same data-minus / data-plus / data-reset / data-add as the list, plus data-price).
import { t } from "../../i18n.js";
import { escapeHtml } from "../../util.js";
import { normalizeUnitLabel } from "../../productSort.js";
import { familyFigures, lineFigures, salesPer } from "../../shared/purchaseFamily.js";

const whole = (n) => Math.round(Number(n || 0)).toLocaleString("en-US");
const num = (n) => Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 1 });
const usd = (n) => `${Number(n || 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}$`;
const amd = (n) => `${whole(n)}\u00a0֏`;
const shortDate = (day) => (day ? `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(2, 4)}` : "");

/**
 * The quantity control of a line (the list row and the card's size row share it; owner 2026-12-11: "not distinguishable which products
 * are chosen"): a line at 0 shows one "Add" button (a tap puts in the suggested quantity, else one step), a chosen line shows − qty +.
 * @param {object} l      the line
 * @param {string} inner  the quantity's own markup (the list shows boxes and dollars, the card the boxes)
 * @param {string} cls    extra class of the control
 */
export function stepperHtml(l, inner, cls = "") {
  if (!(l.order > 0)) {
    return `<div class="ps-order ${cls}"><button type="button" class="ps-add" data-add="${l.product_id}" aria-label="${escapeHtml(`${t("ps_add")}: ${l.name}`)}">+ ${escapeHtml(t("ps_add"))}</button></div>`;
  }
  return `<div class="ps-order ${cls}">
        <button type="button" class="ps-step" data-minus="${l.product_id}" aria-label="${escapeHtml(t("ps_less"))}">−</button>
        <span class="ps-qty" aria-live="polite">${inner}</span>
        <button type="button" class="ps-step" data-plus="${l.product_id}" aria-label="${escapeHtml(t("ps_more"))}">+</button>
      </div>`;
}

/** "2026-06" -> "Jun" in the app's language (the app's own names: a phone without Armenian month names would show English ones); the
 * year only for January, where the row turns. */
export function monthLabel(ym) {
  const name = t("pc_month_names").split(",")[Number(String(ym).slice(5, 7)) - 1] ?? String(ym).slice(5, 7);
  return String(ym).slice(5, 7) === "01" ? `${name} ’${String(ym).slice(2, 4)}` : name;
}

/**
 * @param {object} family  { key, brand, name, lines } (shared/purchaseFamily.js groupFamilies)
 * @param {object} ctx     { months, landing, per: 'day'|'month'|'year', builder, flagsOf: (line) => html, whyOf: (line) => html,
 *                          across: true when the card joins the sizes of every supplier, supplierName: (group) => text }
 */
export function familyCardHtml(family, ctx) {
  const pcs = t("warehouse_pcs_suffix");
  const d = t("ps_d");
  const f = familyFigures(family, ctx.landing);
  const liters = family.lines.some((l) => Number(l.liters_per_piece) > 0);
  // litres first (what makes the sizes one product), pieces beside; a product without litres (a filter) in pieces only
  const both = (l, p) => (liters ? `<strong>${whole(l)} L</strong> <span class="muted">${whole(p)} ${pcs}</span>` : `<strong>${whole(p)} ${pcs}</strong>`);
  const days = (n) => (n != null ? `${whole(n)} ${d}` : "—");
  const perKey = `pc_per_${ctx.per}`;
  // an answer cached from before this view existed has no months: the blocks are left out, never shown as zeros
  const hasMonths = (ctx.months ?? []).length > 0;
  const cell = (label, value, extra = "") => `<div class="pc-cell ${extra}"><dt>${escapeHtml(label)}</dt><dd>${value}</dd></div>`;
  const max = Math.max(1, ...f.months.map((m) => (liters ? m.liters : m.pcs)));
  const monthsHtml = f.months
    .map((m, i) => {
      const v = liters ? m.liters : m.pcs;
      return `<div class="pc-month"><span class="pc-month-val">${whole(v)}</span><span class="pc-bar" style="height:${Math.max(2, Math.round((v / max) * 44))}px"></span><span class="pc-month-name">${escapeHtml(monthLabel(ctx.months[i] ?? ""))}</span></div>`;
    })
    .join("");
  // all suppliers together: who sells this product under its name, and on each size when they differ
  const sups = ctx.across ? [...new Set(family.lines.map((l) => l.group ?? ""))] : [];
  const supName = (g) => (ctx.supplierName ? ctx.supplierName(g) : g);
  const sizesHtml = family.lines.map((l) => sizeRowHtml(l, ctx, sups.length > 1 ? supName(l.group ?? "") : "")).join("");
  return `<article class="pc-card ${f.urgent ? "pc-urgent" : ""}" data-family="${escapeHtml(family.key)}">
    <header class="pc-head">
      <div class="pc-title">
        ${family.brand ? `<span class="pc-brand">${escapeHtml(family.brand)}</span>` : ""}
        <h3>${escapeHtml(family.name)}</h3>
        ${sups.length ? `<p class="pc-suppliers muted">${escapeHtml(sups.map(supName).join(" · "))}</p>` : ""}
      </div>
      ${f.urgent ? `<span class="badge badge-danger">${escapeHtml(t("pc_urgent"))}</span>` : ""}
    </header>
    <dl class="pc-grid">
      ${cell(t("ps_have"), `${both(f.stockLiters, f.stockPcs)}<span class="pc-days ${f.daysNow != null && f.daysNow < 14 ? "pc-low" : ""}">${days(f.daysNow)}</span>`)}
      ${cell(t("ps_after"), `${both(f.afterLiters, f.afterPcs)}<span class="pc-days">${days(f.daysAfter)}</span>`)}
      ${cell(`${t("pc_avg")}, ${t(perKey)}`, both(salesPer(f.dailyLiters, ctx.per), salesPer(f.dailyPcs, ctx.per)))}
      ${cell(t("ps_coming"), f.comingPcs ? both(f.comingLiters, f.comingPcs) : "—")}
      ${hasMonths ? cell(t("pc_sold_12m"), both(f.soldLiters, f.soldPcs)) : ""}
      ${hasMonths ? cell(t("pc_bought_12m"), both(f.boughtLiters, f.boughtPcs)) : ""}
    </dl>
    <div class="pc-months-wrap"${hasMonths ? "" : " hidden"}>
      <p class="pc-months-title muted">${escapeHtml(t(liters ? "pc_months_l" : "pc_months_pcs"))}</p>
      <div class="pc-months" role="img" aria-label="${escapeHtml(f.months.map((m, i) => `${monthLabel(ctx.months[i] ?? "")}: ${whole(liters ? m.liters : m.pcs)}`).join(", "))}">${monthsHtml}</div>
    </div>
    <div class="pc-sizes">${sizesHtml}</div>
    <footer class="pc-total">${familyTotalHtml(family, ctx, f)}</footer>
  </article>`;
}

/** The card's bottom lines: the order (pieces, litres, dollars) and its cost with customs. Also redrawn alone when a price is typed. */
export function familyTotalHtml(family, ctx, figures = null) {
  const pcs = t("warehouse_pcs_suffix");
  const f = figures ?? familyFigures(family, ctx.landing);
  const liters = family.lines.some((l) => Number(l.liters_per_piece) > 0);
  const landingNote = [
    f.landingEstimated ? t("pc_landing_est") : "",
    f.noLanding ? t("pc_landing_missing").replace("{n}", f.noLanding) : "",
  ].filter(Boolean).join(" · ");
  return `
      <div><span class="muted">${escapeHtml(t("pc_order"))}</span><strong>${whole(f.orderPcs)} ${pcs}${liters ? ` · ${whole(f.orderLiters)} L` : ""} · ${usd(f.usd)}</strong>${f.unpriced ? `<span class="muted">${f.unpriced} ${escapeHtml(t("ps_unpriced"))}</span>` : ""}</div>
      <div><span class="muted">${escapeHtml(t("pc_landing"))}</span><strong>${f.orderPcs && f.landingAmd ? `${f.landingEstimated ? "≈ " : ""}${amd(f.landingAmd)}` : "—"}</strong>${landingNote && f.orderPcs ? `<span class="muted">${escapeHtml(landingNote)}</span>` : ""}</div>`;
}

/** A size's order in words: pieces (when counted in boxes), litres, dollars, cost with customs. Also redrawn alone when a price is typed. */
export function sizeMoneyHtml(l, ctx) {
  const pcs = t("warehouse_pcs_suffix");
  const lf = lineFigures(l, ctx.landing);
  const boxes = l.kind === "pack" && l.pack_size > 1;
  const money = [
    boxes && l.order ? `${whole(l.order)} ${pcs}` : "",
    lf.orderLiters ? `${whole(lf.orderLiters)} L` : "",
    lf.usd != null ? usd(lf.usd) : "",
    lf.landingAmd != null && l.order ? `${lf.landingEstimated ? "≈ " : ""}${amd(lf.landingAmd)}` : "",
  ].filter(Boolean).join(" · ");
  return money || "—";
}

function sizeRowHtml(l, ctx, supplier = "") {
  const pcs = t("warehouse_pcs_suffix");
  const d = t("ps_d");
  const lf = lineFigures(l, ctx.landing);
  const size = l.unit ? normalizeUnitLabel(l.unit) : l.name;
  const out = l.stock_now <= 0;
  const days = (n) => (n != null ? ` · ${whole(n)} ${d}` : "");
  const stockL = lf.stockLiters ? ` (${whole(lf.stockLiters)} L)` : "";
  const boxes = l.kind === "pack" && l.pack_size > 1;
  const qty = boxes ? `${num(l.order / l.pack_size)} ${t("ps_boxes")}` : `${whole(l.order)} ${pcs}`;
  const avg = `${num(salesPer(l.daily_raw ?? l.daily_demand, ctx.per))} ${pcs}`;
  const months = (ctx.months ?? []).length ? (l.months_qty ?? []).map((q) => whole(q)).join(" · ") : "";
  const flags = ctx.flagsOf ? ctx.flagsOf(l) : "";
  return `<div class="pc-size ${l.order > 0 ? "pc-size-chosen" : ctx.builder ? "" : "pc-size-off"}" data-line="${l.product_id}">
    <div class="pc-size-head">
      <span class="inventory-row-size-chip">${escapeHtml(size)}</span>
      ${supplier ? `<span class="pc-size-supplier">${escapeHtml(supplier)}</span>` : ""}
      <span class="pc-size-stock ${out ? "ps-out" : ""}">${escapeHtml(t("ps_have"))} ${whole(l.stock_now)} ${pcs}${stockL}${days(l.days_now)}</span>
    </div>
    ${flags ? `<div class="ps-flags">${flags}</div>` : ""}
    <p class="pc-size-facts muted">
      ${escapeHtml(t("pc_avg"))} ${avg} ${escapeHtml(t(`pc_per_${ctx.per}`))}${l.coming ? ` · ${escapeHtml(t("ps_coming"))} ${whole(l.coming)} ${pcs}` : ""}${l.order ? ` · ${escapeHtml(t("ps_after"))} ${whole(l.after_receiving)} ${pcs}${days(l.days_after_receiving)}` : ""}
    </p>
    ${months ? `<p class="pc-size-months muted"><span>${escapeHtml(t("pc_months_short"))}</span> ${months}</p>` : ""}
    ${l.last_bought ? `<p class="pc-size-last muted">${escapeHtml(t("pc_last_bought").replace("{date}", shortDate(l.last_bought)))}</p>` : ""}
    <div class="pc-size-order">
      <label class="pc-price"><span class="muted">${escapeHtml(t("pc_price"))}</span>
        <input type="number" inputmode="decimal" min="0" step="any" data-price="${l.product_id}" value="${l.cost_usd != null ? Math.round(Number(l.cost_usd) * 10000) / 10000 : ""}" placeholder="0.00" aria-label="${escapeHtml(`${t("pc_price")}: ${l.name}`)}">
      </label>
      ${stepperHtml(l, `<strong>${qty}</strong>`, "pc-stepper")}
    </div>
    <div class="pc-size-foot">
      <span class="pc-size-money">${sizeMoneyHtml(l, ctx)}</span>
      ${l.order !== l.suggested && l.suggested > 0 ? `<button type="button" class="ps-reset" data-reset="${l.product_id}">${escapeHtml(t("pc_suggest").replace("{n}", `${whole(l.suggested)} ${pcs}`))}</button>` : ""}
    </div>
    ${ctx.whyOf ? ctx.whyOf(l) : ""}
  </div>`;
}
