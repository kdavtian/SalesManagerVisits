// The stock the app knows is on the shelf right now (owner, 2026-11-04: "the stock count should be compared with real product stock quantity
// from app, not from excel, as the recent sales may be not recorded in excel"). Used by the stock count (stockCount.js) as the number the
// counted quantity is compared with ("Ծրագրով մնացորդ").
//
//   Excel stock (products.stock_qty, as of the last sync)
//   - pieces packed and taken out of the warehouse (order status packed_stock_out: Excel does not have them -- an order the workbook
//     shows is moved to delivered by the sync, erpAutoMatch.js)
//   - pieces of orders delivered in the app that Excel does not hold yet: no "found in Excel" link (erp_matched_order_id, set by the sync
//     in erpAutoMatch.js). The same "not in Excel yet" rule as the live debt (money/liveDebt.js): a sync alone does not prove the
//     accountant entered the sale, only the match does. Only deliveries of the last MATCH_WINDOW_DAYS: the sync looks for an order in the
//     workbook up to 14 days after its delivery, so an older one that never matched (a customer with no ERP id, a total entered
//     differently) is taken as already in the Excel stock instead of being subtracted forever.
//   + pieces of returns the warehouse received back in good condition that Excel does not hold yet (order_returns.recorded_at empty, or
//     marked by hand after the last product sync: the accountant marks a return AFTER entering it in Excel, so any sync after the mark has it).
//   + pieces of purchases received in the app (Warehouse > Incoming) that Excel cannot hold yet: see ARRIVED_NOT_IN_EXCEL_COND.
// Packed orders follow the same 14-day "Excel clock" as deliveries (review 2026-11-23): a packed order the sync could not move to
// delivered (the accountant entered the sale under another total) used to be subtracted for ever.
// Orders only submitted or confirmed are NOT subtracted: their goods are still on the shelf (unlike products.js "reserved", which answers
// "how much can still be sold"). Unknown Excel stock stays unknown (NULL).
//
// `p` must be the products row alias of the surrounding query.
import { EXCEL_CLOCK_DAY_SQL, EXCEL_CLOCK_SQL, EXCEL_LAST_ORDER_DAY_SQL, EXCEL_STOPPED_AT_SQL, afterExcelStopSql } from "../erp/excelStopped.js";

export const MATCH_WINDOW_DAYS = 14; // erpAutoMatch.js markAppRowsInExcel: erp.d <= delivered_d + 14
// The three corrections as separate pieces, so the stock count can SHOW where its number comes from (appStockParts) and the total below
// is built from exactly the same SQL. `p` must be the products row alias of the surrounding query.
// The Excel's "now": the newest order date the workbook holds (+1 day). An unmatched delivery is released after MATCH_WINDOW_DAYS of THAT clock,
// not of the wall clock: when the upload stops for two weeks (a holiday, a broken bot) the app must not hand those pieces back to sale while the
// Excel stock still includes them (review of 2026-11-11). No Excel orders at all: the wall clock.
// Excel stopped (plan X1, erp/excelStopped.js): the newest order day Excel held when it stopped, read from the setting, so a stray late
// upload cannot move the clock: what the app delivered after the stop then stays "not in Excel" (subtracted) for good.
export const EXCEL_NOW_SQL = `LEAST(now(), COALESCE(COALESCE(${EXCEL_LAST_ORDER_DAY_SQL}, (SELECT max(order_date) FROM erp_order_lines))::timestamp AT TIME ZONE 'Asia/Yerevan' + interval '1 day', now()))`;
// Where the match window starts. Excel stopped (plan X1): from 00:00 (Yerevan) of the Excel's last order day - MATCH_WINDOW_DAYS, the same
// first day as the debt (money/liveDebt.js LIMITS_SQL) and the one-off review list (orders/excelStopReview.js). Live: as before.
export const WINDOW_START_SQL = `COALESCE((${EXCEL_LAST_ORDER_DAY_SQL} - ${MATCH_WINDOW_DAYS})::timestamp AT TIME ZONE 'Asia/Yerevan' - interval '1 microsecond', ${EXCEL_NOW_SQL} - interval '${MATCH_WINDOW_DAYS} days')`;
// Excel stopped (plan X1, review M2): a stock typed by hand after the stop (products.stock_changed_at later than the stop: a shelf count)
// is that product's new baseline -- what left or came back BEFORE it is inside the typed number, so it is not subtracted / added again.
// true = the movement at `timeSql` of the product `productIdCol` still counts. Always true while Excel is live.
export const afterStockBaselineSql = (productIdCol, timeSql) => `(${EXCEL_STOPPED_AT_SQL} IS NULL
     OR NOT COALESCE((SELECT pb.stock_changed_at FROM products pb WHERE pb.id = ${productIdCol}) > GREATEST(${EXCEL_STOPPED_AT_SQL}, ${timeSql}), false))`;
