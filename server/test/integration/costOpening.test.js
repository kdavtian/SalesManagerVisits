// Plan step C4 (owner decision C-2, 2026-12-21): the opening of a product's cost ledger, explicit and adjustable, on a real database
// (src/products/costOpening.js, PUT /api/products/:id/cost-opening, migration 260). Only admin, CEO and accountant correct it (others 403),
// the reason is required, the amount a whole number of dram above 0; a correction replays the product's chain (opening 1,000 -> 1,500 with
// 20 on the shelf and a receipt of 20 at 2,000: the average 1,500 -> 1,750), is logged (product_cost_opening_log and the average's log,
// reason 'opening_corrected'), leaves the landing cost alone while the switch is off and moves it (with its cost history) while it is on;
// switch off gives back the opening AS CORRECTED, named 'opening' (never "Excel"); a snapshot with no value is filled at the first receipt; a stale value seen is a 409; a product with no opening gets one ("Set the opening") that
// its first receipt then starts from; the migration's snapshot (today's landing cost and app stock, existing openings untouched, landing 0 =
// none, never from a purchases' average); a correction and a receipt at the same moment: no deadlock, the serial result.
// Global state (the company switch, the calculation switch): listed in isolated-tests.txt. Made-up figures only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs, trackProduct } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { ROLES, canEditCostModel } from "../../src/shared/roles.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const MIGRATION = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations", "260_cost_openings_explicit.sql");
const RUN = `CO${process.pid}${Date.now() % 100000}`;
const SUPPLIER = `${RUN} Supplier`;
const TODAY = yerevanToday();
const cookies = {};
const users = {};
let saved;
const made = [];

const near = (a, b, msg) => assert.ok(Math.abs(Number(a) - Number(b)) < 1e-4, `${msg ?? ""} ${a} != ${b}`);
const save = (body, id = null) =>
  apiRequest(id ? `/api/purchases/${id}` : "/api/purchases", { method: id ? "PUT" : "POST", cookie: cookies.accountant, body: { supplier_name: SUPPLIER, invoice_date: TODAY, ...body } });
const correct = (id, body, role = "accountant") => apiRequest(`/api/products/${id}/cost-opening`, { method: "PUT", cookie: cookies[role], body });
const switchTo = (on) => apiRequest("/api/settings/landing-from-purchases", { method: "PUT", cookie: cookies.admin, body: { on } });
const prow = async (id) => (await pool.query("SELECT landing_cost_amd::float8 AS landing, landing_source FROM products WHERE id = $1", [id])).rows[0];
const openingOf = async (id) =>
  (await pool.query("SELECT avg_amd::float8 AS avg, qty::float8 AS qty, source, set_by, note, landing_source FROM product_cost_openings WHERE product_id = $1", [id])).rows[0] ?? null;
const layersOf = async (id) =>
  (await pool.query(
    `SELECT invoice_id, qty::float8 AS qty, stock_before::float8 AS stock_before, avg_before::float8 AS avg_before, avg_after::float8 AS avg_after, applied, reason
       FROM product_cost_layers WHERE product_id = $1 ORDER BY posted_on, arrived_at, seq, line_no`,
    [id]
  )).rows;
const logOf = async (id) =>
  (await pool.query(
    `SELECT kind, avg_before::float8 AS avg_before, avg_after::float8 AS avg_after, qty_before::float8 AS qty_before, qty_after::float8 AS qty_after, note, changed_by
       FROM product_cost_opening_log WHERE product_id = $1 ORDER BY id`,
    [id]
  )).rows;

// a product made for one test: `stock` on the shelf at `landing` dr (Excel's figure unless source is null: typed in the app)
async function product(tag, { stock = 20, landing = 1000, source = "workbook", active = true } = {}) {
  const { rows: [p] } = await pool.query(
    `INSERT INTO products (name, brand, unit, unit_price_amd, active, stock_qty, landing_cost_amd, landing_workbook_amd, landing_source)
     VALUES ($1, 'Royal', '1L', 3000, $6, $2, $3, $4, $5) RETURNING id`,
    [`${RUN} ${tag}`, stock, landing, source === "workbook" ? landing : null, source, active]
  );
  trackProduct(p.id);
  made.push(p.id);
  return p.id;
}
// one purchase of `qty` pieces at `usd` x 400 dr, arrived (or on its way)
async function buy(productId, qty, usd, { status = "arrived" } = {}) {
  const r = await save({ invoice_no: `${RUN}-${productId}-${Math.random().toString(36).slice(2, 7)}`, usd_rate: 400, status, lines: [{ product_id: productId, qty, cost_usd: usd }] });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}

