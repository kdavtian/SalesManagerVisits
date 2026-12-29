// "Your turn" on top of Payments (owner, 2026-11-23; until 2026-12-28 on a page of its own): the cash hand-overs that wait for this person, and
// those that came back to them. Nothing waits = nothing is shown. What they hold themselves is in their own card below (views/payments.js).
import { api } from "./api.js";
import { cashRowHtml } from "./cashRow.js";
import { paintCached } from "./firstPaint.js";
import { t } from "./i18n.js";
import { escapeHtml } from "./util.js";
import { state } from "./state.js";
import { correctsCashHandoffs } from "./shared/roles.js";

const fill = (key, vars) => Object.entries(vars).reduce((s, [k, v]) => s.replace(`{${k}}`, () => String(v)), t(key));

/** Draws into `el` (the saved copy at once, then the live answer); onCount(n): how many hand-overs wait for this person. -> first paint. */
export const loadCashTurn = (el, navigate, onCount) =>
  paintCached("cash-turn", () => api.getCashOverview(), (o) => onCount(paintCashTurn(o, el, navigate)));

function paintCashTurn(o, el, navigate) {
  const mine = o.to_confirm.filter((h) => h.mine);
  // admin: hand-overs waiting more than a week are cleaned up together (server money/oldHandoffs.js)
  const old = correctsCashHandoffs(state.user.role) ? o.to_confirm.filter((h) => Date.now() - new Date(h.submitted_at) > 8 * 86400000) : [];
  const rows = [
    ...(old.length ? [cashRowHtml({ label: t("old_title"), sub: escapeHtml(fill("old_n", { n: old.length })), amd: old.reduce((s, h) => s + h.amd, 0), href: "#/cash-handoffs?old=1" })] : []),
    ...mine.map((h) => cashRowHtml({ label: escapeHtml(h.from_name), sub: escapeHtml(fill("cash_turn_count_sub", { n: h.n })), amd: h.amd, href: `#/cash-handoffs/${h.id}`, action: t("cash_turn_count") })),
    ...(o.me.returned ?? []).map((r) =>
      cashRowHtml({ label: r.by_me ? t("cash_turn_taken_back") : escapeHtml(fill("cash_turn_returned", { name: r.by_name ?? "—" })), sub: escapeHtml(r.note ?? ""), amd: r.amd, href: `#/cash-handoffs/${r.id}`, tone: "danger" })
    ),
    ...(o.me.shortfall_amd > 0 ? [cashRowHtml({ label: t("cash_turn_shortfall"), amd: o.me.shortfall_amd, href: "#/cash-handoffs", tone: "danger" })] : []),
  ];
  el.hidden = !rows.length;
  el.innerHTML = rows.length ? `<h2 class="cash-card-title">${t("cash_turn_title")}</h2>${rows.join("")}` : "";
  el.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
  return mine.length;
}
