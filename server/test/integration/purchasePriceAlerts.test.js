// Supplier price-change alert (owner, 2026-12-10: "alert all changes, both up and down"; recipients admin, CEO, accountant). A purchase
// invoice saved in the app, or a new invoice in the Excel Purchase_IN copy, is compared line by line with the last USD price per piece paid
// for the product before it. Isolated: the bot's push replaces the whole Excel copy (isolated-tests.txt).
process.env.ERP_SYNC_KEY = "itest-sync-key";
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createProduct, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { recalcExciseFree } from "../../src/products/landingCalc.js";
import { priceChangeFigures } from "../../src/products/purchasePriceAlerts.js";

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
let accCookie, repCookie, opsCookie;
let admin, ceo, acc, ops, rep;
let pA, pB, pC;
test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  ceo = await createUser("ceo");
  acc = await createUser("accountant");
  ops = await createUser("operations_director");
  rep = await createUser("sales_manager");
  accCookie = await loginAs(acc.email);
  repCookie = await loginAs(rep.email);
  opsCookie = await loginAs(ops.email);
  // pA: full pack data (the cost model gives the landing cost); pB: no pack data, its current landing cost; pC: never bought before
  pA = await createProduct({ unit: "4L" });
  pB = await createProduct({ unit: "1L" });
  pC = await createProduct({ unit: "1L" });
  await pool.query("UPDATE products SET brand = 'Castrol', size_l = 4, items_per_pack = 4, pack_netto_kg = 14, silver_price_amd = 20000, erp_product_id = 'PPA-A' WHERE id = $1", [pA.id]);
  await pool.query("UPDATE products SET brand = 'Lotos', size_l = 1, landing_cost_amd = 5000, silver_price_amd = 7000, erp_product_id = 'PPA-B' WHERE id = $1", [pB.id]);
  await pool.query("UPDATE products SET brand = 'Lotos', size_l = 1, silver_price_amd = 3000, erp_product_id = 'PPA-C' WHERE id = $1", [pC.id]);
});
test.after(async () => {
  await pool.query("DELETE FROM purchase_price_alerts");
  await pool.query("DELETE FROM purchase_invoices");
  await pool.query("DELETE FROM suppliers");
  await pool.query("DELETE FROM erp_purchase_lines");
  await pool.query("DELETE FROM notifications WHERE type = 'purchase_price_change'");
  await cleanupAll();
  await stopTestServer();
});

const save = (body, id = null) => apiRequest(id ? `/api/purchases/${id}` : "/api/purchases", { method: id ? "PUT" : "POST", cookie: accCookie, body: { supplier_name: "Sole Trans", usd_rate: 385, status: "arrived", ...body } });
const push = (rows) => apiRequest("/api/erp-sync/purchases", { method: "POST", body: { rows }, headers: { "X-Sync-Key": "itest-sync-key" } });
const alerts = async () => (await pool.query("SELECT * FROM purchase_price_alerts ORDER BY id")).rows;
const notes = async (userId) => (await pool.query("SELECT title, body, url FROM notifications WHERE user_id = $1 AND type = 'purchase_price_change' ORDER BY id", [userId])).rows;

test("the figures: landing cost from the cost model, or the current one scaled; margin at Silver; the Silver price keeping the old margin", () => {
  const f = priceChangeFigures({ landing_cost_amd: 5000, silver_price_amd: 7000 }, 2, 1.8, { rate: 385, rates: null });
  assert.equal(f.landing_old_amd, 5000);
  assert.equal(f.landing_new_amd, 4500);
  assert.equal(f.suggested_silver_amd, 6300); // 4500 / (1 - 2000/7000)
  assert.ok(Math.abs(f.margin_new - 2500 / 7000) < 1e-9);
  const g = priceChangeFigures({ brand: "Castrol", size_l: 4, items_per_pack: 4, pack_netto_kg: 14, silver_price_amd: 20000 }, 5, 5.5, { rate: 385, rates: null });
  assert.ok(g.landing_new_amd > g.landing_old_amd, JSON.stringify(g));
  assert.ok(g.suggested_silver_amd > 20000 && g.margin_new < g.margin_old);
  // no Silver price: the landing cost, no margin, no suggestion
  const h = priceChangeFigures({ landing_cost_amd: 1000 }, 1, 2, { rate: 385, rates: null });
  assert.equal(h.landing_new_amd, 2000);
  assert.equal(h.suggested_silver_amd, null);
});