test.before(async () => {
  await startTestServer();
  saved = (await pool.query("SELECT landing_from_purchases, landing_from_purchases_since, landing_from_purchases_by, landing_from_purchases_at, landing_calc_enabled FROM app_settings WHERE id = 1")).rows[0];
  await pool.query("UPDATE app_settings SET landing_from_purchases = false WHERE id = 1");
  for (const role of ROLES) {
    users[role] = await createUser(role, { name: `${RUN} ${role}` });
    cookies[role] = await loginAs(users[role].email);
  }
});

test.after(async () => {
  if (saved.landing_from_purchases === false) await switchTo(false);
  await pool.query(
    "UPDATE app_settings SET landing_from_purchases = $1, landing_from_purchases_since = $2, landing_from_purchases_by = $3, landing_from_purchases_at = $4, landing_calc_enabled = $5 WHERE id = 1",
    [saved.landing_from_purchases, saved.landing_from_purchases_since, saved.landing_from_purchases_by, saved.landing_from_purchases_at, saved.landing_calc_enabled]
  );
  const ids = (await pool.query("SELECT id FROM purchase_invoices WHERE supplier_id IN (SELECT id FROM suppliers WHERE name LIKE $1 || '%')", [SUPPLIER])).rows.map((x) => x.id);
  await pool.query("DELETE FROM purchase_invoices WHERE id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM purchase_log WHERE invoice_id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM tasks WHERE auto_kind = 'purchase_difference' AND title LIKE $1", [`%${SUPPLIER}%`]);
  await pool.query("DELETE FROM suppliers WHERE name LIKE $1 || '%'", [SUPPLIER]);
  await pool.query("DELETE FROM product_price_history WHERE product_id = ANY($1::int[])", [made]);
  await pool.query("DELETE FROM products WHERE id = ANY($1::int[])", [made]);
  await cleanupAll();
  await stopTestServer();
});

test("who corrects it: admin, CEO and accountant (200), everybody else 403; the sheet says who may", async () => {
  const r = await product("Roles");
  let n = 0;
  for (const role of ROLES) {
    const res = await correct(r, { avg_amd: 1000 + ++n, note: `${role} checked the shelf` }, role);
    assert.equal(res.status, canEditCostModel(role) ? 200 : 403, `${role}: ${res.status} ${JSON.stringify(res.data)}`);
    if (res.status === 200) assert.equal(res.data.can_edit_opening, true);
  }
  for (const role of ["sales_manager", "warehouse_manager"]) assert.equal((await correct(r, { avg_amd: 1, note: "x" }, role)).status, 403, role);
  assert.deepEqual(ROLES.filter(canEditCostModel).sort(), ["accountant", "admin", "ceo"]);
  assert.equal((await logOf(r)).length, 3, "one log row per correction");
  assert.equal((await apiRequest(`/api/products/${r}/cost-history`, { cookie: cookies.ceo })).data.can_edit_opening, true);
  assert.equal((await apiRequest(`/api/products/${r}/cost-history`, { cookie: cookies.accountant })).data.can_edit_opening, true);
  assert.equal((await correct(999999999, { avg_amd: 1000, note: "x" })).status, 404);
});

test("the reason is required and the amount a whole number of dram above 0; a refused save changes nothing", async () => {
  const r = await product("Checks");
  for (const note of [undefined, "", "   "]) {
    const res = await correct(r, { avg_amd: 1200, note });
    assert.equal(res.status, 400);
    assert.equal(res.data.code, "note_required");
  }
  for (const avg_amd of [0, -5, 1.5, "abc", null, 1e9]) {
    const res = await correct(r, { avg_amd, note: "typo test" });
    assert.equal(res.status, 400, String(avg_amd));
    assert.equal(res.data.code, "bad_amount");
  }
  assert.equal(await openingOf(r), null, "nothing written");
  assert.equal((await logOf(r)).length, 0);
});

