// Plan step B2: the discount / price checks cover a product that has a landing cost but no Excel net cost, and say so when a product
// has no cost data at all. Three products, the same pack and price: (A) Excel net cost + landing cost, (B) landing cost only, (C) nothing.
// Plan step C5 (owner 2026-12-21): (D) Excel's net cost only, no landing cost = no cost data, exactly like (C).
// Reads the company cost model (never writes it), so it runs with the built-in values in a shard. Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, loginAs, apiRequest, trackOrder, trackProduct } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { orderCostCheck, canApproveDiscountRole, decideDiscountApproval, netCostAtPrice } from "../../src/orders/discountPolicy.js";
import { applyLandingCosts } from "../../src/products/landingCalc.js";
import { netCost } from "../../../client/public/js/costModel.js";
import { getCostModel } from "../../src/products/costModelStore.js";
import { campaignBelowCost } from "../../src/orders/appOrders.js";
import { specialPricesToReview } from "../../src/customers/specialPrices.js";

const PRICE = 20000; // a 4 L pack; landing 14,033: fine at the list price and at -2 %, below net cost at -10 %
const LANDING = 14033;
const people = {};
const cookies = {};
let customer, gold, A, B, C, D;
const tag = `B2${Date.now().toString(36)}`;

test.before(async () => {
  await startTestServer();
  for (const role of ["sales_manager", "sales_director", "operations_director", "ceo", "admin"]) {
    people[role] = await createUser(role, { name: `${tag} ${role}` });
    cookies[role] = await loginAs(people[role].email);
  }
  customer = await createCustomer({ created_by: people.sales_manager.id, assigned_manager_id: people.sales_manager.id, name: `${tag} Shop`, erp_customer_id: `itest-b2-${people.sales_manager.id}` });
  gold = await createCustomer({ created_by: people.sales_manager.id, assigned_manager_id: people.sales_manager.id, name: `${tag} Gold shop`, erp_customer_id: `itest-b2g-${people.sales_manager.id}` });
  await pool.query("UPDATE customers SET customer_tier = 'gold' WHERE id = $1", [gold.id]);
  A = await createProduct({ name: `${tag} Oil with Excel cost 4L`, unit: "4L", unit_price_amd: PRICE });
  B = await createProduct({ name: `${tag} Oil landing only 4L`, unit: "4L", unit_price_amd: PRICE });
  C = await createProduct({ name: `${tag} Oil without any cost 4L`, unit: "4L", unit_price_amd: PRICE });
  D = await createProduct({ name: `${tag} Oil with only an Excel cost 4L`, unit: "4L", unit_price_amd: PRICE });
  await pool.query("UPDATE products SET bronze_price_amd = $2, silver_price_amd = $2, gold_price_amd = $2, stock_qty = 500 WHERE id = ANY($1)", [[A.id, B.id, C.id, D.id], PRICE]);
  await pool.query("UPDATE products SET landing_cost_amd = $2, net_cost_amd = 28170 WHERE id = $1", [A.id, LANDING]);
  await pool.query("UPDATE products SET landing_cost_amd = $2, net_cost_amd = NULL WHERE id = $1", [B.id, LANDING]);
  await pool.query("UPDATE products SET landing_cost_amd = NULL, net_cost_amd = NULL WHERE id = $1", [C.id]);
  await pool.query("UPDATE products SET landing_cost_amd = NULL, net_cost_amd = 28170 WHERE id = $1", [D.id]);
});
test.after(async () => {
  await pool.query("DELETE FROM customer_product_prices WHERE customer_id = $1", [gold.id]);
  await pool.query("DELETE FROM customer_product_price_history WHERE customer_id = $1", [gold.id]);
  await cleanupAll();
  await stopTestServer();
});

