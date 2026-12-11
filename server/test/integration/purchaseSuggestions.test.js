// Smart purchase suggestions (owner, 2026-11-25): per supplier, in whole steps (bottles 5 boxes, 20 L 5 pieces, above 20 L by 1), with stock
// now, on the way, the order, stock and days left after receiving (lead time and cover days from the settings).
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createProduct, createCustomer, loginAs, apiRequest } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { setPresenceClock, HERE_MS } from "../../src/products/draftPresence.js";

const stamp = Date.now();
const erpIds = [];
const supplierIds = [];
let cookies;

test.before(async () => {
  await startTestServer();
  cookies = {};
  for (const role of ["admin", "sales_manager", "sales_director", "ceo"]) cookies[role] = await loginAs((await createUser(role)).email);
  await pool.query("UPDATE app_settings SET demand_lead_time_days = 45, demand_cover_days = 45 WHERE id = 1");
});
test.after(async () => {
  await pool.query("DELETE FROM erp_order_lines WHERE product_id = ANY($1)", [erpIds]);
  await pool.query("DELETE FROM purchase_invoices WHERE supplier_id = ANY($1)", [supplierIds]);
  await pool.query("DELETE FROM suppliers WHERE id = ANY($1)", [supplierIds]);
  await cleanupAll();
  await stopTestServer();
});

// a product with an ERP id that sold `perWeek` pieces every week of the last half year
async function selling(name, unit, perWeek, { itemsPerPack = null, stock = 0 } = {}) {
  const p = await createProduct({ name: `${name} ${stamp}` });
  const erpId = `ITEST-PS-${erpIds.length}-${stamp}`;
  erpIds.push(erpId);
  await pool.query("UPDATE products SET erp_product_id = $2, unit = $3, items_per_pack = $4, stock_qty = $5, created_at = now() - interval '2 years' WHERE id = $1", [p.id, erpId, unit, itemsPerPack, stock]);
  for (let w = 0; w < 26; w += 1) {
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ('ITEST-PS', $1, CURRENT_DATE - $2::int, $3, $4, 1)", [`ITEST-PS-${erpId}-${w}`, w * 7 + 1, erpId, perWeek]);
  }
  return p;
}
async function boughtFrom(product, supplierName, costUsd) {
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id", [supplierName]);
  const sid = s?.id ?? (await pool.query("SELECT id FROM suppliers WHERE lower(name) = lower($1)", [supplierName])).rows[0].id;
  if (!supplierIds.includes(sid)) supplierIds.push(sid);
  const { rows: [inv] } = await pool.query(
    "INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, CURRENT_DATE - 100, $2, 400, 'arrived', now() - interval '100 days') RETURNING id",
    [`ITEST-PS-INV-${product.id}`, sid]
  );
  await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 60, $3)", [inv.id, product.id, costUsd]);
}

