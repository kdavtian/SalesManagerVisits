// Read-only Sales viewer -- ERP order history (erp_order_lines) plus the app's
// delivered orders the Excel does not hold, grouped into orders, company-wide, mirroring the existing per-customer "show all
// orders" screen (customerOrders.js) but scoped by date range/channel/
// customer search instead of a single customer. See server/src/routes/
// sales.js: no write-back.
import { refreshOnPull } from "../pullRefresh.js";
import { api } from "../api.js";
import { loadWithCache } from "../listCache.js";
import { escapeHtml, saveBlob, openInfoPopup, formatAmd, formatLiters, channelDisplayLabel, activateDialog, syncBadgeHtml, parseDateOnly, customerNameLinkHtml, activateCustomerNameLinks, leaveSheetTo, monthShort, labelColon, formatDateDMY } from "../util.js";
import { t } from "../i18n.js";
import { erpOrderLinesHtml } from "../erpOrderLines.js";
import { seesFinancialExports, state } from "../state.js";
import { seesUnrecordedBadge } from "../shared/roles.js";
import { icons } from "../icons.js";
import { unpaidRowClass, dueChipHtml } from "../debtChip.js";
import { deskHeadHtml, wireDeskHead, paintDeskHead } from "../deskTable.js";

// Local calendar-date components, not toISOString() -- that converts to
// UTC first, so a local midnight east of UTC (Yerevan is UTC+4) lands on
// the *previous* day once sliced back to YYYY-MM-DD (reported as the
// default "from" date showing the last day of the previous month instead
// of the 1st). Same class of bug util.js's own date-only helpers already
// avoid for the same reason.
function formatDateInput(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// "15 Sep" style heading, same short-date convention as Orders' own
// per-day group heading (views/orders.js's formatOrderDateHeading) --
// parseDateOnly rather than `new Date(value)` since order_date here is a
// date-only string ("YYYY-MM-DD"), which `new Date()` parses as UTC
// midnight and would show the previous day in any timezone behind UTC.
function formatSalesDateHeading(dateOnly) {
  const d = parseDateOnly(dateOnly);
  if (!d) return String(dateOnly ?? "");
  const month = monthShort(d);
  return `${d.getDate()} ${month}`;
}

// Same short style as formatSalesDateHeading, plus the year -- the From/To
// filter's own pill buttons (see the pill-date-filter-* markup below) can
// span a range crossing calendar years, unlike a single day-group heading.
function formatSalesDateCaption(dateOnly) {
  const d = parseDateOnly(dateOnly);
  if (!d) return String(dateOnly ?? "");
  const month = monthShort(d);
  return `${d.getDate()} ${month} ${d.getFullYear()}`;
}

async function openSalesOrderSheet(erpCustomerId, orderId, navigate) {
  const overlay = document.createElement("div");
  overlay.className = "sheet-overlay";
  overlay.innerHTML = `<div class="sheet"><p class="loading-state" role="status">${t("loading")}</p></div>`;
  document.body.appendChild(overlay);
  activateDialog(overlay);
  overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());

  let detail;
  try {
    detail = await api.getSalesOrder(erpCustomerId, orderId);
  } catch (err) {
    overlay.querySelector(".sheet").innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    return;
  }

  const { html: brandSections } = erpOrderLinesHtml(detail.lines, { totalAmd: detail.total_amd });

  overlay.querySelector(".sheet").innerHTML = `
    <div class="order-detail-header">
      <h2>${escapeHtml(detail.order_id)}</h2>
      <button class="icon-btn" id="close-order-detail" aria-label="${t("cancel")}">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
    <div class="order-detail-meta">
      ${customerNameLinkHtml(detail.customer_name, detail.internal_customer_id)}
      <span class="erp-debt-amount">${formatAmd(detail.total_amd)}</span>
    </div>
    <p class="muted" style="margin: -4px 0 10px;">${escapeHtml(String(detail.order_date).slice(0, 10))}${detail.channel ? ` · ${escapeHtml(channelDisplayLabel(detail.channel))}` : ""}</p>
    ${brandSections}
  `;
  overlay.querySelector("#close-order-detail").addEventListener("click", () => overlay.remove());
  activateCustomerNameLinks(overlay, (hash) => leaveSheetTo(overlay, navigate, hash));
}

