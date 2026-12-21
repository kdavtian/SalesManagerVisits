// "How this cost was built" (plan step C3, owner 2026-12-20; server products/costHistory.js, GET /api/products/:id/cost-history): opened
// from the product's Cost card. The cost in use, the purchases' average (or "would be ... not used yet" while the company switch is off),
// Excel's figure beside it for 2 months from the first receipt (decision C-3, the server decides), the opening, then one card per receipt
// in the order the goods came in: date, purchase (a link to it for the people who open purchases), pieces, supplier price, each extra
// cost per piece, the landed cost of one piece, the stock before, the average before -> after. A receipt still waiting for its USD rate
// shows its pieces only. The average's changes (why, who, when) are folded under "Changes". The opening ("Start") and its correction (C4)
// are costOpening.js. The server sends unrounded values: rounded
// here, once, to whole AMD. Nothing is calculated here.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { escapeHtml, formatAmd, formatDateTime, formatDayMonth } from "../../util.js";
import { state } from "../../state.js";
import { canManagePurchases } from "../../shared/roles.js";
import { afterSheetStep } from "../../sheetNav.js";
import { sheetShell } from "./costSheet.js";
import { openingHtml, wireOpening } from "./costOpening.js";

const amd = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? "—" : formatAmd(Math.round(Number(v))));
const pieces = (v) => `${Number(v).toLocaleString("en-US", { maximumFractionDigits: 3 })} ${t("pcs_short")}`;
const day = (iso) => (iso ? formatDayMonth(new Date(`${String(iso).slice(0, 10)}T00:00:00`), { year: true }) : "");
// products.landing_source -> the Cost card's source word
const SOURCE_WORD = { workbook: "pc_src_excel", calculated: "pc_src_calculated", estimated: "pc_src_estimated", purchases: "pc_src_purchases", opening: "pc_src_opening" };
const sourceWord = (s) => t(SOURCE_WORD[s] ?? "pc_src_excel");
// excel_beside_until is the first day Excel's figure is gone: the text names the last day it is shown ("until 14 Dec", inclusive)
const dayBefore = (iso) => {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`);
  d.setDate(d.getDate() - 1);
  return formatDayMonth(d, { year: true });
};
// the parts per piece rounded one by one need not add up to the landed cost rounded once: then a muted line says so
const roundsApart = (l) => {
  const parts = Object.entries(l.parts ?? {}).filter(([k]) => !(k === "import_vat" && l.import_vat_excluded));
  const sum = Math.round(Number(l.supplier_unit_amd) || 0) + parts.reduce((a, [, v]) => a + Math.round(Number(v)), 0);
  return sum !== Math.round(Number(l.landed_unit_amd));
};
const row = (label, value, cls = "") =>
  `<div class="pch-row${cls ? ` ${cls}` : ""}"><span class="pch-label">${label}</span><span class="pch-value">${value}</span></div>`;

function averageText(l) {
  if (l.avg_before === null || l.avg_before === undefined) {
    return t(l.applied ? "pcost_avg_first" : "pcost_avg_first_would").replace("{after}", amd(l.avg_after));
  }
  return t(l.applied ? "pcost_avg" : "pcost_avg_would").replace("{before}", amd(l.avg_before)).replace("{after}", amd(l.avg_after));
}

function purchaseHtml(l) {
  const text = `${l.invoice_no}${l.supplier_name ? ` · ${l.supplier_name}` : ""}`;
  if (!canManagePurchases(state.user?.role)) return `<span class="pch-purchase">${escapeHtml(text)}</span>`;
  return `<a class="pch-purchase pch-link" href="#/purchases?open=${Number(l.invoice_id)}" data-pch-purchase>${escapeHtml(text)}</a>`;
}

function layerHtml(l, i) {
  const head = `<div class="pch-layer-head"><span class="pch-layer-no">${i + 1}</span><span class="pch-layer-title"><strong>${escapeHtml(day(l.posted_on))}</strong>${purchaseHtml(l)}</span></div>`;
  if (l.pending) {
    return `<li class="pch-layer pch-layer-pending" data-pch-layer="pending">${head}
      <p class="pch-pending" role="note">${escapeHtml(t("pch_pending"))}</p>
      ${row(escapeHtml(t("pch_qty")), escapeHtml(pieces(l.qty)))}
      ${row(escapeHtml(t("pch_stock_before")), escapeHtml(pieces(l.stock_before)))}
      <p class="muted pch-small">${escapeHtml(t("pch_pending_note"))}</p>
    </li>`;
  }
  const parts = Object.entries(l.parts ?? {}).map(([kind, v]) => {
    const out = kind === "import_vat" && l.import_vat_excluded;
    return row(`${escapeHtml(t(`pcost_kind_${kind}`))}${out ? ` <small class="muted">(${escapeHtml(t("pcost_vat_excluded"))})</small>` : ""}`, amd(v), `pch-indent${out ? " pch-out" : ""}`);
  });
  return `<li class="pch-layer" data-pch-layer="${l.applied ? "applied" : "shadow"}">${head}
    ${row(escapeHtml(t("pch_qty")), escapeHtml(pieces(l.qty)))}
    <p class="pch-per muted">${escapeHtml(t("pcost_per_piece"))}</p>
    ${row(escapeHtml(t("pcost_supplier_price")), amd(l.supplier_unit_amd), "pch-indent")}
    ${parts.join("")}
    ${row(`<strong>${escapeHtml(t("pcost_landed_title"))}</strong>`, `<strong data-pch-landed>${amd(l.landed_unit_amd)}</strong>`, "pch-total")}
    ${roundsApart(l) ? `<p class="muted pch-small" data-pch-rounded>${escapeHtml(t("pch_rounded"))}</p>` : ""}
    ${row(escapeHtml(t("pch_stock_before")), escapeHtml(pieces(l.stock_before)))}
    <p class="pch-avg${l.applied ? "" : " muted"}" data-pch-avg>${escapeHtml(averageText(l))}</p>
  </li>`;
}

function summaryHtml(h) {
  const lines = [];
  if (h.used) {
    lines.push(row(escapeHtml(t("pch_in_use")), `<strong data-pch-in-use>${amd(h.landing_amd)}</strong> <span class="muted">${escapeHtml(sourceWord("purchases"))}</span>`));
    if (h.excel_beside_amd) {
      lines.push(`<p class="muted pch-small" data-pch-excel>${escapeHtml(t("pch_excel_until").replace("{amd}", amd(h.excel_beside_amd)).replace("{date}", dayBefore(h.excel_beside_until)))}</p>`);
    }
  } else {
    lines.push(row(escapeHtml(t("pch_in_use")), `<strong data-pch-in-use>${amd(h.landing_amd)}</strong> <span class="muted">${escapeHtml(sourceWord(h.landing_source))}</span>`));
    if (h.average_amd !== null && h.average_amd !== undefined) {
      lines.push(`<p class="pch-would" data-pch-would>${escapeHtml(t("pch_would_be").replace("{amd}", amd(h.average_amd)))}</p>`);
    }
    if (h.layers.length) lines.push(`<p class="muted pch-small" role="note" data-pch-shadow>${escapeHtml(t(h.on ? "pch_not_priced" : "pch_shadow"))}</p>`);
  }
  return `<div class="pch-summary">${lines.join("")}</div>`;
}

function changesHtml(changes) {
  if (!changes?.length) return "";
  return `<details class="pch-changes" data-pch-changes>
    <summary>${escapeHtml(t("pch_changes").replace("{n}", String(changes.length)))}</summary>
    <ul class="pch-change-list">${changes
      .map(
        (c) => `<li>
          <div class="pch-row"><span class="pch-label">${escapeHtml(t(`pch_reason_${c.reason}`))}${c.invoice_no ? ` <small class="muted">${escapeHtml(c.invoice_no)}</small>` : ""}</span>
            <span class="pch-value">${amd(c.avg_before)} → <strong>${amd(c.avg_after)}</strong></span></div>
          <div class="muted pch-small">${escapeHtml(formatDateTime(c.changed_at, { year: true }))} · ${escapeHtml(c.changed_by_name ?? t("pch_by_app"))}${c.applied ? "" : ` · ${escapeHtml(t("pch_not_used"))}`}</div>
        </li>`
      )
      .join("")}</ul>
  </details>`;
}

export function costHistoryHtml(h) {
  if (!h.layers.length) {
    return `${summaryHtml(h)}<p class="pch-empty" data-pch-empty>${escapeHtml(t("pch_empty"))}</p>${openingHtml(h)}${changesHtml(h.changes)}`;
  }
  return `${summaryHtml(h)}
    ${openingHtml(h)}
    <h3 class="pch-sub">${escapeHtml(t("pch_receipts").replace("{n}", String(h.layers.length)))}</h3>
    <ol class="pch-layers">${h.layers.map(layerHtml).join("")}</ol>
    ${changesHtml(h.changes)}`;
}

/**
 * Opens the sheet for one product ({ id, name }); reads the ledger when it opens (offline: the last copy, api/core.js).
 * onChanged(): after a corrected opening is saved (it can move the landing cost): the page behind reads the product again (Codex, C4).
 */
export function openCostHistorySheet(product, { onChanged } = {}) {
  const { overlay, close } = sheetShell(
    t("pch_title"),
    `<p class="muted pch-small pch-product">${escapeHtml(product.name ?? "")}</p><div class="pcost-sheet-scroll pch-body" aria-busy="true"><p class="loading-state" role="status">${escapeHtml(t("loading"))}</p></div>`,
    { extraClass: "pch-sheet" }
  );
  const body = overlay.querySelector(".pch-body");
  const render = (h) => {
    body.innerHTML = costHistoryHtml(h);
    body.removeAttribute("aria-busy");
    // the purchase opens on the Purchases screen: this sheet closes first (Back then returns to the product)
    // (sheetNav.js afterSheetStep: the sheet's history step goes back first, so it never undoes the new page)
    body.querySelectorAll("[data-pch-purchase]").forEach((a) =>
      a.addEventListener("click", (e) => {
        e.preventDefault();
        const href = a.getAttribute("href");
        close();
        afterSheetStep(() => (location.hash = href));
      })
    );
    // C4: "Correct" the opening (admin, CEO, accountant): the server sends the sheet again with the chain replayed from it
    wireOpening(body, h, product.id, (next) => {
      if (!overlay.isConnected) return;
      render(next);
      body.querySelector("[data-pch-opening]")?.scrollIntoView({ block: "nearest" });
      onChanged?.();
    });
  };
  api
    .getProductCostHistory(product.id)
    .then((h) => {
      if (!overlay.isConnected) return;
      render(h);
    })
    .catch(() => {
      if (!overlay.isConnected) return;
      body.innerHTML = `<p class="muted">${escapeHtml(t("pch_unavailable"))}</p>`;
      body.removeAttribute("aria-busy");
    });
  return { overlay, close };
}