// The same baseline as a cheap pre-filter on the order's last change (plan X4, performance): the goods never left the shelf after the order's
// last change (LEFT_SHELF_AT <= o.updated_at), so an order last changed before the product's baseline is inside the counted number and
// the history lookups below are skipped for it. Exactly the rows afterStockBaselineSql drops (">=": the equal moment goes on to the full
// check). Always true while Excel is live, or for a product with no baseline after the stop. `o` = the orders alias.
export const baselinePrefilterSql = (productIdCol) => `(${EXCEL_STOPPED_AT_SQL} IS NULL
     OR o.updated_at >= COALESCE((SELECT pb.stock_changed_at FROM products pb WHERE pb.id = ${productIdCol} AND pb.stock_changed_at > ${EXCEL_STOPPED_AT_SQL}), '-infinity'::timestamptz))`;
export const PACKED_AT = `COALESCE((SELECT max(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = 'packed_stock_out'), o.updated_at)`;
// Packed and taken out, inside the match window (updated_at first: a packing is never later than the order's last change). `o` = the orders alias.
// `oi` = the order_items alias (the stock baseline is the line's product).
// The goods LEFT THE SHELF when the order was first packed and taken out (else when it was delivered): what a stock baseline typed after
// the stop is compared with (second review M1: packed before a shelf count, delivered after it, was subtracted twice).
export const LEFT_SHELF_AT = `COALESCE((SELECT min(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = 'packed_stock_out'),
     COALESCE((SELECT max(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = 'delivered' AND h.old_status IS DISTINCT FROM 'recorded'), o.updated_at))`;
export const PACKED_OUT_COND = `(o.status = 'packed_stock_out' AND o.updated_at > ${WINDOW_START_SQL} AND ${baselinePrefilterSql("oi.product_id")}
     AND ${PACKED_AT} > ${WINDOW_START_SQL}
     AND ${afterStockBaselineSql("oi.product_id", LEFT_SHELF_AT)})`;
export const PACKED_OUT_SQL = `COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE oi.product_id = p.id AND o.cancelled_at IS NULL AND ${PACKED_OUT_COND}), 0)`;
export const DELIVERED_AT = `COALESCE((SELECT max(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = 'delivered' AND h.old_status IS DISTINCT FROM 'recorded'), o.updated_at)`;
// Delivered in the app, not found in the Excel, inside the match window. `o` = the orders alias. updated_at is checked first (a delivery is never
// later than the order's last change), so the history lookup runs only for the few recent ones -- the products list stays fast.
// `oi` = the order_items alias (the stock baseline is the line's product).
export const DELIVERED_NOT_IN_EXCEL_COND = `(o.status IN ('delivered', 'recorded') AND o.erp_matched_order_id IS NULL AND NOT o.delivered_from_erp
     AND o.updated_at > ${WINDOW_START_SQL} AND ${baselinePrefilterSql("oi.product_id")}
     AND ${DELIVERED_AT} > ${WINDOW_START_SQL}
     AND ${afterStockBaselineSql("oi.product_id", LEFT_SHELF_AT)})`;