const placeOrder = async (items, discountPct) => {
  const r = await apiRequest("/api/orders", { method: "POST", cookie: cookies.sales_manager, body: { customer_id: customer.id, payment_method: "cash", items, ...(discountPct ? { discount_pct: discountPct } : {}) } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  trackOrder(r.data.id);
  return r.data;
};
const pricing = async (orderId, who) => (await apiRequest(`/api/orders/${orderId}`, { cookie: cookies[who] })).data.pricing_check;
const approve = (orderId, who) => apiRequest(`/api/orders/${orderId}/approve-discount`, { method: "POST", cookie: cookies[who] });
const card = (orderId, who) => apiRequest(`/api/requests/discount/${orderId}`, { cookie: cookies[who] });
const lines = (...products) => products.map((p) => ({ product_id: p.id, unit_price_amd: PRICE, quantity: 2 }));
const check = (products, pct) => {
  const subtotal = products.length * 2 * PRICE;
  return orderCostCheck(pool, lines(...products), subtotal, subtotal * (1 - pct / 100), { customerId: customer.id });
};

test("the check itself: landing only is checked exactly like a product with an Excel net cost; no cost at all is reported, not passed", async () => {
  const rates = await getCostModel(pool);
  const a = await check([A], 10);
  const b = await check([B], 10);
  const c = await check([C], 10);
  // (A) today's numbers, untouched: the computed net cost at the price sold, never Excel's 28,170
  assert.equal(a.belowCost, true);
  const channel = (await pool.query("SELECT sales_channel FROM customers WHERE id = $1", [customer.id])).rows[0].sales_channel || null;
  assert.equal(a.netCostTotal, 2 * netCostAtPrice({ landing_cost_amd: LANDING, net_cost_amd: 28170, unit: "4L" }, PRICE * 0.9, channel, rates));
  assert.deepEqual(a.unknownCostProductIds, []);
  // (B) the very same verdict, cost and margin (before B2: belowCost false, no margin)
  assert.deepEqual({ ...b }, { ...a });
  assert.ok(b.marginPct < 0, String(b.marginPct));
  // (C) nothing to check with, and it says so
  assert.deepEqual([c.belowCost, c.belowLanding, c.marginPct, c.netCostTotal, c.costedRevenue], [false, false, null, 0, 0]);
  assert.deepEqual(c.unknownCostProductIds, [C.id]);

  // at -2 % nothing is below cost
  for (const p of [A, B]) assert.equal((await check([p], 2)).belowCost, false);

  // mixed: one below-cost line decides; the margin is that of the costed lines alone
  const ab = await check([A, B], 10);
  const mixed = await check([A, B, C], 10);
  assert.equal(mixed.belowCost, true);
  assert.deepEqual(mixed.unknownCostProductIds, [C.id]);
  assert.equal(mixed.netCostTotal, ab.netCostTotal);
  assert.equal(Math.round(mixed.costedRevenue), Math.round(ab.revenue));
  assert.equal(mixed.revenue, 3 * 2 * PRICE * 0.9, "the order's own total stays in `revenue`");
  assert.ok(Math.abs(mixed.marginPct - ab.marginPct) < 1e-9, "the uncosted line is not counted as pure profit");
  // an order of costed products only: the margin on the order's total, as before
  assert.equal(ab.marginPct, ((ab.revenue - ab.netCostTotal) / ab.revenue) * 100);
  // the same product twice among the lines is named once
  assert.deepEqual((await orderCostCheck(pool, [...lines(C), ...lines(C)], 4 * PRICE, 4 * PRICE, {})).unknownCostProductIds, [C.id]);
});

test("who may approve follows the verdict, and the verdict of a product WITH an Excel net cost is what it was", async () => {
  // the rule table is untouched
  for (const role of ["admin", "ceo", "sales_director"]) for (const below of [true, false]) assert.equal(canApproveDiscountRole(role, below, false), true);
  assert.equal(canApproveDiscountRole("operations_director", false, false), true);
  assert.equal(canApproveDiscountRole("operations_director", true, false), false);
  assert.equal(canApproveDiscountRole("sales_manager", false, false), false);
  // unknown cost changes nobody's rights and no order's status: the decision takes the same inputs as before
  assert.equal(decideDiscountApproval({ discountPct: 10, discountAmd: 0, subtotal: 40000, belowCost: false, belowLanding: false }), "pending");
  assert.equal(decideDiscountApproval({ discountPct: 0, discountAmd: 0, subtotal: 40000, belowCost: false, belowLanding: false }), "not_required");

  // (A) -10 %: below net cost -> not the operations director; the sales director approves
  const a10 = await placeOrder([{ product_id: A.id, quantity: 2 }], 10);
  assert.equal(a10.approval_status, "pending");
  assert.deepEqual([(await pricing(a10.id, "operations_director")).below_cost, (await pricing(a10.id, "operations_director")).can_approve_discount], [true, false]);
  assert.equal((await approve(a10.id, "operations_director")).status, 403);
  assert.equal((await approve(a10.id, "sales_director")).status, 200);
  // (A) -2 %: above net cost -> the operations director may
  const a2 = await placeOrder([{ product_id: A.id, quantity: 2 }], 2);
  assert.deepEqual([(await pricing(a2.id, "operations_director")).below_cost, (await pricing(a2.id, "operations_director")).no_cost_product_ids], [false, []]);
  assert.equal((await approve(a2.id, "operations_director")).status, 200);
});

test("landing cost only: -10 % is now below net cost (sales director / CEO / admin decide it), -2 % stays open to the operations director", async () => {
  const b10 = await placeOrder([{ product_id: B.id, quantity: 2 }], 10);
  assert.equal(b10.approval_status, "pending");
  const a10 = await placeOrder([{ product_id: A.id, quantity: 2 }], 10);
  const seenB = await pricing(b10.id, "operations_director");
  const seenA = await pricing(a10.id, "operations_director");
  assert.deepEqual(seenB, seenA, "the same verdict, margin and rights as the product with an Excel net cost");
  assert.equal(seenB.below_cost, true);
  assert.equal(seenB.can_approve_discount, false);
  assert.ok(seenB.margin_pct < 0);
  assert.equal((await approve(b10.id, "operations_director")).status, 403);
  const request = await card(b10.id, "ceo");
  assert.equal(request.status, 200, JSON.stringify(request.data));
  assert.deepEqual([request.data.details.below_cost, request.data.details.no_cost_products, request.data.can_approve], [true, [], true]);
  assert.equal(request.data.details.margin_pct, seenB.margin_pct);
  assert.notEqual((await card(b10.id, "operations_director")).data.can_approve, true, "not the operations director's to decide");
  assert.equal((await approve(b10.id, "ceo")).status, 200);

  const b2 = await placeOrder([{ product_id: B.id, quantity: 2 }], 2);
  assert.equal((await pricing(b2.id, "operations_director")).below_cost, false);
  assert.equal((await approve(b2.id, "operations_director")).status, 200);
  // no discount, list price: nothing to approve
  assert.equal((await placeOrder([{ product_id: B.id, quantity: 2 }])).approval_status, "not_required");
});

test("no cost data at all: who approves is unchanged, and the approver is told which products could not be checked", async () => {
  const c10 = await placeOrder([{ product_id: C.id, quantity: 2 }], 10);
  assert.equal(c10.approval_status, "pending");
  const seen = await pricing(c10.id, "operations_director");
  assert.deepEqual(seen, { margin_pct: null, below_cost: false, below_landing: false, no_cost_product_ids: [C.id], no_cost_products: [C.name], can_approve_discount: true });
  const request = await card(c10.id, "operations_director");
  assert.deepEqual(request.data.details.no_cost_products, [C.name]);
  assert.equal(request.data.details.margin_pct, null);
  assert.equal(request.data.can_approve, true, "as before: unknown cost does not narrow who may approve");
  assert.equal((await approve(c10.id, "operations_director")).status, 200);

  // mixed order at -2 %: the margin of A and B only, C named; the rep (no costs) is told nothing about costs
  const mixed = await placeOrder([A, B, C].map((p) => ({ product_id: p.id, quantity: 2 })), 2);
  const onlyCosted = await placeOrder([A, B].map((p) => ({ product_id: p.id, quantity: 2 })), 2);
  const m = await pricing(mixed.id, "sales_director");
  assert.deepEqual([m.below_cost, m.no_cost_product_ids], [false, [C.id]]);
  assert.equal(m.margin_pct, (await pricing(onlyCosted.id, "sales_director")).margin_pct);
  assert.ok(m.margin_pct > 0);
  const mixedCard = await card(mixed.id, "sales_director");
  assert.deepEqual(mixedCard.data.details.no_cost_products, [C.name]);
  assert.equal(mixedCard.data.details.margin_pct, m.margin_pct);
  const repCard = await card(mixed.id, "sales_manager");
  assert.equal(repCard.status, 200, JSON.stringify(repCard.data));
  assert.deepEqual([repCard.data.details.margin_pct, repCard.data.details.no_cost_products], [null, []]);
  assert.equal((await apiRequest(`/api/orders/${mixed.id}`, { cookie: cookies.sales_manager })).data.pricing_check ?? null, null);
});

test("special prices: a price under the computed net cost is listed and its history keeps the cost; no cost data is told apart from 'fine'", async () => {
  const put = await apiRequest(`/api/customers/${gold.id}/product-prices`, { method: "PUT", cookie: cookies.admin, body: { prices: [A, B, C].map((p) => ({ product_id: p.id, price_amd: 18000 })) } });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  const review = await apiRequest(`/api/special-prices/review?customer_id=${gold.id}`, { cookie: cookies.sales_director });
  const by = Object.fromEntries(review.data.map((r) => [r.product_id, r]));
  assert.equal(by[A.id].below_net_cost, true);
  assert.equal(by[B.id]?.below_net_cost, true, "before B2 this price was not listed: it is above the landing cost and Excel gave no net cost");
  assert.deepEqual([by[B.id].net_cost_amd, by[B.id].below_landing, by[B.id].no_cost_data], [by[A.id].net_cost_amd, false, false]);
  assert.ok(by[B.id].net_cost_amd > 18000);
  assert.equal(by[C.id], undefined, "the list a client that does not ask gets is the list it always got");

  const withNoCost = await apiRequest(`/api/special-prices/review?customer_id=${gold.id}&no_cost=1`, { cookie: cookies.sales_director });
  const c = withNoCost.data.find((r) => r.product_id === C.id);
  assert.deepEqual([c.no_cost_data, c.below_net_cost, c.below_landing, c.above_list, c.net_cost_amd, c.landing_cost_amd, c.product_name], [true, false, false, false, null, null, C.name]);
  assert.equal(withNoCost.data.length, 3);
  assert.equal((await specialPricesToReview({ customerId: gold.id })).length, 2);
  assert.equal((await apiRequest(`/api/special-prices/review?no_cost=1`, { cookie: cookies.operations_director })).status, 403);

  // a fine price on B is not listed, with or without the question
  await apiRequest(`/api/customers/${gold.id}/product-prices`, { method: "PUT", cookie: cookies.admin, body: { prices: [{ product_id: B.id, price_amd: 19900 }] } });
  assert.equal((await specialPricesToReview({ customerId: gold.id, withNoCost: true })).some((r) => r.product_id === B.id), false);

  const history = async (p) => (await apiRequest(`/api/special-prices/history/${gold.id}?product_id=${p.id}`, { cookie: cookies.admin })).data;
  const first = (rows) => rows[rows.length - 1];
  assert.equal(first(await history(B)).net_cost_amd, first(await history(A)).net_cost_amd, "the cost at that moment is kept for a landing-only product too");
  assert.ok(first(await history(B)).net_cost_amd > 18000);
  assert.equal(first(await history(C)).net_cost_amd, null);
});

test("a campaign may not sell a landing-only product below its net cost; no cost data is not refused (as before)", async () => {
  assert.deepEqual(await campaignBelowCost({ percent: 10, productIds: [A.id] }), [A.name]);
  assert.deepEqual(await campaignBelowCost({ percent: 10, productIds: [B.id] }), [B.name], "before B2 only the landing cost stopped it");
  assert.deepEqual(await campaignBelowCost({ percent: 2, productIds: [A.id, B.id] }), []);
  assert.deepEqual(await campaignBelowCost({ percent: 10, productIds: [C.id] }), []);
});

test("the product list and the warehouse show the computed net cost for a landing-only product; Excel's number is never shown (C5)", async () => {
  const list = (await apiRequest(`/api/products?q=${encodeURIComponent(tag)}`, { cookie: cookies.admin })).data;
  const rows = Array.isArray(list) ? list : list.items ?? list.products;
  const by = Object.fromEntries(rows.filter((p) => [A.id, B.id, C.id, D.id].includes(p.id)).map((p) => [p.id, p]));
  assert.ok(by[A.id].net_cost_amd > LANDING && by[A.id].net_cost_amd < PRICE, String(by[A.id].net_cost_amd));
  // Excel's own number is not sent at all any more (it was net_cost_workbook_amd until 1.685.0)
  for (const p of [A, B, C, D]) assert.equal("net_cost_workbook_amd" in by[p.id], false);
  assert.equal(by[B.id].net_cost_amd, by[A.id].net_cost_amd);
  assert.deepEqual([by[C.id].net_cost_amd, by[D.id].net_cost_amd], [null, null], "Excel's 28,170 alone is no net cost");
  // the product managers' full list (an older admin form prefills its net cost field from it): the computed number too
  const all = (await apiRequest("/api/products/all", { cookie: cookies.admin })).data;
  const allBy = Object.fromEntries(all.filter((p) => [A.id, D.id].includes(p.id)).map((p) => [p.id, p.net_cost_amd]));
  assert.deepEqual([allBy[A.id], allBy[D.id]], [by[A.id].net_cost_amd, null]);
  // a rep gets no cost fields at all
  const repRows = (await apiRequest(`/api/products?q=${encodeURIComponent(tag)}`, { cookie: cookies.sales_manager })).data;
  const repB = (Array.isArray(repRows) ? repRows : repRows.items ?? repRows.products).find((p) => p.id === B.id);
  assert.ok(repB && !("net_cost_amd" in repB) && !("net_cost_workbook_amd" in repB) && !("landing_cost_amd" in repB));

  const inv = await apiRequest(`/api/warehouse/inventory?q=${encodeURIComponent(tag)}`, { cookie: cookies.admin });
  assert.equal(inv.status, 200, JSON.stringify(inv.data).slice(0, 200));
  const invRows = Array.isArray(inv.data) ? inv.data : inv.data.items ?? inv.data.products;
  const w = Object.fromEntries(invRows.filter((p) => [A.id, B.id, C.id, D.id].includes(p.id)).map((p) => [p.id, p.net_cost_amd]));
  assert.deepEqual([w[B.id], w[C.id], w[D.id]], [w[A.id], null, null]);
  assert.equal(w[A.id], by[A.id].net_cost_amd);
});

// ---- owner decision D2 (2026-12-18): items without litres need no litres -----------------------------------------------------------------
test("no litres needed: a filter with a landing cost is checked by the computed net cost, with or without an Excel net cost; the size field beats the unit text", async () => {
  const rates = await getCostModel(pool);
  const channel = (await pool.query("SELECT sales_channel FROM customers WHERE id = $1", [customer.id])).rows[0].sales_channel || null;
  const filter = await createProduct({ name: `${tag} Oil filter`, unit: "pcs", unit_price_amd: 4000 });
  const filterExcel = await createProduct({ name: `${tag} Oil filter with Excel cost`, unit: "pcs", unit_price_amd: 4000 });
  const sized = await createProduct({ name: `${tag} Oil sized by its field`, unit: "pcs", unit_price_amd: PRICE });
  await pool.query("UPDATE products SET landing_cost_amd = 3000, net_cost_amd = NULL WHERE id = $1", [filter.id]);
  // Excel's flat 3,100 says "fine at 3,600"; the computed net cost at 3,600 says below cost
  await pool.query("UPDATE products SET landing_cost_amd = 3000, net_cost_amd = 3100 WHERE id = $1", [filterExcel.id]);
  await pool.query("UPDATE products SET landing_cost_amd = $2, net_cost_amd = 28170, size_l = 4 WHERE id = $1", [sized.id, LANDING]);
  const one = (p, price) => orderCostCheck(pool, [{ product_id: p.id, unit_price_amd: price, quantity: 1 }], price, price, { customerId: customer.id });

  const expected = netCost({ landing: 3000, price: 3600, liters: 0 }, rates, { channel }).net;
  assert.ok(expected > 3600, String(expected));
  for (const p of [filter, filterExcel]) {
    const c = await one(p, 3600);
    assert.deepEqual([c.belowCost, c.netCostTotal, c.unknownCostProductIds], [true, expected, []], p.name);
  }
  assert.equal((await one(filter, 5000)).belowCost, false);
  // the size field (4 L) is used although the unit says "pcs": the very number of product A ("4L")
  assert.equal((await one(sized, PRICE * 0.9)).netCostTotal, (await one(A, PRICE * 0.9)).netCostTotal);
  assert.equal((await one(sized, PRICE * 0.9)).belowCost, true);
});

test("a line whose product is gone has no cost data either: reported and left out of the margin, not counted as pure profit", async () => {
  const gone = 2000000000; // no such product
  const linesWith = (extra) => [...lines(A), extra];
  const onlyA = await check([A], 2);
  for (const extra of [{ product_id: gone, unit_price_amd: PRICE, quantity: 2 }, { product_id: null, unit_price_amd: PRICE, quantity: 2 }]) {
    const c = await orderCostCheck(pool, linesWith(extra), 4 * PRICE, 4 * PRICE * 0.98, { customerId: customer.id });
    assert.deepEqual(c.unknownCostLineIndexes, [1]);
    assert.deepEqual(c.unknownCostProductIds, extra.product_id === null ? [] : [gone]);
    assert.equal(c.netCostTotal, onlyA.netCostTotal);
    assert.ok(Math.abs(c.marginPct - onlyA.marginPct) < 1e-9, "before: the margin took the missing line's revenue with no cost");
    assert.equal(c.belowCost, false);
  }
  // on a real order: the line keeps its name when its product is deleted, and the approver reads it
  const temp = await createProduct({ name: `${tag} Product deleted later`, unit: "4L", unit_price_amd: PRICE });
  await pool.query("UPDATE products SET bronze_price_amd = $2, silver_price_amd = $2, landing_cost_amd = $3, stock_qty = 50 WHERE id = $1", [temp.id, PRICE, LANDING]);
  const order = await placeOrder([{ product_id: A.id, quantity: 2 }, { product_id: temp.id, quantity: 2 }], 2);
  assert.deepEqual((await pricing(order.id, "sales_director")).no_cost_products, []);
  await pool.query("UPDATE order_items SET product_id = NULL WHERE order_id = $1 AND product_id = $2", [order.id, temp.id]);
  const seen = await pricing(order.id, "sales_director");
  assert.deepEqual([seen.no_cost_products, seen.no_cost_product_ids, seen.below_cost], [[temp.name], [], false]);
  assert.equal(seen.margin_pct, (await pricing((await placeOrder([{ product_id: A.id, quantity: 2 }], 2)).id, "sales_director")).margin_pct);
  assert.deepEqual((await card(order.id, "sales_director")).data.details.no_cost_products, [temp.name]);
});

test("a stored net cost of exactly 0 with no landing cost is 'no cost data': shown as nothing, never as 0", async () => {
  const zero = await createProduct({ name: `${tag} Zero net cost`, unit: "4L", unit_price_amd: PRICE });
  await pool.query("UPDATE products SET net_cost_amd = 0, landing_cost_amd = NULL, silver_price_amd = $2 WHERE id = $1", [zero.id, PRICE]);
  const rows = (await apiRequest(`/api/products?q=${encodeURIComponent(tag)}`, { cookie: cookies.admin })).data;
  const row = (Array.isArray(rows) ? rows : rows.items ?? rows.products).find((p) => p.id === zero.id);
  assert.deepEqual([row.net_cost_amd, "net_cost_workbook_amd" in row], [null, false]);
  const inv = (await apiRequest(`/api/warehouse/inventory?q=${encodeURIComponent(tag)}`, { cookie: cookies.admin })).data;
  assert.equal((Array.isArray(inv) ? inv : inv.items ?? inv.products).find((p) => p.id === zero.id).net_cost_amd, null);
  assert.deepEqual((await check([zero], 10)).unknownCostProductIds, [zero.id]);
});

test("the app never stores a net cost (C5): an older app's form sending one, shown or typed, saves the rest and leaves the column alone", async () => {
  const shownOf = async (p) => {
    const rows = (await apiRequest(`/api/products?q=${encodeURIComponent(tag)}`, { cookie: cookies.admin })).data;
    return (Array.isArray(rows) ? rows : rows.items ?? rows.products).find((x) => x.id === p.id).net_cost_amd;
  };
  const stored = async (p) => (await pool.query("SELECT net_cost_amd, name FROM products WHERE id = $1", [p.id])).rows[0];
  const patch = (p, body) => apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie: cookies.admin, body });
  const landingOnly = await createProduct({ name: `${tag} Old form landing only 4L`, unit: "4L", unit_price_amd: PRICE });
  const withExcel = await createProduct({ name: `${tag} Old form with Excel 4L`, unit: "4L", unit_price_amd: PRICE });
  await pool.query("UPDATE products SET bronze_price_amd = $2, silver_price_amd = $2, landing_cost_amd = $3 WHERE id = ANY($1)", [[landingOnly.id, withExcel.id], PRICE, LANDING]);
  await pool.query("UPDATE products SET net_cost_amd = 28170 WHERE id = $1", [withExcel.id]);
  const shown = await shownOf(landingOnly);
  assert.ok(shown > LANDING);
  assert.equal(await shownOf(withExcel), shown, "Excel's 28,170 changes nothing");

  // the whole form comes back with the shown number or a typed one -> the name is saved, the net cost is not
  for (const [i, sent] of [shown, shown + 1, String(shown), shown + 500, 0, null].entries()) {
    const r = await patch(landingOnly, { name: `${landingOnly.name} v${i}`, net_cost_amd: sent });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.net_cost_amd, shown, "the answer carries the computed net cost");
    assert.deepEqual(await stored(landingOnly), { net_cost_amd: null, name: `${landingOnly.name} v${i}` });
  }
  // only a net cost in the request: nothing to save, still an answer (an older edit sheet sends only what changed)
  for (const sent of [shown, 30000, null]) {
    const r = await patch(withExcel, { net_cost_amd: sent });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.net_cost_amd, shown);
    assert.equal(Number((await stored(withExcel)).net_cost_amd), 28170, "the Excel sync's column is left alone");
  }
  // an empty request is still refused
  assert.equal((await patch(withExcel, {})).status, 400);
  // a new product: a net cost sent by an older add sheet is not stored either
  const created = await apiRequest("/api/products", { method: "POST", cookie: cookies.admin, body: { name: `${tag} New with typed net`, unit: "pcs", unit_price_amd: 5000, net_cost_amd: 4200 } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  trackProduct(created.data.id);
  assert.deepEqual([(await stored(created.data)).net_cost_amd, created.data.net_cost_amd], [null, null]);
});

