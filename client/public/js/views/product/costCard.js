// The product page's "Cost" card (owner, 2026-12-18; docs/data-simplification-plan.md step B3; server products/productCost.js): the landing
// cost of one piece as a big number with where it comes from (Excel / Calculated / Estimated / Purchases: the moving average of the
// product's purchases, plan step C2, with Excel's own figure beside it), a tap shows how
// it is built (purchase price, freight, duties, excise, import VAT, clearance, other) and the net cost at the default wholesale price with
// its parts; the people who may edit the product change the purchase figures here with a live preview, saved through the product's own
// edit (PATCH /products/:id: one writer, the "from Excel" lock, the landing recalculation); the history says who changed what, when.
// Every number comes from the server (the same maths as every list and check): this file calculates nothing.
// Offline: the last copy of the card is shown (api/core.js offline copies), read only.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { escapeHtml, formatAmd, formatDateTime, groupDigits, showToast } from "../../util.js";
import { icons } from "../../icons.js";
import { inputErrorText, openCostCalculator } from "../../costCalculator.js";
import { applyExcelLock, excelLockHintHtml, excelLockTagHtml, isExcelLocked, wireExcelLockHint, withoutExcelLocked } from "../../excelLock.js";
import { INPUT_LIMITS, checkNumberInput, litersOfUnit, parseDecimal } from "../../costModel.js";
import { sheetShell } from "./costSheet.js";
import { openCostHistorySheet } from "./costHistorySheet.js";

// source -> chip style; the chip always carries its word too (never colour alone)
// opening: a corrected opening of the cost ledger put back by the switch off (plan step C4)
const SOURCE_BADGE = { purchases: "badge-accent", excel: "badge-info", calculated: "badge-success", estimated: "badge-warning", opening: "badge-info", none: "badge-neutral" };
const SOURCE_OF_STORED = { workbook: "excel", calculated: "calculated", estimated: "estimated", purchases: "purchases", opening: "opening" };
const PART_LABEL = {
  cost: "cc_row_cost", tLegal: "cc_row_tlegal", tReal: "cc_row_treal", eco: "cc_row_eco", customs: "cc_row_customs", excise: "cc_row_excise",
  vat: "cc_row_vat", handling: "cc_row_handling", other: "cc_row_other",
};
// the cost inputs as the card and the edit show them: label, how a value is written, the input's keyboard
const INPUTS = [
  { field: "pack_cost_usd", label: "pa_pack_cost_usd", fmt: (v) => `$${Number(v).toFixed(2)}`, mode: "decimal" },
  { field: "items_per_pack", label: "pa_items_per_pack", fmt: (v) => groupDigits(v), mode: "numeric" },
  { field: "pack_netto_kg", label: "pa_pack_kg", fmt: (v) => `${Number(v)}`, mode: "decimal" },
  { field: "size_l", label: "pa_size_l", fmt: (v) => `${Number(v)}`, mode: "decimal" },
];
const INPUT_OF = Object.fromEntries(INPUTS.map((i) => [i.field, i]));
const amd = (v) => (v == null ? "—" : formatAmd(Math.round(Number(v))));
// a figure the server already gave in whole AMD (the parts and their totals, the net cost): shown as given, never rounded again, so the
// parts on screen add up to the total under them (productCost.js wholeParts)
const positive = (v) => Number.isFinite(Number(v)) && Number(v) > 0;
const whole = (v) => (v == null ? "—" : formatAmd(Number(v)));
const row = (label, value, { cls = "", sub = "" } = {}) =>
  `<div class="pd-row ${cls}"><span class="muted pcost-label">${label}${sub ? ` <small>${sub}</small>` : ""}</span><span class="pd-amount">${value}</span></div>`;

export function sourceChipHtml(source) {
  const s = SOURCE_BADGE[source] ? source : "none";
  const word = t(`pc_src_${s}`);
  return `<span class="badge ${SOURCE_BADGE[s]} pcost-chip" role="img" aria-label="${escapeHtml(t("pc_src_label").replace("{source}", word))}">${escapeHtml(word)}</span>`;
}

function reasonsHtml(d) {
  if (!d.estimated_reasons?.length) return "";
  const title = t(d.source === "estimated" ? "pc_reason_title_est" : "pc_reason_title_none");
  return `<p class="pcost-note pcost-note-warn" role="note">${escapeHtml(title)} ${escapeHtml(d.estimated_reasons.map((r) => t(`pc_reason_${r}`)).join("; "))}</p>`;
}