let inv2;
test("first purchase: no alert; then up, down and a new product: one notification to admin, CEO and accountant, nobody else", async () => {
  const first = await save({ invoice_no: "PPA-1", invoice_date: daysAgo(40), lines: [{ product_id: pA.id, qty: 10, cost_usd: 5 }, { product_id: pB.id, qty: 10, cost_usd: 2 }] });
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal((await alerts()).length, 0);
  assert.equal((await notes(admin.id)).length, 0);

  const r = await save({ invoice_no: "PPA-2", invoice_date: daysAgo(30), lines: [{ product_id: pA.id, qty: 10, cost_usd: 5.5 }, { product_id: pB.id, qty: 10, cost_usd: 1.8 }, { product_id: pC.id, qty: 5, cost_usd: 3 }] });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  inv2 = r.data;
  const rows = await alerts();
  assert.equal(rows.length, 2, "pA up and pB down; pC is a first purchase");
  const up = rows.find((a) => a.product_id === pA.id);
  const down = rows.find((a) => a.product_id === pB.id);
  assert.equal(Number(up.old_cost_usd), 5);
  assert.equal(Number(up.new_cost_usd), 5.5);
  assert.ok(Number(up.suggested_silver_amd) > 20000);
  assert.equal(Number(down.old_cost_usd), 2);
  assert.equal(Number(down.landing_new_amd), 4500);
  assert.equal(Number(down.suggested_silver_amd), 6300);
  assert.equal(up.source, "app");
  assert.equal(up.invoice_id, inv2.id);
  for (const u of [admin, ceo, acc]) {
    const n = await notes(u.id);
    assert.equal(n.length, 1, `one notification for ${u.role}`);
    assert.match(n[0].title, /PPA-2/);
    assert.match(n[0].body, /\$5\.00 → \$5\.50 \(\+10 %\)/);
    assert.match(n[0].body, /\$2\.00 → \$1\.80 \(-10 %\)/);
    assert.match(n[0].body, /Առաջարկվող Silver: 6,300 դր/);
    assert.equal(n[0].url, `/#/purchases?prices=${inv2.id}`);
  }
  assert.equal((await notes(ops.id)).length, 0);
  assert.equal((await notes(rep.id)).length, 0);
  // the list marks the invoice
  const list = (await apiRequest("/api/purchases", { cookie: accCookie })).data;
  assert.equal(list.find((x) => x.id === inv2.id).price_changes, 2);
});

test("editing the invoice re-checks only changed lines: same prices alert nothing, a new price alerts once and replaces the open one", async () => {
  const full = (await apiRequest(`/api/purchases/${inv2.id}`, { cookie: accCookie })).data;
  const again = await save({ ...full, lines: full.lines.map((l) => ({ ...l, qty: l.qty + 1 })) }, inv2.id);
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal((await alerts()).length, 2);
  assert.equal((await notes(admin.id)).length, 1);
  // read again: the save wrote the lines again, and old line ids are refused as "changed meanwhile" (1.682.0)
  const now = (await apiRequest(`/api/purchases/${inv2.id}`, { cookie: accCookie })).data;
  const moved = await save({ ...now, lines: now.lines.map((l) => ({ ...l, cost_usd: l.product_id === pA.id ? 5.6 : l.cost_usd })) }, inv2.id);
  assert.equal(moved.status, 200);
  const rows = await alerts();
  assert.deepEqual(rows.filter((a) => a.product_id === pA.id).map((a) => Number(a.new_cost_usd)), [5.6], "the 5.50 alert nobody acted on is gone");
  const n = await notes(admin.id);
  assert.equal(n.length, 2);
  assert.doesNotMatch(n[1].body, /\$1\.80/, "only the changed line");
});

test("an unchanged price on a later invoice is no change", async () => {
  const before = (await alerts()).length;
  const r = await save({ invoice_no: "PPA-3", invoice_date: daysAgo(20), lines: [{ product_id: pA.id, qty: 3, cost_usd: 5.6 }, { product_id: pB.id, qty: 3, cost_usd: 1.8 }] });
  assert.equal(r.status, 201);
  assert.equal((await alerts()).length, before);
});

