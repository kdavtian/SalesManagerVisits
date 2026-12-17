// Settings > Excel sync (owner, 2026-12-17; docs/data-simplification-plan.md step A1): one switch per kind of data the Excel sync writes.
// On = Excel updates it. Off = the sync skips it and the app is the only editor; Excel's value is kept beside, so the row shows how many
// records differ and turning the switch on again says first how many Excel will change. Rules: server/src/erp/excelSwitches.js.
// Admin and CEO (roles.js canPauseErpSync). Every change asks first (owner decisions 3 and 4): what stops, and for the raw Excel data
// and the stock a red warning, because the app cannot yet replace that data. Debt, sales lines, payments, the Cashflow sheet and the stock
// are calculated from each other, so the server switches those five together (`linked` on their rows): the question names all five.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { activateDialog, escapeHtml, formatAmd, formatDateTime, openInfoPopup } from "../../util.js";

const GROUPS = ["products", "customers", "raw"];

export async function renderExcelSyncSection(container) {
  container.innerHTML = `<p class="muted">${t("loading")}</p>`;
  let data;
  const load = async () => {
    try {
      data = await api.excelSyncSwitches();
    } catch (err) {
      container.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }
    paint();
  };

  function rowHtml(s) {
    const name = t(`exs_${s.key}`);
    const diff =
      s.differences > 0
        ? s.key === "product_prices" || s.key === "product_retail"
          ? `<button type="button" class="exs-diff exs-diff-link" data-diff="${s.key}">${escapeHtml(t("exs_differ").replace("{n}", s.differences))}</button>`
          : `<span class="exs-diff">${escapeHtml(t("exs_differ").replace("{n}", s.differences))}</span>`
        : "";
    const last = s.changed_at
      ? `<span class="exs-last muted">${escapeHtml(t(s.on ? "exs_last_on" : "exs_last_off").replace("{who}", s.changed_by_name || "—").replace("{d}", formatDateTime(s.changed_at)))}</span>`
      : "";
    return `<div class="exs-row${s.on ? "" : " exs-row-off"}" data-key="${s.key}">
        <div class="exs-text">
          <span class="exs-name">${escapeHtml(name)}</span>
          <span class="exs-desc muted">${escapeHtml(t(`exs_${s.key}_desc`))}</span>
          ${s.linked ? `<span class="exs-linked muted">${t("exs_linked_tag")}</span>` : ""}
          ${diff}${last}
        </div>
        <button type="button" class="toggle-switch exs-toggle" role="switch" aria-checked="${s.on}" aria-label="${escapeHtml(name)}" data-toggle="${s.key}"><span class="toggle-thumb"></span></button>
      </div>`;
  }

  function paint() {
    const groups = GROUPS.map((g) => {
      const rows = data.switches.filter((s) => s.group === g);
      if (!rows.length) return "";
      return `<h3 class="settings-subsection-title">${t(`exs_group_${g}`)}</h3>
        ${g === "raw" ? `<p class="exs-raw-note">${t("exs_raw_note")}</p>` : ""}
        <div class="card exs-group">${rows.map(rowHtml).join("")}</div>`;
    }).join("");
    container.innerHTML = `<div class="exs">
        <p class="muted exs-intro">${t("exs_intro")}</p>
        ${data.paused ? `<p class="es-problem es-paused">${t("es_paused_note")}</p>` : ""}
        ${groups}
        <p class="muted exs-foot">${data.last_sync_at ? escapeHtml(t("exs_last_sync").replace("{d}", formatDateTime(data.last_sync_at))) : t("exs_no_sync")}</p>
      </div>`;
    container.querySelectorAll("[data-toggle]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const s = data.switches.find((x) => x.key === btn.dataset.toggle);
        if (s) openConfirm(s, data.switches, load);
      })
    );
    container.querySelectorAll("[data-diff]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await (btn.dataset.diff === "product_prices" ? openTierDiff() : openRetailDiff());
        } catch (err) {
          alert(err.message);
        } finally {
          btn.disabled = false;
        }
      })
    );
  }

  await load();
}

