// The website sync (erp/platformSync.js): the products' net_cost_amd is the COMPUTED net cost (orders/discountPolicy.js shownNetCost, the
// number the Products page shows), null when unknown, never Excel's stored number (plan step C5, owner 2026-12-21). The field keeps its
// name (the website reads it) and the payload keeps its shape. fetch is replaced by a recorder: nothing leaves the machine. Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { cleanupAll, createProduct } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { platformProductPayload, syncProductsAndWholesaleCustomersToPlatform } from "../../src/erp/platformSync.js";
import { shownNetCost } from "../../src/orders/discountPolicy.js";
import { getCostModel } from "../../src/products/costModelStore.js";
import { COST_RATES_DEFAULT } from "../../../client/public/js/costModel.js";

const tag = `C5PS${Date.now().toString(36)}`;
const PAYLOAD_KEYS = [
  "erp_product_id", "name", "brand", "unit", "family", "hc_code", "active", "stock_qty", "landing_cost_amd", "net_cost_amd",
  "base_price_amd", "retail_price_amd", "bronze_price_amd", "silver_price_amd", "gold_price_amd",
].sort();

test.after(async () => {
  await cleanupAll();
});

test("platformProductPayload: the computed net cost under the same name, Gold = the Silver list, the helper columns left out", () => {
  const row = {
    erp_product_id: "X1", name: "Oil", brand: "Castrol", unit: "4L", family: "Edge", hc_code: null, active: true, stock_qty: 5,
    landing_cost_amd: 14033, size_l: 4, unit_price_amd: 22000, base_price_amd: 22000, retail_price_amd: 30000,
    bronze_price_amd: 21000, silver_price_amd: 20000, gold_price_amd: 19000,
  };
  const out = platformProductPayload(row, COST_RATES_DEFAULT);
  assert.deepEqual(Object.keys(out).sort(), PAYLOAD_KEYS);
  assert.equal(out.net_cost_amd, shownNetCost(row, COST_RATES_DEFAULT));
  assert.ok(out.net_cost_amd > 14033 && out.net_cost_amd < 20000, String(out.net_cost_amd));
  assert.equal(out.gold_price_amd, 20000);
  // no landing cost: unknown, whatever Excel's column holds
  assert.equal(platformProductPayload({ ...row, landing_cost_amd: null, net_cost_amd: 28170 }, COST_RATES_DEFAULT).net_cost_amd, null);
});

test("the sync sends the computed net cost for every product, null when unknown (Excel's stored 28,170 is never sent)", async () => {
  const landed = await createProduct({ name: `${tag} landed 4L`, unit: "4L", unit_price_amd: 22000 });
  const excelOnly = await createProduct({ name: `${tag} Excel only 4L`, unit: "4L", unit_price_amd: 22000 });
  await pool.query(
    "UPDATE products SET erp_product_id = 'itest-' || id, silver_price_amd = 20000, bronze_price_amd = 21000, net_cost_amd = 28170, landing_cost_amd = CASE WHEN id = $1 THEN 14033 END WHERE id = ANY($2)",
    [landed.id, [landed.id, excelOnly.id]]
  );
  const sent = [];
  const realFetch = globalThis.fetch;
  const env = { url: process.env.PLATFORM_SYNC_URL, key: process.env.PLATFORM_SYNC_KEY };
  process.env.PLATFORM_SYNC_URL = "https://platform.invalid/sync";
  process.env.PLATFORM_SYNC_KEY = "test-key";
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response("ok", { status: 200 });
  };
  try {
    await syncProductsAndWholesaleCustomersToPlatform();
  } finally {
    globalThis.fetch = realFetch;
    if (env.url === undefined) delete process.env.PLATFORM_SYNC_URL;
    else process.env.PLATFORM_SYNC_URL = env.url;
    if (env.key === undefined) delete process.env.PLATFORM_SYNC_KEY;
    else process.env.PLATFORM_SYNC_KEY = env.key;
  }
  assert.equal(sent.length, 1);
  const by = Object.fromEntries(sent[0].body.products.map((p) => [p.erp_product_id, p]));
  const a = by[`itest-${landed.id}`];
  const b = by[`itest-${excelOnly.id}`];
  const { rows: [stored] } = await pool.query("SELECT * FROM products WHERE id = $1", [landed.id]);
  const expected = shownNetCost(stored, await getCostModel(pool));
  assert.ok(expected > 14033 && expected !== 28170, String(expected));
  assert.equal(a.net_cost_amd, expected, "the Products page's number");
  assert.equal(b.net_cost_amd, null, "no landing cost: unknown, not Excel's 28,170");
  assert.deepEqual(Object.keys(a).sort(), PAYLOAD_KEYS, "the website gets the same fields as before");
});
