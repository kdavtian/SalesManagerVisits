// Purchases > a supplier card > Supplier scorecard (owner, 2026-12-10, idea 6): the facts to pick a supplier by, over 6 / 12 / 24 months,
// and -- when this supplier's real lead time is far from the one in Settings -- the advice with a one-tap way to the setting
// (data -> decision -> action). Server: GET /api/purchases/scorecard?months= (server/src/products/supplierScorecard.js).
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { icons } from "../../icons.js";
import { activateDialog, escapeHtml, groupDigits, openInfoPopup } from "../../util.js";
import { isAdmin } from "../../state.js";

export const SCORECARD_PERIODS = [6, 12, 24];
const fill = (text, values) => Object.entries(values).reduce((s, [k, v]) => s.split(`{${k}}`).join(String(v)), text);
const pct = (n) => (n == null ? "—" : `${n}%`);
const signed = (n) => (n == null ? "—" : `${n > 0 ? "+" : ""}${n}%`);
const usdPiece = (n) => `$${(Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const usd0 = (n) => `$${Math.round(Number(n) || 0).toLocaleString("en-US")}`;
const days = (n) => `${n} ${t("ps_days")}`;

/** The one line on a supplier card: on time, lead time, price. "" when nothing is known yet. */
export function scoreLineText(sc) {
  if (!sc) return "";
  const bits = [];
  if (sc.tracked) bits.push(`${t("pu_sc_on_time")} ${pct(sc.on_time_pct)}`);
  if (sc.median_lead_days != null) bits.push(days(sc.median_lead_days));
  if (sc.price_change_pct != null) bits.push(`${t("pu_sc_price_short")} ${signed(sc.price_change_pct)}`);
  return bits.join(" · ");
}

/** The lead time advice as HTML (a sentence, why it matters, and the button to the setting for the admin), or "". */
export function adviceHtml(sc) {
  const a = sc?.lead_advice;
  if (!a) return "";
  const text = fill(t("pu_sc_advice"), { setting: a.setting_days, median: a.median_days, n: a.deliveries });
  return `<div class="pu-sc-advice" role="note">
      <p>${escapeHtml(text)} <span class="pu-sc-why">${escapeHtml(t(a.direction === "longer" ? "pu_sc_advice_longer" : "pu_sc_advice_shorter"))}</span></p>
      ${isAdmin() ? `<button type="button" class="btn btn-primary pu-sc-go" data-sc-setting>${t("pu_sc_advice_go")}</button>` : `<p class="muted">${t("pu_sc_advice_admin")}</p>`}
    </div>`;
}

const row = (label, value, sub = "") =>
  `<div class="pu-sc-row"><span>${label}</span><strong>${value}</strong>${sub ? `<span class="muted pu-sc-sub">${escapeHtml(sub)}</span>` : ""}</div>`;
const section = (title, body) => `<h3 class="section-title section-title-tight pu-sc-section">${title}</h3><div class="card pu-sc-card">${body}</div>`;

export function scorecardBodyHtml(sc) {
  if (!sc || (!sc.deliveries && !sc.invoices && !sc.received && sc.price_change_pct == null)) return `<p class="empty-state">${t("pu_sc_none")}</p>`;
  const delivery =
    row(t("pu_sc_lead"), sc.median_lead_days == null ? "—" : days(sc.median_lead_days), sc.deliveries ? fill(t("pu_sc_lead_sub"), { worst: sc.worst_lead_days, n: sc.deliveries }) : t("pu_sc_no_lead")) +
    row(
      t("pu_sc_on_time"),
      pct(sc.on_time_pct),
      sc.tracked ? [fill(t("pu_sc_on_time_sub"), { on: sc.on_time, n: sc.tracked }), sc.late ? fill(t("pu_sc_late_sub"), { d: sc.avg_late_days, w: sc.worst_late_days }) : ""].filter(Boolean).join(" · ") : t("pu_sc_no_dates")
    );
  const receiving = sc.lines_counted
    ? row(t("pu_sc_short"), fill(t("pu_sc_lines_pct"), { p: sc.short_lines_pct }), fill(t("pu_sc_pcs_sub"), { pcs: groupDigits(sc.short_pcs), p: sc.short_pcs_pct, n: sc.lines_counted })) +
      // "Over" only when something came over (a 0 % row is noise; Short always shows, also at 0 %)
      (sc.over_lines ? row(t("pu_sc_over"), fill(t("pu_sc_lines_pct"), { p: sc.over_lines_pct }), fill(t("pu_sc_pcs_sub"), { pcs: groupDigits(sc.over_pcs), p: sc.over_pcs_pct, n: sc.lines_counted })) : "")
    : `<p class="muted pu-sc-empty">${t("pu_sc_no_count")}</p>`;
  const prices =
    sc.price_change_pct == null
      ? `<p class="muted pu-sc-empty">${t("pu_sc_no_price")}</p>`
      : row(t("pu_sc_price"), signed(sc.price_change_pct), fill(t("pu_sc_products"), { n: sc.price_products })) +
        (sc.main_products?.length
          ? `<p class="muted pu-sc-main">${t("pu_sc_main")}</p>` +
            sc.main_products
              .map((m) => `<div class="pu-sc-row pu-sc-product"><span>${escapeHtml(m.name)}</span><strong class="${m.change_pct > 0 ? "pu-sc-up" : m.change_pct < 0 ? "pu-sc-down" : ""}">${signed(m.change_pct)}</strong><span class="muted pu-sc-sub">${usdPiece(m.first_usd)} → ${usdPiece(m.last_usd)}</span></div>`)
              .join("")
          : "");
  const both = sc.excel.match + sc.excel.diff;
  const volume =
    row(t("pu_kpi_invoices"), groupDigits(sc.invoices)) +
    row(t("pu_sc_pcs"), groupDigits(Math.round(sc.pcs))) +
    row(t("pu_kpi_liters"), `${groupDigits(Math.round(sc.liters))} L`) +
    row(t("pu_kpi_usd"), usd0(sc.usd)) +
    row(t("pu_sc_excel"), pct(sc.excel.match_pct), fill(t("pu_sc_excel_sub"), { m: sc.excel.match, n: both, a: sc.excel.app_only, e: sc.excel.excel_only }));
  return section(t("pu_sc_delivery"), delivery) + section(t("pu_sc_receiving"), receiving) + section(t("pu_sc_prices"), prices) + section(t("pu_sc_volume"), volume);
}

/**
 * The sheet of one supplier. `key` = the real supplier's key (lower case), `name` its name, `via` its transporters, `data` the scorecard
 * already loaded (12 months) or null, `onSetting` opens Settings at the lead time.
 */
export function openScorecardSheet({ key, name, via = [], data = null, onSetting }) {
  let months = data?.months ?? 12;
  const cache = new Map(data ? [[data.months, data]] : []);
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet pu-sc-sheet" aria-labelledby="pu-sc-title">
      <button type="button" class="icon-btn sheet-close-x" data-close aria-label="${t("close")}">${icons.close}</button>
      <h2 id="pu-sc-title" class="pu-sc-title">${escapeHtml(name)}<button type="button" class="settings-hint-icon" id="pu-sc-hint" aria-label="${t("more_info")}">!</button></h2>
      <p class="muted pu-sc-kind">${escapeHtml([t("pu_sc_title"), ...(via.length ? [t("pu_via").replace("{name}", () => via.join(", "))] : [])].join(" · "))}</p>
      <div class="pu-chips pu-sc-periods" role="group">${SCORECARD_PERIODS.map((m) => `<button type="button" class="map-filter-chip ${m === months ? "chip-active" : ""}" data-months="${m}" aria-pressed="${m === months}">${fill(t("pu_sc_months"), { n: m })}</button>`).join("")}</div>
      <div id="pu-sc-body"><p class="loading-state" role="status">${t("loading")}</p></div>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  overlay.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", close));
  overlay.querySelector("#pu-sc-hint").addEventListener("click", () => openInfoPopup(`<p>${escapeHtml(t("pu_sc_hint"))}</p>`));
  const body = overlay.querySelector("#pu-sc-body");
  body.addEventListener("click", (e) => {
    if (!e.target.closest("[data-sc-setting]")) return;
    close();
    onSetting?.();
  });
  function paint(d) {
    const sc = d.suppliers?.[key];
    body.innerHTML = adviceHtml(sc) + scorecardBodyHtml(sc);
  }
  let asked = 0;
  async function show() {
    const ask = ++asked;
    if (cache.has(months)) return paint(cache.get(months));
    body.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
    try {
      const d = await api.getSupplierScorecard(months);
      cache.set(months, d);
      if (ask === asked && overlay.isConnected) paint(d);
    } catch (err) {
      if (ask === asked && overlay.isConnected) body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    }
  }
  overlay.querySelectorAll("[data-months]").forEach((b) =>
    b.addEventListener("click", () => {
      months = Number(b.dataset.months);
      overlay.querySelectorAll("[data-months]").forEach((x) => {
        x.classList.toggle("chip-active", x === b);
        x.setAttribute("aria-pressed", String(x === b));
      });
      show();
    })
  );
  show();
  return { close };
}