export const DELIVERED_NOT_IN_EXCEL_SQL = `COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE oi.product_id = p.id AND o.cancelled_at IS NULL AND ${DELIVERED_NOT_IN_EXCEL_COND}), 0)`;
// FOR INFORMATION, never subtracted: delivered in the app 15..180 days ago and still not found in Excel. After MATCH_WINDOW_DAYS the app stops
// subtracting an unmatched delivery (it takes it as already in the Excel stock). If Excel in fact never got that sale (a customer without an
// ERP id, a sale the accountant forgot), the app's number is TOO HIGH by exactly this much: the shelf holds less than the app says.
export const DELIVERED_OLDER_NOT_IN_EXCEL_SQL = `COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE oi.product_id = p.id AND o.cancelled_at IS NULL
                AND o.status IN ('delivered', 'recorded') AND o.erp_matched_order_id IS NULL AND NOT o.delivered_from_erp
                AND ${DELIVERED_AT} BETWEEN ${EXCEL_NOW_SQL} - interval '180 days' AND ${WINDOW_START_SQL}), 0)`;
// `r` = order_returns, `ri` = order_return_items, `p` = products.
export const RETURNS_BACK_COND = `(r.kind = 'return' AND r.status = 'done' AND COALESCE(ri.condition, 'good') = 'good'
                AND (r.recorded_at IS NULL OR (r.recorded_via = 'manual' AND p.synced_at IS NOT NULL AND r.recorded_at > p.synced_at))
                AND ${afterStockBaselineSql("ri.product_id", "COALESCE(r.received_at, r.decided_at, r.requested_at)")})`;
export const RETURNS_BACK_SQL = `COALESCE((SELECT SUM(ri.quantity) FROM order_return_items ri JOIN order_returns r ON r.id = ri.return_id
              WHERE ri.product_id = p.id AND ${RETURNS_BACK_COND}), 0)`;
// Purchases received in the app that the Excel cannot hold yet (review 2026-11-23). Counted only while ALL of these hold, so a doubt always
// ends on the safe side (less free stock, never stock that is not there):
//   - received in the last ARRIVED_WINDOW_DAYS, on an invoice dated in that window (an old invoice typed in afterwards is taken as in Excel);
//   - no Excel purchase invoice of the same number and date yet (erp_purchase_lines, the same pairing as the Purchases screen);
//   - the product's Excel stock has not changed since the goods arrived (products.stock_changed_at, migration 223): once it has, the Excel
//     may well include them -- an invoice entered with another number or date must not be added a second time.
// Excel stopped (plan X1, erp/excelStopped.js): a purchase that arrived AFTER the stop counts with no time limit (Excel will never hold
// it); one that arrived before keeps the window above, measured from the stop instead of now (EXCEL_CLOCK_SQL is now() while Excel is live).
// `i` = purchase_invoices, `p` = products.
export const ARRIVED_WINDOW_DAYS = 14;
const INVOICE_KEY = (col) => `lower(regexp_replace(trim(${col}), '\\s+', ' ', 'g'))`;
// the Excel holds this purchase invoice (same number and date)
const IN_EXCEL_PURCHASES = `EXISTS (SELECT 1 FROM erp_purchase_lines e WHERE e.invoice_date = i.invoice_date AND ${INVOICE_KEY("e.invoice_no")} = ${INVOICE_KEY("i.invoice_no")})`;
export const ARRIVED_NOT_IN_EXCEL_COND = `(i.status = 'arrived' AND i.arrived_at IS NOT NULL
     AND (${afterExcelStopSql("i.arrived_at")} OR (i.arrived_at > ${EXCEL_CLOCK_SQL} - interval '${ARRIVED_WINDOW_DAYS} days'
          AND i.invoice_date > ${EXCEL_CLOCK_DAY_SQL} - ${ARRIVED_WINDOW_DAYS}))
     AND i.arrived_at > COALESCE(p.stock_changed_at, '-infinity'::timestamptz)
     AND NOT ${IN_EXCEL_PURCHASES})`;
// The pieces of an arrived purchase that the app's stock (APP_STOCK_SQL) HOLDS: added as "not in Excel yet" (the condition above), or inside
// Excel's own stock (Excel holds the invoice, or Excel's stock of the product changed after the goods arrived). Outside both (an invoice
// dated before the window, not in Excel, the Excel stock unchanged since) the pieces are in neither. The cost ledger takes exactly these
// pieces out of the stock a receipt found (products/costLayers.js; second review of C2: an old-dated invoice was taken out though never in).
export const ARRIVED_IN_APP_STOCK_COND = `(${ARRIVED_NOT_IN_EXCEL_COND} OR (i.status = 'arrived' AND i.arrived_at IS NOT NULL
     AND (i.arrived_at <= COALESCE(p.stock_changed_at, '-infinity'::timestamptz) OR ${IN_EXCEL_PURCHASES})))`;
