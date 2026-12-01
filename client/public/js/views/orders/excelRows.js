// The Orders list's read-only "Excel" rows (owner 2026-12-01): orders entered only in the Excel / ERP, never through the app, used to be
// invisible here. The server lists them (GET /api/orders/excel-only, server/src/orders/excelOnlyOrders.js); this module decides which
// part of them belongs next to the app orders already loaded, merges both by day and draws an Excel row. Only on the All and Recorded tabs,
// only for the default sort (newest first). An Excel row has no numeric id (kind "excel"): it is never selected, never in the bulk bar,
// the CSV or select-all, and orders.find(id) never sees it (views/orders.js keeps it out of `orders`).
//
// Paging: the app orders come 100 at a time by time, the Excel orders have only a day. Both streams are newest first, so the list shows
// what is known for sure: an app order once every Excel order of a later day is loaded, an Excel order once every app order of its day is
// loaded (it goes after the app orders of the same day). Each Excel request asks for the days the loaded app orders reach ("from" = the
// oldest app day, at most 300 rows), continuing by offset; when the app list is complete, "Load more" pages the older Excel orders alone.
import { escapeHtml, formatAmd, formatDateDMY, formatDayMonth, formatLiters, channelDisplayLabel } from "../../util.js";
import { t } from "../../i18n.js";

const WINDOW_ROWS = 300; // one window: the Excel orders of the days one page of app orders covers
const TAIL_ROWS = 100; // a page of Excel orders older than every app order

const DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Yerevan" });
const dayCache = new WeakMap();
/** The Yerevan day (YYYY-MM-DD) an app order was placed on, as the server counts days. */
export function appOrderDay(o) {
  let day = dayCache.get(o);
  if (!day) {
    day = DAY.format(new Date(o.created_at));
    dayCache.set(o, day);
  }
  return day;
}

/** The Excel rows belong on this view: All or Recorded, sorted by date, newest first. */
export const excelRowsApply = ({ status, sortKey, sortReversed }) => (status === "" || status === "recorded") && sortKey === "date" && !sortReversed;

/** Nothing loaded yet. frontier: every Excel order of a later day than it (and part of its own day) is loaded. */
export const emptyExcel = () => ({ rows: [], loaded: false, exhausted: false, frontier: null });

/** The oldest day the loaded app orders reach, or null when there are no older app orders to load. */
export const appFloor = (appRows, appHasMore) => (appHasMore && appRows.length ? appOrderDay(appRows[appRows.length - 1]) : null);

/** More Excel orders are needed to fill the days the loaded app orders cover (or, the app list being complete, to page further). */
export function needsMoreExcel(excel, floor) {
  if (excel.exhausted) return false;
  if (!excel.loaded) return true;
  return floor == null || excel.frontier > floor;
}

/** Every loaded app order can be shown (no Excel order of a later day is still missing): only then is the next app page useful. */
export const allAppShown = (excel, appRows) => !excel.loaded || excel.exhausted || !appRows.length || appOrderDay(appRows[appRows.length - 1]) >= excel.frontier;

/**
 * Loads the next Excel rows and returns the new state (the old one is left as it was, for the caller's race guard). `base` = the server
 * filters (q, user_id, to); `periodFrom` = the first day of the desktop period filter, if any.
 */
export async function fetchMoreExcel(excel, floor, { base = {}, periodFrom = "" } = {}, fetchPage) {
  let from = floor;
  if (periodFrom && (!from || periodFrom > from)) from = periodFrom;
  const result = await fetchPage({ ...base, ...(from ? { from } : {}), offset: excel.rows.length, limit: from ? WINDOW_ROWS : TAIL_ROWS });
  // the ERP sync may add or link orders between two pages (the offset shifts): an order already shown is not added again
  const seen = new Set(excel.rows.map(excelRowKey));
  const rows = excel.rows.concat(result.rows.filter((r) => !seen.has(excelRowKey(r))));
  if (result.has_more && rows.length) return { rows, loaded: true, exhausted: false, frontier: rows[rows.length - 1].order_date };
  const done = !from || from === periodFrom; // nothing older can come
  return { rows, loaded: true, exhausted: done, frontier: done ? null : from };
}

/** The app orders that can be shown now (see the paging note at the top). */
export function shownAppOrders(appRows, excel) {
  if (!excel.loaded || excel.exhausted) return appRows;
  return appRows.filter((o) => appOrderDay(o) >= excel.frontier);
}

