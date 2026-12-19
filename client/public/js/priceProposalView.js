// The comparison of a price proposal (plan step B6) as the approver reads it on the request card (views/requests.js) and the proposer
// under each box of the sheet (priceProposalSheet.js): one row per price, old -> new, margin / markup on the landing cost and on the net
// cost, red below the net cost. Its own small module: the request card loads it without the calculator's cost model.
import { t } from "./i18n.js";
import { escapeHtml, formatAmd } from "./util.js";

const LABEL = { unit_price_amd: "pp_f_unit", bronze_price_amd: "pp_f_bronze", silver_price_amd: "pp_f_silver", gold_price_amd: "pp_f_gold", retail_price_amd: "pp_f_retail" };
export const amd = (v) => (v === null || v === undefined ? "—" : formatAmd(Math.round(Number(v))));
const pct = (v) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : `${(v * 100).toFixed(1)}%`);
export const proposalFieldLabel = (field) => t(LABEL[field] ?? field);

// The figures under one price, named (plan step B6 review): "On landing: Margin 44.4% · Markup 80.0%", then the net cost with its own.
const ratios = (margin, markup, below) =>
  `<span class="pp-ratio">${escapeHtml(t("pp_margin"))} <b class="${below ? "pp-neg" : ""}">${pct(margin)}</b></span> · <span class="pp-ratio">${escapeHtml(t("pp_markup"))} <b class="${below ? "pp-neg" : ""}">${pct(markup)}</b></span>`;
export function figuresHtml(r) {
  const landing = r.landing ? `<span class="pp-fig">${escapeHtml(t("pp_on_landing"))}: ${ratios(r.landing_margin, r.landing_markup, r.landing_margin < 0)}</span>` : "";
  const net =
    r.net_cost !== null
      ? `<span class="pp-fig">${escapeHtml(t("net_cost"))} ${escapeHtml(amd(r.net_cost))}: ${ratios(r.net_margin, r.net_markup, r.below_net_cost)}</span>`
      : `<span class="pp-fig muted">${escapeHtml(t("pp_no_cost"))}</span>`;
  return `<span class="pp-figs">${landing}${net}</span>${r.below_net_cost ? `<span class="pp-below" role="note">${escapeHtml(t("pp_below_net"))}</span>` : ""}`;
}

/** The comparison as the approver reads it (read-only): one row per price, old -> new and the figures. */
export function proposalComparisonHtml(rows) {
  return `<p class="pp-legend muted">${escapeHtml(t("pp_legend"))}</p>
    <ul class="pp-rows">${rows
      .map(
        (r) => `<li class="pp-row${r.below_net_cost ? " pp-row-below" : ""}${r.changed ? "" : " pp-row-same"}">
          <span class="pp-name">${escapeHtml(proposalFieldLabel(r.field))}</span>
          <span class="pp-values">${r.changed ? `<span class="pp-old">${escapeHtml(amd(r.old))}</span> <span aria-hidden="true">→</span><span class="visually-hidden">${escapeHtml(t("pp_becomes"))}</span> <b class="pp-new">${escapeHtml(amd(r.new))}</b>` : `<span class="pp-same">${escapeHtml(amd(r.new))} · ${escapeHtml(t("pp_unchanged"))}</span>`}</span>
          ${figuresHtml(r)}
        </li>`
      )
      .join("")}</ul>`;
}