// The question before every change. Off: what Excel stops updating (+ the red warning where the app cannot replace the data yet; the
// confirmation then carries confirm_risk). On: how many records Excel changes at once.
function openConfirm(s, all, onDone) {
  const turningOn = !s.on;
  const name = t(`exs_${s.key}`);
  // the linked five: what Excel changes at once is the stock's count (the other four are refilled by the next sync)
  const linked = s.linked ? all.filter((x) => s.linked.includes(x.key)) : null;
  const differences = linked ? linked.reduce((n, x) => n + (x.differences ?? 0), 0) : s.differences;
  const body = turningOn
    ? differences > 0
      ? t("exs_on_changes").replace("{n}", differences)
      : t(differences === null || linked ? "exs_on_next_sync" : "exs_on_none")
    : linked
      ? t("exs_off_stops_linked")
      : `${t("exs_off_stops")} ${t(`exs_${s.key}_desc`)}`;
  const linkedHtml = linked
    ? `<p class="exs-confirm-text">${t("exs_linked_note")}</p><ul class="exs-linked-list">${linked.map((x) => `<li>${escapeHtml(t(`exs_${x.key}`))}</li>`).join("")}</ul>`
    : "";
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet exs-confirm">
      <h2>${escapeHtml(t(turningOn ? "exs_on_title" : "exs_off_title").replace("{name}", name))}</h2>
      ${linkedHtml}
      <p class="exs-confirm-text">${escapeHtml(body)}</p>
      ${!turningOn ? `<p class="exs-confirm-text muted">${t(s.differences === null || linked ? "exs_off_kept_raw" : "exs_off_kept")}</p>` : ""}
      ${!turningOn && s.needs_confirm ? `<p class="exs-warning" role="alert">${t(linked ? "exs_warn_linked" : "exs_warn_raw")}</p>` : ""}
      <p class="form-error" id="exs-confirm-error" hidden></p>
      <div class="sheet-actions">
        <button type="button" class="btn" id="exs-cancel">${t("cancel")}</button>
        <button type="button" class="btn ${!turningOn && s.needs_confirm ? "btn-danger" : "btn-primary"}" id="exs-go">${t(turningOn ? "exs_turn_on" : "exs_turn_off")}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.querySelector("#exs-cancel").addEventListener("click", close);
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  const go = overlay.querySelector("#exs-go");
  const errorEl = overlay.querySelector("#exs-confirm-error");
  go.addEventListener("click", async () => {
    go.disabled = true;
    errorEl.hidden = true;
    try {
      await api.setExcelSyncSwitch(s.key, turningOn ? { on: true } : { on: false, ...(s.needs_confirm ? { confirm_risk: true } : {}) });
      close();
      // prices, stock and names feed Home, the catalogue and the order screens: drop their kept copies
      window.dispatchEvent(new Event("app-preferences-changed"));
      await onDone();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      go.disabled = false;
    }
  });
}

// Where the app's and Excel's prices differ (the lists the two older switches always had), opened from the "N differ" line.
async function openTierDiff() {
  const { products } = await api.tierPriceDifferences();
  const prices = [
    ["unit", t("tier_price_base")],
    ["bronze", t("tier_bronze")],
    ["silver", t("tier_silver")],
    ["gold", t("tier_gold")],
  ];
  const rows = products
    .map((p) => {
      const lines = prices
        .filter(([k]) => p[`excel_${k}`] !== null && p[`app_${k}`] !== p[`excel_${k}`])
        .map(([k, label]) => `<li><span>${escapeHtml(label)}</span><b>${p[`app_${k}`] === null ? "—" : formatAmd(p[`app_${k}`])} → ${formatAmd(p[`excel_${k}`])}</b></li>`)
        .join("");
      return `<li class="tier-diff-product"><span>${escapeHtml([p.brand, p.name, p.unit].filter(Boolean).join(" "))}</span><ul class="retail-diff tier-diff-prices">${lines}</ul></li>`;
    })
    .join("");
  openInfoPopup(`<h3>${t("tier_diff_title")}</h3>${rows ? `<ul class="retail-diff tier-diff">${rows}</ul>` : `<p>${t("tier_diff_none")}</p>`}`);
}

async function openRetailDiff() {
  const { products } = await api.retailDifferences();
  const rows = products
    .map((p) => `<li><span>${escapeHtml([p.brand, p.name, p.unit].filter(Boolean).join(" "))}</span><b>${formatAmd(p.app_retail)} → ${formatAmd(p.excel_retail)}</b></li>`)
    .join("");
  openInfoPopup(`<h3>${t("retail_diff_title")}</h3>${rows ? `<ul class="retail-diff">${rows}</ul>` : `<p>${t("retail_diff_none")}</p>`}`);
}