test("suggestions: per supplier, whole steps, stock and days after receiving", async () => {
  const supplier = `ITEST-PS Supplier ${stamp}`;
  const oil = await selling("ITEST-PS Edge 1L", "1L", 14, { itemsPerPack: 12, stock: 40 }); // 2 a day
  await boughtFrom(oil, supplier, 3.5);
  const can = await selling("ITEST-PS Edge 20L", "20L", 1, { stock: 0 }); // 1 a week
  await boughtFrom(can, supplier, 70);

  assert.equal((await apiRequest("/api/purchases/suggestions", { cookie: cookies.sales_manager })).status, 403, "purchasing roles only");
  const res = await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.lead_time_days, 45);
  assert.equal(res.data.cover_days, 45);
  const group = res.data.suppliers.find((g) => g.supplier === supplier);
  assert.ok(group, "the supplier the products were last bought from");
  const o = group.lines.find((l) => l.product_id === oil.id);
  assert.equal(o.stock_now, 40);
  assert.ok(Math.abs(o.daily_demand - 2) < 0.01);
  assert.equal(o.days_now, 20);
  assert.equal(o.step_pieces, 60, "5 boxes of 12");
  assert.equal(o.order % 60, 0, "whole steps of 5 boxes");
  assert.ok(o.order >= 60 * 2 && o.order <= 60 * 3, `2 a day x 90 days - 40 = 140 (+ safety stock): ${o.order}`);
  assert.equal(o.runs_out_before_arrival, true, "40 last 20 days, the goods come in 45");
  assert.equal(o.stock_at_arrival, 0);
  assert.equal(o.after_receiving, o.order);
  assert.equal(o.days_after_receiving, Math.round((o.order / 2) * 10) / 10);
  assert.equal(o.cost_usd, 3.5);
  assert.equal(o.excel_piece_usd, null, "no Pack Cost USD in the catalogue yet");
  const c = group.lines.find((l) => l.product_id === can.id);
  assert.equal(c.kind, "canister");
  assert.equal(c.step_pieces, 5);
  assert.equal(c.order % 5, 0, "20 L in steps of 5 pieces");
  assert.equal(group.totals.pieces, o.order + c.order);
  assert.equal(group.totals.usd, Math.round((o.order * 3.5 + c.order * 70) * 100) / 100);
  assert.equal(group.totals.liters, o.order * 1 + c.order * 20);
  // the cover-days setting changes the horizon
  await apiRequest("/api/settings", { method: "PATCH", cookie: cookies.admin, body: { demand_cover_days: 90 } });
  const longer = (await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin })).data.suppliers.find((g) => g.supplier === supplier).lines.find((l) => l.product_id === oil.id);
  assert.ok(longer.order > o.order, `135 days of cover buys more: ${longer.order} > ${o.order}`);
  await pool.query("UPDATE app_settings SET demand_cover_days = 45 WHERE id = 1");
  // the Excel Products sheet's Pack Cost USD / Items per Pack (synced by the bot) is the supplier Excel's price per piece (owner 2026-12-10)
  await pool.query("UPDATE products SET pack_cost_usd = 48 WHERE id = $1", [oil.id]);
  const priced = (await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin })).data.suppliers.find((g) => g.supplier === supplier).lines.find((l) => l.product_id === oil.id);
  assert.equal(priced.excel_piece_usd, 4, "48 USD a box of 12");
  assert.equal(priced.cost_usd, 3.5, "the last price paid stays the price");
  // a product never bought from anyone: its price is the Excel's (one price for the card, the budget and the supplier Excel)
  const fresh = await selling("ITEST-PS Never bought 4L", "4L", 7, { itemsPerPack: 4, stock: 0 });
  await pool.query("UPDATE products SET pack_cost_usd = 30 WHERE id = $1", [fresh.id]);
  const noSupplier = (await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin })).data.suppliers.flatMap((g) => g.lines).find((l) => l.product_id === fresh.id);
  assert.ok(noSupplier, "a product that sells and has no stock is suggested");
  assert.equal(noSupplier.cost_usd, 7.5, "30 USD a box of 4");
  await pool.query("UPDATE products SET pack_cost_usd = NULL WHERE id = $1", [oil.id]);
});

test("enough stock or already on the way: no suggestion", async () => {
  const full = await selling("ITEST-PS Full 4L", "4L", 7, { itemsPerPack: 4, stock: 1000 });
  const coming = await selling("ITEST-PS Coming 4L", "4L", 7, { itemsPerPack: 4, stock: 0 });
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [`ITEST-PS Coming ${stamp}`]);
  supplierIds.push(s.id);
  const { rows: [inv] } = await pool.query("INSERT INTO purchase_invoices (invoice_date, supplier_id, status) VALUES (CURRENT_DATE, $1, 'ordered') RETURNING id", [s.id]);
  await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 400, 1)", [inv.id, coming.id]);
  const all = (await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin })).data.suppliers.flatMap((g) => g.lines);
  assert.equal(all.find((l) => l.product_id === full.id), undefined, "1000 last far beyond 90 days");
  assert.equal(all.find((l) => l.product_id === coming.id), undefined, "400 already ordered cover 1 a day for 90 days");
});

// Owner, 2026-11-26: "Sole Trans is the transporter. Real company: Castrol" -- a transporter's goods are suggested under the real supplier,
// the card naming the transporter (via); the migration marks Sole Trans as bringing Castrol.
test("suggestions: a transporter's products are under the real supplier, via the transporter", async () => {
  const { rows: [sole] } = await pool.query("SELECT goods_from FROM suppliers WHERE lower(name) = 'sole trans'");
  assert.equal(sole?.goods_from, "Castrol", "migration 226 marks Sole Trans");
  const transporter = `ITEST-PS Trans ${stamp}`;
  const real = `ITEST-PS Real ${stamp}`;
  const oil = await selling("ITEST-PS Via 1L", "1L", 14, { itemsPerPack: 12, stock: 0 });
  await boughtFrom(oil, transporter, 3);
  await pool.query("UPDATE suppliers SET goods_from = $2 WHERE lower(name) = lower($1)", [transporter, real]);
  const res = await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin });
  assert.equal(res.status, 200);
  assert.ok(!res.data.suppliers.some((g) => g.supplier === transporter), "no card for the transporter");
  const card = res.data.suppliers.find((g) => g.supplier === real);
  assert.ok(card, JSON.stringify(res.data.suppliers.map((g) => g.supplier)));
  assert.deepEqual(card.via, [transporter]);
  const line = card.lines.find((l) => l.product_id === oil.id);
  assert.equal(line.via, transporter);
  assert.equal(line.supplier, real);
});

