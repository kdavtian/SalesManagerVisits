// Sales > Compare with Excel (owner, 2026-12-24: "make the app data live and tell me what is missing compared with excel"): pick the Castrol
// workbook, see which orders of the chosen period are only in the Excel, only in the app, or different. POST /api/sales/compare-excel only
// reads the file: nothing is imported and no order changes.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { icons } from "../../icons.js";
import { activateDialog, escapeHtml, formatAmd, formatDateDMY, leaveSheetTo, saveBlob } from "../../util.js";

const LISTS = ["missing_in_app", "perhaps", "different", "not_delivered", "missing_in_excel"];
const sum = (rows, side) => rows.reduce((n, r) => n + r[side].reduce((m, o) => m + o.amount, 0), 0);

export function openCompareSheet({ from, to, navigate }) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `
    <div class="sheet sales-compare-sheet">
      <button type="button" class="icon-btn sheet-close-x" data-close aria-label="${t("close")}">${icons.close}</button>
      <h2>${t("sales_cmp_title")}</h2>
      <p class="muted">${escapeHtml(formatDateDMY(from))} – ${escapeHtml(formatDateDMY(to))} · ${t("sales_cmp_help")}</p>
      <label class="btn btn-primary sales-cmp-pick"><span id="sales-cmp-label">${t("sales_cmp_pick")}</span>
        <input type="file" id="sales-cmp-file" class="visually-hidden" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" /></label>
      <p class="form-error" id="sales-cmp-error" role="alert" hidden></p>
      <div id="sales-cmp-result" aria-live="polite"></div>
    </div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());
  overlay.querySelector("[data-close]").addEventListener("click", () => overlay.remove());
  const input = overlay.querySelector("#sales-cmp-file");
  const label = overlay.querySelector("#sales-cmp-label");
  const errorEl = overlay.querySelector("#sales-cmp-error");
  const resultEl = overlay.querySelector("#sales-cmp-result");

  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) return;
    errorEl.hidden = true;
    input.disabled = true;
    label.textContent = t("sales_cmp_reading");
    try {
      paint(await api.compareSalesWithExcel(file, { from, to }));
    } catch (err) {
      resultEl.innerHTML = "";
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    } finally {
      input.disabled = false;
      input.value = ""; // the same file can be picked again after it was corrected
      label.textContent = t("sales_cmp_pick");
    }
  });

  const orderLine = (source, no, o) =>
    `<span class="sales-check-line"><span class="muted">${source} ${escapeHtml(no)} · ${escapeHtml(formatDateDMY(o.date))}</span><span>${formatAmd(o.amount)}</span></span>`;
  function rowHtml(r) {
    const inner = `<strong>${escapeHtml(r.customer_name || r.erp_customer_id)}</strong>
      ${r.excel.map((o) => orderLine(t("sales_src_excel"), o.order_id, o)).join("")}
      ${r.app.map((o) => orderLine(t(o.id ? "sales_src_app" : "sales_cmp_copy"), o.order_code, o)).join("")}`;
    // an app order opens there; one only the Excel or the app's Excel copy has is just named
    return r.app[0]?.id
      ? `<button type="button" class="card sales-check-row" data-id="${Number(r.app[0].id)}">${inner}</button>`
      : `<div class="card sales-check-row">${inner}</div>`;
  }

  function paint(d) {
    const problems = LISTS.reduce((n, k) => n + d[k].length, 0);
    resultEl.innerHTML = `
      <p class="sales-cmp-same">${escapeHtml(t("sales_cmp_same").replace("{n}", d.same.count).replace("{total}", d.excel.count).replace("{amount}", formatAmd(d.same.amount)))}</p>
      ${d.excel.last_day && d.excel.last_day < to ? `<p class="muted">${escapeHtml(t("sales_cmp_last_day").replace("{d}", formatDateDMY(d.excel.last_day)))}</p>` : ""}
      ${d.in_copy.count ? `<p class="muted">${escapeHtml(t("sales_cmp_in_copy").replace("{n}", d.in_copy.count).replace("{amount}", formatAmd(d.in_copy.amount)))}</p>` : ""}
      ${d.returns.count ? `<p class="muted">${escapeHtml(t("sales_cmp_returns").replace("{n}", d.returns.count).replace("{amount}", formatAmd(d.returns.amount)))}</p>` : ""}
      ${d.skipped ? `<p class="muted">${escapeHtml(t("sales_cmp_skipped").replace("{n}", d.skipped))}</p>` : ""}
      ${LISTS.filter((k) => d[k].length)
        .map(
          (k) => `<details class="sales-cmp-list"><summary><span>${t(`sales_cmp_${k}`)}</span><strong>${d[k].length} · ${formatAmd(sum(d[k], k === "missing_in_excel" ? "app" : "excel"))}</strong></summary>
            <p class="muted">${t(`sales_cmp_${k}_hint`)}</p><div class="card-list">${d[k].map(rowHtml).join("")}</div></details>`
        )
        .join("")}
      ${problems ? `<button type="button" class="btn sales-check-btn" id="sales-cmp-save">${t("sales_cmp_save")}</button>` : `<p>${t("sales_cmp_none")}</p>`}`;
    resultEl.querySelectorAll("button.sales-check-row").forEach((b) => b.addEventListener("click", () => leaveSheetTo(overlay, navigate, `#/orders?open=${b.dataset.id}`)));
    resultEl.querySelector("#sales-cmp-save")?.addEventListener("click", () => save(d));
  }

  async function save(d) {
    const columns = [
      { header: t("sales_cmp_col_what"), width: 30 },
      { header: t("xl_customer_id"), width: 14 },
      { header: t("xl_customer_name"), width: 34 },
      { header: `Excel: ${t("xl_order_id")}`, width: 20 },
      { header: `Excel: ${t("xl_date")}`, width: 12 },
      { header: `Excel: ${t("xl_amount")}`, type: "number", width: 14 },
      { header: `App: ${t("xl_order_id")}`, width: 20 },
      { header: `App: ${t("xl_date")}`, width: 12 },
      { header: `App: ${t("xl_amount")}`, type: "number", width: 14 },
    ];
    const side = (list, no) => (list.length ? [list.map((o) => o[no]).join(" + "), list[0].date, list.reduce((n, o) => n + o.amount, 0)] : ["", "", null]);
    const rows = LISTS.flatMap((k) => d[k].map((r) => [t(`sales_cmp_${k}`), r.erp_customer_id, r.customer_name, ...side(r.excel, "order_id"), ...side(r.app, "order_code")]));
    const filename = `app-excel-${d.from}_${d.to}`;
    try {
      await saveBlob(await api.buildXlsx({ filename, sheet: "App - Excel", columns, rows }), `${filename}.xlsx`);
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  }
}
