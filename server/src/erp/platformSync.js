// Pushes products and wholesale customers to Platform (the public KAD MOTORS
// website/PWA) after an ERP sync commits here. Platform mirrors this data
// read-only; retail customers are never part of this payload, they live
// natively on Platform's side. Best-effort: a Platform outage must never
// fail or slow down the ERP sync itself.
import { pool } from "../db/pool.js";
import { tierListPrice } from "../products/tierPricing.js";
import { shownNetCost } from "../orders/discountPolicy.js";
import { getCostModel } from "../products/costModelStore.js";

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
    pool.query(
      `SELECT c.erp_customer_id, c.name, c.customer_tier AS tier, c.sales_channel AS channel,
              ed.debt_amd, c.tin, c.legal_name, c.legal_address
       FROM customers c
       JOIN erp_customer_data ed ON ed.erp_customer_id = c.erp_customer_id
       WHERE c.erp_customer_id IS NOT NULL`
    ),
    getCostModel(),
  ]);

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Sync-Key": key },
    // the website not answering must not hang the caller (improvement plan 0.22; the payload is the whole catalogue, so a generous 2 min)
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({
      products: productsResult.rows.map((p) => platformProductPayload(p, rates)),
      wholesale_customers: customersResult.rows,
    }),
  });

  if (!res.ok) {
    throw new Error(`Platform sync failed: ${res.status} ${await res.text()}`);
  }
}