let X;
test("a correction replays the chain: opening 1,000 -> 1,500, 20 on the shelf + 20 at 2,000: the average 1,500 -> 1,750; switch off: the landing cost stays", async () => {
  X = await product("Main");
  await buy(X, 20, 5); // 5 USD x 400 = 2,000 dr
  let [l] = await layersOf(X);
  assert.equal(l.stock_before, 20);
  assert.equal(l.avg_before, 1000, "the opening its first receipt wrote: Excel's landing cost");
  near(l.avg_after, 1500);
  assert.equal((await openingOf(X)).source, "first_receipt");

  const res = await correct(X, { avg_amd: 1500, note: "Counted stock was bought at 1,500", seen_avg: 1000 });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  [l] = await layersOf(X);
  assert.equal(l.avg_before, 1500);
  near(l.avg_after, 1750, "(20 x 1500 + 20 x 2000) / 40");
  assert.equal(l.reason, "replay");
  assert.equal(l.applied, false, "shadow");
  assert.deepEqual(await prow(X), { landing: 1000, landing_source: "workbook" }, "switch off: the landing cost does not move");
  const o = await openingOf(X);
  assert.deepEqual({ avg: o.avg, source: o.source, set_by: o.set_by, note: o.note }, { avg: 1500, source: "corrected", set_by: users.accountant.id, note: "Counted stock was bought at 1,500" });
  const [g] = await logOf(X);
  assert.deepEqual(g, { kind: "corrected", avg_before: 1000, avg_after: 1500, qty_before: null, qty_after: null, note: "Counted stock was bought at 1,500", changed_by: users.accountant.id });
  const { rows: [avgLog] } = await pool.query("SELECT reason, avg_before::float8 AS b, avg_after::float8 AS a, applied, changed_by FROM product_cost_avg_log WHERE product_id = $1 ORDER BY id DESC LIMIT 1", [X]);
  assert.equal(avgLog.reason, "opening_corrected");
  near(avgLog.b, 1500);
  near(avgLog.a, 1750);
  assert.equal(avgLog.applied, false);
  assert.equal(avgLog.changed_by, users.accountant.id);
  // the answer is the sheet again, with the chain replayed from the new opening
  assert.equal(res.data.opening.avg_amd, 1500);
  assert.equal(res.data.opening.source, "corrected");
  assert.equal(res.data.opening.set_by_name, `${RUN} accountant`);
  assert.equal(res.data.opening.qty, 20, "a first-receipt opening shows the stock its receipt found");
  near(res.data.average_amd, 1750);
  assert.equal(res.data.opening_log.length, 1);
  assert.equal(res.data.changes[0].reason, "opening_corrected");
});

test("a value seen that is no longer stored: 409 opening_changed, nothing saved", async () => {
  const res = await correct(X, { avg_amd: 1600, note: "late", seen_avg: 1000 });
  assert.equal(res.status, 409);
  assert.equal(res.data.code, "opening_changed");
  assert.equal((await openingOf(X)).avg, 1500);
  assert.equal((await logOf(X)).length, 1);
  assert.equal((await correct(X, { avg_amd: 1600, note: "none seen", seen_avg: null })).status, 409, "it has one");
});

test("switch on: a correction moves the landing cost too (1,750 -> 1,650) with its cost history row", async () => {
  assert.equal((await switchTo(true)).status, 200);
  assert.deepEqual(await prow(X), { landing: 1750, landing_source: "purchases" });
  const res = await correct(X, { avg_amd: 1300, note: "Second count", seen_avg: 1500 }, "ceo");
  assert.equal(res.status, 200, JSON.stringify(res.data));
  near((await layersOf(X))[0].avg_after, 1650, "(20 x 1300 + 20 x 2000) / 40");
  assert.equal((await layersOf(X))[0].applied, true);
  assert.deepEqual(await prow(X), { landing: 1650, landing_source: "purchases" });
  const { rows: [h] } = await pool.query(
    "SELECT old_value::float8 AS o, new_value::float8 AS n, source, changed_by FROM product_cost_log WHERE product_id = $1 AND field = 'landing_cost_amd' ORDER BY id DESC LIMIT 1",
    [X]
  );
  assert.deepEqual(h, { o: 1750, n: 1650, source: "purchases", changed_by: users.ceo.id });
  assert.equal((await logOf(X)).length, 2);
  assert.equal(res.data.used, true);
  assert.equal(res.data.landing_amd, 1650);
});