test("the Excel copy: the first copy is history; a new invoice in the next copy alerts once; an invoice the app has does not", async () => {
  const old = { invoice_id: "XL-OLD", date: daysAgo(50), supplier: "Luk Oil", product_id: "PPA-B", qty: 5, cost_usd: 9, excel_row: 1 };
  await push([old]);
  const before = (await alerts()).length;
  const fresh = { invoice_id: "XL-9", date: daysAgo(2), supplier: "Luk Oil", product_id: "PPA-B", qty: 5, cost_usd: 2.5, excel_row: 2 };
  const appTwin = { invoice_id: "PPA-3", date: daysAgo(20), supplier: "Sole Trans", product_id: "PPA-A", qty: 3, cost_usd: 7, excel_row: 3 };
  const r = await push([old, fresh, appTwin]);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  let rows = await alerts();
  assert.equal(rows.length, before + 1);
  const xl = rows.at(-1);
  assert.equal(xl.source, "excel");
  assert.equal(xl.invoice_id, null);
  assert.equal(Number(xl.old_cost_usd), 1.8, "the last price paid before it (app invoice PPA-3)");
  assert.equal(Number(xl.new_cost_usd), 2.5);
  const n = await notes(ceo.id);
  assert.match(n.at(-1).title, /XL-9/);
  assert.equal(n.at(-1).url, "/#/purchases?prices=open");
  // the same copy again: nothing new
  await push([old, fresh, appTwin]);
  rows = await alerts();
  assert.equal(rows.length, before + 1);
  const list = (await apiRequest("/api/purchases", { cookie: accCookie })).data;
  assert.equal(list.find((x) => x.invoice_no === "XL-9").price_changes, 1);
  const one = (await apiRequest(`/api/purchases/price-alerts?invoice_no=XL-9&date=${daysAgo(2)}`, { cookie: accCookie })).data;
  assert.equal(one.length, 1);
});

test("apply the suggested Silver price (logged, a hand edit), keep a price, refuse a stale suggestion; who may", async () => {
  const open = (await apiRequest("/api/purchases/price-alerts", { cookie: accCookie })).data;
  assert.ok(open.length >= 3);
  // the Home Purchases tile counts the open ones (one badge request); a rep gets 0
  assert.equal((await apiRequest("/api/badges", { cookie: accCookie })).data.purchasePrices, open.length);
  assert.equal((await apiRequest("/api/badges", { cookie: repCookie })).data.purchasePrices, 0);
  const down = open.find((a) => a.product_id === pB.id && a.source === "app");
  assert.equal((await apiRequest(`/api/purchases/price-alerts/${down.id}/apply`, { method: "POST", cookie: repCookie, body: {} })).status, 403);
  const r = await apiRequest(`/api/purchases/price-alerts/${down.id}/apply`, { method: "POST", cookie: accCookie, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.resolved, "applied");
  assert.equal(r.data.applied_price_amd, 6300);
  const { rows: [p] } = await pool.query("SELECT silver_price_amd, manually_edited_at FROM products WHERE id = $1", [pB.id]);
  assert.equal(Number(p.silver_price_amd), 6300);
  assert.equal(p.manually_edited_at, null, "no edit lock: it would freeze the name against the Excel sync and protects no tier price");
  const { rows: hist } = await pool.query("SELECT old_value, new_value, changed_by FROM product_price_history WHERE product_id = $1 AND price_type = 'silver'", [pB.id]);
  assert.deepEqual(hist.map((h) => [Number(h.old_value), Number(h.new_value), h.changed_by]), [[7000, 6300, acc.id]]);
  // a second tap answers the same and changes nothing more
  assert.equal((await apiRequest(`/api/purchases/price-alerts/${down.id}/apply`, { method: "POST", cookie: accCookie, body: {} })).status, 200);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_price_history WHERE product_id = $1 AND price_type = 'silver'", [pB.id])).rows[0].n, 1);
  // the Excel alert of pB was made from Silver 7000: now stale, refused
  const xl = open.find((a) => a.source === "excel");
  const stale = await apiRequest(`/api/purchases/price-alerts/${xl.id}/apply`, { method: "POST", cookie: opsCookie, body: {} });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, "silver_changed");
  assert.equal(stale.data.silver_now_amd, 6300);
  // keep: the price stays
  const kept = await apiRequest(`/api/purchases/price-alerts/${xl.id}/keep`, { method: "POST", cookie: accCookie, body: {} });
  assert.equal(kept.data.resolved, "kept");
  assert.equal((await apiRequest(`/api/purchases/price-alerts/${xl.id}/apply`, { method: "POST", cookie: accCookie, body: {} })).status, 409);
  const still = (await apiRequest("/api/purchases/price-alerts", { cookie: accCookie })).data;
  assert.ok(!still.some((a) => a.id === down.id || a.id === xl.id));
  assert.equal((await apiRequest("/api/badges", { cookie: accCookie })).data.purchasePrices, open.length - 2);
  assert.equal((await apiRequest("/api/purchases/price-alerts", { cookie: repCookie })).status, 403);
});

