// The product card's Market section (owner, 2026-11-26): for one product, what the field data says about it --
//   - shelf: how many visited shops had it in stock (checkins.available_products, latest assortment check per shop, <= 60 days)
//   - competitors: the brands of the same line and volume with their median prices (Competitor prices report, clean, 90 days)
//   - wishes: customers who asked for it (product_wishes, 90 days)
//   - potential: the litres a month our customers could use on its line (volume potential)
//   - lost sales: when out of stock, the monthly sales it usually makes (Excel, last 3 whole months) and since when it is out
import { pool } from "../../db/pool.js";
import { repFilterSql } from "../../customers/owner.js";
import { SHELF_FRESH_DAYS } from "../../field/shelfData.js";
import { loadPriceEntries } from "./marketPrices.js";
import { buildIndex, ourProducts, marketLines } from "./priceIndex.js";
import { freeStockSql } from "../../orders/appStock.js";
import { canAccessReport } from "../reports.js";
import { liveLineIdForCode } from "../../customers/volumePotentialLines.js";
import { appDemandLines } from "../../products/appDemandLines.js";
import { yerevanToday } from "../../utils/yerevanDate.js";

export const WISH_DAYS = 90;
const SALES_MONTHS = 3;

// role: each part follows the report that shows the same data (Reports > Market and the others), so a per-role report switch also hides it
// on the product card (review): shelf -> market_shelf, competitors -> market_prices, wishes -> product_wishes, line potential ->
// volume_opportunities, sales / out of stock -> product_liters.
// scopeUserId: a sales manager's sales and line potential count only their own customers, as their reports do (Codex review).
export async function productMarket(productId, { role = "admin", scopeUserId = null, now = new Date(), db = pool } = {}) {
  const { rows: [p] } = await db.query(
    // free stock, the number the card and every selling screen show (orders/appStock.js), not the Excel's raw stock
    `SELECT p.id, p.name, p.brand, p.erp_product_id, p.stock_qty, ${freeStockSql()}::int AS free_qty, p.stock_changed_at FROM products p WHERE p.id = $1`,
    [productId]
  );
  if (!p) return null;
  const [seeShelf, seePrices, seeWishes, seePotential, seeSales] = await Promise.all(
    ["market_shelf", "market_prices", "product_wishes", "volume_opportunities", "product_liters"].map((k) => canAccessReport(role, k))
  );
  // the labels a check-in stores for this product: the shop's usual products are "Brand — name" (check-in picker), the name alone for
  // products without a brand, and the ERP's own names of the same product id
  const { rows: erpNames } = p.erp_product_id
    ? await db.query("SELECT DISTINCT brand, product_name FROM erp_order_lines WHERE lower(trim(product_id)) = lower(trim($1)) AND product_name IS NOT NULL", [p.erp_product_id])
    : { rows: [] };
  const labels = new Set();
  const addLabel = (brand, name) => {
    if (!name) return;
    labels.add(String(name).trim().toLowerCase());
    if (brand) labels.add(`${String(brand).trim()} — ${String(name).trim()}`.toLowerCase());
  };
  addLabel(p.brand, p.name);
  for (const r of erpNames) addLabel(r.brand, r.product_name);
  const [mine] = await ourProducts(db, { productId });
  const freshSince = new Date(now.getTime() - SHELF_FRESH_DAYS * 86400000);
  const wishSince = new Date(now.getTime() - WISH_DAYS * 86400000);
  const outNow = p.stock_qty != null && Number(p.free_qty) <= 0;
  // sales a month: the 3 whole months before it ran out (a product out since August sold nothing since), else the last 3 whole months
  // the Excel stock itself ran out: its last change is when, and the months before it are the usual sales. Out only because orders hold
  // the rest: no such date, the last 3 months (Codex review)
  const rawOut = outNow && Number(p.stock_qty) <= 0 && p.stock_changed_at;
  const salesEnd = rawOut ? new Date(p.stock_changed_at) : now;
  const none = { rows: [null] };
  // a sales manager's own customers: assigned rep, or the rep by channel once on (customers/owner.js)
  const salesParams = [p.erp_product_id, salesEnd];
  const salesScope = scopeUserId
    ? `AND erp_customer_id IN (SELECT own_c.erp_customer_id FROM customers own_c WHERE ${await repFilterSql(scopeUserId, "own_c", salesParams, db)} AND own_c.erp_customer_id IS NOT NULL)`
    : "";
  const potParams = [null]; // $1 = the line id, known later
  const potScope = scopeUserId ? `AND ${await repFilterSql(scopeUserId, "c", potParams, db)}` : "";
  const [shelf, wishes, sales, potential, competitors] = await Promise.all([
    // per shop the latest visit that ticked its usual products in stock; does that list name this product
    !seeShelf ? none : db.query(
      `SELECT count(*)::int AS checked, count(*) FILTER (WHERE has)::int AS on_shelf, max(at) AS latest_at
       FROM (SELECT DISTINCT ON (ch.customer_id) ch.customer_id, ch.timestamp AS at,
                    EXISTS (SELECT 1 FROM unnest(ch.available_products) v WHERE lower(trim(v)) = ANY($1::text[])) AS has
             FROM checkins ch
             WHERE ch.available_products IS NOT NULL AND ch.timestamp >= $2
             ORDER BY ch.customer_id, ch.timestamp DESC, ch.id DESC) s`,
      [[...labels], freshSince]
    ),
    !seeWishes ? none : db.query(
      `SELECT count(DISTINCT customer_id)::int AS customers, COALESCE(sum(quantity), 0)::int AS quantity, max(created_at) AS latest_at
       FROM product_wishes WHERE product_id = $1 AND created_at >= $2`,
      [p.id, wishSince]
    ),
    seeSales && p.erp_product_id
      ? db.query(
          `SELECT COALESCE(sum(qty), 0)::float8 AS qty, count(DISTINCT erp_customer_id)::int AS customers
           FROM erp_order_lines
           WHERE lower(trim(product_id)) = lower(trim($1)) AND erp_customer_id <> '10000'
             ${salesScope}
             AND order_date >= (date_trunc('month', ($2::timestamptz AT TIME ZONE 'Asia/Yerevan')) - interval '${SALES_MONTHS} months')::date
             AND order_date < date_trunc('month', ($2::timestamptz AT TIME ZONE 'Asia/Yerevan'))::date`,
          salesParams
        )
      : { rows: [{ qty: 0, customers: 0 }] },
    // the potential sits on the line the product's line was merged into (litres moved on a merge); prices stay on the product's own line
    mine && seePotential
      ? liveLineIdForCode(db, mine.line_code).then((lineId) =>
          lineId == null
            ? { rows: [{ litres: 0, customers: 0 }] }
            : db.query(
                `SELECT COALESCE(sum(a.amount_month), 0)::float8 AS litres, count(DISTINCT a.customer_id)::int AS customers
                 FROM volume_potential_amounts a
                 JOIN customers c ON c.id = a.customer_id AND c.closed_at IS NULL
                 WHERE a.line_id = $1 AND a.amount_month > 0 ${potScope}`,
                [lineId, ...potParams.slice(1)]
              )
        )
      : { rows: [null] },
    mine && seePrices ? Promise.all([loadPriceEntries({ until: now, lineCode: mine.line_code, db }), marketLines(db)]) : null,
  ]);
  let line = null;
  if (mine && (competitors || seePotential)) {
    const [entries, lines] = competitors ?? [[], await marketLines(db)];
    const info = lines.find((l) => l.code === mine.line_code);
    const g = competitors ? buildIndex(entries, [mine], { now, lines }).groups.find((x) => x.line_code === mine.line_code && Math.abs(x.volume - mine.volume) < 0.001) : null;
    line = {
      code: mine.line_code,
      name_en: info?.name_en ?? mine.line_code,
      name_hy: info?.name_hy ?? mine.line_code,
      unit: info?.unit ?? "L",
      volume: mine.volume,
      potential_litres: seePotential ? Math.round(potential.rows[0]?.litres ?? 0) : null,
      potential_customers: seePotential ? (potential.rows[0]?.customers ?? 0) : null,
      competitors: (g?.brands ?? []).map((b) => ({ brand_key: b.brand_key, brand_name: b.brand_name, wholesale: b.wholesale, retail: b.retail, gap_wholesale_pct: b.gap_wholesale_pct, gap_retail_pct: b.gap_retail_pct, shops: b.meta.shops, latest_at: b.meta.latest_at })),
    };
  }
  // Excel stopped (plan X4, products/appDemandLines.js): the app's own sales of the same months count too (the sales totals' rule)
  if (seeSales && p.erp_product_id) {
    const app = await appDemandLines(db, yerevanToday(now));
    const end = yerevanToday(salesEnd).slice(0, 7) + "-01";
    const startD = new Date(`${end}T00:00:00Z`);
    startD.setUTCMonth(startD.getUTCMonth() - SALES_MONTHS);
    const start = startD.toISOString().slice(0, 10);
    let appMine = app.lines.filter((l) => String(l.product_id).trim().toLowerCase() === String(p.erp_product_id).trim().toLowerCase() && l.order_date >= start && l.order_date < end);
    if (appMine.length && scopeUserId != null) {
      // his own customers by the same owner rule as the Excel half above (customers/owner.js: assigned rep, or by channel once on)
      const ownParams = [[...new Set(appMine.map((l) => l.customer_id))]];
      const { rows: own } = await db.query(`SELECT c.id FROM customers c WHERE c.id = ANY($1::int[]) AND ${await repFilterSql(scopeUserId, "c", ownParams, db)}`, ownParams);
      const ownIds = new Set(own.map((r) => r.id));
      appMine = appMine.filter((l) => ownIds.has(l.customer_id));
    }
    if (appMine.length) {
      const { rows: excelBuyers } = await db.query(
        `SELECT DISTINCT erp_customer_id FROM erp_order_lines WHERE lower(trim(product_id)) = lower(trim($1)) AND erp_customer_id <> '10000'
           AND erp_customer_id = ANY($2::text[]) AND order_date >= $3::date AND order_date < $4::date`,
        [p.erp_product_id, [...new Set(appMine.map((l) => l.erp_customer_id).filter(Boolean))], start, end]
      );
      const known = new Set(excelBuyers.map((r) => r.erp_customer_id));
      const extra = new Set(appMine.filter((l) => !l.erp_customer_id || !known.has(l.erp_customer_id)).map((l) => l.erp_customer_id ?? `app:${l.customer_id}`));
      sales.rows[0] = { qty: Number(sales.rows[0].qty) + appMine.reduce((n, l) => n + l.qty, 0), customers: sales.rows[0].customers + extra.size };
    }
  }
  const s = shelf.rows[0];
  const w = wishes.rows[0];
  const monthly = seeSales ? Math.round((sales.rows[0].qty / SALES_MONTHS) * 10) / 10 : null;
  return {
    product_id: p.id,
    shelf: s ? { checked: s.checked, on_shelf: s.on_shelf, latest_at: s.latest_at, fresh_days: SHELF_FRESH_DAYS } : null,
    wishes: w ? { customers: w.customers, quantity: w.quantity, latest_at: w.latest_at, days: WISH_DAYS } : null,
    sales: seeSales ? { monthly_qty: monthly, customers: sales.rows[0].customers, months: SALES_MONTHS } : null,
    line,
    // since = when its stock last changed (approximate: an Excel sync or a hand edit also moves it)
    out_of_stock:
      outNow && seeSales
        ? { since: rawOut ? p.stock_changed_at : null, monthly_qty: monthly, quantity: monthly ? Math.round(monthly * (line?.volume ?? mine?.volume ?? 0)) || null : null, unit: line?.unit ?? "L", wish_customers: w?.customers ?? null }
        : null,
  };
}