test("switch off gives back the opening AS CORRECTED where the formula cannot price the product again (Excel's figure where it can)", async () => {
  const before = (await pool.query("SELECT landing_calc_enabled FROM app_settings WHERE id = 1")).rows[0].landing_calc_enabled;
  await pool.query("UPDATE app_settings SET landing_calc_enabled = false WHERE id = 1");
  try {
    // made in the app, no Excel figure, the calculation off: 700 dr typed by hand; 20 on the shelf + 20 at 2,000
    const own = await product("Own", { landing: 700, source: null });
    await buy(own, 20, 5);
    assert.deepEqual(await prow(own), { landing: 1350, landing_source: "purchases" }, "(20 x 700 + 20 x 2000) / 40, the switch is on");
    assert.equal((await correct(own, { avg_amd: 1000, note: "The 700 was a typo", seen_avg: 700 })).status, 200);
    assert.deepEqual(await prow(own), { landing: 1500, landing_source: "purchases" });
    assert.equal((await switchTo(false)).status, 200);
    assert.deepEqual(await prow(own), { landing: 1000, landing_source: "opening" }, "the value before the ledger = the opening as corrected, named as such");
    // the Cost card names it honestly: never "Excel" (independent review of C4)
    const c = await apiRequest(`/api/products/${own}/cost`, { cookie: cookies.accountant });
    assert.equal(c.status, 200, JSON.stringify(c.data));
    assert.equal(c.data.source, "opening");
    assert.equal(c.data.landing_amd, 1000);
    assert.deepEqual(await prow(X), { landing: 1000, landing_source: "workbook" }, "an Excel product: Excel's figure again, as before C4");
  } finally {
    await pool.query("UPDATE app_settings SET landing_calc_enabled = $1 WHERE id = 1", [before]);
  }
});

test("a product with no opening: 'Set the opening' makes one (qty = the app's stock) and its first receipt starts from it; a delete keeps it", async () => {
  const s = await product("NoOpening", { stock: 7, landing: 1000 });
  const h0 = (await apiRequest(`/api/products/${s}/cost-history`, { cookie: cookies.accountant })).data;
  assert.equal(h0.opening, null);
  assert.deepEqual(h0.opening_log, []);
  const res = await correct(s, { avg_amd: 800, note: "Bought before at 800", seen_avg: null }, "admin");
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual(await openingOf(s), { avg: 800, qty: 7, source: "corrected", set_by: users.admin.id, note: "Bought before at 800", landing_source: "opening" });
  assert.deepEqual((await logOf(s))[0], { kind: "corrected", avg_before: null, avg_after: 800, qty_before: null, qty_after: 7, note: "Bought before at 800", changed_by: users.admin.id });
  assert.equal(res.data.opening.qty, 7);
  const p = await buy(s, 20, 5);
  const [l] = await layersOf(s);
  assert.equal(l.avg_before, 800, "the receipt starts from the opening set, not from the landing cost");
  near(l.avg_after, (7 * 800 + 20 * 2000) / 27);
  assert.equal((await apiRequest(`/api/purchases/${p.id}`, { method: "DELETE", cookie: cookies.admin })).status, 204);
  assert.equal((await layersOf(s)).length, 0);
  assert.equal((await openingOf(s)).avg, 800, "a corrected opening stays when the product's last layer goes");
});

test("review: a snapshot with no value (landing 0 on its day) is filled at the first receipt from the landing cost of that moment", async () => {
  // deploy day: landing 0, 100 on the shelf -> a snapshot opening with no value
  const z = await product("ZeroThen", { stock: 100, landing: 0 });
  await pool.query("INSERT INTO product_cost_openings (product_id, avg_amd, landing_source, source, qty) VALUES ($1, NULL, NULL, 'snapshot', 100)", [z]);
  // later Excel gives 5,000; the first receipt: 10 at 15 USD x 400 = 6,000
  await pool.query("UPDATE products SET landing_cost_amd = 5000, landing_workbook_amd = 5000, landing_source = 'workbook' WHERE id = $1", [z]);
  await buy(z, 10, 15);
  const [l] = await layersOf(z);
  assert.equal(l.stock_before, 100);
  assert.equal(l.avg_before, 5000, "the shelf valued at the landing cost of the first receipt's moment, not at the receipt's own cost");
  near(l.avg_after, (100 * 5000 + 10 * 6000) / 110, "~5,091");
  assert.deepEqual(await openingOf(z), { avg: 5000, qty: 100, source: "first_receipt", set_by: null, note: null, landing_source: "workbook" });
  const [g] = await logOf(z);
  assert.deepEqual(g, { kind: "first_receipt", avg_before: null, avg_after: 5000, qty_before: 100, qty_after: 100, note: "filled at the first receipt", changed_by: users.accountant.id });
  // a second receipt changes nothing of the opening
  await buy(z, 10, 15);
  assert.equal((await logOf(z)).length, 1);
  assert.equal((await openingOf(z)).avg, 5000);
});