function staleHtml(d) {
  if (!d.stale) return "";
  return `<p class="pcost-note pcost-note-warn" role="note">${icons.warning}<span>${escapeHtml(t("pc_stale").replace("{stored}", amd(d.stored_landing_amd)).replace("{now}", amd(d.recalculated_amd)))}</span></p>`;
}

function partsHtml(b, rate) {
  return `${b.parts
    .map((p) => row(escapeHtml(t(PART_LABEL[p.part])), whole(p.amd), { sub: p.usd ? `$${p.usd.toFixed(2)}` : "", cls: p.amd ? "" : "pcost-zero" }))
    .join("")}
    ${row(`<strong>${escapeHtml(t("landing_cost"))}</strong>`, `<strong>${whole(b.amd)}</strong>`, { cls: "pcost-total" })}
    <p class="muted pcost-small">${escapeHtml(t("pc_usd_rate").replace("{rate}", String(rate)))}</p>`;
}

function inputsHtml(d) {
  return INPUTS.map((i) => {
    const v = d.inputs?.[i.field];
    const lock = (d.excel_locked ?? []).includes(i.field) ? excelLockTagHtml() : "";
    return row(`${escapeHtml(t(i.label))}${lock}`, v == null ? "—" : escapeHtml(i.fmt(v)));
  }).join("");
}

function netHtml(net) {
  if (!net || net.basis === "none") return `<p class="muted pcost-small">${escapeHtml(t("pc_net_none"))}</p>`;
  if (net.commission == null) {
    // no selling price to take commissions or taxes from: the net cost is the landing cost (discountPolicy.js netCostAtPrice)
    return `${row(escapeHtml(t("pc_net_no_price")), whole(net.net))}${net.net_margin_pct != null ? row(escapeHtml(t("pc_net_margin")), `${net.net_margin_pct}%`) : ""}`;
  }
  const tier = t(net.price_kind === "silver" ? "col_silver" : net.price_kind === "bronze" ? "col_bronze" : "pc_tier_unit");
  const itemLabel = (i) => escapeHtml(i.labelKey ? t(i.labelKey) : (i.label ?? ""));
  const vatLabel = t(net.mode === "payer" ? "cc_row_vat_state" : "cc_row_vattax");
  return `<h4 class="pcost-sub">${escapeHtml(t("pc_net_title").replace("{tier}", tier).replace("{price}", amd(net.price)))}</h4>
    ${row(escapeHtml(t("landing_cost")), whole(net.landing))}
    ${row(escapeHtml(t("pc_net_commission").replace("{pct}", String(Math.round(net.commission_pct * 100) / 100))), whole(net.commission))}
    ${net.overhead_items.filter((i) => i.amount).map((i) => row(itemLabel(i), whole(i.amount), { cls: "pcost-indent" })).join("")}
    ${row(escapeHtml(vatLabel), whole(net.vat_tax))}
    ${row(escapeHtml(t("cc_row_ptax")), whole(net.ptax))}
    ${row(`<strong>${escapeHtml(t("pc_net_total"))}</strong>`, `<strong>${whole(net.net)}</strong>`, { cls: "pcost-total" })}
    ${net.net_margin_pct != null ? row(escapeHtml(t("pc_net_margin")), `${net.net_margin_pct}%`) : ""}`;
}

function comparisonHtml(d) {
  const c = d.comparison;
  if (!c) return "";
  const why = t(`pc_cmp_${c.reason}`).replace("{pct}", String(Math.round((c.outlier_share ?? 0.2) * 100)));
  return `<h4 class="pcost-sub">${escapeHtml(t("pc_comparison"))}</h4>
    <p class="muted pcost-small">${escapeHtml(why)}</p>
    ${partsHtml(c, d.usd_rate)}`;
}

/** The history list (newest first): when, who, what: old -> new. */
export function historyHtml(rows) {
  if (!rows?.length) return `<p class="muted">${escapeHtml(t("pc_history_empty"))}</p>`;
  const value = (field, v) => (v == null ? "—" : field === "landing_cost_amd" ? amd(v) : INPUT_OF[field] ? INPUT_OF[field].fmt(v) : String(v));
  return `<ul class="pcost-history">${rows
    .map((r) => {
      const what = r.field === "landing_cost_amd" ? t("landing_cost") : t(INPUT_OF[r.field]?.label ?? r.field);
      return `<li>
        <div class="pcost-h-what"><span>${escapeHtml(what)}</span> <span class="pcost-h-change">${escapeHtml(value(r.field, r.old_value))} → <strong>${escapeHtml(value(r.field, r.new_value))}</strong></span></div>
        <div class="muted pcost-small">${escapeHtml(formatDateTime(r.changed_at, { year: true }))} · ${escapeHtml(r.changed_by_name ?? t(`pc_hsrc_${r.source}`))}${r.changed_by_name ? ` · ${escapeHtml(t(`pc_hsrc_${r.source}`))}` : ""}</div>
      </li>`;
    })
    .join("")}</ul>`;
}