test("no alert: a free ($0) line, an invoice dated more than 60 days ago; an invoice typed after its Excel copy shows the Excel alert, once", async () => {
  const before = (await alerts()).length;
  const free = await save({ invoice_no: "PPA-FREE", invoice_date: daysAgo(10), lines: [{ product_id: pA.id, qty: 1, cost_usd: 0 }] });
  assert.equal(free.status, 201);
  const old = await save({ invoice_no: "PPA-OLD", invoice_date: daysAgo(90), lines: [{ product_id: pA.id, qty: 1, cost_usd: 99 }] });
  assert.equal(old.status, 201);
  assert.equal((await alerts()).length, before);
  // XL-9 (Excel alert for pB at $2.50) is now typed in the app with the same price: its sheet shows the Excel alert, nothing new is made
  const typed = await save({ invoice_no: "XL-9", invoice_date: daysAgo(2), supplier_name: "Luk Oil", lines: [{ product_id: pB.id, qty: 5, cost_usd: 2.5 }] });
  assert.equal(typed.status, 201, JSON.stringify(typed.data));
  assert.equal((await alerts()).length, before);
  const own = (await apiRequest(`/api/purchases/price-alerts?invoice_id=${typed.data.id}`, { cookie: accCookie })).data;
  assert.deepEqual(own.map((a) => [a.source, a.new_cost_usd]), [["excel", 2.5]]);
});