test("the migration's snapshot: today's landing cost and the app's stock; an existing opening untouched; landing 0 = none; never a purchases' average", async () => {
  const sql = fs.readFileSync(MIGRATION, "utf8");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const ins = async (tag, { stock, landing, source = "workbook", workbook = landing, active = true }) =>
      (await client.query(
        `INSERT INTO products (name, brand, unit, unit_price_amd, active, stock_qty, landing_cost_amd, landing_workbook_amd, landing_source)
         VALUES ($1, 'Royal', '1L', 3000, $6, $2, $3, $4, $5) RETURNING id`,
        [`${RUN} Snap ${tag}`, stock, landing, workbook, source, active]
      )).rows[0].id;
    const a = await ins("A", { stock: 15, landing: 1200 });
    const zero = await ins("Zero", { stock: 3, landing: 0 });
    const had = await ins("Had", { stock: 9, landing: 1100 });
    const off = await ins("Inactive", { stock: 4, landing: 900, active: false });
    const fromPurchases = await ins("Purchases", { stock: 5, landing: 1400, source: "purchases", workbook: 1100 });
    const noStock = await ins("NoStock", { stock: null, landing: 600, source: "calculated", workbook: null });
    await client.query("INSERT INTO product_cost_openings (product_id, avg_amd, landing_source, source) VALUES ($1, 950, 'workbook', 'first_receipt')", [had]);
    await client.query(sql);
    const get = async (id) =>
      (await client.query("SELECT avg_amd::float8 AS avg, qty::float8 AS qty, source, landing_source FROM product_cost_openings WHERE product_id = $1", [id])).rows[0] ?? null;
    assert.deepEqual(await get(a), { avg: 1200, qty: 15, source: "snapshot", landing_source: "workbook" });
    assert.deepEqual(await get(zero), { avg: null, qty: 3, source: "snapshot", landing_source: null }, "landing 0: no value, the first receipt's own cost");
    assert.deepEqual(await get(had), { avg: 950, qty: null, source: "first_receipt", landing_source: "workbook" }, "an existing opening untouched");
    assert.equal(await get(off), null, "inactive: its first receipt writes it");
    assert.deepEqual(await get(fromPurchases), { avg: 1100, qty: 5, source: "snapshot", landing_source: "workbook" }, "Excel's own figure, never the average");
    assert.deepEqual(await get(noStock), { avg: 600, qty: 0, source: "snapshot", landing_source: "calculated" }, "unknown Excel stock counts as 0");
    const { rows: log } = await client.query(
      "SELECT kind, avg_before, avg_after::float8 AS avg_after, qty_after::float8 AS qty_after, changed_by FROM product_cost_opening_log WHERE product_id = $1",
      [a]
    );
    assert.deepEqual(log, [{ kind: "snapshot", avg_before: null, avg_after: 1200, qty_after: 15, changed_by: null }]);
    // the migration runs again harmlessly (nothing left to snapshot for these products)
    await client.query(sql);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM product_cost_opening_log WHERE product_id = $1", [a])).rows[0].n, 1);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("a correction and a receipt on one product at the same moment: no deadlock, no 500, the serial result", async () => {
  for (let round = 0; round < 3; round++) {
    const y = await product(`Race ${round}`);
    await buy(y, 20, 5); // 20 on the shelf at 1,000 + 20 at 2,000 = 1,500
    const d = await buy(y, 20, 2.5, { status: "in_transit" }); // 20 at 1,000, on its way
    const [fix, recv] = await Promise.all([
      correct(y, { avg_amd: 1500, note: `race ${round}`, seen_avg: 1000 }),
      apiRequest(`/api/purchase-receiving/${d.id}/receive`, { method: "POST", cookie: cookies.warehouse_manager, body: { lines: [{ id: d.lines[0].id, received_qty: 20 }] } }),
    ]);
    assert.equal(fix.status, 200, JSON.stringify(fix.data));
    assert.equal(recv.status, 200, JSON.stringify(recv.data));
    const chain = await layersOf(y);
    assert.equal(chain.length, 2);
    assert.equal(chain[0].avg_before, 1500);
    near(chain[0].avg_after, 1750);
    near(chain[1].stock_before, 40);
    near(chain[1].avg_after, (40 * 1750 + 20 * 1000) / 60, "either order gives the same chain");
  }
});