// The app orders that look like an Excel order with another amount: both sides next to each other, a tap opens the app order, where it is
// linked to its Excel order or corrected.
function openCheckSheet(orders, navigate) {
  const overlay = openInfoPopup(`
    <h2>${t("sales_check_title")}</h2>
    <p class="muted">${t("sales_check_hint")}</p>
    <div class="card-list">${orders
      .map(
        (o) => `<button type="button" class="card sales-check-row" data-id="${Number(o.app_order_id)}">
          <strong>${escapeHtml(o.customer_name || "")}</strong>
          <span class="sales-check-line"><span class="muted">${t("sales_check_app")} ${escapeHtml(o.order_code)} · ${escapeHtml(formatDateDMY(o.date))}</span><span>${formatAmd(o.amount)}</span></span>
          <span class="sales-check-line"><span class="muted">${t("sales_src_excel")} ${escapeHtml(o.excel.order_id)} · ${escapeHtml(formatDateDMY(o.excel.date))}</span><span>${formatAmd(o.excel.total)}</span></span>
        </button>`
      )
      .join("")}</div>`);
  overlay.querySelectorAll(".sales-check-row").forEach((b) => b.addEventListener("click", () => leaveSheetTo(overlay, navigate, `#/orders?open=${b.dataset.id}`)));
}

const orderCount = (rows) => rows.filter((o) => !o.is_return).length; // a return is no order

