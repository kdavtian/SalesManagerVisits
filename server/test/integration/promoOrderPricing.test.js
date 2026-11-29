// Plan 1.1 (owner, 2026-11-29): a "special period" (promo) price is CHARGED on orders when it is lower than what the customer would otherwise
// pay -- rep orders and KAD OS app orders alike; a lower Gold special price wins; an expired promo does nothing; below landing still waits.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { applyCampaigns, settlePromosAgainstDiscount, appDiscountAmd } from "../../src/orders/appOrders.js";
import { applyPromo } from "../../../client/public/js/productPricing.js";

const stamp = Date.now();
let admin, rep, partner, adminCookie, repCookie, partnerCookie;
let bronze, gold, shop, pPromo, pSpecial, pExpired, pLanding;
let savedSettings;

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  rep = await createUser("sales_manager");
  partner = await createUser("sales_manager", { name: `KAD OS - Promo ${stamp}` });
  [adminCookie, repCookie, partnerCookie] = await Promise.all([admin, rep, partner].map((u) => loginAs(u.email)));
  bronze = await createCustomer({ created_by: admin.id, assigned_manager_id: rep.id, erp_customer_id: `PR-B-${stamp}` });
  gold = await createCustomer({ created_by: admin.id, assigned_manager_id: rep.id, erp_customer_id: `PR-G-${stamp}` });
  shop = await createCustomer({ created_by: admin.id, assigned_manager_id: rep.id, erp_customer_id: `PR-S-${stamp}` });
  await pool.query("UPDATE customers SET customer_tier = 'bronze' WHERE id = ANY($1)", [[bronze.id, shop.id]]);
  await pool.query("UPDATE customers SET customer_tier = 'gold' WHERE id = $1", [gold.id]);
  pPromo = await createProduct({ unit: "4L", name: `Promo oil ${stamp}` });
  pSpecial = await createProduct({ unit: "4L", name: `Special oil ${stamp}` });
  pExpired = await createProduct({ unit: "4L", name: `Expired oil ${stamp}` });
  pLanding = await createProduct({ unit: "4L", name: `Landing oil ${stamp}` });
  for (const p of [pPromo, pSpecial, pExpired, pLanding]) {
    await pool.query("UPDATE products SET bronze_price_amd = 20000, silver_price_amd = 18000, unit_price_amd = 20000, stock_qty = 100, landing_cost_amd = 10000 WHERE id = $1", [p.id]);
  }
  const promo = (p, price, from, to) => pool.query("INSERT INTO product_promos (product_id, promo_price_amd, starts_on, ends_on) VALUES ($1, $2, $3, $4)", [p.id, price, from, to]);
  await promo(pPromo, 15000, "2020-01-01", "2099-12-31");
  await promo(pSpecial, 16000, "2020-01-01", "2099-12-31");
  await promo(pExpired, 12000, "2020-01-01", "2021-01-01");
  await promo(pLanding, 9000, "2020-01-01", "2099-12-31"); // below the 10,000 landing cost
  // the Gold customer's special price of pSpecial (14,000) is lower than its promo (16,000)
  await pool.query("INSERT INTO customer_product_prices (customer_id, product_id, price_amd) VALUES ($1, $2, 14000)", [gold.id, pSpecial.id]);
  await pool.query("INSERT INTO partner_links (user_id, customer_id) VALUES ($1, $2)", [partner.id, shop.id]);
  savedSettings = (await pool.query("SELECT app_orders FROM app_settings WHERE id = 1")).rows[0]?.app_orders ?? {};
  await pool.query("INSERT INTO app_settings (id, app_orders) VALUES (1, '{}'::jsonb) ON CONFLICT (id) DO UPDATE SET app_orders = '{}'::jsonb");
});
test.after(async () => {
  await pool.query("DELETE FROM orders WHERE customer_id = ANY($1)", [[bronze.id, gold.id, shop.id]]);
  await pool.query("DELETE FROM partner_links WHERE user_id = $1", [partner.id]);
  await pool.query("DELETE FROM customer_product_prices WHERE customer_id = $1", [gold.id]);
  await pool.query("INSERT INTO app_settings (id, app_orders) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET app_orders = EXCLUDED.app_orders", [JSON.stringify(savedSettings)]);
  await cleanupAll();
  await stopTestServer();
});

const repOrder = (customer, items, cookie = repCookie) =>
  apiRequest("/api/orders", { method: "POST", cookie, body: { customer_id: customer.id, payment_method: "invoice", items } });