// Owner, 2026-11-26 (step 2): the screen's "what if" -- other lead time / cover days for one answer; the settings stay; nonsense is ignored.
test("suggestions: what if (lead_days / cover_days) for this answer only", async () => {
  const res = await apiRequest("/api/purchases/suggestions?lead_days=60&cover_days=30", { cookie: cookies.admin });
  assert.equal(res.status, 200);
  assert.equal(res.data.lead_time_days, 60);
  assert.equal(res.data.cover_days, 30);
  assert.equal(res.data.settings_lead_days, 45);
  assert.equal(res.data.settings_cover_days, 45);
  const bad = await apiRequest("/api/purchases/suggestions?lead_days=0&cover_days=abc", { cookie: cookies.admin });
  assert.equal(bad.data.lead_time_days, 45);
  assert.equal(bad.data.cover_days, 45);
  const { rows: [s] } = await pool.query("SELECT demand_lead_time_days, demand_cover_days FROM app_settings WHERE id = 1");
  assert.deepEqual([s.demand_lead_time_days, s.demand_cover_days], [45, 45], "the settings are not changed");
});

// Owner, 2026-11-26 (plan step 10): waiting wishes raise the suggestion; products we do not carry are new product candidates.
test("suggestions: waiting wishes are bought on top; custom-name wishes are candidates", async () => {
  const supplier = `ITEST-PS Wish ${stamp}`;
  const oil = await selling("ITEST-PS Wish 4L", "4L", 7, { itemsPerPack: 4, stock: 0 }); // 1 a day
  await boughtFrom(oil, supplier, 10);
  const before = (await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin })).data;
  const lineBefore = before.suppliers.flatMap((g) => g.lines).find((l) => l.product_id === oil.id);
  const rep = await createUser("sales_manager");
  const customer = await createCustomer({ created_by: rep.id });
  await pool.query("INSERT INTO product_wishes (customer_id, product_id, quantity) VALUES ($1, $2, 30)", [customer.id, oil.id]);
  await pool.query("INSERT INTO product_wishes (customer_id, custom_name, quantity) VALUES ($1, $2, 5), ($1, $3, 3)", [customer.id, `ITEST-PS Unicorn ${stamp}`, ` itest-ps  unicorn ${stamp} `]);
  // a wish already served (back in stock) does not count
  await pool.query("INSERT INTO product_wishes (customer_id, product_id, quantity, back_in_stock_at) VALUES ($1, $2, 500, now())", [customer.id, oil.id]);
  try {
    const after = (await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin })).data;
    const line = after.suppliers.flatMap((g) => g.lines).find((l) => l.product_id === oil.id);
    assert.equal(line.wished, 30);
    assert.equal(line.wish_qty, 30, "the wish as asked, for the phone's recompute");
    assert.equal(line.wished_customers, 1);
    assert.ok(line.need >= lineBefore.need + 29, `${lineBefore.need} -> ${line.need}`);
    const cand = after.new_candidates.find((c) => c.name.toLowerCase().includes(`unicorn ${stamp}`));
    assert.ok(cand, JSON.stringify(after.new_candidates));
    assert.equal(cand.qty, 8, "the two spellings are one candidate");
    // stock is back (free > 0) before the sync marks the wish: not counted on top any more (review 2026-11-27)
    await pool.query("UPDATE products SET stock_qty = 5 WHERE id = $1", [oil.id]);
    const back = (await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin })).data;
    const lineBack = back.suppliers.flatMap((g) => g.lines).find((l) => l.product_id === oil.id);
    assert.equal(lineBack?.wished ?? 0, 0);
  } finally {
    await pool.query("DELETE FROM product_wishes WHERE customer_id = $1", [customer.id]);
  }
});