// The Sales tab: renders into `root` (the page body under the Sales | Payments
// switch). Returns what the shell needs: the Excel rows.
async function renderSalesTab(root, navigate) {
  const today = new Date();
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  let from = formatDateInput(monthStart);
  let to = formatDateInput(today);
  let channel = "";
  let q = "";
  let searchTimer = null;

  root.innerHTML = `
    <div class="sales-tab-content">
      <div id="sales-sync-hint-text" hidden>
        <div id="sales-sync-badge"></div>
        <p class="muted sales-source-hint">${t("sales_source_hint")}</p>
      </div>
      <div class="pill-date-filter-row">
        <div class="pill-date-filter-wrap">
          <button type="button" class="pill-date-filter-btn" tabindex="-1" aria-hidden="true">
            <span class="pill-date-filter-caption">${t("date_from")}</span>
            <span class="pill-date-filter-value" id="sales-from-value">${formatSalesDateCaption(from)}</span>
          </button>
          <input type="date" class="pill-date-picker-input" id="sales-from" value="${from}" aria-label="${t("date_from")}" />
        </div>
        <div class="pill-date-filter-wrap">
          <button type="button" class="pill-date-filter-btn" tabindex="-1" aria-hidden="true">
            <span class="pill-date-filter-caption">${t("date_to")}</span>
            <span class="pill-date-filter-value" id="sales-to-value">${formatSalesDateCaption(to)}</span>
          </button>
          <input type="date" class="pill-date-picker-input" id="sales-to" value="${to}" aria-label="${t("date_to")}" />
        </div>
      </div>
      <div class="customer-stats-bar sales-channel-bar" id="sales-channel-bar" aria-label="${escapeHtml(t("sales_channel_filter"))}"></div>
      <div class="list-toolbar">
        <label class="visually-hidden" for="sales-search">${t("sales_search_placeholder")}</label>
        <input type="search" id="sales-search" placeholder="${t("sales_search_placeholder")}" aria-label="${t("sales_search_placeholder")}" />
      </div>
      <p class="form-error" id="sales-error" hidden></p>
      <div class="sales-subtotal-row">
        <button type="button" class="settings-hint-icon" id="sales-sync-hint-btn" aria-label="${t("more_info")}">!</button>
        <p class="sales-subtotal-bar" id="sales-subtotal"></p>
      </div>
      <p class="muted sales-incl-app" id="sales-incl-app" hidden></p>
      <button type="button" class="btn sales-check-btn" id="sales-check-btn" hidden></button>
      <button type="button" class="btn sales-check-btn" id="sales-compare-btn">${t("sales_cmp_btn")}</button>
      <div id="sales-list" class="card-list"></div>
    </div>
  `;

  const container = root.querySelector(".sales-tab-content");
  const listEl = container.querySelector("#sales-list");
  const errorEl = container.querySelector("#sales-error");
  const subtotalEl = container.querySelector("#sales-subtotal");
  const syncHintTextEl = container.querySelector("#sales-sync-hint-text");
  const syncBadgeEl = container.querySelector("#sales-sync-badge");
  const fromInput = container.querySelector("#sales-from");
  const toInput = container.querySelector("#sales-to");
  const channelBarEl = container.querySelector("#sales-channel-bar");
  const searchInput = container.querySelector("#sales-search");
  const inclAppEl = container.querySelector("#sales-incl-app");
  const checkBtn = container.querySelector("#sales-check-btn");
  container.querySelector("#sales-compare-btn").addEventListener("click", async () => (await import("./sales/compareSheet.js")).openCompareSheet({ from, to, navigate }));
  let toCheck = [];
  let waiting = null; // delivered, not recorded yet (null: Excel live)
  inclAppEl.addEventListener("click", (e) => e.target.closest("button") && navigate("#/recorded"));
  checkBtn.addEventListener("click", () => openCheckSheet(toCheck.filter((o) => !channel || o.channel === channel), navigate));
  let lastRows = [];
  let channelPills = [{ value: "", label: t("all_statuses"), count: 0 }];

  // The sync-freshness note and the "what this data is" explanation sit
  // behind the single "!" icon left of the subtotal (opens a popup).
  const syncHintBtn = container.querySelector("#sales-sync-hint-btn");
  syncHintBtn.addEventListener("click", () => openInfoPopup(syncHintTextEl.innerHTML));

  // Same tappable-pill filter as Activity's "by sales manager" bar (see
  // views/activity.js's renderManagerPills) -- tapping the pill that's
  // already active clears the filter, so "All" isn't the only way back.
  function renderChannelBar() {
    channelBarEl.innerHTML = channelPills
      .map(
        (p) => `
      <button type="button" class="stat-pill ${channel === p.value ? "stat-pill-active" : ""}" data-channel="${escapeHtml(p.value)}" aria-pressed="${channel === p.value}">
        <strong>${p.count}</strong>
        <span>${escapeHtml(p.label)}</span>
      </button>`
      )
      .join("");
    channelBarEl.querySelectorAll(".stat-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        channel = channel === btn.dataset.channel ? "" : btn.dataset.channel;
        showChannel();
      });
    });
  }

  // Row 1: order id · ERP customer id · sales channel -------- amount (bold,
  // right-aligned). Row 2: customer name
  // (bold). The date itself lives on the group heading above, not the row
  // -- order_date is a date-only server field, so it's identical across
  // every card in one group and would just repeat.
  // Where the order came from (owner, 2026-11-12): "App" = placed in the app and found in the Excel by the sync, "Excel" = entered in the
  // Excel directly, "App · not in Excel" = a delivered app order the Excel does not hold yet (2026-12-24). Sits just left of the amount.
  const sourceChipHtml = (o) =>
    o.is_return ? `<span class="badge badge-warning sales-src-chip">${t("sales_src_return")}</span>`
      : o.recorded ? "" // Excel stopped: every new sale is the app's, nothing to tell apart
      : o.app_order_id ? `<span class="badge badge-warning sales-src-chip">${t("sales_not_in_excel")}</span>`
      : `<span class="badge ${o.from_app ? "badge-info" : "badge-neutral"} sales-src-chip">${t(o.from_app ? "sales_src_app" : "sales_src_excel")}</span>`;
  const appAttr = (o) => (o.app_order_id ? `data-app-order-id="${Number(o.app_order_id)}" ` : "");
  // an order only the app has opens as the app order; the others as the Excel order
  const openRow = ({ appOrderId, erpCustomerId, orderId }) => (appOrderId ? navigate(`#/orders?open=${appOrderId}`) : openSalesOrderSheet(erpCustomerId, orderId, navigate));
  function rowHtml(o) {
    return `
      <button type="button" class="card sales-order-card ${unpaidRowClass(o)}" ${appAttr(o)}data-erp-customer-id="${escapeHtml(o.erp_customer_id)}" data-order-id="${escapeHtml(o.order_id)}">
        <div class="sales-order-row">
          <span class="muted">${[o.order_id, o.erp_customer_id, o.channel ? channelDisplayLabel(o.channel) : ""].filter(Boolean).map(escapeHtml).join(" · ")}</span>
          ${sourceChipHtml(o)}<span class="text-amount sales-order-amount">${formatAmd(Number(o.total_amd))}</span>
        </div>
        <div class="sales-order-name-row">
          <strong>${escapeHtml(o.customer_name || "")}</strong>
          ${Number(o.unpaid_amd) > 0 ? dueChipHtml(o.due_days) : ""}
        </div>
      </button>`;
  }

  // Desktop (owner, 2026-10-25: Sales as a table, like Debt balances): one row per order with the facts side by side; a heading click sorts the
  // loaded rows, the day groups stay while the table is in date order.
  const deskQuery = window.matchMedia("(min-width: 1024px)");
  let deskSort = "date";
  let deskReversed = false;
  // read when the table is drawn, not when the screen opens: a text that arrives a moment later must not stay as its name
  const deskCells = () => [
    { items: [{ label: t("desk_col_date"), key: "date" }] },
    { items: [{ label: t("desk_col_customer"), key: "customer" }] },
    { items: [{ label: t("desk_col_order"), key: "order" }] },
    { items: [{ label: t("desk_col_channel"), key: "channel" }] },
    { align: "end", items: [{ label: t("desk_col_liters"), key: "liters" }] },
    { items: [{ label: t("desk_col_payment") }] },
    { align: "end", items: [{ label: t("desk_col_amount"), key: "amount" }] },
  ];
  const DESK_SORTERS = {
    date: (a, b) => String(a.order_date).localeCompare(String(b.order_date)),
    customer: (a, b) => String(a.customer_name || "").localeCompare(String(b.customer_name || "")),
    order: (a, b) => String(a.order_id).localeCompare(String(b.order_id)),
    channel: (a, b) => String(a.channel || "").localeCompare(String(b.channel || "")),
    liters: (a, b) => Number(a.total_liters || 0) - Number(b.total_liters || 0),
    amount: (a, b) => Number(a.total_amd || 0) - Number(b.total_amd || 0),
  };
  const onDeskChange = () => {
    if (!listEl.isConnected) return deskQuery.removeEventListener("change", onDeskChange);
    if (lastRows.length) render(lastRows);
  };
  deskQuery.addEventListener("change", onDeskChange);
  function deskRowHtml(o) {
    const cell = (main, sub, cls = "") => `<div class="dtl-cell ${cls}"><span class="dtl-main">${main}</span>${sub ? `<span class="dtl-sub muted">${sub}</span>` : ""}</div>`;
    const unpaid = Number(o.unpaid_amd) > 0;
    return `<div class="list-row dtl-row sales-desk-row ${unpaidRowClass(o)}" role="button" tabindex="0" ${appAttr(o)}data-erp-customer-id="${escapeHtml(o.erp_customer_id)}" data-order-id="${escapeHtml(o.order_id)}">
      <span></span>
      ${cell(escapeHtml(formatDateDMY(String(o.order_date).slice(0, 10))), "")}
      ${cell(`<strong>${escapeHtml(o.customer_name || "")}</strong>`, `ID ${escapeHtml(o.erp_customer_id || "")}`, "dtl-name")}
      ${cell(escapeHtml(o.order_id), "")}
      ${cell(escapeHtml(o.channel ? channelDisplayLabel(o.channel) : ""), "")}
      ${cell(escapeHtml(formatLiters(Number(o.total_liters || 0))), "", "dtl-end")}
      ${cell(unpaid ? dueChipHtml(o.due_days) : `<span class="muted">&mdash;</span>`, unpaid ? escapeHtml(formatAmd(Number(o.unpaid_amd))) : "")}
      ${cell(`${sourceChipHtml(o)}<strong class="text-amount">${formatAmd(Number(o.total_amd))}</strong>`, "", "dtl-end")}
      <span></span>
    </div>`;
  }
  function renderDesk(rows) {
    const sorted = [...rows].sort(DESK_SORTERS[deskSort]);
    // natural direction (the arrow down): newest, biggest and longest first; names, orders and channels A-Z
    const biggestFirst = ["date", "amount", "liters"].includes(deskSort);
    if (biggestFirst !== deskReversed) sorted.reverse();
    const day = (rs) => ({ total: rs.reduce((n, o) => n + Number(o.total_amd || 0), 0), liters: rs.reduce((n, o) => n + Number(o.total_liters || 0), 0), count: orderCount(rs) });
    let body;
    if (deskSort === "date") {
      const groups = [];
      for (const o of sorted) {
        const k = String(o.order_date).slice(0, 10);
        if (groups.at(-1)?.key !== k) groups.push({ key: k, rows: [] });
        groups.at(-1).rows.push(o);
      }
      body = groups
        .map((g) => {
          const d = day(g.rows);
          return `<div class="dtl-group"><strong>${formatSalesDateHeading(g.key)}</strong><span class="muted">${formatAmd(d.total)} | ${formatLiters(d.liters)} | ${d.count} ${t("sales_order_count")}</span></div>${g.rows.map(deskRowHtml).join("")}`;
        })
        .join("");
    } else {
      body = sorted.map(deskRowHtml).join("");
    }
    listEl.classList.add("dtl-list", "sales-desk-list");
    listEl.innerHTML = `${deskHeadHtml("desk-thead-sales", deskCells())}<div>${body}</div>`;
    const headEl = listEl.querySelector(".desk-thead");
    paintDeskHead(headEl, deskSort, deskReversed);
    wireDeskHead(headEl, (key) => {
      if (deskSort === key) deskReversed = !deskReversed;
      else {
        deskSort = key;
        deskReversed = false;
      }
      renderDesk(rows);
    });
    listEl.querySelectorAll(".sales-desk-row").forEach((row) => {
      const open = () => openRow(row.dataset);
      row.addEventListener("click", open);
      row.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open()));
    });
  }

  // Grouped by the order's own calendar day -- each day's header row totals
  // just that day's orders: amount, liters (server's total_liters, summed
  // from size_l), and order count. Same one-pass-totals-then-render shape
  // as Orders' own per-day grouping (views/orders.js's paint()), so a long
  // date range doesn't re-scan `rows` once per row it contains.
  function renderAppNotes(rows) {
    const own = rows.filter((o) => o.app_order_id);
    const late = waiting?.filter((o) => !channel || o.channel === channel);
    // Excel stopped: the delivered orders the accountant has not recorded yet (no sale until then); a tap opens them
    inclAppEl.hidden = late ? !late.length : !own.length;
    inclAppEl.classList.toggle("sales-waiting", Boolean(late?.length));
    if (late) {
      const text = late.length ? escapeHtml(t("sales_waiting").replace("{amount}", formatAmd(late.reduce((n, o) => n + o.amount, 0))).replace("{n}", late.length)) : "";
      inclAppEl.innerHTML = text && seesUnrecordedBadge(state.user.role) ? `<button type="button" class="link-btn">${text}</button>` : text; // (the list itself: who may open it)
    }
    else inclAppEl.textContent = own.length ? t("sales_incl_app").replace("{amount}", formatAmd(own.reduce((n, o) => n + Number(o.total_amd || 0), 0))).replace("{n}", own.length) : "";
    const check = toCheck.filter((o) => !channel || o.channel === channel);
    checkBtn.hidden = !check.length;
    checkBtn.textContent = check.length ? t("sales_check_btn").replace("{n}", check.length).replace("{amount}", formatAmd(check.reduce((n, o) => n + o.amount, 0))) : "";
  }
  function render(rows) {
    renderAppNotes(rows);
    if (!rows.length) {
      subtotalEl.textContent = "";
      listEl.classList.remove("dtl-list", "sales-desk-list");
      listEl.innerHTML = `<p class="empty-state">${t("sales_empty")}</p>`;
      return;
    }
    const subtotal = rows.reduce((sum, o) => sum + Number(o.total_amd || 0), 0);
    const subtotalLiters = rows.reduce((sum, o) => sum + Number(o.total_liters || 0), 0);
    subtotalEl.textContent = `${t("sales_subtotal")}${labelColon()}${formatAmd(subtotal)} (${formatLiters(subtotalLiters)} | ${orderCount(rows)} ${t("sales_order_count")})`;
    if (deskQuery.matches) return renderDesk(rows);
    listEl.classList.remove("dtl-list", "sales-desk-list");

    const dayTotals = new Map();
    for (const o of rows) {
      const dateKey = String(o.order_date).slice(0, 10);
      const day = dayTotals.get(dateKey) ?? { total: 0, liters: 0, count: 0 };
      day.total += Number(o.total_amd || 0);
      day.liters += Number(o.total_liters || 0);
      day.count += o.is_return ? 0 : 1;
      dayTotals.set(dateKey, day);
    }

    let lastDateKey = null;
    listEl.innerHTML = rows
      .map((o) => {
        const dateKey = String(o.order_date).slice(0, 10);
        let dateHeading = "";
        if (dateKey !== lastDateKey) {
          lastDateKey = dateKey;
          const day = dayTotals.get(dateKey);
          dateHeading = `
            <div class="order-date-heading">
              <span class="order-date-heading-label">${formatSalesDateHeading(dateKey)}</span>
              <span class="order-date-heading-stats">${formatAmd(day.total)} | ${formatLiters(day.liters)} | ${day.count} ${t("sales_order_count")}</span>
            </div>`;
        }
        return `${dateHeading}${rowHtml(o)}`;
      })
      .join("");

    listEl.querySelectorAll(".sales-order-card").forEach((card) => {
      card.addEventListener("click", () => openRow(card.dataset));
    });
  }

  // The period's sales are fetched once, without a channel; a channel pill only filters them on the phone, so switching channels is
  // instant (owner, 2026-10-29: "sales channel filter works too slow and doesn't cache"). The last answer for the same period and
  // search opens at once and refreshes in the background (listCache). Only when the server had to cut the list short (more rows than
  // it sends) does a channel ask the server for its own rows.
  let allRows = [];
  let allComplete = true;
  let loadSeq = 0;
  const ROW_LIMIT = () => (q ? 1000 : 10000); // routes/sales.js SEARCH_ROW_LIMIT / its plain limit
  const baseParams = () => ({ from, to, ...(q ? { q } : {}) });
  const baseKey = () => `sales:${from}:${to}:${q}`;

  function paintPills() {
    const counts = new Map();
    for (const r of allRows) if (r.channel) counts.set(r.channel, (counts.get(r.channel) || 0) + (r.is_return ? 0 : 1));
    channelPills = [
      { value: "", label: t("all_statuses"), count: orderCount(allRows) },
      ...[...counts.entries()].map(([code, count]) => ({ value: code, label: channelDisplayLabel(code), count })).sort((a, b) => b.count - a.count),
    ];
    // a channel that has no rows in this period any more stays visible (with 0) while it is the chosen one
    if (channel && !counts.has(channel)) channelPills.push({ value: channel, label: channelDisplayLabel(channel), count: 0 });
    renderChannelBar();
  }

  function showRows(rows) {
    lastRows = rows;
    render(rows);
  }

  function showChannel() {
    renderChannelBar();
    if (!channel) return showRows(allRows);
    if (allComplete) return showRows(allRows.filter((r) => r.channel === channel));
    const seq = loadSeq;
    const chosen = channel;
    loadWithCache(`${baseKey()}:${chosen}`, () => api.getSales({ ...baseParams(), channel: chosen }), ({ rows }) => {
      if (seq === loadSeq && chosen === channel) showRows(rows);
    }).catch((err) => showError(err));
  }

  function showError(err) {
    errorEl.textContent = err.message;
    errorEl.hidden = false;
    listEl.innerHTML = "";
    subtotalEl.textContent = "";
  }

  async function load() {
    const seq = ++loadSeq;
    errorEl.hidden = true;
    let painted = false;
    // the loading line only while nothing is there to show (a saved copy paints at once)
    const spinner = setTimeout(() => {
      if (!painted && seq === loadSeq) listEl.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
    }, 120);
    try {
      await loadWithCache(baseKey(), () => api.getSales(baseParams()), ({ rows, sync, to_check, waiting: late }) => {
        if (seq !== loadSeq) return;
        painted = true;
        allRows = rows;
        toCheck = to_check ?? [];
        waiting = late ?? null;
        allComplete = rows.length < ROW_LIMIT();
        syncBadgeEl.innerHTML = syncBadgeHtml(sync);
        paintPills();
        showChannel();
      });
    } catch (err) {
      if (seq === loadSeq) showError(err);
    } finally {
      clearTimeout(spinner);
    }
  }

  const fromValueEl = container.querySelector("#sales-from-value");
  const toValueEl = container.querySelector("#sales-to-value");
  fromInput.addEventListener("change", () => {
    from = fromInput.value || from;
    fromValueEl.textContent = formatSalesDateCaption(from);
    load();
  });
  toInput.addEventListener("change", () => {
    to = toInput.value || to;
    toValueEl.textContent = formatSalesDateCaption(to);
    load();
  });
  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      q = searchInput.value.trim();
      load();
    }, 300);
  });

  refreshOnPull(root.closest(".detail-view"), load);
  load();

  return {
    getExport: () => ({
      filename: `sales-${from}_${to}`,
      sheet: t("sales_title"),
      columns: [
        { header: t("xl_date"), width: 12 },
        { header: t("xl_order_id"), width: 16 },
        { header: t("xl_customer_id"), width: 14 },
        { header: t("xl_customer_name"), width: 34 },
        { header: t("xl_channel"), width: 18 },
        { header: t("xl_amount"), type: "number", width: 14 },
        { header: t("xl_liters"), type: "number", width: 10 },
        { header: t("xl_qty"), type: "number", width: 8 },
      ],
      rows: lastRows.map((o) => [String(o.order_date).slice(0, 10), o.order_id, o.erp_customer_id, o.customer_name, o.channel ? channelDisplayLabel(o.channel) : "", o.total_amd, o.total_liters, o.total_qty]),
    }),
  };
}

