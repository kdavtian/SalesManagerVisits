// Pushes products and wholesale customers to Platform (the public KAD MOTORS
// website/PWA) after an ERP sync commits here. Platform mirrors this data
// read-only; retail customers are never part of this payload, they live
// natively on Platform's side. Best-effort: a Platform outage must never
// fail or slow down the ERP sync itself.
import { pool } from "../db/pool.js";
import { tierListPrice } from "../products/tierPricing.js";
import { shownNetCost } from "../orders/discountPolicy.js";
import { getCostModel } from "../products/costModelStore.js";
import { excelStopped } from "./excelStopped.js";
import { liveDebtMap } from "../money/liveDebt.js";
import { yerevanToday } from "../utils/yerevanDate.js";

// One product as the website gets it. net_cost_amd is the COMPUTED net cost (orders/discountPolicy.js shownNetCost: per pack at the
// default wholesale price, the number the Products page shows), null when unknown (no landing cost); never Excel's stored number (plan
// step C5, owner 2026-12-21). The field keeps its name: the website reads it. The website's Gold price (wholesale_t3) is what a Gold
// customer pays here: the Silver list (owner, 2026-11-07). `rates` = the company cost model (getCostModel).
export function platformProductPayload(row, rates) {
  const { unit_price_amd, size_l, ...p } = row;
  return {
    ...p,
    net_cost_amd: shownNetCost(row, rates),
    gold_price_amd: tierListPrice({ ...row, unit_price_amd: row.base_price_amd }, "gold") || null,
  };
}

// The wholesale customers as the website gets them (keyed by the ERP id). While the Excel is live: the customers in the Excel, its debt.
// Excel stopped (plan X3): every customer with an ERP id, an Excel row or not, and debt_amd = the LIVE debt (the Excel's last debt + the
// app's orders - payments - returns since; signed: below zero = paid in advance, as the Excel figure was), so the website shows what the
// app shows.
export async function wholesaleCustomersPayload(db = pool) {
  const stopped = await excelStopped(db);
  const { rows } = await db.query(
    `SELECT c.id, c.erp_customer_id, c.name, c.customer_tier AS tier, c.sales_channel AS channel,
            ed.debt_amd, c.tin, c.legal_name, c.legal_address, COALESCE(c.credit_term_days, 45) AS credit_term_days
       FROM customers c
       ${stopped ? "LEFT JOIN" : "JOIN"} erp_customer_data ed ON ed.erp_customer_id = c.erp_customer_id
       WHERE c.erp_customer_id IS NOT NULL ${stopped ? "AND btrim(c.erp_customer_id) <> ''" : ""}`
  );
  const live = stopped ? await liveDebtMap(db, rows, yerevanToday(), { gross: true }) : null;
  if (stopped && !live) return null;
  return rows.map(({ id, credit_term_days, ...r }) => {
    if (!live) return r;
    const l = live.get(id);
    const debt = l ? l.excel_amd + l.orders_not_in_excel_amd - l.payments_not_in_excel_amd - (l.returns_not_in_excel_amd ?? 0) : Number(r.debt_amd ?? 0);
    return { ...r, debt_amd: String(Math.round(debt)) }; // a numeric string, as the Excel column came
  });
}

// The wholesale customers for a push. The website always gets the list (the payload shape is the one it has always had: whether it treats
// a missing list as "no customers" is not known here), so a live-debt failure fails the push as a failed query always did (logged by the
// caller; the next push tries again).
export async function customersForPush(db = pool) {
  const list = await wholesaleCustomersPayload(db);
  if (!list) throw new Error("wholesale customers: the live debt could not be computed");
  return list;
}

/** The JSON the website gets: the products and the wholesale customers, always both (the shape it has always had). */
export function platformBody(products, customers) {
  return { products, wholesale_customers: customers };
}

export async function syncProductsAndWholesaleCustomersToPlatform() {
  const url = process.env.PLATFORM_SYNC_URL;
  const key = process.env.PLATFORM_SYNC_KEY;
  if (!url || !key) return;

  const [productsResult, customersResult, rates] = await Promise.all([
    pool.query(
      // unit_price_amd and size_l only for the computed net cost (dropped from the payload: platformProductPayload)
      `SELECT erp_product_id, name, brand, unit, family, hc_code, active,
              stock_qty, landing_cost_amd, size_l, unit_price_amd,
              unit_price_amd AS base_price_amd, retail_price_amd,
              bronze_price_amd, silver_price_amd, gold_price_amd
       FROM products
       WHERE erp_product_id IS NOT NULL AND erp_product_id <> ''`
    ),
    customersForPush(pool),
    getCostModel(),
  ]);

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Sync-Key": key },
    // the website not answering must not hang the caller (improvement plan 0.22; the payload is the whole catalogue, so a generous 2 min)
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify(platformBody(productsResult.rows.map((p) => platformProductPayload(p, rates)), customersResult)),
  });

  if (!res.ok) {
    throw new Error(`Platform sync failed: ${res.status} ${await res.text()}`);
  }
}