// Owner, 2026-11-27: "save it as a draft and use it later" -- one draft per supplier, kept on the server, purchasing roles only.
test("suggestion drafts: save, replace for the same supplier, list, delete; purchasing roles only", async () => {
  const supplier = `ITEST-PS Draft ${stamp}`;
  const p = await createProduct();
  assert.equal((await apiRequest("/api/purchases/suggestion-drafts", { cookie: cookies.sales_manager })).status, 403);
  const bad = await apiRequest("/api/purchases/suggestion-drafts", { method: "POST", cookie: cookies.admin, body: { supplier, lines: [{ product_id: "x", qty: 1 }] } });
  assert.equal(bad.status, 400);
  const first = await apiRequest("/api/purchases/suggestion-drafts", { method: "POST", cookie: cookies.admin, body: { supplier, lines: [{ product_id: p.id, qty: 60 }], lead_days: 45, cover_days: 45, total_usd: 210 } });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.products, 1);
  assert.equal(first.data.pieces, 60);
  // the same supplier written differently: the draft is replaced, not doubled
  const again = await apiRequest("/api/purchases/suggestion-drafts", { method: "POST", cookie: cookies.admin, body: { supplier: ` ${supplier.toLowerCase()}  `, lines: [{ product_id: p.id, qty: 120 }] } });
  assert.equal(again.data.id, first.data.id);
  const list = (await apiRequest("/api/purchases/suggestion-drafts", { cookie: cookies.admin })).data.drafts.filter((d) => d.id === first.data.id);
  assert.equal(list.length, 1);
  // the line keeps who changed it last and the quantity before (shared drafts, owner 2026-12-10)
  assert.deepEqual(list[0].lines.map((l) => ({ product_id: l.product_id, qty: l.qty, prev: l.prev })), [{ product_id: p.id, qty: 120, prev: 60 }]);
  assert.ok(list[0].lines[0].by_name);
  assert.ok(list[0].saved_by);
  assert.equal((await apiRequest(`/api/purchases/suggestion-drafts/${first.data.id}`, { method: "DELETE", cookie: cookies.admin })).status, 204);
  assert.equal((await apiRequest(`/api/purchases/suggestion-drafts/${first.data.id}`, { method: "DELETE", cookie: cookies.admin })).status, 404);
});

// Owner, 2026-11-27 (New purchase): ?all=1&supplier= gives every product bought from that supplier, also those needing nothing now.
test("suggestions: all products of one supplier for New purchase", async () => {
  const supplier = `ITEST-PS All ${stamp}`;
  const busy = await selling("ITEST-PS All Busy 1L", "1L", 14, { itemsPerPack: 12, stock: 0 });
  const calm = await createProduct({ name: `ITEST-PS All Calm ${stamp}` });
  await pool.query("UPDATE products SET unit = '4L', items_per_pack = 4, stock_qty = 500 WHERE id = $1", [calm.id]);
  await boughtFrom(busy, supplier, 3);
  await boughtFrom(calm, supplier, 9);
  const normal = (await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin })).data;
  const inNormal = normal.suppliers.flatMap((g) => g.lines).map((l) => l.product_id);
  assert.ok(inNormal.includes(busy.id));
  assert.ok(!inNormal.includes(calm.id), "a product needing nothing is not a suggestion");
  const res = await apiRequest(`/api/purchases/suggestions?all=1&supplier=${encodeURIComponent(supplier.toLowerCase())}`, { cookie: cookies.admin });
  assert.equal(res.status, 200);
  assert.equal(res.data.suppliers.length, 1, "only that supplier");
  const ids = res.data.suppliers[0].lines.map((l) => l.product_id);
  assert.ok(ids.includes(busy.id) && ids.includes(calm.id));
  const calmLine = res.data.suppliers[0].lines.find((l) => l.product_id === calm.id);
  assert.equal(calmLine.suggested, 0);
  assert.equal(calmLine.cost_usd, 9);
});

// New product right in Purchases (owner 2026-12-11): a product never bought is on the list of the supplier its card names; once bought,
// its last supplier wins
test("suggestions: a product never bought is under the supplier on its card; a bought one stays with its last supplier", async () => {
  const supplier = `ITEST-PS Card ${stamp}`;
  const other = `ITEST-PS Other ${stamp}`;
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [supplier]);
  supplierIds.push(s.id);
  const fresh = await createProduct({ name: `ITEST-PS Card New ${stamp}` });
  await pool.query("UPDATE products SET unit = '4L', supplier_id = $2 WHERE id = $1", [fresh.id, s.id]);
  const nowhere = await createProduct({ name: `ITEST-PS Card None ${stamp}` });
  const res = await apiRequest(`/api/purchases/suggestions?all=1&supplier=${encodeURIComponent(supplier)}`, { cookie: cookies.admin });
  assert.equal(res.status, 200);
  const ids = res.data.suppliers.flatMap((g) => g.lines).map((l) => l.product_id);
  assert.ok(ids.includes(fresh.id), "the card's supplier");
  assert.ok(!ids.includes(nowhere.id), "no supplier on the card, never bought: on no supplier's list");
  assert.equal(res.data.suppliers[0].lines.find((l) => l.product_id === fresh.id).suggested, 0);
  // bought from another supplier: it moves there
  await boughtFrom(fresh, other, 5);
  const after = (await apiRequest(`/api/purchases/suggestions?all=1&supplier=${encodeURIComponent(supplier)}`, { cookie: cookies.admin })).data;
  assert.ok(!after.suppliers.flatMap((g) => g.lines).some((l) => l.product_id === fresh.id));
  // the card's supplier list names a transporter's real supplier (New purchase's card picks it)
  const list = (await apiRequest("/api/products/card-suppliers", { cookie: cookies.admin })).data;
  assert.ok(list.some((x) => x.id === s.id && "goods_from" in x));
});