test("a Silver price with more decimals than the alert keeps (Excel 6363.6364) can still be applied", async () => {
  const pD = await createProduct({ unit: "1L" });
  await pool.query("UPDATE products SET size_l = 1, landing_cost_amd = 5000, silver_price_amd = 6363.6364 WHERE id = $1", [pD.id]);
  await save({ invoice_no: "PPA-D1", invoice_date: daysAgo(12), lines: [{ product_id: pD.id, qty: 1, cost_usd: 2 }] });
  await save({ invoice_no: "PPA-D2", invoice_date: daysAgo(11), lines: [{ product_id: pD.id, qty: 1, cost_usd: 2.2 }] });
  const a = (await apiRequest("/api/purchases/price-alerts", { cookie: accCookie })).data.find((x) => x.product_id === pD.id);
  assert.equal(a.silver_now_amd, a.silver_amd);
  const r = await apiRequest(`/api/purchases/price-alerts/${a.id}/apply`, { method: "POST", cookie: accCookie, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.applied_price_amd, a.suggested_silver_amd);
});

// ---- owner, 2026-12-28: rounded prices, never a price below the cost, wrong box weights --------------------------------------------------
test("the suggestion is rounded to 100 (50 below 2,000), never keeps a loss and never lands under the new cost", () => {
  const f = (landing, silver, a, b) => priceChangeFigures({ landing_cost_amd: landing, silver_price_amd: silver }, a, b, { rate: 365, rates: null });
  assert.equal(f(2500, 4500, 3, 4).suggested_silver_amd, 6000);
  assert.equal(f(700, 1000, 3, 3.33).suggested_silver_amd, 1100);
  assert.equal(f(1000, 1650, 3, 3.1).suggested_silver_amd, 1700);
  const loss = f(1742, 1650, 3, 4);
  assert.deepEqual([loss.suggested_silver_amd, loss.below_cost], [null, true]);
  const falls = f(2900, 3000, 3, 4);
  assert.equal(f(500, 665, 100, 101).suggested_silver_amd, null, "a 1% rise is not rounded down to a lower price");
  assert.ok(falls.below_cost && falls.suggested_silver_amd > falls.landing_new_amd, "sold with a profit before: the suggestion covers the new cost");
});

test("a box with one bottle's weight: no price until it is corrected; the correction beats the Excel's old cost and the open alert follows", async () => {
  const { rows: [p] } = await pool.query(
    `INSERT INTO products (name, brand, unit, size_l, items_per_pack, pack_netto_kg, pack_cost_usd, unit_price_amd, bronze_price_amd, silver_price_amd, landing_workbook_amd, landing_cost_amd, landing_source)
     VALUES ('ITest 75w90', 'Royal', '1L', 1, 12, 0.852, 40, 5000, 5000, 4500, 1643, 1643, 'calculated') RETURNING id`
  );
  const add = (no, cost) => apiRequest("/api/purchases", { method: "POST", cookie: accCookie, body: { supplier_name: "ITest Weights", invoice_no: no, invoice_date: new Date(Date.now() - (no === "W1" ? 20 : 1) * 86400000).toISOString().slice(0, 10), usd_rate: 360, status: "arrived", lines: [{ product_id: p.id, qty: 12, cost_usd: cost }] } });
  try {
    assert.equal((await add("W1", 3.3333)).status, 201);
    assert.equal((await add("W2", 4.6667)).status, 201);
    const mine = async () => (await apiRequest("/api/purchases/price-alerts", { cookie: accCookie })).data.find((a) => a.product_id === p.id);
    let a = await mine();
    assert.equal(a.weight_wrong, true);
    const early = await apiRequest(`/api/purchases/price-alerts/${a.id}/apply`, { method: "POST", cookie: accCookie, body: { expected: a.suggested_silver_amd } });
    assert.deepEqual([early.status, early.data.code], [409, "weight_wrong"]);

    const got = await apiRequest("/api/products/pack-weights", { cookie: accCookie });
    assert.equal(got.status, 200, JSON.stringify(got.data));
    const list = got.data.products.find((x) => x.id === p.id);
    assert.equal(list.suggested_kg, 10.224);
    assert.ok(list.landing_new_amd > 2400 && list.landing_new_amd < 2650, String(list.landing_new_amd));
    assert.equal((await apiRequest("/api/products/pack-weights", { cookie: repCookie })).status, 403);
    const post = (kg, cookie = accCookie) => apiRequest("/api/products/pack-weights", { method: "POST", cookie, body: { items: [{ id: p.id, kg }] } });
    assert.equal((await post(10.224, repCookie)).status, 403);
    assert.equal((await post(0.9)).data.code, "weight_unlikely");
    assert.equal((await post(10.224)).status, 200);

    const { rows: [now] } = await pool.query("SELECT landing_cost_amd::float8 AS cost, landing_source FROM products WHERE id = $1", [p.id]);
    assert.ok(Math.abs(now.cost - list.landing_new_amd) < 0.01, "the Excel's 1,643 no longer wins");
    assert.equal(now.landing_source, "calculated");
    assert.ok(!(await apiRequest("/api/products/pack-weights", { cookie: accCookie })).data.products.some((x) => x.id === p.id));

    a = await mine();
    assert.equal(a.weight_wrong, false);
    assert.ok(a.landing_new_amd > 3000, "the open alert follows the corrected weight");
    assert.equal(a.suggested_silver_amd % 100, 0);
    const other = await apiRequest(`/api/purchases/price-alerts/${a.id}/apply`, { method: "POST", cookie: accCookie, body: { expected: 6206 } });
    assert.equal(other.data.code, "figures_changed", "only the price that was shown");
    // someone sets another Silver price meanwhile: a typed price does not overwrite it
    await pool.query("UPDATE products SET silver_price_amd = 4800 WHERE id = $1", [p.id]);
    const late = await apiRequest(`/api/purchases/price-alerts/${a.id}/apply`, { method: "POST", cookie: accCookie, body: { price: 5500 } });
    assert.equal(late.data.code, "silver_changed");
    await pool.query("UPDATE products SET silver_price_amd = 4500 WHERE id = $1", [p.id]);
    const low = await apiRequest(`/api/purchases/price-alerts/${a.id}/apply`, { method: "POST", cookie: accCookie, body: { price: 2000 } });
    assert.equal(low.data.code, "below_cost");
    const typed = await apiRequest(`/api/purchases/price-alerts/${a.id}/apply`, { method: "POST", cookie: accCookie, body: { price: 5500 } });
    assert.equal(typed.data.applied_price_amd, 5500);
    const { rows: [prices] } = await pool.query("SELECT silver_price_amd::int AS s, bronze_price_amd::int AS b FROM products WHERE id = $1", [p.id]);
    assert.deepEqual(prices, { s: 5500, b: 5000 }, "only Silver changes (owner)");
  } finally {
    await pool.query("DELETE FROM purchase_invoices WHERE supplier_id IN (SELECT id FROM suppliers WHERE name = 'ITest Weights')");
    await pool.query("UPDATE products SET active = false WHERE id = $1", [p.id]);
  }
});

test("a hand edit that leaves an impossible weight is not taken as checked; a right one is", async () => {
  const { rows: [p] } = await pool.query(
    `INSERT INTO products (name, brand, unit, size_l, items_per_pack, pack_netto_kg, pack_cost_usd, unit_price_amd, landing_workbook_amd, landing_cost_amd, landing_source)
     VALUES ('ITest edit weight', 'Royal', '1L', 1, 12, 0.852, 40, 5000, 2500, 2500, 'workbook') RETURNING id`
  );
  try {
    const edit = async (kg) => {
      assert.equal((await apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie: accCookie, body: { pack_netto_kg: kg } })).status, 200);
      return (await pool.query("SELECT landing_source, cost_inputs_checked_at FROM products WHERE id = $1", [p.id])).rows[0];
    };
    assert.deepEqual(await edit(0.9), { landing_source: "workbook", cost_inputs_checked_at: null });
    const right = await edit(10.2);
    assert.equal(right.landing_source, "calculated");
    assert.ok(right.cost_inputs_checked_at);
    assert.equal((await edit(0.9)).cost_inputs_checked_at, null);
  } finally {
    await pool.query("UPDATE products SET active = false WHERE id = $1", [p.id]);
  }
});