// Sales | Payments: one page, two tabs. Sales (ERP order history) is the
// default; Payments (customer payments from the Excel Cashflow sheet) is the
// former Reports > Payments (Excel) report. The paper-plane icon exports the
// table currently shown to Excel.
export async function renderSales(root, navigate) {
  // Only office roles with financial access see this page; the server rejects
  // others with a plain 403, so check first instead of rendering a
  // working-looking shell over a raw "Not allowed".
  if (!seesFinancialExports()) {
    root.innerHTML = `
      <div class="detail-view">
        <div class="detail-header">
          <button class="icon-btn" id="back-btn" aria-label="${t("back")}">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
          </button>
          <div class="detail-header-title"><h1>${t("sales_title")}</h1></div>
        </div>
        <p class="empty-state">${t("not_allowed")}</p>
      </div>
    `;
    root.querySelector("#back-btn").addEventListener("click", () => navigate.goBack("#/dashboard"));
    return;
  }

  let tab = /[?&]tab=payments/.test(location.hash) ? "payments" : "sales";
  let current = null;
  let paintSeq = 0;

  root.innerHTML = `
    <div class="detail-view">
      <div class="detail-header sales-tab-header">
        <button class="icon-btn" id="back-btn" aria-label="${t("back")}">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <div class="detail-header-title">
          <h1 class="sales-tab-switch" role="tablist">
            <button type="button" role="tab" class="sales-tab-btn" data-tab="sales">${t("sales_title")}</button>
            <button type="button" role="tab" class="sales-tab-btn" data-tab="payments">${t("payments_title")}</button>
          </h1>
        </div>
        <div class="detail-header-actions">
          <button type="button" class="icon-btn" id="sales-export-btn" aria-label="${t("export_excel")}">${icons.send}</button>
        </div>
      </div>
      <div id="sales-tab-body"></div>
    </div>
  `;
  const container = root.querySelector(".detail-view");
  const bodyEl = container.querySelector("#sales-tab-body");
  const exportBtn = container.querySelector("#sales-export-btn");
  container.querySelector("#back-btn").addEventListener("click", () => navigate.goBack("#/dashboard"));

  async function showTab() {
    const mine = ++paintSeq;
    container.querySelectorAll(".sales-tab-btn").forEach((b) => {
      const active = b.dataset.tab === tab;
      b.classList.toggle("sales-tab-active", active);
      b.setAttribute("aria-selected", String(active));
    });
    bodyEl.innerHTML = "";
    current = null;
    const mod = tab === "payments" ? (await import("./salesPayments.js")).renderPaymentsTab : renderSalesTab;
    if (mine !== paintSeq) return;
    current = await mod(bodyEl, navigate);
  }
  container.querySelectorAll(".sales-tab-btn").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.tab === tab) return;
      tab = b.dataset.tab;
      showTab();
    })
  );
  exportBtn.addEventListener("click", async () => {
    const spec = current?.getExport();
    if (!spec || !spec.rows.length) {
      alert(t("export_nothing"));
      return;
    }
    exportBtn.disabled = true;
    try {
      const blob = await api.buildXlsx({ filename: spec.filename, sheet: spec.sheet, columns: spec.columns, rows: spec.rows });
      await saveBlob(blob, `${spec.filename}.xlsx`);
    } catch (err) {
      alert(err.message);
    } finally {
      exportBtn.disabled = false;
    }
  });
  showTab();
}
