// Customer card > the ERP (Excel) numbers card (moved out of customerDetail.js with the refactor tool, docs/architecture-roadmap.md
// step 6).
import { escapeHtml, formatAmd, formatDayMonth, labelColon, parseDateOnly } from "../../util.js";
import { t } from "../../i18n.js";
import { icons } from "../../icons.js";

export function renderErpCard(customer, erpOrders) {
  // Excel stopped (plan X3): a customer with no Excel row still has a live debt (their app orders and payments): the full card shows it
  if (!customer.erp_synced_at && !customer.live_debt) {
    return (customer.erp_customer_id && customer.erp_last_order_date) || appOrdersOf(customer).length ? renderErpOrdersOnlyCard(customer, erpOrders) : "";
  }

  // Release 3c (owner, 2026-11-02: "everywhere, show the gap"): the live debt (Excel + the app's orders - the app's payments the Excel does
  // not have yet) is the number; the Excel figure and the gap are under it.
  const live = customer.live_debt ?? null;
  const debt = live ? Number(live.debt_amd) || 0 : Number(customer.erp_debt_amd) || 0;
  const collectedSinceSync = Number(customer.collected_since_sync_amd) || 0;
  const estimatedDebt = customer.estimated_debt_amd != null ? Number(customer.estimated_debt_amd) : null;
  const isDataError = customer.erp_aging_bucket === "Data error - review";
  const orders = Array.isArray(erpOrders) ? erpOrders : [];

  const now = new Date();
  const salesThisMonth = orders
    .filter((o) => {
      // order_date is a plain calendar date (no time) -- parseDateOnly avoids
      // the UTC-midnight-parsing bug that shifted an order into the wrong
      // month near a month boundary for a viewer behind UTC.
      const d = parseDateOnly(o.order_date);
      return d && d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
    })
    .reduce((sum, o) => sum + Number(o.total_amd), 0);
  // customer.erp_last_order_date is unbounded (a plain MAX(order_date), see
  // GET /customers/:id) -- unlike orders[0], which only reflects the
  // "recent" (last 3 months) scope this page's own order list fetches for
  // the "Sales this month" tile above. Without it, a customer whose last
  // order predates that window showed "-" here despite having order
  // history, just not within it. orders[0] is still the fallback for an
  // older cached customer object (offline/stale listCache) that hasn't
  // picked up the new field yet.
  // Same style as the Last visit tile ("12 Oct 2026" / "12 Հկտ 2026").
  const dayMonthYear = (value) => {
    const d = parseDateOnly(value);
    return d ? formatDayMonth(d, { year: true }) : null;
  };
  const app = appOrderFacts(customer, customer.erp_last_order_date ?? orders[0]?.order_date ?? null, orders);
  const lastOrderDate = dayMonthYear(app.lastOrderDay);

  return statTilesHtml({
    customer,
    salesThisMonth: salesThisMonth + app.salesThisMonth,
    salesSub: app.salesSub,
    lastOrderSub: app.lastOrderSub,
    debtText: isDataError ? t("erp_debt_unknown") : formatAmd(debt),
    // Red only while some unpaid invoice is past its due date (FIFO, credit term deducted -- the
    // same rule as the chip, the reports and the tasks), or the data is broken. A 0 balance is fine.
    debtDanger: isDataError || (debt > 0 && (customer.debt_summary?.oldest_due_days ?? 0) > 0),
    // A return the customer is owed but Excel has not booked yet (migration 143): shown at once, it lowers the debt once the accountant records it.
    debtSub: [
      live ? liveGapText(live) : !isDataError && collectedSinceSync > 0 ? `${t("estimated_remaining")}${labelColon()}${formatAmd(estimatedDebt)}` : "",
      live && Number(live.advance_amd) > 0 ? `<strong>${t("debt_advance")} ${formatAmd(Number(live.advance_amd))}</strong>` : "",
      // the frozen credit set aside (owner, 2026-11-03): the number above is the NET debt, this is the part that is not counted
      live && Number(live.frozen_amd) > 0 ? `<strong class="frozen-credit-line">${t("debt_frozen")} ${formatAmd(Number(live.frozen_amd))}</strong>` : "",
      returnCreditText(customer),
    ]
      .filter(Boolean)
      .join(" · "),
    // The overdue part and the days of the oldest unpaid invoice (credit term deducted), right under the total: the one place the card
    // says the debt (owner, 2026-12-07, plan A: it used to be three numbers in three places).
    debtLine: !isDataError && debt > 0 ? debtDueLine(customer.debt_summary) : "",
    lastOrderDate,
  });
}