const line = (order, product) => order.items.find((i) => i.product_id === product.id);

test("the rule: the promo wins only when it is lower than the regular price", () => {
  assert.deepEqual(applyPromo(20000, 15000), { price: 15000, promo: true, regular: 20000 });
  assert.deepEqual(applyPromo(14000, 16000), { price: 14000, promo: false, regular: 14000 });
  assert.deepEqual(applyPromo(20000, null), { price: 20000, promo: false, regular: 20000 });
  assert.deepEqual(applyPromo(20000, 0), { price: 20000, promo: false, regular: 20000 }, "a zero promo is not a price");
});

test("rep order: a lower promo is charged and tagged; an expired promo is not", async () => {
  const r = await repOrder(bronze, [{ product_id: pPromo.id, quantity: 2 }, { product_id: pExpired.id, quantity: 1 }]);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  trackOrder(r.data.id);
  assert.equal(Number(line(r.data, pPromo).unit_price_amd), 15000);
  assert.equal(Number(line(r.data, pPromo).regular_price_amd), 20000, "the price the customer would otherwise pay is kept for the tag");
  assert.ok(line(r.data, pPromo).promo_id);
  assert.equal(Number(line(r.data, pExpired).unit_price_amd), 20000, "expired promo: Bronze list price");
  assert.equal(line(r.data, pExpired).promo_id, null);
  assert.equal(Number(r.data.total_amd), 50000);
  // the order card reads the same lines back
  const detail = await apiRequest(`/api/orders/${r.data.id}`, { cookie: repCookie });
  assert.equal(Number(line(detail.data, pPromo).regular_price_amd), 20000);
});

test("Gold: a special price lower than the promo is kept; the promo applies where it is lower than the Silver list", async () => {
  const r = await repOrder(gold, [{ product_id: pSpecial.id, quantity: 1 }, { product_id: pPromo.id, quantity: 1 }]);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  trackOrder(r.data.id);
  assert.equal(Number(line(r.data, pSpecial).unit_price_amd), 14000, "special price 14,000 beats the 16,000 promo");
  assert.equal(line(r.data, pSpecial).promo_id, null);
  assert.equal(Number(line(r.data, pPromo).unit_price_amd), 15000, "promo 15,000 beats the Silver list 18,000");
});

test("a promo below landing cost still needs approval", async () => {
  const r = await repOrder(bronze, [{ product_id: pLanding.id, quantity: 1 }]);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  trackOrder(r.data.id);
  assert.equal(Number(line(r.data, pLanding).unit_price_amd), 9000);
  assert.equal(r.data.approval_status, "pending", "below landing: never automatic");
  const check = await apiRequest("/api/orders/price-check", { method: "POST", cookie: repCookie, body: { customer_id: bronze.id, items: [{ product_id: pLanding.id, quantity: 1 }] } });
  assert.equal(check.data.below_landing, true);
});

