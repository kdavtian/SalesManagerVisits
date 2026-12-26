// Settings > Excel sync > "Opening stock count" (plan step X4, owner 2026-12-26), next to "Excel stopped": the month whose stock count
// becomes the opening stock (default January 2027) and the recount limits (a product differing by more than N pieces OR M drams must be
// counted again before it can be applied). Admin and CEO (roles.js canSetExcelStopped; the server checks the same rule).
// Rules: server/src/orders/stockBaseline.js.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { activateDialog, escapeHtml, groupDigits, monthShort } from "../../util.js";

const monthText = (m) => `${monthShort(new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1, 1))} ${m.slice(0, 4)}`;

export async function paintStockOpeningValue(rowEl) {
  const valueEl = rowEl?.querySelector(".settings-row-value");
  if (!valueEl) return;
  try {
    const s = await api.getStockOpeningSettings();
    valueEl.textContent = monthText(s.month);
  } catch {
    valueEl.textContent = "";
  }
}

export async function openStockOpeningSheet(rowEl) {
  let s;
  try {
    s = await api.getStockOpeningSettings();
  } catch (err) {
    alert(err.message);
    return;
  }
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet sco-settings" role="dialog" aria-modal="true" aria-labelledby="sco-set-title">
      <h2 id="sco-set-title">${escapeHtml(t("sco_settings_row"))}</h2>
      <p class="muted">${escapeHtml(t("sco_settings_hint"))}</p>
      ${s.applied ? `<p class="sco-applied-note">${escapeHtml(t("sco_settings_applied").replace("{n}", groupDigits(s.applied)))}</p>` : ""}
      <label class="sco-field">${escapeHtml(t("sco_settings_month"))}<input type="month" id="sco-month" value="${s.month.slice(0, 7)}" required></label>
      <label class="sco-field">${escapeHtml(t("sco_settings_pcs"))}<input type="text" inputmode="numeric" pattern="[0-9]*" id="sco-pcs" value="${s.recount_pcs}" autocomplete="off"></label>
      <label class="sco-field">${escapeHtml(t("sco_settings_amd"))}<input type="text" inputmode="numeric" pattern="[0-9]*" id="sco-amd" value="${s.recount_amd}" autocomplete="off"></label>
      <p class="form-error" id="sco-set-error" role="alert" hidden></p>
      <div class="sheet-actions">
        <button type="button" class="btn" id="sco-set-cancel">${t("cancel")}</button>
        <button type="button" class="btn btn-primary" id="sco-set-save">${t("save")}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  activateDialog(overlay, { onEscape: close });
  overlay.querySelector("#sco-set-cancel").addEventListener("click", close);
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  for (const id of ["#sco-pcs", "#sco-amd"]) {
    overlay.querySelector(id).addEventListener("input", (e) => (e.target.value = e.target.value.replace(/\D/g, "").slice(0, 10)));
  }
  const save = overlay.querySelector("#sco-set-save");
  const errorEl = overlay.querySelector("#sco-set-error");
  save.addEventListener("click", async () => {
    const month = overlay.querySelector("#sco-month").value;
    const pcs = overlay.querySelector("#sco-pcs").value;
    const amd = overlay.querySelector("#sco-amd").value;
    if (!/^\d{4}-\d{2}$/.test(month) || pcs === "" || amd === "") {
      errorEl.textContent = t("sco_settings_bad");
      errorEl.hidden = false;
      return;
    }
    save.disabled = true;
    errorEl.hidden = true;
    try {
      await api.saveStockOpeningSettings({ month, recount_pcs: Number(pcs), recount_amd: Number(amd) });
      close();
      await paintStockOpeningValue(rowEl);
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      save.disabled = false;
    }
  });
}
