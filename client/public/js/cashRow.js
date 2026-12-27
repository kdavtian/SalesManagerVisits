// One line about cash: what, how much, and where a tap leads (the Cash screen's "Your turn" and places, a person's desk on Payments).
import { escapeHtml, formatAmd } from "./util.js";

export function cashRowHtml({ label, sub = "", amd = null, href = "", tone = "", action = "" }) {
  const body = `<span class="cash-row-text"><span class="cash-row-label">${label}</span>${sub ? `<span class="cash-row-sub muted">${sub}</span>` : ""}</span>
    ${amd === null ? "" : `<strong class="cash-row-amd text-amount">${formatAmd(amd)}</strong>`}
    ${action ? `<span class="btn btn-primary btn-sm cash-row-action">${action}</span>` : href ? `<span class="chevron" aria-hidden="true">&#8250;</span>` : ""}`;
  const cls = `cash-row${tone ? ` cash-row-${tone}` : ""}${action ? " cash-row-act" : ""}`;
  return href ? `<button type="button" class="${cls}" data-go="${escapeHtml(href)}">${body}</button>` : `<div class="${cls}">${body}</div>`;
}