test("editing a draft keeps the promo of the order's day", async () => {
  const r = await apiRequest("/api/orders", { method: "POST", cookie: repCookie, body: { customer_id: bronze.id, payment_method: "invoice", status: "draft", items: [{ product_id: pPromo.id, quantity: 1 }] } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  trackOrder(r.data.id);
  const edited = await apiRequest(`/api/orders/${r.data.id}`, { method: "PATCH", cookie: adminCookie, body: { items: [{ product_id: pPromo.id, quantity: 3 }] } });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(Number(line(edited.data, pPromo).unit_price_amd), 15000);
  assert.equal(Number(line(edited.data, pPromo).regular_price_amd), 20000);
});

test("KAD OS app: catalog, preview and the order charge the promo; the app discount never stacks on it", async () => {
  const cat = await apiRequest("/api/partner/catalog", { cookie: partnerCookie });
  assert.equal(cat.status, 200, JSON.stringify(cat.data));
  const cp = cat.data.products.find((p) => p.id === pPromo.id);
  assert.equal(cp.price, 15000);
  assert.equal(cp.regular_price, 20000);
  assert.equal(cat.data.products.find((p) => p.id === pExpired.id).price, 20000);

  const items = [{ product_id: pPromo.id, quantity: 2 }, { product_id: pExpired.id, quantity: 1 }];
  const pv = await apiRequest("/api/partner/preview", { method: "POST", cookie: partnerCookie, body: { items } });
  assert.equal(pv.status, 200, JSON.stringify(pv.data));
  const pvPromo = pv.data.lines.find((l) => l.product_id === pPromo.id);
  assert.equal(pvPromo.unit_price, 15000);
  assert.equal(pvPromo.promo, true);
  // default app discount 2 % applies only to the non-promo line: 2 % of 20,000 = 400
  assert.equal(pv.data.app_discount_amd, 400);
  assert.equal(pv.data.total_amd, 30000 + 20000 - 400);

  const o = await apiRequest("/api/partner/orders", { method: "POST", cookie: partnerCookie, body: { items, payment_method: "invoice", payment_term_days: 30 } });
  assert.equal(o.status, 201, JSON.stringify(o.data));
  trackOrder(o.data.id);
  assert.equal(Number(o.data.total_amd), pv.data.total_amd, "the order charges what the preview showed");
  assert.equal(Number(line(o.data, pPromo).unit_price_amd), 15000);
});

test("campaign vs promo: the customer gets the lower one, never both; app discount vs promo likewise", () => {
  const promoLine = { product_id: 1, quantity: 1, unit_price_amd: 15000, line_total_amd: 15000, promo_id: 7, regular_price_amd: 20000 };
  const camp = (percent) => [{ id: 3, kind: "discount", percent, products: [{ product_id: 1, min_qty: 1 }] }];
  const small = applyCampaigns([promoLine], camp(10))[0]; // 20,000 - 10 % = 18,000 > promo 15,000
  assert.equal(small.unit_price_amd, 15000);
  assert.equal(small.campaign_id, null);
  const big = applyCampaigns([promoLine], camp(30))[0]; // 14,000 < 15,000
  assert.equal(big.unit_price_amd, 14000);
  assert.equal(big.campaign_id, 3);
  assert.equal(big.list_price_amd, 20000);
  assert.equal(big.promo_id, null);
  // app discount 30 %: 20,000 -> 14,000 beats the promo, so the line goes back to its regular price and takes the discount
  const settled = settlePromosAgainstDiscount([promoLine], 30)[0];
  assert.equal(settled.unit_price_amd, 20000);
  assert.equal(settled.promo_id, null);
  assert.equal(appDiscountAmd([settled], 30), 6000);
  assert.equal(settlePromosAgainstDiscount([promoLine], 2)[0].unit_price_amd, 15000, "2 %: the promo stays");
  assert.equal(appDiscountAmd([promoLine], 2), 0, "no app discount on a promo line");
});

// Independent review (2026-11-29) fixes
test("an edit keeps a promo price already quoted when the promo was deleted since", async () => {
  const p = await createProduct({ unit: "4L", name: `Deleted promo ${stamp}` });
  await pool.query("UPDATE products SET bronze_price_amd = 20000, silver_price_amd = 18000, stock_qty = 100 WHERE id = $1", [p.id]);
  const { rows: [promo] } = await pool.query("INSERT INTO product_promos (product_id, promo_price_amd, starts_on, ends_on) VALUES ($1, 13000, '2020-01-01', '2099-12-31') RETURNING id", [p.id]);
  const r = await apiRequest("/api/orders", { method: "POST", cookie: repCookie, body: { customer_id: bronze.id, payment_method: "invoice", status: "draft", items: [{ product_id: p.id, quantity: 1 }] } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  trackOrder(r.data.id);
  await pool.query("DELETE FROM product_promos WHERE id = $1", [promo.id]);
  const edited = await apiRequest(`/api/orders/${r.data.id}`, { method: "PATCH", cookie: adminCookie, body: { items: [{ product_id: p.id, quantity: 2 }, { product_id: pExpired.id, quantity: 1 }] } });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(Number(line(edited.data, p).unit_price_amd), 13000, "the quoted promo price stays");
  assert.equal(Number(line(edited.data, p).regular_price_amd), 20000);
  assert.equal(Number(line(edited.data, pExpired).unit_price_amd), 20000, "an added product: today's normal price");
});

test("the warehouse manager receives no regular price on an order", async () => {
  const r = await repOrder(bronze, [{ product_id: pPromo.id, quantity: 1 }]);
  trackOrder(r.data.id);
  const wm = await createUser("warehouse_manager");
  const res = await apiRequest(`/api/orders/${r.data.id}`, { cookie: await loginAs(wm.email) });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(JSON.stringify(res.data).includes("regular_price_amd"), false);
});