export const ARRIVED_NOT_IN_EXCEL_SQL = `COALESCE((SELECT SUM(COALESCE(l.received_qty, l.qty)) FROM purchase_lines l JOIN purchase_invoices i ON i.id = l.invoice_id
              WHERE l.product_id = p.id AND ${ARRIVED_NOT_IN_EXCEL_COND}), 0)`;
// An order HOLDS stock (it is subtracted from the Excel stock to get what can still be sold) while it is open, packed and out, or delivered in
// the app and not yet found in the Excel (the same "not in Excel yet" rule as DELIVERED_NOT_IN_EXCEL_SQL above). `o` = the orders alias.
// Owner, 2026-11-11 (Castrol Dexron VI 1L showed 0 although it is on the shelf, "17 pcs in other orders" nowhere to be found): the catalogue and
// the out-of-stock guard used "delivered and changed after the product's last stock sync" instead. A delivered order the Excel ALREADY holds
// (moved to delivered by the sync itself, or edited later: a signature, a payment link) was subtracted a second time, for as long as that
// product's Excel quantity did not change (synced_at only moves when it does).
// Owner, 2026-11-11: a SUBMITTED order (not yet confirmed) does not hold stock -- the availability is not reduced by it; the order screen warns
// the rep instead when submitted orders already want the pieces (SUBMITTED_SQL), and confirming checks the real stock (orderStock.js).
export const HOLDS_STOCK_SQL = `(o.cancelled_at IS NULL AND (o.status = 'confirmed' OR ${PACKED_OUT_COND} OR ${DELIVERED_NOT_IN_EXCEL_COND}))`;
export const SUBMITTED_SQL = `(o.cancelled_at IS NULL AND o.status = 'submitted')`;
const appStockFrom = (excel) => `(${excel} - ${PACKED_OUT_SQL} - ${DELIVERED_NOT_IN_EXCEL_SQL} + ${RETURNS_BACK_SQL} + ${ARRIVED_NOT_IN_EXCEL_SQL})`;
export const APP_STOCK_SQL = appStockFrom("p.stock_qty");
// The same with an unknown Excel stock (a product made in the app: stock_qty NULL) counted as 0, so the app's own movements still count
// (the cost ledger, products/costLayers.js; Codex review of C2: the whole figure became NULL and the receipts were lost with it).
export const APP_STOCK_KNOWN_SQL = appStockFrom("COALESCE(p.stock_qty, 0)");

// FREE STOCK: what can still be sold (owner, 2026-11-23: one meaning of "reserved" everywhere a rep sells). The same definition in the catalogue,
// the product card, KAD OS, the order screen, the save / confirm checks and the Warehouse list:
//   free = Excel stock − held by orders (HOLDS_STOCK_SQL: confirmed, packed and out, delivered but not in Excel yet)
//          + good returns not in Excel yet + purchases received but not in Excel yet
// Submitted orders are NOT held (owner, 2026-11-11 and 2026-11-23); planning screens (To order, days left) add them on top (warehouse.js).
// `p` = products. heldSql(excludeOrder): an order's own lines never hold stock against itself (excludeOrder = an SQL expression, e.g. "$2").
export const heldSql = (excludeOrder = null) => `COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE oi.product_id = p.id${excludeOrder ? ` AND o.id IS DISTINCT FROM ${excludeOrder}` : ""} AND ${HOLDS_STOCK_SQL}), 0)`;
export const SUBMITTED_QTY_SQL = `COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE oi.product_id = p.id AND ${SUBMITTED_SQL}), 0)`;
// Back on the shelf but not in the Excel stock yet: added to the Excel stock by every stock number that means "on the shelf".
export const BACK_ON_SHELF_SQL = `(${RETURNS_BACK_SQL} + ${ARRIVED_NOT_IN_EXCEL_SQL})`;
export const freeStockSql = (excludeOrder = null) => `(p.stock_qty - ${heldSql(excludeOrder)} + ${BACK_ON_SHELF_SQL})`;

