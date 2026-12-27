// The customer's orders placed in the app that the Excel does not have yet (drafts too, owner 2026-10-27; once the Excel stopped, plan
// X5c: not those the order list below already holds as app sales), with their status: on top of
// every orders list of the customer (the "All orders" page AND the sheet the card's tiles open, owner 2026-12-11: "everything related
// to a customer is visible on his card"). Once the accountant enters an order in the Excel it is matched and shows only once, in the
// Excel list. One module, so the page and the sheet never drift apart.
import { api } from "../../api.js";
import { escapeHtml, formatDateDMY, formatAmd } from "../../util.js";
import { t } from "../../i18n.js";
import { dueChipHtml } from "../../debtChip.js";

// The app orders still waiting for the Excel: not linked to an Excel order, not cancelled, not created from the Excel itself.
// Excel stopped (plan X5c): a delivered / recorded order that the customer's order list holds itself (its rows' app_order_id: server
// customerAppSales.js, marked "App") is not repeated here; `listed` = those ids (appSaleIds of the list).
export function appOrdersNotInExcel(rows, { listed = null } = {}) {
  return (rows ?? []).filter(
    (o) => !o.erp_matched_order_id && !o.cancelled_at && !o.delivered_from_erp && !(listed?.has(Number(o.id)) && ["delivered", "recorded"].includes(o.status))
  );
}

/** The app orders an order list (GET /customers/:id/erp-orders, from 1.713.0) holds as app sale rows: a Set of their ids. */
export const appSaleIds = (rows) => new Set((Array.isArray(rows) ? rows : []).filter((r) => isAppSaleRow(r)).map((r) => Number(r.app_order_id)));

/** The Excel is stopped for this customer card (GET /customers/:id: live_debt.excel_stopped_day). */
export const excelStoppedFor = (customer) => Boolean(customer?.live_debt?.excel_stopped_day);

/** A row of the customer's order list (GET /customers/:id/erp-orders) that is an app sale (Excel stopped, plan X5c). */
export const isAppSaleRow = (row) => row?.source === "app" && Number.isInteger(Number(row.app_order_id));

/** The small "App" mark of such a row. */
export const appSaleBadge = (row) => (isAppSaleRow(row) ? ` <span class="badge badge-neutral">${t("order_source_app")}</span>` : "");

/** Opens an app sale row of the order list: the app order's own sheet (an Excel row opens the Excel order). */
export async function openAppSaleRow(row, { navigate, onChanged } = {}) {
  const { openOrderDetailSheet } = await import("../../orderDetailSheet.js");
  openOrderDetailSheet(Number(row.app_order_id), { navigate, onChanged });
}

// Fills `appEl` with the block (or leaves it empty when there is none). `navigate` is the router's, for the order sheet's links.
// `detached`: the element is put on screen later (a sheet that repaints its body re-inserts it), so fill it even while it is off the page.
// `stopped`: the Excel is stopped (excelStoppedFor): the block's own title; `listed()`: the app sale ids the order list beside it holds.
export function mountAppOrders(appEl, customerId, { navigate, onChanged, detached = false, stopped = false, listed = () => null } = {}) {
  return api
    .listOrders({ customer_id: customerId }, { fresh: true })
    .then(async (r) => {
      const open = appOrdersNotInExcel(r.rows, { listed: listed() });
      if (!appEl.isConnected && !detached) return;
      if (!open.length) {
        appEl.innerHTML = ""; // a repaint after the last one was linked or cancelled
        return;
      }
      // loaded only when there is an app order to show: the customer card does not pay for the order sheet's code up front
      const { orderStatusMeta, openOrderDetailSheet } = await import("../../orderDetailSheet.js");
      // release 3c: a delivered app order is Paid / Partly paid / Unpaid by the live debt (the oldest orders are paid first)
      api
        .getAppOrdersPaid(customerId)
        .then((paid) => {
          for (const [id, p] of Object.entries(paid.orders ?? {})) {
            const row = appEl.querySelector(`[data-app-order="${id}"]`);
            if (!row || row.querySelector(".erp-order-due, .erp-order-partial")) continue;
            const chip =
              Number(p.unpaid_amd) <= 0
                ? `<span class="due-chip due-chip-ok">${t("app_order_paid")}</span>`
                : Number(p.unpaid_amd) < Number(p.total_amd)
                  ? `${dueChipHtml(p.due_days)} <span class="muted">${formatAmd(Number(p.unpaid_amd))}</span>`
                  : dueChipHtml(p.due_days);
            row.insertAdjacentHTML("beforeend", `<div class="erp-order-due">${chip}</div>`);
          }
        })
        .catch(() => {});
      appEl.innerHTML = `
        <div class="sales-heading-with-hint">
          <h2 class="section-title section-title-tight">${t(stopped ? "app_orders_title_stopped" : "app_orders_title")}</h2>
          <button type="button" class="settings-hint-icon" data-app-orders-hint aria-label="${t("more_info")}" aria-expanded="false">!</button>
        </div>
        <p class="muted app-orders-hint" data-app-orders-hint-text hidden>${t(stopped ? "app_orders_hint_stopped" : "app_orders_hint")}</p>
        <div class="card erp-card">
          ${open
            .map((o) => {
              const meta = orderStatusMeta(o);
              return `<div class="erp-order-row app-order-row" data-app-order="${o.id}" role="button" tabindex="0">
                <span>${escapeHtml(formatDateDMY(o.created_at))}</span>
                <span class="erp-order-id">${escapeHtml(o.order_code || `#${o.id}`)}</span>
                <span>${formatAmd(o.total_amd)}</span>
                <span class="app-order-status"><span class="badge ${meta.cls}">${t(meta.key)}</span></span>
              </div>`;
            })
            .join("")}
        </div>`;
      const hint = appEl.querySelector("[data-app-orders-hint]");
      hint.addEventListener("click", () => {
        const isOpen = hint.getAttribute("aria-expanded") === "true";
        hint.setAttribute("aria-expanded", String(!isOpen));
        appEl.querySelector("[data-app-orders-hint-text]").hidden = isOpen;
      });
      appEl.querySelectorAll("[data-app-order]").forEach((row) => {
        const go = () => openOrderDetailSheet(Number(row.dataset.appOrder), { navigate, onChanged });
        row.addEventListener("click", go);
        row.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), go()));
      });
    })
    .catch(() => {});
}