// "Overdue 1,076,100 · oldest 509 days" (red), or "Due in 12 days" while nothing is late yet.
export function debtDueLine(summary) {
  const days = summary?.oldest_due_days;
  if (days == null) return "";
  if (days > 0 && Number(summary.overdue_amd) > 0) {
    const text = t("cd_debt_overdue_line").replace("{amount}", formatAmd(Number(summary.overdue_amd))).replace("{n}", days);
    return `<span class="detail-stat-debtline is-late">${escapeHtml(text)}</span>`;
  }
  if (days > 0) return "";
  const text = days === 0 ? t("debt_due_today") : `${t("debt_due_in_prefix")}${Math.abs(days)}${t("debt_days_suffix")}`;
  return `<span class="detail-stat-debtline">${escapeHtml(text)}</span>`;
}

// "Excel 120,000 (+30,000 orders, −50,000 payments)": how far the Excel is behind the live debt (empty when it is not).
// Excel stopped (plan X1): "−20,000 returns" too, so the line adds up (returns the Excel can no longer book come off the live debt).
function liveGapText(live) {
  const orders = Number(live.orders_not_in_excel_amd) || 0;
  const payments = Number(live.payments_not_in_excel_amd) || 0;
  const returns = Number(live.returns_not_in_excel_amd) || 0;
  if (!orders && !payments && !returns) return "";
  const parts = [
    orders ? `+${formatAmd(orders)} ${t("debt_gap_orders")}` : "",
    payments ? `−${formatAmd(payments)} ${t("debt_gap_payments")}` : "",
    returns ? `−${formatAmd(returns)} ${t("debt_gap_returns")}` : "",
  ].filter(Boolean).join(", ");
  // Excel stopped (plan X3): the app's rows are not "waiting for Excel" any more: "Excel 120,000 · since Excel stopped: +30,000 orders, ..."
  if (live.excel_stopped_day) {
    const excel = Number(live.excel_amd) ? `${t("debt_gap_excel")} ${formatAmd(Number(live.excel_amd))} · ` : "";
    return `${excel}${t("debt_gap_since_stop")}${labelColon()}${parts}`;
  }
  return `${t("debt_gap_excel")} ${formatAmd(Number(live.excel_amd))} (${parts})`;
}

// The four stat tiles under the customer's facts. Each is a button: Sales ->
// the customer's orders, Outstanding debt -> payments received, Last order ->
// that order's details, Last visit -> that visit's details (handlers are
// attached in renderCustomerDetail through data-stat).
export function statTilesHtml({ customer, salesThisMonth, debtText, debtDanger, debtSub = "", debtLine = "", lastOrderDate, salesSub = "", lastOrderSub = "" }) {
  const tile = (stat, icon, value, label, { danger = false, sub = "", disabled = false, line = "", cls = "" } = {}) => `
      <button type="button" class="detail-stat-tile detail-stat-tile-btn ${cls} ${danger ? "detail-stat-danger" : ""}" data-stat="${stat}" ${disabled ? "disabled" : ""}>
        <span class="detail-stat-icon">${icon}</span>
        <span class="detail-stat-value">${value}</span>
        <span class="detail-stat-label">${label}</span>
        ${line}
        ${sub ? `<span class="detail-stat-sublabel">${sub}</span>` : ""}
      </button>`;
  // the debt block first, across the whole width; the three small tiles under it (plan A + C: they fit a 320 px phone)
  return `
    <div class="detail-stat-grid">
      ${tile("debt", icons.payment, debtText, t("outstanding_debt"), { cls: "detail-stat-tile-debt", danger: debtDanger, sub: [debtSub, lastPaymentLine(customer)].filter(Boolean).join("<br />"), line: debtLine })}
      ${tile("sales", icons.cart, formatAmd(salesThisMonth), t("sales_this_month"), { sub: salesSub })}
      ${tile("last-order", icons.box, lastOrderDate ? escapeHtml(lastOrderDate) : "—", t("last_order"), { disabled: !lastOrderDate, sub: lastOrderSub })}
      ${
        // A customer that is never visited (10001, 10002 ...: KF/CAS/CVO/PCO/OEM channels): "Last visit" means nothing there, so the tile shows
        // the last payment, date and amount, and opens the payments (owner, 2026-10-27).
        customer.requires_visit === false
          ? tile("last-payment", icons.payment, lastPaymentDate(customer) ?? "—", t("last_payment"), {
              disabled: !lastPaymentDate(customer),
              sub: customer.last_payment?.amount_amd ? formatAmd(customer.last_payment.amount_amd) : "",
            })
          : tile("last-visit", icons.clock, customer.last_visit_at ? formatDayMonth(new Date(customer.last_visit_at), { year: true }) : "—", t("last_visit"), { disabled: !customer.last_visit_at })
      }
    </div>
  `;
}