/**
 * The card for one product. Requested at once (beside the product's own request), painted into its slot when it lands.
 * product = the product as GET /products/:id gives it (for the first paint and the calculator). -> { html(), load(paint), wire(container, { onSaved }) }
 */
export function productCostSection(product) {
  let data = null;
  let failed = false;
  let open = false;
  const request = api.getProductCost(product.id).catch(() => {
    failed = true;
    return null;
  });

  function html() {
    const d = data;
    const landing = d ? d.landing_whole_amd : Number(product.landing_cost_amd) > 0 ? Math.round(Number(product.landing_cost_amd)) : null;
    // the pack figures the old card showed, kept in one compact line while the card is closed
    const fig = d?.inputs ?? product;
    const figures = [
      positive(fig.items_per_pack) ? `${t("pa_items_per_pack")}: ${groupDigits(Number(fig.items_per_pack))}` : "",
      positive(fig.pack_netto_kg) ? `${t("pa_pack_kg")}: ${Number(fig.pack_netto_kg)}` : "",
      positive(fig.pack_cost_usd) ? `${t("pa_pack_cost_usd")}: $${Number(fig.pack_cost_usd).toFixed(2)}` : "",
    ].filter(Boolean);
    const source = d ? d.source : landing ? (SOURCE_OF_STORED[product.landing_source] ?? "none") : "none";
    // a landing cost from purchases (plan step C2) shows Excel's own figure beside it for 2 months from the product's first in-app receipt
    // (owner decision C-3; the server decides: products/costHistory.js excelBeside). Nothing before the card's data is in: an old figure
    // that then disappears would only flicker.
    const excelAmd = source === "purchases" && d ? (d.excel_beside_amd ?? null) : null;
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    // nothing to edit while the Excel sync is in charge of every figure (each row shows "from Excel")
    const canEdit = Boolean(d?.can_edit) && INPUTS.some((i) => !(d.excel_locked ?? []).includes(i.field));
    const detailId = `pcost-detail-${product.id}`;
    return `<section class="card pd-card pcost-card" aria-labelledby="pcost-title">
      <div class="pcost-head"><h3 class="pd-card-title" id="pcost-title">${escapeHtml(t("pc_title"))}</h3>${sourceChipHtml(source)}</div>
      <button type="button" class="pcost-main" id="pcost-toggle" aria-expanded="${open}" aria-controls="${detailId}" ${d ? "" : "disabled"}>
        <span class="pcost-main-text"><span class="muted pcost-label">${escapeHtml(t("pc_landing_per_piece"))}</span><span class="pcost-amount">${whole(landing)}</span>${excelAmd ? `<span class="pcost-excel" data-pcost-excel>${escapeHtml(t("pc_excel_beside").replace("{amd}", amd(excelAmd)))}</span>` : ""}</span>
        <span class="pcost-main-more">${escapeHtml(t(open ? "pc_hide_breakdown" : "pc_show_breakdown"))}<span class="pcost-chev ${open ? "pcost-chev-open" : ""}" aria-hidden="true">${icons.chevronDown}</span></span>
      </button>
      ${d ? `<button type="button" class="pcost-built" id="pcost-built" data-pcost-built><span>${escapeHtml(t("pch_open"))}</span><span class="pcost-built-chev" aria-hidden="true">${icons.chevronRight}</span></button>` : ""}
      ${d ? staleHtml(d) + reasonsHtml(d) : failed ? `<p class="muted pcost-small">${escapeHtml(t("pc_unavailable"))}</p>` : ""}
      <div class="pcost-detail" id="${detailId}" ${open && d ? "" : "hidden"}>
        ${
          d
            ? `<h4 class="pcost-sub">${escapeHtml(t("pc_inputs"))}</h4>${inputsHtml(d)}
               ${d.breakdown ? `<h4 class="pcost-sub">${escapeHtml(t("pc_parts"))}</h4>${partsHtml(d.breakdown, d.usd_rate)}` : ""}
               ${comparisonHtml(d)}
               ${(d.notes ?? []).map((n) => `<p class="muted pcost-small">${escapeHtml(t(`pc_note_${n}`))}</p>`).join("")}
               ${netHtml(d.net)}`
            : ""
        }
      </div>
      ${product.supplier_name ? row(escapeHtml(t("pa_supplier")), escapeHtml(product.supplier_name)) : ""}
      ${!open && figures.length ? `<p class="muted pcost-small pcost-figures">${escapeHtml(figures.join(" · "))}</p>` : ""}
      ${!open && d?.net?.net != null ? row(escapeHtml(t("net_cost")), whole(d.net.net)) : !d && Number(product.net_cost_amd) > 0 ? row(escapeHtml(t("net_cost")), amd(product.net_cost_amd)) : ""}
      ${!open && d?.net?.net_margin_pct != null ? row(escapeHtml(t("pc_net_margin")), `${d.net.net_margin_pct}%`) : ""}
      ${offline && canEdit ? `<p class="muted pcost-small">${escapeHtml(t("pc_offline"))}</p>` : ""}
      <div class="pcost-actions">
        ${canEdit ? `<button type="button" class="btn btn-sm btn-has-icon" id="pcost-edit" ${offline ? "disabled" : ""}>${icons.pencil}<span>${escapeHtml(t("pc_edit"))}</span></button>` : ""}
        ${d ? `<button type="button" class="btn btn-sm btn-has-icon" id="pcost-history">${icons.history}<span>${escapeHtml(t("pc_history"))}${d.history?.length ? ` (${d.history.length})` : ""}</span></button>` : ""}
        <button type="button" class="btn btn-sm btn-has-icon" id="pd-calc-btn">${icons.calculator}<span>${escapeHtml(t("cc_open"))}</span></button>
      </div>
    </section>`;
  }

  async function load(paint) {
    data = await request;
    paint();
  }

  function wire(container, { onSaved } = {}) {
    const slot = container.querySelector("#pd-cost");
    if (!slot) return;
    const repaint = (focusId) => {
      slot.innerHTML = html();
      wire(container, { onSaved });
      if (focusId) slot.querySelector(`#${focusId}`)?.focus();
    };
    slot.querySelector("#pcost-toggle")?.addEventListener("click", () => {
      open = !open;
      repaint("pcost-toggle");
    });
    slot.querySelector("#pd-calc-btn")?.addEventListener("click", () => openCostCalculator({ product }));
    slot.querySelector("#pcost-history")?.addEventListener("click", () => openHistorySheet(data?.history ?? []));
    // a save in either sheet: the page reads the product again and draws a fresh card (onSaved); alone, the card reads itself again
    const refresh = async (saved) => {
      if (onSaved) return onSaved(saved);
      data = (await api.getProductCost(product.id).catch(() => null)) ?? data;
      repaint("pcost-toggle");
    };
    // C4: a corrected opening can move the landing cost (switch on): the card, net cost and calculator follow (Codex review)
    slot.querySelector("#pcost-built")?.addEventListener("click", () => openCostHistorySheet(product, { onChanged: () => refresh() }));
    slot.querySelector("#pcost-edit")?.addEventListener("click", () => openCostEditSheet(product, data, { onSaved: refresh }));
  }

  return { html: () => `<div id="pd-cost">${html()}</div>`, load, wire };
}