// Fill the truck (owner 2026-12-10, idea 3): the weight of each line and supplier, and the App-configuration settings (On/Off, truck kg,
// pallet kg, threshold %) the cards read
test("suggestions: weight per piece and per supplier; the truck settings", async () => {
  const supplier = `ITEST-PS Truck ${stamp}`;
  const known = await selling("ITEST-PS Truck Edge 1L", "1L", 14, { itemsPerPack: 12, stock: 0 });
  await pool.query("UPDATE products SET pack_netto_kg = 10.8 WHERE id = $1", [known.id]); // 0.9 kg a bottle
  const guessed = await selling("ITEST-PS Truck Magnatec 4L", "4L", 7, { itemsPerPack: 4, stock: 0 }); // no Pack Netto kg: 4 x 0.9
  await boughtFrom(known, supplier, 3);
  await boughtFrom(guessed, supplier, 10);

  const res = await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.truck, { enabled: true, capacity_kg: 20000, pallet_kg: 800, hint_below_pct: 80 }, "the defaults");
  const group = res.data.suppliers.find((g) => g.supplier === supplier);
  const k = group.lines.find((l) => l.product_id === known.id);
  const g = group.lines.find((l) => l.product_id === guessed.id);
  assert.deepEqual([k.kg_per_piece, k.kg_estimated], [0.9, false]);
  assert.equal(g.kg_estimated, true);
  assert.ok(Math.abs(g.kg_per_piece - 3.6) < 1e-9);
  assert.equal(group.totals.kg, Math.round((k.order * 0.9 + g.order * 3.6) * 10) / 10);
  assert.equal(group.totals.kg_estimated, g.order > 0 ? 1 : 0);

  // the settings: admin only, validated, read back by GET /settings and the suggestions
  const body = { truck_fill_enabled: false, truck_capacity_kg: 9280, truck_pallet_kg: 0, truck_hint_below_pct: 90 };
  assert.equal((await apiRequest("/api/settings", { method: "PATCH", cookie: cookies.sales_manager, body })).status, 403);
  for (const bad of [{ truck_capacity_kg: 50 }, { truck_capacity_kg: 1.5 }, { truck_pallet_kg: -1 }, { truck_hint_below_pct: 0 }, { truck_fill_enabled: "yes" }, { truck_hint_below_pct: true }, { truck_pallet_kg: "" }]) {
    assert.equal((await apiRequest("/api/settings", { method: "PATCH", cookie: cookies.admin, body: bad })).status, 400, JSON.stringify(bad));
  }
  try {
    const saved = await apiRequest("/api/settings", { method: "PATCH", cookie: cookies.admin, body });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.deepEqual([saved.data.truck_fill_enabled, saved.data.truck_capacity_kg, saved.data.truck_pallet_kg, saved.data.truck_hint_below_pct], [false, 9280, 0, 90]);
    const s = (await apiRequest("/api/settings", { cookie: cookies.admin })).data;
    assert.deepEqual([s.truck_fill_enabled, s.truck_capacity_kg, s.truck_pallet_kg, s.truck_hint_below_pct], [false, 9280, 0, 90]);
    // one value alone keeps the others
    await apiRequest("/api/settings", { method: "PATCH", cookie: cookies.admin, body: { truck_capacity_kg: 12000 } });
    const after = (await apiRequest("/api/purchases/suggestions", { cookie: cookies.admin })).data.truck;
    assert.deepEqual(after, { enabled: false, capacity_kg: 12000, pallet_kg: 0, hint_below_pct: 90 });
  } finally {
    await pool.query("UPDATE app_settings SET truck_fill_enabled = true, truck_capacity_kg = 20000, truck_pallet_kg = 800, truck_hint_below_pct = 80 WHERE id = 1");
  }
});