/** The Excel rows that can be shown now: those of a later day than the oldest loaded app order, all of them when the app list is complete. */
export const shownExcelRows = (excel, floor) => (floor == null ? excel.rows : excel.rows.filter((r) => r.order_date > floor));

/** Both lists, newest day first; on one day the app orders first (they have a time), then the Excel ones. */
export function mergeByDay(appRows, excelRows) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < appRows.length || j < excelRows.length) {
    if (j >= excelRows.length || (i < appRows.length && appOrderDay(appRows[i]) >= excelRows[j].order_date)) out.push(appRows[i++]);
    else out.push(excelRows[j++]);
  }
  return out;
}

/** A local Date on an Excel row's day (for the list's day headings, which go by the phone's own day). */
export function excelRowDate(r) {
  const [y, m, d] = String(r.order_date).split("-").map(Number);
  return new Date(y, m - 1, d, 12);
}

/** The day after a YYYY-MM-DD day (an inclusive "to" made exclusive for the server). */
export function nextDay(ymd) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export const excelRowKey = (r) => `${r.erp_customer_id}|${r.erp_order_id}|${r.order_date}`;

// A sheet of a spreadsheet: the row's tile (Excel green, the stage tiles' shape)
const EXCEL_ICON = `<svg class="order-status-svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="17" height="17" rx="2"/><path d="M3.5 9h17M3.5 14.5h17M9.5 9v11.5"/></svg>`;

/** The desktop table's cells for an Excel row, column by column (views/orders.js ORDER_DESK_COLUMNS). */
export function excelDeskCell(key, o) {
  switch (key) {
    case "amount": return formatAmd(Number(o.total_amd));
    case "code": return o.erp_order_id;
    case "rep": return o.sales_rep || "";
    case "erp_id": return o.erp_customer_id || "";
    case "channel": return o.sales_channel ? channelDisplayLabel(String(o.sales_channel)) : "";
    case "status_text": return t("orders_excel_badge");
    case "liters": return Number(o.total_liters) > 0 ? formatLiters(Number(o.total_liters)) : "";
    case "created": return formatDateDMY(o.order_date);
    default: return "";
  }
}

/**
 * One Excel row. A row of a customer the app knows opens that customer's Excel order (the customer card's order sheet); an unknown ERP
 * customer's row is not a button. No select check, no status: it is read-only.
 */
export function excelRowHtml(o, { showsAmounts, cellsHtml, matchedHtml }) {
  const tappable = Boolean(o.customer_id);
  const open = tappable ? `button type="button"` : "div";
  return `
        <${open} class="card list-row order-excel-row${tappable ? "" : " order-excel-row-static"}" data-excel-key="${escapeHtml(excelRowKey(o))}" title="${escapeHtml(t("orders_excel_row_hint"))}">
          <span class="list-row-icon order-tile order-tile-excel" aria-hidden="true">${EXCEL_ICON}</span>
          <div class="list-row-body">
            <div class="list-row-top">
              <strong>${escapeHtml(o.customer_name)}</strong>
              ${showsAmounts ? `<span class="list-row-trailing-text text-amount">${formatAmd(Number(o.total_amd))}</span>` : ""}
            </div>
            <div class="muted list-row-meta">№ ${escapeHtml(o.erp_order_id)}${o.sales_rep ? ` · ${escapeHtml(o.sales_rep)}` : ""} · ${excelRowDayLabel(o.order_date)}</div>
            ${matchedHtml(o)}
            <div class="list-row-bottom"><span class="badge order-excel-badge">${t("orders_excel_badge")}</span></div>
          </div>
          ${cellsHtml(o)}
          ${tappable ? `<span class="chevron">&#8250;</span>` : ""}
        </${tappable ? "button" : "div"}>`;
}

/** Opens the Excel order (the customer card's sheet, loaded when first needed). */
export async function openExcelRow(o) {
  if (!o?.customer_id) return;
  const { openOrderDetailSheet } = await import("../customer/sheets.js");
  openOrderDetailSheet(o.customer_id, o.erp_order_id, { order_id: o.erp_order_id, order_date: o.order_date, total_amd: o.total_amd });
}

// "2 Դկտ" like the app rows' date (the year only when it is not this year); Excel orders have a day, no time.
function excelRowDayLabel(value) {
  const [y, m, d] = String(value).split("-").map(Number);
  if (!y || !m || !d) return formatDateDMY(value);
  return formatDayMonth(new Date(y, m - 1, d), { year: y !== new Date().getFullYear() });
}
