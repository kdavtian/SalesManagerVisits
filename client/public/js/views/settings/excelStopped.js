// Settings > Excel sync > "Excel stopped" (plan step X1, owner 2026-12-24): one row saying whether the Excel is live or stopped for good
// (and since when); a tap asks first, then stops it (from the last Excel the app holds) or makes it live again. Admin and CEO
// (roles.js canSetExcelStopped; the server checks the same rule). Rules: server/src/erp/excelStopped.js.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { activateDialog, escapeHtml, formatDateDMY, yerevanToday } from "../../util.js";

// The row's value text: "Since 11-12-2026" or "Excel is live"
export async function paintExcelStoppedValue(rowEl) {
  const valueEl = rowEl?.querySelector(".settings-row-value");
  if (!valueEl) return null;
  try {
    const data = await api.excelStopped();
    valueEl.textContent = data.excel_stopped ? t("xst_on").replace("{d}", formatDateDMY(data.excel_stopped.day)) : t("xst_live");
    return data;
  } catch {
    valueEl.textContent = "";
    return null;
  }
}

export async function openExcelStoppedSheet(rowEl) {
  let data;
  try {
    data = await api.excelStopped();
  } catch (err) {
    alert(err.message);
    return;
  }
  const stopped = data.excel_stopped;
  const lastDay = formatDateDMY(stopped?.day ?? (data.last_sync_at ? yerevanToday(new Date(data.last_sync_at)) : null)) || "—";
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet xst-sheet" role="dialog" aria-modal="true" aria-labelledby="xst-title">
      <h2 id="xst-title">${escapeHtml(t(stopped ? "xst_restart_title" : "xst_stop_title"))}</h2>
      ${stopped ? `<p class="xst-now">${escapeHtml(t("xst_stopped_on").replace("{d}", formatDateDMY(stopped.day)))}${stopped.by_name ? `<br><span class="muted">${escapeHtml(t("xst_by").replace("{who}", stopped.by_name))}</span>` : ""}</p>` : ""}
      <p class="exs-confirm-text">${escapeHtml(stopped ? t("xst_restart_text") : t("xst_stop_text").replace("{d}", lastDay))}</p>
      <p class="form-error" id="xst-error" hidden></p>
      <div class="sheet-actions">
        <button type="button" class="btn" id="xst-cancel">${t("cancel")}</button>
        <button type="button" class="btn ${stopped ? "btn-primary" : "btn-danger"}" id="xst-go">${t(stopped ? "xst_restart_btn" : "xst_stop_btn")}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  const close = () => overlay.remove();
  overlay.querySelector("#xst-cancel").addEventListener("click", close);
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  const go = overlay.querySelector("#xst-go");
  const errorEl = overlay.querySelector("#xst-error");
  go.addEventListener("click", async () => {
    go.disabled = true;
    errorEl.hidden = true;
    try {
      await api.setExcelStopped(!stopped);
      close();
      // stock and debt numbers change everywhere: drop the kept copies
      window.dispatchEvent(new Event("app-preferences-changed"));
      await paintExcelStoppedValue(rowEl);
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      go.disabled = false;
    }
  });
}
