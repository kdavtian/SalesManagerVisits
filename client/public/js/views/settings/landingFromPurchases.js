// Settings > Finance > "Landed cost from purchases" (plan step C2, owner 2026-12-20; server products/costLayers.js): the company switch of
// the cost ledger. Off (the default): every purchase that arrives is counted in the shadow and its sheet says what it WOULD do to the
// product's average; product costs stay Excel's or the formula's. On: the products with purchases take the moving average as their landed
// cost (Excel's figure stays beside it). The section shows what the ledger holds and, before turning on, how many costs change.
// Admin, CEO and accountant (roles.js canEditCostModel, the server checks the same rule). Every change asks first.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { activateDialog, escapeHtml, formatAmd, formatDateDMY, formatDateTime, openInfoPopup, yerevanToday } from "../../util.js";

const amd = (v) => (v === null || v === undefined ? "—" : formatAmd(Math.round(Number(v))));

/** The row's short state: "Off · counted in the shadow" or "On since 20.12.2026". */
export function landingFromPurchasesValue(s) {
  return s?.on ? t("lfp_row_on").replace("{d}", s.since ? formatDateDMY(s.since) : "") : t("lfp_row_off");
}

export async function renderLandingFromPurchases(container, { onChanged } = {}) {
  container.innerHTML = `<p class="muted">${t("loading")}</p>`;
  let data;
  const load = async () => {
    try {
      data = await api.getLandingFromPurchases();
    } catch (err) {
      container.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }
    paint();
  };

  function productRow(p) {
    const name = [p.brand, p.name, p.unit].filter(Boolean).join(" ");
    const desc = [p.excel_amd ? t("lfp_excel").replace("{amd}", amd(p.excel_amd)) : "", t("lfp_receipts").replace("{n}", p.layers)].filter(Boolean).join(" · ");
    // each amount stays on one line; a narrow phone breaks after the arrow
    const num = (v) => `<span class="lfp-num">${escapeHtml(amd(v))}</span>`;
    const change = data.on ? num(p.average_amd) : `${num(p.landing_now)} → ${num(p.average_amd)}`;
    return `<div class="exs-row lfp-row"><div class="exs-text"><span class="exs-name">${escapeHtml(name)}</span><span class="exs-desc muted">${escapeHtml(desc)}</span></div>
      <span class="lfp-amount">${change}</span></div>`;
  }

  function paint() {
    // the day the ledger started (the migration's moment, in Yerevan)
    const since = data.ledger_from ? formatDateDMY(yerevanToday(new Date(data.ledger_from))) : "";
    const last = data.changed_at ? `<span class="exs-last muted">${escapeHtml(t(data.on ? "exs_last_on" : "exs_last_off").replace("{who}", data.changed_by_name || "—").replace("{d}", formatDateTime(data.changed_at)))}</span>` : "";
    const list = data.products.length
      ? `<h3 class="settings-subsection-title">${escapeHtml(t(data.on ? "lfp_list_on" : "lfp_list_off"))}</h3>
         <div class="card exs-group">${data.products.map(productRow).join("")}</div>
         ${data.products_with_layers > data.products.length ? `<p class="muted exs-foot">${escapeHtml(t("lfp_more").replace("{n}", data.products_with_layers - data.products.length))}</p>` : ""}`
      : `<p class="muted">${escapeHtml(t("lfp_none").replace("{d}", since))}</p>`;
    container.innerHTML = `<div class="exs lfp">
        <p class="muted exs-intro lfp-intro">${escapeHtml(t("lfp_intro"))}</p>
        <div class="card exs-group">
          <div class="exs-row${data.on ? "" : " exs-row-off"}">
            <div class="exs-text">
              <span class="exs-name lfp-name">${escapeHtml(t("lfp_title"))}<button type="button" class="settings-hint-icon" data-lfp-how aria-label="${escapeHtml(t("lfp_how_title"))}">?</button></span>
              <span class="exs-desc muted" data-lfp-state>${escapeHtml(landingFromPurchasesValue(data))}</span>
              <span class="exs-desc muted">${escapeHtml(t("lfp_counts").replace("{n}", data.products_with_layers).replace("{k}", data.layers).replace("{d}", since))}</span>
              ${last}
            </div>
            <button type="button" class="toggle-switch exs-toggle" role="switch" aria-checked="${data.on}" aria-label="${escapeHtml(t("lfp_title"))}" data-lfp-toggle><span class="toggle-thumb"></span></button>
          </div>
        </div>
        ${list}
      </div>`;
    container.querySelector("[data-lfp-toggle]").addEventListener("click", () => openConfirm());
    // how it is counted: the formula and what off / on do, behind the "?" (the intro stays two short lines on a phone)
    container.querySelector("[data-lfp-how]").addEventListener("click", () =>
      openInfoPopup(`<h3>${escapeHtml(t("lfp_how_title"))}</h3>${["lfp_how_1", "lfp_how_2", "lfp_how_3", "lfp_how_4"].map((k) => `<p>${escapeHtml(t(k))}</p>`).join("")}`)
    );
  }

  // The question before the change: on = how many products' landed cost changes now; off = they go back to Excel / the formula.
  function openConfirm() {
    const turningOn = !data.on;
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    const body = turningOn ? t(data.differ > 0 ? "lfp_on_changes" : "lfp_on_none").replace("{n}", data.differ) : t("lfp_off_text");
    overlay.innerHTML = `
      <div class="sheet exs-confirm" role="dialog" aria-label="${escapeHtml(t(turningOn ? "lfp_on_title" : "lfp_off_title"))}">
        <h2>${escapeHtml(t(turningOn ? "lfp_on_title" : "lfp_off_title"))}</h2>
        <p class="exs-confirm-text">${escapeHtml(body)}</p>
        <p class="exs-confirm-text muted">${escapeHtml(t(turningOn ? "lfp_on_note" : "lfp_off_note"))}</p>
        <p class="form-error" id="lfp-confirm-error" hidden></p>
        <div class="sheet-actions">
          <button type="button" class="btn" id="lfp-cancel">${t("cancel")}</button>
          <button type="button" class="btn btn-primary" id="lfp-go">${t(turningOn ? "exs_turn_on" : "exs_turn_off")}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    activateDialog(overlay);
    const close = () => overlay.remove();
    overlay.querySelector("#lfp-cancel").addEventListener("click", close);
    overlay.addEventListener("click", (e) => e.target === overlay && close());
    const go = overlay.querySelector("#lfp-go");
    const errorEl = overlay.querySelector("#lfp-confirm-error");
    go.addEventListener("click", async () => {
      if (go.disabled) return; // a second tap while the first is on its way sends nothing more
      go.disabled = true;
      go.classList.add("is-busy");
      errorEl.hidden = true;
      try {
        data = await api.setLandingFromPurchases(turningOn);
        close();
        // landing costs feed the product lists, the calculator and the discount checks: drop their kept copies
        window.dispatchEvent(new Event("app-preferences-changed"));
        paint();
        onChanged?.(data);
      } catch (err) {
        errorEl.textContent = navigator.onLine === false ? t("lfp_offline") : err.message;
        errorEl.hidden = false;
        go.disabled = false;
        go.classList.remove("is-busy");
      }
    });
  }

  await load();
}
