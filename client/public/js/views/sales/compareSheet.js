// Sales > Compare with Excel (owner, 2026-12-24: "make the app data live and tell me what is missing compared with excel"): pick the Castrol
// workbook, see which orders and which customer payments (owner, 2026-12-27) of the chosen period are only in the Excel, only in the app, or
// different. POST /api/sales/compare-excel only reads the file: nothing is imported and nothing changes.
import { api } from "../../api.js";
import { t } from "../../i18n.js";
import { icons } from "../../icons.js";
import { activateDialog, escapeHtml, formatAmd, formatDateDMY, leaveSheetTo, saveBlob } from "../../util.js";

const LISTS = ["missing_in_app", "perhaps", "different", "not_delivered", "missing_in_excel"];
const PAY_LISTS = ["missing_in_app", "blocked", "unknown", "perhaps", "not_approved", "missing_in_excel"];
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

  const problemsOf = (lists, d) => lists.reduce((n, k) => n + d[k].length, 0);
  const note = (text) => `<p class="muted">${escapeHtml(text)}</p>`;
  const countNote = (key, x) => (x.count ? note(t(key).replace("{n}", x.count).replace("{amount}", formatAmd(x.amount))) : "");
  const lastDayNote = (day) => (day && day < to ? note(t("sales_cmp_last_day").replace("{d}", formatDateDMY(day))) : "");

  // Orders | Payments, each with how many lines need a look
  let tab = "orders";
  function paint(d) {
    const p = d.payments;
    const counts = { orders: problemsOf(LISTS, d), payments: p && !p.error ? problemsOf(PAY_LISTS, p) : null };
    const tabHtml = (id, label) => `<button type="button" role="tab" aria-selected="${tab === id}" data-tab="${id}" class="chip${tab === id ? " chip-active" : ""}">${label}${counts[id] == null ? "" : ` (${counts[id]})`}</button>`;
    resultEl.innerHTML = `
      <div class="segmented sales-cmp-tabs" role="tablist">${tabHtml("orders", t("sales_cmp_tab_orders"))}${tabHtml("payments", t("payments_title"))}</div>
      <div role="tabpanel">${tab === "orders" ? ordersHtml(d) : paymentsHtml(p)}</div>
      ${counts.orders + (counts.payments ?? 0) ? `<button type="button" class="btn sales-check-btn" id="sales-cmp-save">${t("sales_cmp_save")}</button>` : ""}`;
    resultEl.querySelectorAll("[data-tab]").forEach((b) =>
      b.addEventListener("click", () => {
        if (b.dataset.tab === tab) return;
        tab = b.dataset.tab;
        paint(d);
        resultEl.querySelector(`[data-tab="${tab}"]`)?.focus();
      })
    );
    resultEl.querySelectorAll("button.sales-check-row").forEach((b) => b.addEventListener("click", () => leaveSheetTo(overlay, navigate, `#/orders?open=${b.dataset.id}`)));
    resultEl.querySelector("#sales-cmp-save")?.addEventListener("click", () => save(d));
  }

  // the app's side of a payment: where it is recorded, and whose it is when that is another customer
  const payLine = (source, o) => orderLine(source, o.customer_name ? o.customer_name : (o.order_id ?? ""), o);
  // a payment that would not count with the Excel's date: the day it does count on, or nothing to do but look
  const payHow = (r) => t(`sales_pay_${r.how}`).replace("{d}", r.day ? formatDateDMY(r.day) : "");
  const payRowHtml = (r) => `<div class="card sales-check-row"><strong>${escapeHtml(r.customer_name || r.erp_customer_id)}${r.customer_name && r.erp_customer_id ? ` <span class="muted">${escapeHtml(r.erp_customer_id)}</span>` : ""}</strong>
      ${r.excel.map((o) => payLine(t("sales_src_excel"), o)).join("")}${r.app.map((o) => payLine(t(`sales_pay_src_${o.source}`), o)).join("")}${!r.how ? "" : `<span class="sales-pay-how">${escapeHtml(payHow(r))}</span>`}</div>`;
  const listHtml = (key, list, amount, row) =>
    `<details class="sales-cmp-list"><summary><span>${t(key)}</span><strong>${list.length} · ${formatAmd(amount)}</strong></summary>
      <p class="muted">${t(`${key}_hint`)}</p><div class="card-list">${list.map(row).join("")}</div></details>`;
  function paymentsHtml(p) {
    if (!p) return note(t("sales_pay_live"));
    if (p.error) return `<p class="form-error">${escapeHtml(p.error)}</p>`;
    return `
      <p class="sales-cmp-same">${escapeHtml(t("sales_pay_same").replace("{n}", p.same.count).replace("{total}", p.excel.count).replace("{amount}", formatAmd(p.same.amount)))}</p>
      ${p.from > from ? note(t("sales_pay_from").replace("{d}", formatDateDMY(p.from))) : ""}
      ${lastDayNote(p.excel.last_day)}${countNote("sales_cmp_in_copy", p.in_copy)}${countNote("sales_pay_reversed", p.reversed)}${countNote("sales_pay_refunds", p.refunds)}
      ${p.skipped ? note(t("sales_pay_skipped").replace("{n}", p.skipped)) : ""}
      ${PAY_LISTS.filter((k) => p[k].length).map((k) => listHtml(`sales_pay_${k}`, p[k], sum(p[k], k === "missing_in_excel" ? "app" : "excel"), payRowHtml)).join("")}
      ${problemsOf(PAY_LISTS, p) ? "" : `<p>${t("sales_cmp_none")}</p>`}`;
  }

  function ordersHtml(d) {
    return `
      <p class="sales-cmp-same">${escapeHtml(t("sales_cmp_same").replace("{n}", d.same.count).replace("{total}", d.excel.count).replace("{amount}", formatAmd(d.same.amount)))}</p>
      ${lastDayNote(d.excel.last_day)}${countNote("sales_cmp_in_copy", d.in_copy)}${countNote("sales_cmp_returns", d.returns)}
      ${d.skipped ? note(t("sales_cmp_skipped").replace("{n}", d.skipped)) : ""}
      ${LISTS.filter((k) => d[k].length).map((k) => listHtml(`sales_cmp_${k}`, d[k], sum(d[k], k === "missing_in_excel" ? "app" : "excel"), rowHtml)).join("")}
      ${problemsOf(LISTS, d) ? "" : `<p>${t("sales_cmp_none")}</p>`}`;
  }

  async function save(d) {
    const columns = [
      { header: t("sales_cmp_col_kind"), width: 12 },
      { header: t("sales_cmp_col_what"), width: 30 },
      { header: t("xl_customer_id"), width: 14 },
      { header: t("xl_customer_name"), width: 34 },
      { header: `Excel: ${t("sales_cmp_col_no")}`, width: 20 },
      { header: `Excel: ${t("xl_date")}`, width: 12 },
      { header: `Excel: ${t("xl_amount")}`, type: "number", width: 14 },
      { header: `App: ${t("sales_cmp_col_no")}`, width: 20 },
      { header: `App: ${t("xl_date")}`, width: 12 },
      { header: `App: ${t("xl_amount")}`, type: "number", width: 14 },
    ];
    const side = (list, no) => (list.length ? [list.map((o) => o[no]).join(" + "), list[0].date, list.reduce((n, o) => n + o.amount, 0)] : ["", "", null]);
    const orders = LISTS.flatMap((k) => d[k].map((r) => [t("sales_cmp_tab_orders"), t(`sales_cmp_${k}`), r.erp_customer_id, r.customer_name, ...side(r.excel, "order_id"), ...side(r.app, "order_code")]));
    const appPay = (o) => ({ ...o, no: [t(`sales_pay_src_${o.source}`), o.customer_name].filter(Boolean).join(" · ") });
    const pays = !d.payments || d.payments.error ? [] : PAY_LISTS.flatMap((k) => d.payments[k].map((r) => [t("payments_title"), `${t(`sales_pay_${k}`)}${!r.how ? "" : `. ${payHow(r)}`}`, r.erp_customer_id, r.customer_name ?? "", ...side(r.excel, "order_id"), ...side(r.app.map(appPay), "no")]));
    const rows = [...orders, ...pays];
    const filename = `app-excel-${d.from}_${d.to}`;
    try {
      await saveBlob(await api.buildXlsx({ filename, sheet: "App - Excel", columns, rows }), `${filename}.xlsx`);
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  }
}