test("C5: a product with Excel's net cost but no landing cost is 'cost unknown' in the discount check and on the order, like one with nothing", async () => {
  const d = await check([D], 10);
  const c = await check([C], 10);
  assert.deepEqual([d.belowCost, d.belowLanding, d.marginPct, d.netCostTotal], [false, false, null, 0], "before C5 Excel's 28,170 made -10 % 'below net cost'");
  assert.deepEqual(d.unknownCostProductIds, [D.id]);
  assert.deepEqual({ ...d, unknownCostProductIds: null }, { ...c, unknownCostProductIds: null });
  // with a costed line: the margin is that of the costed line alone
  const ad = await check([A, D], 10);
  assert.deepEqual(ad.unknownCostProductIds, [D.id]);
  assert.equal(ad.netCostTotal, (await check([A], 10)).netCostTotal);
  // on a real order the approver reads "No cost data for: D"
  const order = await placeOrder([{ product_id: D.id, quantity: 2 }], 10);
  assert.equal(order.approval_status, "pending", "a typed discount still needs approval");
  const seen = await pricing(order.id, "sales_director");
  assert.deepEqual([seen.below_cost, seen.no_cost_product_ids, seen.no_cost_products], [false, [D.id], [D.name]]);
  assert.deepEqual((await card(order.id, "sales_director")).data.details.no_cost_products, [D.name]);
  // the special-price review and a campaign treat it as unknown too, and the price history keeps no number for it
  await pool.query("INSERT INTO customer_product_prices (customer_id, product_id, price_amd) VALUES ($1, $2, 15000) ON CONFLICT DO NOTHING", [gold.id, D.id]);
  const review = (await specialPricesToReview({ customerId: gold.id, withNoCost: true })).find((r) => r.product_id === D.id);
  assert.deepEqual([review.no_cost_data, review.below_net_cost, review.net_cost_amd], [true, false, null]);
  assert.deepEqual(await campaignBelowCost({ percent: 50, productIds: [D.id] }), []);
});