test("without full pack data an open alert keeps the cost of its moment: the same rise is never counted twice", async () => {
  const { rows: [p] } = await pool.query("INSERT INTO products (name, brand, unit_price_amd, silver_price_amd, landing_cost_amd) VALUES ('ITest no pack', 'Royal', 8000, 7000, 6000) RETURNING id");
  try {
    await pool.query(
      `INSERT INTO purchase_price_alerts (invoice_key, source, invoice_no, invoice_date, product_id, product_name, old_cost_usd, new_cost_usd, landing_old_amd, landing_new_amd, silver_amd, suggested_silver_amd)
       VALUES ('ITESTNOPACK', 'excel', 'NP1', '2031-04-01', $1, 'ITest no pack', 5, 6, 5000, 6000, 7000, 8400)`,
      [p.id]
    );
    const a = (await apiRequest("/api/purchases/price-alerts", { cookie: accCookie })).data.find((x) => x.product_id === p.id);
    assert.deepEqual([a.landing_old_amd, a.landing_new_amd, a.suggested_silver_amd, a.below_cost], [5000, 6000, 8400, false]);
    // full pack data typed since: Keep stores the cost the person saw, not the alert's first one
    await pool.query("UPDATE products SET size_l = 1, items_per_pack = 12, pack_netto_kg = 10.2, pack_cost_usd = 72 WHERE id = $1", [p.id]);
    const seen = (await apiRequest("/api/purchases/price-alerts", { cookie: accCookie })).data.find((x) => x.product_id === p.id);
    assert.notEqual(seen.landing_new_amd, 6000);
    const kept = await apiRequest(`/api/purchases/price-alerts/${a.id}/keep`, { method: "POST", cookie: accCookie, body: {} });
    assert.equal(kept.data.landing_new_amd, seen.landing_new_amd);
  } finally {
    await pool.query("DELETE FROM purchase_price_alerts WHERE product_id = $1", [p.id]);
    await pool.query("UPDATE products SET active = false WHERE id = $1", [p.id]);
  }
});

test("at start the stored cost of antifreeze loses its excise, once, in its cost history", async () => {
  const { rows: [p] } = await pool.query(
    `INSERT INTO products (name, brand, family, unit, size_l, items_per_pack, pack_netto_kg, pack_cost_usd, unit_price_amd, landing_cost_amd, landing_source)
     VALUES ('ITest Coolant Red', 'Royal', 'Antifreeze', '5L', 5, 4, 16.45, 13.6, 7000, 8290, 'calculated') RETURNING id`
  );
  const log = async () => (await pool.query("SELECT old_value::int AS o, new_value::int AS n FROM product_cost_log WHERE product_id = $1", [p.id])).rows;
  try {
    await recalcExciseFree();
    await recalcExciseFree();
    const rows = await log();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].o, 8290);
    assert.ok(rows[0].n < 5500, String(rows[0].n));
    // moved to another group and renamed: the excise is back; a rename that changes nothing about it recalculates nothing
    const edit = (body) => apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie: accCookie, body });
    assert.equal((await edit({ name: "ITest Oil", family: "Engine Oil" })).status, 200);
    assert.ok(Number((await pool.query("SELECT landing_cost_amd FROM products WHERE id = $1", [p.id])).rows[0].landing_cost_amd) > rows[0].n + 3000);
    const n = (await log()).length;
    await edit({ name: "ITest Oil 2" });
    assert.equal((await log()).length, n);
  } finally {
    await pool.query("UPDATE products SET active = false WHERE id = $1", [p.id]);
  }
});