// Shared, live drafts (owner, 2026-12-10: "ceo or admin and sales director work on purchases orders together ... both can work on the same
// draft and track changes from other user"): line-by-line changes that never undo the other person's, a version to ask "anything new?",
// and the history of who changed what.
test("shared drafts: two people change lines without undoing each other; version, history, sales director allowed, rep refused", async () => {
  const supplier = `ITEST-PS Shared ${stamp}`;
  const a = await createProduct({ name: `ITEST-PS Shared A ${stamp}` });
  const b = await createProduct({ name: `ITEST-PS Shared B ${stamp}` });
  const url = "/api/purchases/suggestion-drafts";
  // the CEO starts the draft; the sales director opens the same one (full Purchases since 2026-12-10)
  const made = await apiRequest(url, { method: "POST", cookie: cookies.ceo, body: { supplier, lines: [{ product_id: a.id, qty: 60, cost_usd: 3.5 }, { product_id: b.id, qty: 20, cost_usd: 10 }] } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const id = made.data.id;
  assert.equal(made.data.version, 1);
  assert.equal(made.data.total_usd, 410);
  assert.equal(made.data.lines[0].by, undefined, "a first save has no 'changed by'");
  assert.equal((await apiRequest(`${url}/${id}`, { cookie: cookies.sales_manager })).status, 403);
  assert.equal((await apiRequest(`${url}/${id}/lines`, { method: "PATCH", cookie: cookies.sales_manager, body: { changes: [{ product_id: a.id, qty: 1 }] } })).status, 403);
  assert.equal((await apiRequest(`${url}/${id}/changes`, { cookie: cookies.sales_manager })).status, 403);
  const seen = await apiRequest(`${url}/${id}`, { cookie: cookies.sales_director });
  assert.equal(seen.status, 200);
  assert.equal((await apiRequest(`${url}/${id}?since=1`, { cookie: cookies.sales_director })).data.unchanged, true);

  // each changes a different product, from the same version: both changes stay
  const one = await apiRequest(`${url}/${id}/lines`, { method: "PATCH", cookie: cookies.sales_director, body: { changes: [{ product_id: a.id, qty: 120 }] } });
  const two = await apiRequest(`${url}/${id}/lines`, { method: "PATCH", cookie: cookies.ceo, body: { changes: [{ product_id: b.id, qty: 40 }] } });
  assert.equal(one.status, 200, JSON.stringify(one.data));
  assert.equal(two.data.version, 3);
  const qty = Object.fromEntries(two.data.lines.map((l) => [l.product_id, l.qty]));
  assert.deepEqual(qty, { [a.id]: 120, [b.id]: 40 });
  const lineA = two.data.lines.find((l) => l.product_id === a.id);
  assert.equal(lineA.prev, 60);
  assert.ok(lineA.by_name && lineA.at);
  assert.equal(two.data.pieces, 160);
  assert.equal(two.data.total_usd, 820, "the dollars follow the prices the lines carry");
  assert.equal(two.data.editors, 2);
  // the other screen asks "anything new since version 1?" and gets the whole draft
  const news = await apiRequest(`${url}/${id}?since=1`, { cookie: cookies.sales_director });
  assert.equal(news.data.version, 3);
  assert.equal(news.data.unchanged, undefined);

  // the same quantity again is not a change: no new version, nothing in the history
  const same = await apiRequest(`${url}/${id}/lines`, { method: "PATCH", cookie: cookies.ceo, body: { changes: [{ product_id: b.id, qty: 40 }] } });
  assert.equal(same.data.version, 3);
  // a price changed for this order, and a product added to the draft
  const c = await createProduct({ name: `ITEST-PS Shared C ${stamp}` });
  const priced = await apiRequest(`${url}/${id}/lines`, { method: "PATCH", cookie: cookies.sales_director, body: { changes: [{ product_id: a.id, cost_usd: 4 }, { product_id: c.id, qty: 5 }] } });
  assert.equal(priced.data.version, 4);
  assert.equal(priced.data.lines.find((l) => l.product_id === a.id).cost_usd, 4);
  assert.equal(priced.data.products, 3);

  const history = (await apiRequest(`${url}/${id}/changes`, { cookie: cookies.ceo })).data.changes;
  const told = history.map((h) => [h.field, h.product_id, h.old_value, h.new_value]);
  assert.deepEqual(told, [
    ["qty", c.id, 0, 5],
    ["price", a.id, 3.5, 4],
    ["qty", b.id, 20, 40],
    ["qty", a.id, 60, 120],
    ["created", null, null, 2],
  ]);
  assert.ok(history.every((h) => h.user_name));
  assert.equal(history[3].product_name, `ITEST-PS Shared A ${stamp}`);
  assert.notEqual(history[2].user_id, history[3].user_id, "two different people");

  // bad input; a draft that is gone answers 404 with its own code (the screen stops sharing and says so)
  assert.equal((await apiRequest(`${url}/${id}/lines`, { method: "PATCH", cookie: cookies.ceo, body: { changes: [] } })).status, 400);
  assert.equal((await apiRequest(`${url}/${id}/lines`, { method: "PATCH", cookie: cookies.ceo, body: { changes: [{ product_id: a.id, qty: -1 }] } })).status, 400);
  assert.equal((await apiRequest(`${url}/${id}`, { method: "DELETE", cookie: cookies.sales_director })).status, 204);
  const gone = await apiRequest(`${url}/${id}/lines`, { method: "PATCH", cookie: cookies.ceo, body: { changes: [{ product_id: a.id, qty: 1 }] } });
  assert.equal(gone.status, 404);
  assert.equal(gone.data.code, "draft_gone");
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM purchase_draft_changes WHERE draft_id = $1", [id]);
  assert.equal(rows[0].n, 0, "the history goes with the draft");
});

// The product-by-product cards (owner 2026-12-10): each line carries its sales of the last 6 closed months and of 12 months, what was
// bought in 12 months, and the answer the months' names and the landing-cost rates.
test("suggestions: closed months, sold and bought in 12 months, landing rates for the product cards", async () => {
  const supplier = `ITEST-PS Months ${stamp}`;
  const p = await selling("ITEST-PS Months 1L", "1L", 7, { itemsPerPack: 12, stock: 0 });
  await boughtFrom(p, supplier, 3);
  const res = await apiRequest("/api/purchases/suggestions", { cookie: cookies.ceo });
  assert.equal(res.status, 200);
  assert.equal(res.data.months.length, 6);
  assert.ok(res.data.months.every((m) => /^\d{4}-\d{2}$/.test(m)));
  assert.ok(res.data.months[5] < res.data.today.slice(0, 7), "the running month is not a closed month");
  assert.ok(res.data.landing.rate > 0);
  assert.ok(Number.isFinite(res.data.landing.rates.customs));
  const line = res.data.suppliers.flatMap((g) => g.lines).find((l) => l.product_id === p.id);
  assert.equal(line.months_qty.length, 6);
  // 7 pieces every week for 26 weeks: the newest closed months hold 4 or 5 weeks each; 12 months hold them all
  assert.ok(line.months_qty.slice(2).every((q) => q >= 21 && q <= 35), JSON.stringify(line.months_qty));
  assert.equal(line.sold_12m, 26 * 7);
  assert.ok(line.bought_12m > 0);
  // a rep reads none of it
  assert.equal((await apiRequest("/api/purchases/suggestions", { cookie: cookies.sales_manager })).status, 403);
});

// Review 2026-12-10: "Save draft" from a screen that does not hold the shared draft must not replace it; a made-up product id is not kept.
test("shared drafts: a whole save over a draft the screen did not hold is refused; unknown products are not stored", async () => {
  const supplier = `ITEST-PS Conflict ${stamp}`;
  const a = await createProduct({ name: `ITEST-PS Conflict A ${stamp}` });
  const url = "/api/purchases/suggestion-drafts";
  const made = await apiRequest(url, { method: "POST", cookie: cookies.ceo, body: { supplier, base_version: 0, lines: [{ product_id: a.id, qty: 60 }, { product_id: 2147483000, qty: 5 }] } });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.deepEqual(made.data.lines.map((l) => l.product_id), [a.id]);
  // the sales director's screen knows of no draft for this supplier: nothing is replaced
  const over = await apiRequest(url, { method: "POST", cookie: cookies.sales_director, body: { supplier: supplier.toUpperCase(), base_version: 0, lines: [{ product_id: a.id, qty: 0 }] } });
  assert.equal(over.status, 409);
  assert.equal(over.data.code, "draft_exists");
  const still = await apiRequest(`${url}/${made.data.id}`, { cookie: cookies.ceo });
  assert.equal(still.data.lines[0].qty, 60);
  assert.equal(still.data.version, 1);
  // an older app (no base_version) saves as before
  const old = await apiRequest(url, { method: "POST", cookie: cookies.sales_director, body: { supplier, lines: [{ product_id: a.id, qty: 72 }] } });
  assert.equal(old.status, 200);
  assert.equal(old.data.lines[0].qty, 72);
  const ghost = await apiRequest(`${url}/${made.data.id}/lines`, { method: "PATCH", cookie: cookies.ceo, body: { changes: [{ product_id: 2147483000, qty: 9 }] } });
  assert.equal(ghost.status, 200);
  assert.equal(ghost.data.lines.length, 1);
  assert.equal(ghost.data.version, old.data.version);
  // the total is counted from the merged lines, not from what one editor's screen summed (Codex review 2026-12-10)
  const priced = await apiRequest(`${url}/${made.data.id}/lines`, { method: "PATCH", cookie: cookies.ceo, body: { changes: [{ product_id: a.id, qty: 10, cost_usd: 2 }], total_usd: 999 } });
  assert.equal(priced.data.total_usd, 20);
  // deleting "the version my purchase was made from": refused once somebody changed the draft, done for the current version
  const stale = await apiRequest(`${url}/${made.data.id}?version=${old.data.version}`, { method: "DELETE", cookie: cookies.ceo });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, "draft_changed");
  assert.equal((await apiRequest(`${url}/${made.data.id}?version=${priced.data.version}`, { method: "DELETE", cookie: cookies.ceo })).status, 204);
  assert.equal((await apiRequest(`${url}/${made.data.id}?version=${priced.data.version}`, { method: "DELETE", cookie: cookies.ceo })).status, 404);
});

test("shared drafts: many changes at the same moment all land (no lost update)", async () => {
  const supplier = `ITEST-PS Race ${stamp}`;
  const products = [];
  for (let i = 0; i < 6; i += 1) products.push(await createProduct({ name: `ITEST-PS Race ${i} ${stamp}` }));
  const url = "/api/purchases/suggestion-drafts";
  const made = await apiRequest(url, { method: "POST", cookie: cookies.admin, body: { supplier, lines: products.map((p) => ({ product_id: p.id, qty: 0 })) } });
  const id = made.data.id;
  await Promise.all(products.map((p, i) => apiRequest(`${url}/${id}/lines`, { method: "PATCH", cookie: i % 2 ? cookies.ceo : cookies.sales_director, body: { changes: [{ product_id: p.id, qty: (i + 1) * 10 }] } })));
  const after = (await apiRequest(`${url}/${id}`, { cookie: cookies.admin })).data;
  assert.deepEqual(after.lines.map((l) => l.qty).sort((x, y) => x - y), [10, 20, 30, 40, 50, 60]);
  assert.equal(after.version, 7);
  await apiRequest(`${url}/${id}`, { method: "DELETE", cookie: cookies.admin });
});

test("shared drafts: who else is in the draft now -- the others only, gone after a while, not for a rep, not after delete", async () => {
  const supplier = `ITEST-PS Here ${stamp}`;
  const p = await createProduct({ name: `ITEST-PS Here A ${stamp}` });
  const url = "/api/purchases/suggestion-drafts";
  let now = Date.now();
  setPresenceClock(() => now);
  try {
    const made = await apiRequest(url, { method: "POST", cookie: cookies.ceo, body: { supplier, lines: [{ product_id: p.id, qty: 60 }] } });
    const id = made.data.id;
    const ceoName = (await pool.query("SELECT u.id, u.name FROM users u WHERE u.id = $1", [made.data.updated_by])).rows[0];
    // the CEO opens it: nobody else is there
    const first = await apiRequest(`${url}/${id}`, { cookie: cookies.ceo });
    assert.deepEqual(first.data.here, []);
    // the sales director opens it (an unchanged answer carries it too): sees the CEO, never themself
    now += 5000;
    const sd = await apiRequest(`${url}/${id}?since=1`, { cookie: cookies.sales_director });
    assert.equal(sd.data.unchanged, true);
    assert.deepEqual(sd.data.here, [{ id: ceoName.id, name: ceoName.name }]);
    // the CEO's next round (or a change) sees the sales director
    const ceoBack = await apiRequest(`${url}/${id}/lines`, { method: "PATCH", cookie: cookies.ceo, body: { changes: [{ product_id: p.id, qty: 80 }] } });
    assert.equal(ceoBack.status, 200);
    assert.equal(ceoBack.data.here.length, 1);
    assert.notEqual(ceoBack.data.here[0].id, ceoName.id, "never me");
    // a rep is refused and leaves no trace
    assert.equal((await apiRequest(`${url}/${id}?since=1`, { cookie: cookies.sales_manager })).status, 403);
    // the CEO closed the screen: the sales director still sees them for a while, then not
    now += HERE_MS - 6000;
    assert.equal((await apiRequest(`${url}/${id}?since=2`, { cookie: cookies.sales_director })).data.here.length, 1);
    now += 7000;
    assert.deepEqual((await apiRequest(`${url}/${id}?since=2`, { cookie: cookies.sales_director })).data.here, []);
    // a draft that is gone: 404, nobody "here"
    assert.equal((await apiRequest(`${url}/${id}`, { method: "DELETE", cookie: cookies.ceo })).status, 204);
    assert.equal((await apiRequest(`${url}/${id}?since=2`, { cookie: cookies.sales_director })).status, 404);
  } finally {
    setPresenceClock(null);
  }
});