// "Last payment: 24 Oct 2026 · 199,700" under the debt (owner, 2026-10-27): payment habit next to the debt on every card. A customer that is
// never visited already shows it in its own tile, so not twice.
export function lastPaymentLine(customer) {
  if (customer.requires_visit === false) return "";
  const date = lastPaymentDate(customer);
  if (!date) return "";
  const amount = customer.last_payment?.amount_amd ? ` · ${formatAmd(customer.last_payment.amount_amd)}` : "";
  return `${t("last_payment")}${labelColon()}${escapeHtml(date)}${amount}`;
}

export function lastPaymentDate(customer) {
  const d = parseDateOnly(customer.last_payment?.date ?? customer.erp_last_payment_date);
  return d ? formatDayMonth(d, { year: true }) : null;
}

export const returnCreditText = (customer) => (Number(customer.pending_return_credit?.amd) > 0 ? `${t("rt_credit_pending")}${labelColon()}${formatAmd(customer.pending_return_credit.amd)}` : "");

// Same four tiles as the full card. With no debt-summary row the ERP sync
// found no current debt for this customer (its customers[] list always
// includes anyone who owes), so the debt tile reads 0.
export function renderErpOrdersOnlyCard(customer, erpOrders) {
  const orders = Array.isArray(erpOrders) ? erpOrders : [];
  const now = new Date();
  const salesThisMonth = orders
    .filter((o) => {
      const d = parseDateOnly(o.order_date);
      return d && d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
    })
    .reduce((sum, o) => sum + Number(o.total_amd), 0);
  const app = appOrderFacts(customer, customer.erp_last_order_date ?? null, orders);
  const d = parseDateOnly(app.lastOrderDay);
  const lastOrderDate = d ? formatDayMonth(d, { year: true }) : null;
  return statTilesHtml({
    customer,
    salesThisMonth: salesThisMonth + app.salesThisMonth,
    salesSub: app.salesSub,
    lastOrderSub: app.lastOrderSub,
    // a customer not in the Excel at all (shown here only for its app orders) has no debt figure to give: "—", never a false "0"
    debtText: customer.erp_customer_id ? formatAmd(0) : "—",
    debtDanger: false,
    debtSub: returnCreditText(customer),
    lastOrderDate,
  });
}

// The app's orders the Excel does not have yet (server GET /customers/:id, app_orders_not_in_excel; newest first).
export const appOrdersOf = (customer) => (Array.isArray(customer.app_orders_not_in_excel) ? customer.app_orders_not_in_excel : []);

// The newest app order when it is newer than the Excel's last order (the "Last order" tile then opens it), else null.
export function newestAppOrder(customer, excelLastDay) {
  const newest = appOrdersOf(customer)[0];
  return newest && (!excelLastDay || newest.order_date > String(excelLastDay).slice(0, 10)) ? newest : null;
}

// What the app's orders add to the tiles (owner, 2026-12-11: an order placed on the 10th showed "last order 20 Nov, sales this month 0"
// until the accountant typed it into the Excel): this month's confirmed-or-later orders join the sales, the newest order the last-order
// date, each with a small "in the app" line so the Excel figure is still readable.
// Excel stopped (plan X5c, owner 2026-12-27: sales are delivered orders, as the year's total): the delivered app sales are rows of the
// order list (`orders`, source "app") and already in its month; an order still on its way adds nothing; the "in the app" line is the
// month's app sales of the list.
function appOrderFacts(customer, excelLastDay, orders = []) {
  const now = new Date();
  const inMonth = (day) => {
    const d = parseDateOnly(day);
    return d && d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
  };
  const stopped = Boolean(customer.live_debt?.excel_stopped_day);
  const thisMonth = stopped ? [] : appOrdersOf(customer).filter((o) => o.status !== "submitted" && inMonth(o.order_date));
  const sales = thisMonth.reduce((sum, o) => sum + (Number(o.total_amd) || 0), 0);
  const appInList = stopped ? orders.filter((o) => o.source === "app" && inMonth(o.order_date)).reduce((sum, o) => sum + (Number(o.total_amd) || 0), 0) : sales;
  const newest = newestAppOrder(customer, excelLastDay);
  return {
    salesThisMonth: sales,
    salesSub: appInList > 0 ? escapeHtml(t("cd_in_app_amount").replace("{amount}", formatAmd(appInList))) : "",
    lastOrderDay: newest ? newest.order_date : excelLastDay,
    lastOrderSub: newest ? escapeHtml(t("cd_in_app")) : "",
  };
}