// The same figures for a whole LIST of products in one pass (review 2026-11-23: a subquery per product took 0.96 s for 5,000 products with
// 300,000 order lines, the grouped join 0.14 s -- products.js). `sel` = a CTE holding the products' `id`; add STOCK_FIGURE_JOINS after
// `FROM products p` and select STOCK_FIGURE_COLUMNS (held_qty, submitted_qty, back_on_shelf_qty). free = stock_qty - held + back on shelf.
export const stockFigureCtes = (sel = "sel") => `
     st_held AS (
       SELECT oi.product_id, SUM(oi.quantity) FILTER (WHERE ${HOLDS_STOCK_SQL}) AS held, SUM(oi.quantity) FILTER (WHERE ${SUBMITTED_SQL}) AS submitted
       FROM ${sel} JOIN order_items oi ON oi.product_id = ${sel}.id JOIN orders o ON o.id = oi.order_id
       WHERE ${HOLDS_STOCK_SQL} OR ${SUBMITTED_SQL}
       GROUP BY oi.product_id
     ),
     st_back AS (
       SELECT x.product_id, SUM(x.qty) AS qty FROM (
         SELECT ri.product_id, ri.quantity AS qty
         FROM ${sel} JOIN order_return_items ri ON ri.product_id = ${sel}.id JOIN order_returns r ON r.id = ri.return_id JOIN products p ON p.id = ri.product_id
         WHERE ${RETURNS_BACK_COND}
         UNION ALL
         SELECT l.product_id, COALESCE(l.received_qty, l.qty)
         FROM ${sel} JOIN purchase_lines l ON l.product_id = ${sel}.id JOIN purchase_invoices i ON i.id = l.invoice_id JOIN products p ON p.id = l.product_id
         WHERE ${ARRIVED_NOT_IN_EXCEL_COND}
       ) x GROUP BY x.product_id
     )`;
export const STOCK_FIGURE_JOINS = "LEFT JOIN st_held ON st_held.product_id = p.id LEFT JOIN st_back ON st_back.product_id = p.id";
export const STOCK_FIGURE_COLUMNS = "COALESCE(st_held.held, 0)::int AS held_qty, COALESCE(st_held.submitted, 0)::int AS submitted_qty, COALESCE(st_back.qty, 0)::int AS back_on_shelf_qty";

/** Where the app's number comes from, per product: Excel stock, packed out, delivered but not in Excel yet, returns back, purchases received. As of now. */
export async function appStockParts(db, productIds) {
  if (!productIds.length) return new Map();
  const { rows } = await db.query(
    `SELECT p.id, p.stock_qty AS excel, ${PACKED_OUT_SQL}::int AS packed_out, ${DELIVERED_NOT_IN_EXCEL_SQL}::int AS delivered_not_in_excel,
            ${RETURNS_BACK_SQL}::int AS returns_back, ${ARRIVED_NOT_IN_EXCEL_SQL}::int AS arrived_not_in_excel, ${DELIVERED_OLDER_NOT_IN_EXCEL_SQL}::int AS older_not_in_excel, to_char(p.synced_at AT TIME ZONE 'Asia/Yerevan', 'DD.MM HH24:MI') AS synced_at,
            EXISTS (SELECT 1 FROM stock_counts sc WHERE sc.product_id = p.id AND sc.applied_at IS NOT NULL AND sc.counted_at = p.stock_changed_at) AS opening
     FROM products p WHERE p.id = ANY($1)`,
    [productIds]
  );
  // opening (plan X4): the stock number is the applied opening count (orders/stockBaseline.js), not the Excel's
  return new Map(rows.map((r) => [r.id, { excel: r.excel, packed_out: r.packed_out, delivered_not_in_excel: r.delivered_not_in_excel, returns_back: r.returns_back, arrived_not_in_excel: r.arrived_not_in_excel, older_not_in_excel: r.older_not_in_excel, synced_at: r.synced_at, opening: r.opening }]));
}