function openHistorySheet(rows) {
  sheetShell(t("pc_history_title"), `<div class="pcost-sheet-scroll">${historyHtml(rows)}</div>`);
}


/** The purchase figures, editable by the product's editors; the preview shows the landing cost a save would store. */
function openCostEditSheet(product, d, { onSaved } = {}) {
  const record = { excel_locked: d.excel_locked ?? [] };
  const { overlay, close } = sheetShell(
    t("pc_edit_title"),
    `<form id="pcost-form" class="pcost-sheet-scroll" novalidate>
      ${INPUTS.map(
        (i) => `<label>${escapeHtml(t(i.label))}<input name="${i.field}" inputmode="${i.mode}" autocomplete="off" value="${d.inputs?.[i.field] != null ? escapeHtml(String(Number(d.inputs[i.field]))) : ""}" placeholder="${escapeHtml(t("pa_optional"))}" aria-describedby="pcost-err-${i.field}" /><small class="form-error pcost-in-err" id="pcost-err-${i.field}" role="alert" hidden></small></label>`
      ).join("")}
      ${excelLockHintHtml(record)}
      <div class="pcost-preview" aria-live="polite">
        <h4 class="pcost-sub">${escapeHtml(t("pc_preview"))}</h4>
        <div id="pcost-preview-body">${row(escapeHtml(t("landing_cost")), whole(d.landing_whole_amd))}</div>
      </div>
      <p class="form-error" id="pcost-error" hidden></p>
      <div class="sheet-actions">
        <button type="button" class="btn" data-close>${escapeHtml(t("cancel"))}</button>
        <button type="submit" class="btn btn-primary" id="pcost-save">${escapeHtml(t("save"))}</button>
      </div>
    </form>`
  );
  const form = overlay.querySelector("#pcost-form");
  applyExcelLock(form, record, Object.fromEntries(INPUTS.map((i) => [`[name="${i.field}"]`, i.field])));
  wireExcelLockHint(form);
  const errorEl = overlay.querySelector("#pcost-error");
  const previewEl = overlay.querySelector("#pcost-preview-body");
  const saveBtn = overlay.querySelector("#pcost-save");
  // each figure checked against the limits the server keeps too (costModel.js INPUT_LIMITS, plan step B4); a wrong one is named under its
  // field. Empty = no value (a product without litres, a filter or merch, needs none). Only changed figures are checked.
  let bad = false;
  const values = () => {
    bad = false;
    const out = {};
    for (const i of INPUTS.filter((x) => !isExcelLocked(record, x.field))) {
      const input = form.querySelector(`[name="${i.field}"]`);
      const stored = d.inputs?.[i.field] == null ? null : Number(d.inputs[i.field]);
      let r = checkNumberInput(input.value, INPUT_LIMITS[i.field]);
      // an untouched value is never refused: an old or Excel figure outside today's limits must not block saving the others
      if (r.error && stored !== null && parseDecimal(input.value) === stored) r = { value: stored, error: null };
      const err = overlay.querySelector(`#pcost-err-${i.field}`);
      err.textContent = inputErrorText(r.error, INPUT_LIMITS[i.field]);
      err.hidden = !r.error;
      input.setCustomValidity(err.textContent); // app.js clears aria-invalid on every input of a valid field
      input.toggleAttribute("aria-invalid", Boolean(r.error));
      if (r.error) input.setAttribute("aria-describedby", err.id);
      if (r.error) bad = true;
      out[i.field] = r.value;
    }
    return out;
  };
  const invalid = () => bad;
  let seq = 0;
  let timer = null;
  const fail = (text) => {
    errorEl.textContent = text;
    errorEl.hidden = !text;
  };
  function askPreview() {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const v = values();
      if (invalid()) return fail(t("pa_number_invalid"));
      fail("");
      const mine = ++seq;
      try {
        const p = await api.previewProductCost(product.id, v);
        if (mine !== seq) return; // an older answer than the last thing typed
        const same = (p.landing_whole_amd ?? null) === (d.landing_whole_amd ?? null) && p.source === d.source;
        previewEl.innerHTML = `
          <div class="pd-row"><span class="muted pcost-label">${escapeHtml(t("landing_cost"))} ${sourceChipHtml(p.source)}</span>
            <span class="pd-amount">${same ? whole(p.landing_whole_amd) : `<span class="muted">${whole(d.landing_whole_amd)}</span> → <strong>${whole(p.landing_whole_amd)}</strong>`}</span></div>
          ${same ? `<p class="muted pcost-small">${escapeHtml(t("pc_preview_same"))}</p>` : ""}
          ${reasonsHtml(p)}
          ${p.net?.net != null ? row(escapeHtml(t("net_cost")), whole(p.net.net)) : ""}`;
      } catch {
        // offline or slow: the figure is calculated again on save
      }
    }, 300);
  }
  form.addEventListener("input", askPreview);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const v = values();
    if (invalid()) return fail(t("pa_number_invalid"));
    // only what changed (an untouched figure is not written again: the history, the Excel lock)
    const changes = withoutExcelLocked(record, Object.fromEntries(Object.entries(v).filter(([field, n]) => (n ?? null) !== (d.inputs?.[field] ?? null))));
    // the unit text follows a changed size for a product sold by the litre, as in the product's edit card ("4L")
    if (changes.size_l !== undefined && changes.size_l !== null && litersOfUnit(product.unit) > 0) changes.unit = `${changes.size_l}L`;
    if (!Object.keys(changes).length) return close();
    saveBtn.disabled = true;
    try {
      const saved = await api.updateProduct(product.id, changes);
      close();
      showToast(t("pc_saved"));
      onSaved?.(saved);
    } catch (err) {
      fail(err.message);
      saveBtn.disabled = false;
    }
  });
  form.querySelector("input:not([disabled])")?.focus();
}
