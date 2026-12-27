import { api } from "../api.js";
import { escapeHtml, formatDateDMY, formatAmd, groupDigits } from "../util.js";
import { t } from "../i18n.js";
import { dueChipHtml, unpaidRowClass, unpaidChipHtml } from "../debtChip.js";
import { loadWithCache } from "../listCache.js";
import { allOrdersSource } from "../customerCardData.js";
import { mountAppOrders, excelStoppedFor, appSaleBadge, isAppSaleRow, openAppSaleRow, appSaleIds } from "./customer/appOrders.js";

// The first rows painted before "Show more": a customer can have 1,000+ orders and drawing them all at once froze the page.
const FIRST_ROWS = 60;

export async function renderCustomerOrders(root, navigate, customerId) {
  root.innerHTML = `<div class="detail-view"><p class="loading-state" role="status">${t("loading")}</p></div>`;
  const container = root.querySelector(".detail-view");

  // The page opens from the last copy kept on this phone and corrects itself when the fresh list lands; the (small) customer record
  // is fetched alongside, so the heading never waits for the 100 KB order list.
  const customerPromise = api.getCustomer(customerId);
  customerPromise.catch(() => {});

  container.innerHTML = `
    <div class="detail-header">
      <button class="icon-btn" id="back-btn" aria-label="${t("back")}">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
      </button>
      <div class="detail-header-title">
        <h1>${t("all_orders")}</h1>
        <span class="badge badge-neutral" id="orders-customer-name" hidden></span>
      </div>
    </div>
    <div id="app-orders"></div>
    <div class="card-list card-list-spaced" id="orders-list"><p class="loading-state" role="status">${t("loading")}</p></div>
  `;

  // Back = one step back in history (the customer card, restored from the back stack), never a new
  // forward navigation to it -- that left the orders page one more Back away.
  container.querySelector("#back-btn").addEventListener("click", () => navigate.goBack(`#/customers/${customerId}`));

  const listEl = container.querySelector("#orders-list");

  // Orders placed in the app that Excel does not have yet, on top (views/customer/appOrders.js, shared with the card's orders sheet).
  // Excel stopped (plan X5c): only the orders not delivered yet; the delivered ones are rows of the list, marked "App"
  let listed = null; // the app sale ids of the list below (the block is drawn again when they change)
  let stopped = false;
  const mountApp = () => mountAppOrders(container.querySelector("#app-orders"), customerId, { navigate, stopped, listed: () => listed });
  customerPromise.then((customer) => (stopped = excelStoppedFor(customer))).catch(() => {}).finally(mountApp);
  const nameEl = container.querySelector("#orders-customer-name");
  customerPromise.then((customer) => {
    nameEl.textContent = customer.name;
    nameEl.hidden = false;
  }).catch(() => {});

  let shown = FIRST_ROWS;
  let lastJson = "";
  const render = async (orders) => {
    const ids = appSaleIds(orders);
    if ([...ids].join() !== [...(listed ?? [])].join()) {
      listed = ids;
      mountApp();
    }
    let customer;
    try {
      customer = await customerPromise;
    } catch (err) {
      listEl.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }
    if (!listEl.isConnected) return;
    if (!orders.length) {
      // say why: no Excel ID linked, or none of that ID's orders in the Excel (owner, 2026-11-07, customer 10255)
      listEl.innerHTML = `<p class="empty-state">${t("no_orders_found")}</p><p class="muted empty-state-why">${escapeHtml(
        customer.erp_customer_id ? t("no_orders_for_erp_id").replace("{id}", customer.erp_customer_id) : t("no_orders_no_erp_id")
      )}</p>`;
      return;
    }
    const subtotal = orders.reduce((sum, o) => sum + Number(o.total_amd || 0), 0);
    // The part of the debt older than the Excel order history: the opening balance (paper era).
    const openingUnpaid = Number(customer.debt_summary?.opening_unpaid_amd) || 0;
    const openingDueDays = customer.debt_summary?.opening_due_days ?? null;
    const visible = orders.slice(0, shown);
    const hidden = orders.length - visible.length;
    // Grouped by year, newest first, each year with its subtotal (owner, 2026-11-07); a row shows date, order, items, liters, brands, amount.
    const byYear = new Map();
    orders.forEach((o, i) => {
      const year = String(o.order_date || "").slice(0, 4) || "—";
      if (!byYear.has(year)) byYear.set(year, { year, rows: [], amount: 0, liters: 0, count: 0 });
      const g = byYear.get(year);
      g.amount += Number(o.total_amd) || 0;
      g.liters += Number(o.liters) || 0;
      g.count += 1;
      if (i < shown) g.rows.push([o, i]);
    });
    const num = (n) => groupDigits(Math.round(Number(n) || 0));
    const liters = (n) => `${groupDigits(Math.round((Number(n) || 0) * 10) / 10)} L`;
    const brandsHtml = (list) =>
      (Array.isArray(list) ? list : []).map((b) => `<span class="co-brand">${escapeHtml(b)}</span>`).join("");
    const rowHtml = (o, i) => {
      const chips = [unpaidChipHtml(o), Number(o.unpaid_amd) > 0 ? dueChipHtml(o.due_days) : ""].filter(Boolean).join(" ");
      return `
          <div class="erp-order-row co-row ${unpaidRowClass(o)}" data-order-index="${i}" data-order-id="${escapeHtml(o.order_id)}" role="button" tabindex="0">
            <span class="co-date">${escapeHtml(formatDateDMY(o.order_date))}</span>
            <span class="co-id erp-order-id">${escapeHtml(o.order_id)}${appSaleBadge(o)}</span>
            <span class="co-items">${num(o.items_qty)} ${t("co_pcs")}</span>
            <span class="co-liters">${liters(o.liters)}</span>
            <span class="co-brands">${brandsHtml(o.brands)}</span>
            <span class="co-amount">${formatAmd(o.total_amd)}</span>
            ${chips ? `<span class="co-chips">${chips}</span>` : ""}
          </div>`;
    };
    listEl.innerHTML = `
      <div class="card erp-card co-card">
        <div class="co-row co-head" aria-hidden="true">
          <span class="co-date">${t("co_col_date")}</span><span class="co-id">${t("co_col_order")}</span><span class="co-items">${t("co_col_items")}</span>
          <span class="co-liters">${t("co_col_liters")}</span><span class="co-brands">${t("co_col_brands")}</span><span class="co-amount">${t("co_col_amount")}</span>
        </div>
        ${[...byYear.values()]
          .map(
            (g) => `
          <div class="co-year">
            <strong class="co-year-label">${escapeHtml(g.year)}</strong>
            <span class="co-year-facts muted">${g.count} ${t(g.count === 1 ? "co_orders_one" : "co_orders")} · ${liters(g.liters)}</span>
            <strong class="co-year-amount">${formatAmd(g.amount)}</strong>
          </div>
          ${g.rows.map(([o, i]) => rowHtml(o, i)).join("")}`
          )
          .join("")}
        ${hidden > 0 ? `<button type="button" class="btn btn-block" id="more-orders-btn">${t("show_more_n").replace("{n}", hidden)}</button>` : ""}
        ${
          openingUnpaid > 0
            ? `<div class="erp-order-row erp-order-opening unpaid-row ${openingDueDays != null && openingDueDays > 0 ? "unpaid-row-overdue" : "unpaid-row-due"}">
                 <span>${escapeHtml(formatDateDMY("2025-05-01"))}</span>
                 <span class="erp-order-id">${t("opening_balance_label")}</span>
                 <span>${formatAmd(openingUnpaid)}</span>
                 <div class="erp-order-due">${dueChipHtml(openingDueDays)}</div>
               </div>`
            : ""
        }
        <div class="erp-order-row erp-order-subtotal-row">
          <span></span>
          <span class="erp-order-subtotal-label">${t("orders_subtotal")}</span>
          <span>${formatAmd(subtotal)}</span>
        </div>
      </div>
    `;
    listEl.querySelector("#more-orders-btn")?.addEventListener("click", () => {
      shown = orders.length;
      render(orders);
    });
    const { openOrderDetailSheet } = await import("./customerDetail.js");
    listEl.querySelectorAll(".erp-order-row[data-order-index]").forEach((row) => {
      row.addEventListener("click", () => {
        const order = orders[Number(row.dataset.orderIndex)];
        if (isAppSaleRow(order)) openAppSaleRow(order, { navigate });
        else openOrderDetailSheet(customerId, row.dataset.orderId, order);
      });
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          row.click();
        }
      });
    });
  };

  // Any failure -- the request, or drawing the answer -- ends in a message with Retry, never in a loading line that stays for ever
  // (owner, 2026-11-03: the order history of one customer "loads for ever").
  const showError = (err) => {
    if (!listEl.isConnected) return;
    listEl.innerHTML = `<p class="form-error">${escapeHtml(err?.message || String(err))}</p><button type="button" class="btn" id="orders-retry">${t("retry")}</button>`;
    listEl.querySelector("#orders-retry").addEventListener("click", () => renderCustomerOrders(root, navigate, customerId));
  };
  const source = allOrdersSource(customerId);
  try {
    await loadWithCache(source.key, source.fetch, (orders) => {
      const json = JSON.stringify(orders);
      if (json === lastJson) return;
      lastJson = json;
      render(orders).catch(showError);
    });
  } catch (err) {
    showError(err);
  }
}