test("the product card without litres: merch and a filter get a landing cost from the purchase price; an Excel product's landing cost does not move", async () => {
  const brand = `${tag}brand`;
  const post = (body) => apiRequest("/api/products", { method: "POST", cookie: cookies.admin, body: { brand, unit_price_amd: 5000, silver_price_amd: 5000, ...body } });
  // merch: a price and nothing else
  const preview = await apiRequest("/api/products/card-preview", { method: "POST", cookie: cookies.admin, body: { brand, pack_cost_usd: 5 } });
  assert.deepEqual([preview.status, preview.data.estimated], [200, true]);
  assert.ok(preview.data.landing_cost_amd > 5 * preview.data.usd_rate, JSON.stringify(preview.data));
  const cap = await post({ name: `${tag} Cap`, family: "Merch", pack_cost_usd: 5 });
  assert.equal(cap.status, 201, JSON.stringify(cap.data));
  trackProduct(cap.data.id);
  assert.deepEqual([cap.data.landing_source, Number(cap.data.landing_cost_amd), cap.data.size_l], ["estimated", preview.data.landing_cost_amd, null]);
  assert.ok(cap.data.net_cost_amd > Number(cap.data.landing_cost_amd), "the net cost is shown without litres");
  // a box of 10 filters with its weight: exact
  const filter = await post({ name: `${tag} Air filter`, pack_cost_usd: 30, items_per_pack: 10, pack_netto_kg: 2.5 });
  assert.equal(filter.status, 201, JSON.stringify(filter.data));
  trackProduct(filter.data.id);
  assert.equal(filter.data.landing_source, "calculated");
  assert.ok(Number(filter.data.landing_cost_amd) > 3 * preview.data.usd_rate);

  // an Excel product with the workbook's landing cost, full pack figures and NO litres keeps the workbook's figure (as before)
  const { rows: [excel] } = await pool.query(
    `INSERT INTO products (name, brand, unit, unit_price_amd, erp_product_id, pack_cost_usd, items_per_pack, pack_netto_kg, landing_workbook_amd, landing_cost_amd, landing_source)
     VALUES ($1, $2, 'pcs', 4000, $3, 30, 10, 2.5, 1777, 1777, 'workbook') RETURNING id`,
    [`${tag} Excel filter`, brand, `${tag}-erp-filter`]
  );
  trackProduct(excel.id);
  await applyLandingCosts(pool, null, { productIds: [excel.id] });
  assert.deepEqual((await pool.query("SELECT landing_cost_amd::float8 AS amd, landing_source FROM products WHERE id = $1", [excel.id])).rows[0], { amd: 1777, landing_source: "workbook" });
  const excelPreview = await apiRequest("/api/products/card-preview", { method: "POST", cookie: cookies.admin, body: { brand, pack_cost_usd: 30, items_per_pack: 10, pack_netto_kg: 2.5, excel: true } });
  assert.equal(excelPreview.data.landing_cost_amd, null, "an older app (no has_workbook): the card keeps the workbook's figure");
});

test("the duplicates list carries the computed net cost, never Excel's stored number", async () => {
  const twinA = await createProduct({ name: `${tag} Twin 4L`, unit: "4L", unit_price_amd: PRICE });
  const twinD = await createProduct({ name: `${tag} Twin 4L`, unit: "4L", unit_price_amd: PRICE });
  trackProduct(twinA.id);
  trackProduct(twinD.id);
  await pool.query("UPDATE products SET landing_cost_amd = $2, net_cost_amd = 28170 WHERE id = $1", [twinA.id, LANDING]);
  await pool.query("UPDATE products SET landing_cost_amd = NULL, net_cost_amd = 28170 WHERE id = $1", [twinD.id]);
  const r = await apiRequest("/api/products/duplicates", { cookie: cookies.admin });
  assert.equal(r.status, 200);
  const rows = r.data.flat();
  const a = rows.find((p) => p.id === twinA.id);
  const d = rows.find((p) => p.id === twinD.id);
  assert.ok(a && d, "both copies listed");
  assert.notEqual(a.net_cost_amd, 28170, "computed from the landing cost, not Excel's 28,170");
  assert.ok(a.net_cost_amd > LANDING, "the computed net cost is above the landing cost");
  assert.equal(d.net_cost_amd, null, "no landing cost: unknown, not Excel's number");
});
