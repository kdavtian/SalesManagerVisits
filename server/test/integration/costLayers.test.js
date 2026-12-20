// Plan step C2 (owner 2026-12-20): the cost ledger on a real database (src/products/costLayers.js, costLedger.js, migration 259). A purchase
// posts when it becomes arrived (from the form and from the receiving screen), the pieces counted win over the invoice's, a purchase
// without its USD rate waits for it, a cost typed later replays this and every later average (another product untouched), an edit, a move
// back from arrived and a delete replay too, two purchases of one day keep their order; shadow mode changes no landing cost, the switch
// (admin, CEO, accountant) applies the averages and takes them back; the Excel sync and the formula leave a purchases-sourced landing cost
// alone while Excel's own figure still lands beside it; a cost added and a receipt at the same moment on one product: no deadlock, no 500,
// the serial result. Independent review of C2: six purchases of different suppliers sharing two products saved at once (never a 500, the
// serial result), a receipt costed late counted once (another day, the same day either order), short delivery (the extra costs on the pieces
// that came), the cutoff by the FIRST arrival, a note-only edit moving nothing after a product card changed, the switch off giving back
// the value from before the ledger. Global state (the company switch, an Excel sync run): listed in isolated-tests.txt. Made-up figures.
process.env.ERP_SYNC_KEY = "itest-sync-key";
process.env.E2E_RATE_LIMIT_BYPASS_TOKEN = "itest-bypass";
const KEY = { "X-Sync-Key": "itest-sync-key", "x-e2e-rate-limit-bypass": "itest-bypass" };

import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs, trackProduct } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { ROLES, canEditCostModel } from "../../src/shared/roles.js";
import { applyLandingCosts } from "../../src/products/landingCalc.js";
import { replayChain } from "../../src/products/costLedger.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const RUN = `CL${process.pid}${Date.now() % 100000}`;
const SUPPLIER = `${RUN} Supplier`;
const TODAY = yerevanToday();
const cookies = {};
const users = {};
let P; // the product every purchase here buys (an Excel product: 20 on the shelf at 1,000 dr)
let Q; // another product, on its own purchase: never touched by P's changes
let saved;

const sync = (products) => apiRequest("/api/erp-sync", { method: "POST", body: { force: true, customers: [], products }, headers: KEY });
const excelP = (extra = {}) => ({
  erp_product_id: `${RUN}-P`, name: `${RUN} Oil P`, brand: "Castrol", unit: "1L", family: "Edge", unit_price_amd: 3000, bronze_price_amd: 3000, silver_price_amd: 2900,
  gold_price_amd: 2800, stock_qty: 20, landing_cost_amd: 1000, active: true, ...extra,
});
const prow = async (id) => (await pool.query("SELECT landing_cost_amd::float8 AS landing, landing_source, landing_workbook_amd::float8 AS workbook FROM products WHERE id = $1", [id])).rows[0];
const layersOf = async (productId) =>
  (await pool.query(
    `SELECT invoice_id, line_no, to_char(posted_on, 'YYYY-MM-DD') AS posted_on, seq::float8 AS seq, qty::float8 AS qty, landed_unit_amd::float8 AS landed_unit_amd,
            stock_base::float8 AS stock_base, stock_before::float8 AS stock_before, avg_before::float8 AS avg_before, avg_after::float8 AS avg_after,
            applied, reason, replayed_at, to_char(arrived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS arrived_key
       FROM product_cost_layers WHERE product_id = $1 ORDER BY posted_on, arrived_at, seq, line_no`,
    [productId]
  )).rows;
const near = (a, b, msg) => assert.ok(Math.abs(Number(a) - Number(b)) < 1e-4, `${msg ?? ""} ${a} != ${b}`);
const lastAvg = async (productId) => (await layersOf(productId)).at(-1)?.avg_after ?? null;
const save = (body, id = null, role = "accountant") =>
  apiRequest(id ? `/api/purchases/${id}` : "/api/purchases", { method: id ? "PUT" : "POST", cookie: cookies[role], body: { supplier_name: SUPPLIER, invoice_date: TODAY, ...body } });
const preview = (id, role = "accountant") => apiRequest(`/api/purchases/${id}/landed-preview`, { cookie: cookies[role] });
const switchTo = (on, role = "admin") => apiRequest("/api/settings/landing-from-purchases", { method: "PUT", cookie: cookies[role], body: { on } });

test.before(async () => {
  await startTestServer();
  saved = (await pool.query("SELECT landing_from_purchases, landing_ledger_from, excel_sync_switches, landing_calc_enabled FROM app_settings WHERE id = 1")).rows[0];
  await pool.query("UPDATE app_settings SET landing_from_purchases = false, excel_sync_switches = '{}', landing_calc_enabled = true WHERE id = 1");
  for (const role of ROLES) {
    users[role] = await createUser(role, { name: `${RUN} ${role}` });
    cookies[role] = await loginAs(users[role].email);
  }
  assert.equal((await sync([excelP()])).status, 200);
  P = (await pool.query("SELECT id FROM products WHERE erp_product_id = $1", [`${RUN}-P`])).rows[0].id;
  trackProduct(P);
  const { rows: [q] } = await pool.query(
    "INSERT INTO products (name, brand, unit, unit_price_amd, active, stock_qty, landing_cost_amd, landing_workbook_amd, landing_source) VALUES ($1, 'Castrol', '4L', 9000, true, 5, 4000, 4000, 'workbook') RETURNING id",
    [`${RUN} Oil Q`]
  );
  Q = q.id;
  trackProduct(Q);
  assert.deepEqual(await prow(P), { landing: 1000, landing_source: "workbook", workbook: 1000 }, "Excel's landing cost (no pack data)");
});
test.after(async () => {
  await pool.query("UPDATE app_settings SET landing_from_purchases = $1, landing_ledger_from = $2, excel_sync_switches = $3, landing_calc_enabled = $4 WHERE id = 1", [
    saved.landing_from_purchases, saved.landing_ledger_from, saved.excel_sync_switches, saved.landing_calc_enabled,
  ]);
  const ids = (await pool.query("SELECT id FROM purchase_invoices WHERE supplier_id IN (SELECT id FROM suppliers WHERE name LIKE $1 || '%')", [SUPPLIER])).rows.map((r) => r.id);
  await pool.query("DELETE FROM purchase_invoices WHERE id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM purchase_log WHERE invoice_id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM tasks WHERE auto_kind = 'purchase_difference' AND title LIKE $1", [`%${SUPPLIER}%`]);
  await pool.query("DELETE FROM suppliers WHERE name LIKE $1 || '%'", [SUPPLIER]);
  await pool.query("DELETE FROM product_price_history WHERE product_id = ANY($1::int[])", [[P, Q]]);
  await pool.query("DELETE FROM products WHERE id = ANY($1::int[])", [[P, Q]]);
  await cleanupAll();
  await stopTestServer();
});

let A, B, Z;
test("posting from the form, shadow mode: the layer moves the average 1,000 -> 1,160, the landing cost stays Excel's", async () => {
  // Q's purchase first, so a later change of P's has another product's layer to leave alone
  const z = await save({ invoice_no: `${RUN}-Z`, usd_rate: 400, status: "arrived", lines: [{ product_id: Q.valueOf(), qty: 5, cost_usd: 10 }] });
  assert.equal(z.status, 201, JSON.stringify(z.data));
  Z = z.data.id;
  const a = await save({ invoice_no: `${RUN}-A`, usd_rate: 400, status: "arrived", lines: [{ product_id: P, qty: 80, cost_usd: 3 }] });
  assert.equal(a.status, 201, JSON.stringify(a.data));
  A = a.data.id;
  const [l] = await layersOf(P);
  assert.equal(l.invoice_id, A);
  assert.equal(l.posted_on, TODAY);
  assert.equal(l.qty, 80);
  assert.equal(l.stock_before, 20, "20 on the shelf before (the Excel stock, nothing else received in the app)");
  assert.equal(l.avg_before, 1000, "the opening: Excel's landing cost at the first receipt");
  near(l.landed_unit_amd, 1200);
  near(l.avg_after, 1160, "(20 x 1000 + 80 x 1200) / 100");
  assert.equal(l.applied, false, "shadow");
  assert.equal(l.reason, "purchase_arrived");
  assert.deepEqual(await prow(P), { landing: 1000, landing_source: "workbook", workbook: 1000 }, "shadow: the landing cost does not move");
  const pv = (await preview(A)).data;
  assert.equal(pv.ledger.state, "posted");
  assert.equal(pv.ledger.on, false);
  assert.deepEqual(pv.ledger.lines.map((x) => [x.line_id, x.avg_before, x.avg_after, x.applied]), [[pv.lines[0].id, 1000, 1160, false]]);
  // the warehouse sees no money: the receiving list carries no average
  assert.equal((await preview(A, "warehouse_manager")).status, 403);
});

test("a cost typed later replays the purchase (1,160 -> 1,240, logged as 'cost added'); the other product's layer is untouched", async () => {
  const qBefore = await layersOf(Q);
  const c = await apiRequest(`/api/purchases/${A}/costs`, { method: "POST", cookie: cookies.accountant, body: { kind: "freight", amount: 8000, currency: "AMD", distribution: "qty" } });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  const [l] = await layersOf(P);
  near(l.landed_unit_amd, 1300);
  near(l.avg_after, 1240);
  assert.equal(l.reason, "cost_added");
  assert.ok(l.replayed_at);
  assert.deepEqual(await layersOf(Q), qBefore, "Q's purchase is another purchase: nothing of it moved");
  const { rows: log } = await pool.query("SELECT reason, avg_before::float8 AS b, avg_after::float8 AS a, applied, changed_by FROM product_cost_avg_log WHERE product_id = $1 ORDER BY id", [P]);
  assert.deepEqual(log.map((g) => g.reason), ["purchase_arrived", "cost_added"]);
  near(log[1].b, 1160);
  near(log[1].a, 1240);
  assert.equal(log[1].changed_by, users.accountant.id);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_cost_avg_log WHERE product_id = $1", [Q])).rows[0].n, 1, "Q: only its own posting");
});

test("received on the warehouse screen without a USD rate: 'needs the rate', a pending layer; the rate saved costs the pieces counted (30 of 40)", async () => {
  const b = await save({ status: "ordered", lines: [{ product_id: P, qty: 40, cost_usd: 2.5 }] });
  assert.equal(b.status, 201, JSON.stringify(b.data));
  B = b.data.id;
  const line = b.data.lines[0];
  const r = await apiRequest(`/api/purchase-receiving/${B}/receive`, { method: "POST", cookie: cookies.warehouse_manager, body: { lines: [{ id: line.id, received_qty: 30 }] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(JSON.stringify(r.data).includes("avg"), false, "the receiving answer carries no cost");
  const pending = await layersOf(P);
  assert.equal(pending.length, 2, "no rate: a pending layer holds its pieces from the arrival");
  assert.equal(pending[1].landed_unit_amd, null);
  assert.equal(pending[1].stock_before, 100, "the shelf it found: 20 + A's 80");
  near(pending[1].avg_after, 1240, "pending: the average does not move");
  assert.equal((await preview(B)).data.ledger.state, "needs_rate");
  assert.deepEqual((await preview(B)).data.ledger.lines, [], "no average to show yet");
  const full = (await apiRequest(`/api/purchases/${B}`, { cookie: cookies.accountant })).data;
  const put = await save({ invoice_no: `${RUN}-B`, usd_rate: 400, status: "arrived", lines: full.lines.map((l) => ({ id: l.id, product_id: l.product_id, qty: l.qty, cost_usd: l.cost_usd })) }, B);
  assert.equal(put.status, 200, JSON.stringify(put.data));
  const [la, lb] = await layersOf(P);
  assert.equal(lb.invoice_id, B);
  assert.equal(lb.qty, 30, "the pieces counted, not the invoice's 40");
  near(lb.landed_unit_amd, 1000);
  assert.equal(lb.posted_on, la.posted_on, "the same day");
  assert.ok(lb.seq > la.seq && lb.arrived_key > la.arrived_key, "arrived later: after A");
  assert.equal(lb.stock_before, 100, "20 + A's 80 received in the app (not in Excel yet)");
  near(lb.avg_after, (100 * 1240 + 30 * 1000) / 130);
  // a purchase with only 0 pieces counted, or no catalogue product, posts nothing; one that arrived before the ledger started neither
  await pool.query("UPDATE app_settings SET landing_ledger_from = now() + interval '1 day' WHERE id = 1");
  try {
    const old = await save({ invoice_no: `${RUN}-OLD`, usd_rate: 400, status: "arrived", lines: [{ product_id: P, qty: 5, cost_usd: 1 }] });
    assert.equal(old.status, 201);
    assert.equal((await preview(old.data.id)).data.ledger.state, "before_ledger");
    assert.equal((await layersOf(P)).length, 2);
    assert.equal((await apiRequest(`/api/purchases/${old.data.id}`, { method: "DELETE", cookie: cookies.admin })).status, 204);
    // a purchase that arrived (first) before the ledger started, moved back and marked Arrived again later: still not posted (review of C2)
    await pool.query("UPDATE app_settings SET landing_ledger_from = $1 WHERE id = 1", [saved.landing_ledger_from]);
    const re = await save({ invoice_no: `${RUN}-RE`, usd_rate: 400, status: "arrived", lines: [{ product_id: P, qty: 5, cost_usd: 1 }] });
    assert.equal(re.status, 201);
    assert.equal((await layersOf(P)).length, 3, "arrived now: posted");
    await pool.query("UPDATE purchase_invoices SET first_arrived_at = $2::timestamptz - interval '1 day' WHERE id = $1", [re.data.id, saved.landing_ledger_from]);
    const reFull = (await apiRequest(`/api/purchases/${re.data.id}`, { cookie: cookies.accountant })).data;
    const reLines = (x) => x.lines.map((l) => ({ id: l.id, product_id: l.product_id, qty: l.qty, cost_usd: l.cost_usd }));
    assert.equal((await save({ invoice_no: `${RUN}-RE`, usd_rate: 400, status: "in_transit", lines: reLines(reFull) }, re.data.id)).status, 200);
    assert.equal((await layersOf(P)).length, 2, "moved back: out");
    const reBack = (await apiRequest(`/api/purchases/${re.data.id}`, { cookie: cookies.accountant })).data;
    assert.equal((await save({ invoice_no: `${RUN}-RE`, usd_rate: 400, status: "arrived", lines: reLines(reBack) }, re.data.id)).status, 200);
    assert.equal((await layersOf(P)).length, 2, "Arrived again: its FIRST arrival is before the ledger, not posted");
    assert.equal((await preview(re.data.id)).data.ledger.state, "before_ledger");
    assert.equal((await apiRequest(`/api/purchases/${re.data.id}`, { method: "DELETE", cookie: cookies.admin })).status, 204);
    near(await lastAvg(P), (100 * 1240 + 30 * 1000) / 130, "nothing of it stayed");
  } finally {
    await pool.query("UPDATE app_settings SET landing_ledger_from = $1 WHERE id = 1", [saved.landing_ledger_from]);
  }
});

test("an edit of A's quantity after arrival replays A and every later layer (B's shelf had 20 fewer); saving it again changes nothing", async () => {
  const full = (await apiRequest(`/api/purchases/${A}`, { cookie: cookies.accountant })).data;
  const body = { invoice_no: full.invoice_no, usd_rate: 400, status: "arrived", lines: full.lines.map((l) => ({ id: l.id, product_id: l.product_id, qty: 60, cost_usd: l.cost_usd })) };
  assert.equal((await save(body, A)).status, 200);
  const [la, lb] = await layersOf(P);
  assert.equal(la.qty, 60);
  near(la.landed_unit_amd, 1200 + 8000 / 60);
  near(la.avg_after, 1250, "(20 x 1000 + 60 x 1333.33) / 80");
  assert.equal(la.reason, "purchase_edited");
  assert.equal(lb.stock_before, 80, "100 - 20");
  near(lb.avg_after, (80 * 1250 + 30 * 1000) / 110);
  assert.equal(lb.reason, "replay");
  const logs = (await pool.query("SELECT count(*)::int AS n FROM product_cost_avg_log WHERE product_id = $1", [P])).rows[0].n;
  const again = (await apiRequest(`/api/purchases/${A}`, { cookie: cookies.accountant })).data;
  assert.equal((await save({ ...body, lines: again.lines.map((l) => ({ id: l.id, product_id: l.product_id, qty: l.qty, cost_usd: l.cost_usd })) }, A)).status, 200);
  const after = await layersOf(P);
  assert.deepEqual(after.map((l) => [l.qty, l.stock_before, l.avg_after]), [la, lb].map((l) => [l.qty, l.stock_before, l.avg_after]), "idempotent");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_cost_avg_log WHERE product_id = $1", [P])).rows[0].n, logs, "no average changed: nothing logged");
});

test("the switch: only admin, CEO and accountant; on = the averages become the landing cost (whole AMD, source purchases, history)", async () => {
  for (const role of ROLES) {
    const get = await apiRequest("/api/settings/landing-from-purchases", { cookie: cookies[role] });
    assert.equal(get.status, canEditCostModel(role) ? 200 : 403, `${role} read`);
    if (!canEditCostModel(role)) assert.equal((await switchTo(true, role)).status, 403, `${role} switch`);
  }
  assert.deepEqual(ROLES.filter(canEditCostModel), ["admin", "ceo", "accountant"]);
  const status = (await apiRequest("/api/settings/landing-from-purchases", { cookie: cookies.accountant })).data;
  assert.equal(status.on, false);
  const mine = status.products.find((p) => p.id === P);
  assert.equal(mine.average_amd, Math.round((80 * 1250 + 30 * 1000) / 110));
  assert.equal(mine.landing_now, 1000);
  assert.equal(mine.would_change, true);
  assert.equal((await switchTo("yes", "accountant")).status, 400);
  const on = await switchTo(true, "accountant");
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.equal(on.data.on, true);
  assert.equal(on.data.since, TODAY);
  assert.ok(on.data.changed >= 1, "P moved (Q's average equals its landing cost: 5 at 4,000 + 5 at 4,000)");
  assert.equal((await prow(Q)).landing_source, "purchases");
  const avg = await lastAvg(P);
  assert.deepEqual(await prow(P), { landing: Math.round(avg), landing_source: "purchases", workbook: 1000 });
  assert.ok((await layersOf(P)).every((l) => l.applied));
  const { rows: hist } = await pool.query("SELECT old_value::float8 AS o, new_value::float8 AS n, source, changed_by FROM product_cost_log WHERE product_id = $1 AND field = 'landing_cost_amd' ORDER BY id DESC LIMIT 1", [P]);
  assert.deepEqual(hist[0], { o: 1000, n: Math.round(avg), source: "purchases", changed_by: users.accountant.id });
  // turning it on again changes nothing
  const twice = await switchTo(true);
  assert.equal(twice.data.changed, 0);
  // the product card: source purchases, Excel's figure beside it, nothing stale
  const card = (await apiRequest(`/api/products/${P}/cost`, { cookie: cookies.ceo })).data;
  assert.equal(card.source, "purchases");
  assert.equal(card.landing_whole_amd, Math.round(avg));
  assert.equal(card.workbook_amd, 1000);
  assert.equal(card.stale, false);
  // the purchase sheet now says "before -> after", applied
  assert.equal((await preview(B)).data.ledger.lines[0].applied, true);
});

test("the Excel sync and the formula leave a purchases-sourced landing cost alone; Excel's own figure still lands beside it", async () => {
  const landing = (await prow(P)).landing;
  assert.equal((await sync([excelP({ landing_cost_amd: 1500 })])).status, 200);
  assert.deepEqual(await prow(P), { landing, landing_source: "purchases", workbook: 1500 });
  await applyLandingCosts(pool, null, { productIds: [P], source: "recalc" });
  await applyLandingCosts(pool);
  assert.deepEqual(await prow(P), { landing, landing_source: "purchases", workbook: 1500 });
});

test("back from arrived takes B's layer out (A's average again); a cost added and a receipt at the same moment: no deadlock, the serial result", async () => {
  const full = (await apiRequest(`/api/purchases/${B}`, { cookie: cookies.accountant })).data;
  const back = await save({ invoice_no: full.invoice_no, usd_rate: 400, status: "in_transit", lines: full.lines.map((l) => ({ id: l.id, product_id: l.product_id, qty: l.qty, cost_usd: l.cost_usd })) }, B);
  assert.equal(back.status, 200, JSON.stringify(back.data));
  assert.deepEqual((await layersOf(P)).map((l) => l.invoice_id), [A]);
  assert.equal((await prow(P)).landing, 1250);
  const { rows: [g] } = await pool.query("SELECT reason FROM product_cost_avg_log WHERE product_id = $1 ORDER BY id DESC LIMIT 1", [P]);
  assert.equal(g.reason, "purchase_back");

  // C arrived (10 at 1,200 dr), D on its way (10 at 800 dr): at the same moment C gets a cost (+100 dr a piece) and D is received
  const C = (await save({ invoice_no: `${RUN}-C`, usd_rate: 400, status: "arrived", lines: [{ product_id: P, qty: 10, cost_usd: 3 }] })).data.id;
  const d = await save({ invoice_no: `${RUN}-D`, usd_rate: 400, status: "in_transit", lines: [{ product_id: P, qty: 10, cost_usd: 2 }] });
  const D = d.data.id;
  const [cost, recv] = await Promise.all([
    apiRequest(`/api/purchases/${C}/costs`, { method: "POST", cookie: cookies.accountant, body: { kind: "unloading", amount: 1000, currency: "AMD", distribution: "qty" } }),
    apiRequest(`/api/purchase-receiving/${D}/receive`, { method: "POST", cookie: cookies.warehouse_manager, body: { lines: [{ id: d.data.lines[0].id, received_qty: 10 }] } }),
  ]);
  assert.equal(cost.status, 201, JSON.stringify(cost.data));
  assert.equal(recv.status, 200, JSON.stringify(recv.data));
  const chain = await layersOf(P);
  assert.deepEqual(chain.map((l) => l.invoice_id), [A, C, D]);
  // serially: C on 80 at 1,250 -> (80 x 1250 + 10 x 1300) / 90; D on 90 -> + 10 x 800
  const afterC = (80 * 1250 + 10 * 1300) / 90;
  near(chain[1].stock_before, 80);
  near(chain[1].avg_after, afterC);
  near(chain[2].stock_before, 90);
  near(chain[2].avg_after, (90 * afterC + 10 * 800) / 100);
  assert.equal((await prow(P)).landing, Math.round((90 * afterC + 10 * 800) / 100));
  // and the stored chain is what a replay from scratch gives
  const opening = (await pool.query("SELECT avg_amd::float8 AS a FROM product_cost_openings WHERE product_id = $1", [P])).rows[0].a;
  const replay = replayChain({ stored: chain, opening });
  replay.layers.forEach((l, i) => near(l.avg_after, chain[i].avg_after, `layer ${i}`));
});

test("a delete takes A's layer out and every later shelf loses its 60 pieces; the switch off gives Excel's landing cost back", async () => {
  assert.equal((await apiRequest(`/api/purchases/${A}`, { method: "DELETE", cookie: cookies.admin })).status, 204);
  const chain = await layersOf(P);
  assert.equal(chain.length, 2);
  assert.deepEqual(chain.map((l) => l.stock_before), [20, 30]);
  near(chain[0].avg_after, (20 * 1000 + 10 * 1300) / 30);
  near(chain[1].avg_after, (30 * 1100 + 10 * 800) / 40);
  assert.equal((await prow(P)).landing, 1025);
  const { rows: [g] } = await pool.query("SELECT reason, changed_by FROM product_cost_avg_log WHERE product_id = $1 ORDER BY id DESC LIMIT 1", [P]);
  assert.deepEqual(g, { reason: "purchase_deleted", changed_by: users.admin.id });
  const off = await switchTo(false, "ceo");
  assert.equal(off.status, 200);
  assert.equal(off.data.on, false);
  assert.deepEqual(await prow(P), { landing: 1500, landing_source: "workbook", workbook: 1500 }, "Excel's figure again; the layers stay (shadow)");
  assert.ok((await layersOf(P)).every((l) => !l.applied));
  assert.deepEqual(await prow(Q), { landing: 4000, landing_source: "workbook", workbook: 4000 });
  // the shadow numbers keep moving: Z deleted takes Q's only layer and its opening away
  assert.equal((await apiRequest(`/api/purchases/${Z}`, { method: "DELETE", cookie: cookies.admin })).status, 204);
  assert.equal((await layersOf(Q)).length, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_cost_openings WHERE product_id = $1", [Q])).rows[0].n, 0);
});

// ---- independent review of C2 ------------------------------------------------------------------------------------------------------------
// a product made in the app for one test: `stock` on the shelf (Excel's figure) at `landing` dr
async function product(tag, { stock = 0, landing = 1000, source = "workbook", extra = {} } = {}) {
  const { rows: [p] } = await pool.query(
    `INSERT INTO products (name, brand, unit, unit_price_amd, active, stock_qty, landing_cost_amd, landing_workbook_amd, landing_source, pack_netto_kg, items_per_pack)
     VALUES ($1, 'Castrol', '1L', 3000, true, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [`${RUN} ${tag}`, stock, landing, source === "workbook" ? landing : null, source, extra.pack_netto_kg ?? null, extra.items_per_pack ?? null]
  );
  trackProduct(p.id);
  return p.id;
}
const linesOf = (full) => full.lines.map((l) => ({ id: l.id, product_id: l.product_id, qty: l.qty, cost_usd: l.cost_usd }));
const getPurchase = async (id) => (await apiRequest(`/api/purchases/${id}`, { cookie: cookies.accountant })).data;
const receive = (id, lines) => apiRequest(`/api/purchase-receiving/${id}/receive`, { method: "POST", cookie: cookies.warehouse_manager, body: { lines } });

test("review: six purchases of different suppliers sharing two products, re-saved at the same moment: never a 500, the serial result", async () => {
  const p1 = await product("Shared 1");
  const p2 = await product("Shared 2");
  const ids = [];
  for (let i = 0; i < 6; i++) {
    const r = await save({ supplier_name: `${SUPPLIER} ${i}`, invoice_no: `${RUN}-S${i}`, usd_rate: 400, status: "arrived", lines: [{ product_id: p1, qty: 10, cost_usd: 2 + i }, { product_id: p2, qty: 5, cost_usd: 3 + i }] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    ids.push(r.data.id);
  }
  const fulls = await Promise.all(ids.map(getPurchase));
  try {
    for (let round = 1; round <= 3; round++) {
      // every purchase gets new quantities at once: each save locks both products and replays their chains
      const qty = (i) => [10 + round * 3 + i, 5 + round + i];
      const res = await Promise.all(fulls.map((f, i) =>
        save({ supplier_name: `${SUPPLIER} ${i}`, invoice_no: f.invoice_no, usd_rate: 400, status: "arrived", lines: linesOf(f).map((l, k) => ({ ...l, qty: qty(i)[k] })) }, ids[i])
      ));
      for (const r of res) assert.equal(r.status, 200, `round ${round}: ${r.status} ${JSON.stringify(r.data)}`);
      for (const [i, f] of fulls.entries()) Object.assign(f, await getPurchase(ids[i]));
      // the serial result: the shelf held none of these products, so the average is every piece at its own cost
      for (const [k, pid] of [p1, p2].entries()) {
        const chain = await layersOf(pid);
        assert.deepEqual(chain.map((l) => l.invoice_id), ids, "the order they arrived in");
        let pieces = 0;
        let value = 0;
        for (const [i, l] of chain.entries()) {
          assert.equal(l.qty, qty(i)[k]);
          near(l.stock_before, pieces, `round ${round} p${k + 1} layer ${i} shelf`);
          pieces += l.qty;
          value += l.qty * (2 + i + k) * 400;
          near(l.avg_after, value / pieces, `round ${round} p${k + 1} layer ${i}`);
        }
      }
    }
  } finally {
    for (const id of ids) await apiRequest(`/api/purchases/${id}`, { method: "DELETE", cookie: cookies.admin });
    await pool.query("DELETE FROM suppliers WHERE name LIKE $1", [`${SUPPLIER} %`]);
  }
});

// Excel stock 100 at 900 dr. B: 50 pcs at 1,000 dr, received with no USD rate; C: 10 pcs at 1,200 dr, costed; then B's rate is saved.
async function lateRate(tag, { bFirst, bDayBefore }) {
  const r = await product(tag, { stock: 100, landing: 900 });
  const b = await save({ status: "ordered", lines: [{ product_id: r, qty: 50, cost_usd: 2.5 }] });
  const c = await save({ status: "ordered", lines: [{ product_id: r, qty: 10, cost_usd: 3 }], usd_rate: 400, invoice_no: `${RUN}-${tag}-C` });
  const recvB = async () => {
    assert.equal((await receive(b.data.id, [{ id: b.data.lines[0].id, received_qty: 50 }])).status, 200);
    if (bDayBefore) {
      // B came the day before (moved back one day with its pending layer, as if received yesterday; the ledger started before that)
      await pool.query("UPDATE app_settings SET landing_ledger_from = LEAST(landing_ledger_from, now() - interval '2 days') WHERE id = 1");
      await pool.query("UPDATE purchase_invoices SET arrived_at = arrived_at - interval '1 day', first_arrived_at = first_arrived_at - interval '1 day' WHERE id = $1", [b.data.id]);
      await pool.query("UPDATE product_cost_layers SET arrived_at = arrived_at - interval '1 day', posted_on = posted_on - 1 WHERE invoice_id = $1", [b.data.id]);
    }
  };
  const recvC = async () => assert.equal((await receive(c.data.id, [{ id: c.data.lines[0].id, received_qty: 10 }])).status, 200);
  if (bFirst) {
    await recvB();
    await recvC();
  } else {
    await recvC();
    await recvB();
  }
  const pending = await layersOf(r);
  assert.equal(pending.length, 2);
  assert.ok(pending.some((l) => l.landed_unit_amd === null), "B waits for its rate");
  const fb = await getPurchase(b.data.id);
  const put = await save({ invoice_no: `${RUN}-${tag}-B`, usd_rate: 400, status: "arrived", lines: linesOf(fb) }, b.data.id);
  assert.equal(put.status, 200, JSON.stringify(put.data));
  return { r, pending, chain: await layersOf(r), B: b.data.id, C: c.data.id };
}

test("review: a receipt costed late is counted once (B received with no rate, C costed later, then B's rate): B 100 / 933.3, C 150 / 950", async () => {
  const { pending, chain, B, C } = await lateRate("Late", { bFirst: true, bDayBefore: true });
  // before B's rate: C found B's 50 on the shelf, valued at the average
  assert.deepEqual(pending.map((l) => [l.invoice_id, l.stock_before]), [[B, 100], [C, 150]]);
  near(pending[1].avg_after, (150 * 900 + 10 * 1200) / 160, "C while B waits");
  assert.deepEqual(chain.map((l) => [l.invoice_id, l.stock_before]), [[B, 100], [C, 150]]);
  near(chain[0].avg_after, (100 * 900 + 50 * 1000) / 150, "B: 933.3");
  near(chain[1].avg_after, 950, "C: 950");
});

test("review: the same day, either order: B (no rate) then C, and C then B, both end at every piece at its own cost (950)", async () => {
  const one = await lateRate("SameDay1", { bFirst: true, bDayBefore: false });
  assert.deepEqual(one.chain.map((l) => [l.invoice_id, l.stock_before]), [[one.B, 100], [one.C, 150]]);
  near(one.chain[1].avg_after, 950);
  const two = await lateRate("SameDay2", { bFirst: false, bDayBefore: false });
  assert.deepEqual(two.chain.map((l) => [l.invoice_id, l.stock_before]), [[two.C, 100], [two.B, 110]]);
  near(two.chain[1].avg_after, (100 * 900 + 10 * 1200 + 50 * 1000) / 160);
  near(two.chain[1].avg_after, 950);
});

test("review: short delivery (80 of 100): the supplier price stays the invoice's, the extra costs are carried by the 80 that came", async () => {
  const u = await product("Short", { stock: 0, landing: 900 });
  const o = await save({ invoice_no: `${RUN}-SH`, status: "in_transit", usd_rate: 400, lines: [{ product_id: u, qty: 100, cost_usd: 2.5 }] });
  assert.equal(o.status, 201, JSON.stringify(o.data));
  const cost = await apiRequest(`/api/purchases/${o.data.id}/costs`, { method: "POST", cookie: cookies.accountant, body: { kind: "freight", amount: 8000, currency: "AMD", distribution: "qty" } });
  assert.equal(cost.status, 201);
  assert.equal((await receive(o.data.id, [{ id: o.data.lines[0].id, received_qty: 80 }])).status, 200);
  const [l] = await layersOf(u);
  assert.equal(l.qty, 80);
  near(l.landed_unit_amd, 1000 + 8000 / 80, "1,000 dr a piece + 8,000 dr over the 80 pieces that came");
  const { rows: [row] } = await pool.query("SELECT supplier_unit_amd::float8 AS s, parts FROM product_cost_layers WHERE invoice_id = $1", [o.data.id]);
  near(row.s, 1000);
  near(row.parts.freight, 100);
});

test("review: a note-only edit moves nothing after a product card's weight changed; a changed quantity is computed with today's weight", async () => {
  const v = await product("Heavy", { extra: { pack_netto_kg: 20, items_per_pack: 4 } }); // 5 kg a piece
  const w = await product("Light", { extra: { pack_netto_kg: 4, items_per_pack: 4 } }); // 1 kg a piece
  const a = await save({ invoice_no: `${RUN}-WT`, usd_rate: 400, status: "arrived", lines: [{ product_id: v, qty: 10, cost_usd: 2 }, { product_id: w, qty: 10, cost_usd: 2 }] });
  assert.equal(a.status, 201);
  assert.equal((await apiRequest(`/api/purchases/${a.data.id}/costs`, { method: "POST", cookie: cookies.accountant, body: { kind: "freight", amount: 6000, currency: "AMD", distribution: "weight" } })).status, 201);
  const before = await layersOf(v);
  near(before[0].landed_unit_amd, 800 + 5000 / 10, "50 of the 60 kg");
  // the card's weight changes; then only a note is typed on the purchase
  await pool.query("UPDATE products SET pack_netto_kg = 4 WHERE id = $1", [v]);
  const full = await getPurchase(a.data.id);
  const logs = (await pool.query("SELECT count(*)::int AS n FROM product_cost_avg_log WHERE product_id = $1", [v])).rows[0].n;
  assert.equal((await save({ invoice_no: full.invoice_no, usd_rate: 400, status: "arrived", note: "paper came", lines: linesOf(full) }, a.data.id)).status, 200);
  const noted = await layersOf(v);
  assert.deepEqual(noted.map((l) => [l.landed_unit_amd, l.avg_after]), before.map((l) => [l.landed_unit_amd, l.avg_after]), "a note moves nothing");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_cost_avg_log WHERE product_id = $1", [v])).rows[0].n, logs);
  const { rows: [pointer] } = await pool.query("SELECT line_id FROM product_cost_layers WHERE invoice_id = $1 AND product_id = $2", [a.data.id, v]);
  assert.equal(pointer.line_id, (await getPurchase(a.data.id)).lines.find((l) => l.product_id === v).id, "pointed at the line as it is now");
  // a real change of the purchase: computed with the card as it is today (1 kg a piece now: 10 of 20 kg)
  const again = await getPurchase(a.data.id);
  assert.equal((await save({ invoice_no: full.invoice_no, usd_rate: 400, status: "arrived", lines: linesOf(again).map((l) => (l.product_id === v ? { ...l, qty: 12 } : l)) }, a.data.id)).status, 200);
  const [changed] = await layersOf(v);
  near(changed.landed_unit_amd, 800 + Math.round((6000 * 12) / 22) / 12, "12 of the 22 kg (shares in whole dram)");
});

test("review: switch off gives back the value from before the ledger, even where the formula cannot price the product again", async () => {
  const before = (await pool.query("SELECT landing_calc_enabled FROM app_settings WHERE id = 1")).rows[0].landing_calc_enabled;
  await pool.query("UPDATE app_settings SET landing_calc_enabled = false WHERE id = 1");
  try {
    // made in the app, no Excel figure, the calculation off: 700 dr typed by hand
    const x = await product("Own", { landing: 700, source: null });
    assert.equal((await save({ invoice_no: `${RUN}-X`, usd_rate: 400, status: "arrived", lines: [{ product_id: x, qty: 10, cost_usd: 2.5 }] })).status, 201);
    assert.equal((await switchTo(true)).status, 200);
    assert.deepEqual(await prow(x), { landing: 1000, landing_source: "purchases", workbook: null }, "the shelf was empty: the receipt's cost");
    assert.equal((await switchTo(false)).status, 200);
    assert.deepEqual(await prow(x), { landing: 700, landing_source: null, workbook: null }, "the value from before the ledger, not the average");
    const { rows: [h] } = await pool.query("SELECT old_value::float8 AS o, new_value::float8 AS n, source FROM product_cost_log WHERE product_id = $1 AND field = 'landing_cost_amd' ORDER BY id DESC LIMIT 1", [x]);
    assert.deepEqual(h, { o: 1000, n: 700, source: "purchases" });
  } finally {
    await pool.query("UPDATE app_settings SET landing_calc_enabled = $1 WHERE id = 1", [before]);
  }
});

// ---- second independent review of C2 -----------------------------------------------------------------------------------------------------
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Yerevan" });

test("review 2: the shelf a receipt found is right whatever the app's stock counts of it: today, dated 30 days back, already in Excel", async () => {
  // 20 on the shelf at 1,000 dr; 20 come at 2,000 dr: 20 before, average 1,500 in every case
  const cases = [
    { tag: "Today", date: TODAY },
    { tag: "Old", date: daysAgo(30) }, // outside the 14-day window: the app's stock does not add it
    { tag: "InExcel", date: TODAY, excel: true }, // Excel holds the invoice and its stock already has the 20
  ];
  for (const c of cases) {
    const id = await product(`Shelf ${c.tag}`, { stock: 20, landing: 1000 });
    const no = `${RUN}-SH-${c.tag}`;
    if (c.excel) {
      await pool.query("INSERT INTO erp_purchase_lines (invoice_no, invoice_date, qty) VALUES ($1, $2, 20)", [no, c.date]);
      await pool.query("UPDATE products SET stock_qty = 40 WHERE id = $1", [id]);
    }
    try {
      const r = await save({ invoice_no: no, invoice_date: c.date, usd_rate: 400, status: "arrived", lines: [{ product_id: id, qty: 20, cost_usd: 5 }] });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      const [l] = await layersOf(id);
      assert.equal(l.stock_before, 20, `${c.tag}: the shelf it found`);
      near(l.avg_after, 1500, `${c.tag}: (20 x 1000 + 20 x 2000) / 40`);
    } finally {
      await pool.query("DELETE FROM erp_purchase_lines WHERE invoice_no = $1", [no]);
    }
  }
});

test("review 2: a save that waits longer than 10 s for the Excel sync's locks is a coded 409 'busy', nothing saved", async () => {
  const id = await product("Busy", { stock: 5, landing: 1000 });
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE erp_order_lines IN ACCESS EXCLUSIVE MODE"); // as a running Excel sync holds it
    const r = await save({ invoice_no: `${RUN}-BUSY`, usd_rate: 400, status: "arrived", lines: [{ product_id: id, qty: 5, cost_usd: 2 }] });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.code, "busy");
    assert.match(r.data.error, /Excel sync is running/);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM purchase_invoices WHERE invoice_no = $1", [`${RUN}-BUSY`])).rows[0].n, 0, "nothing saved");
  assert.equal((await layersOf(id)).length, 0);
});

test("review 2: an Excel sync and postings on the same product at the same moment, many rounds: no deadlock, the sync never fails, right numbers", async () => {
  const S = `${RUN}-S`;
  const excelS = { erp_product_id: S, name: `${RUN} Oil S`, brand: "Castrol", unit: "1L", family: "Edge", unit_price_amd: 3000, bronze_price_amd: 3000, silver_price_amd: 2900, gold_price_amd: 2800, stock_qty: 50, landing_cost_amd: 1000, active: true };
  const syncBoth = () => apiRequest("/api/erp-sync", { method: "POST", body: { force: true, customers: [], order_lines: [], products: [excelP({ landing_cost_amd: 1500 }), excelS] }, headers: KEY });
  assert.equal((await syncBoth()).status, 200);
  const sid = (await pool.query("SELECT id FROM products WHERE erp_product_id = $1", [S])).rows[0].id;
  trackProduct(sid);
  for (let round = 1; round <= 8; round++) {
    const [syncRes, saved1, saved2] = await Promise.all([
      syncBoth(),
      save({ supplier_name: `${SUPPLIER} R${round}a`, invoice_no: `${RUN}-R${round}a`, usd_rate: 400, status: "arrived", lines: [{ product_id: sid, qty: 10, cost_usd: 3 }, { product_id: P, qty: 1, cost_usd: 3 }] }),
      save({ supplier_name: `${SUPPLIER} R${round}b`, invoice_no: `${RUN}-R${round}b`, usd_rate: 400, status: "arrived", lines: [{ product_id: P, qty: 1, cost_usd: 3 }, { product_id: sid, qty: 10, cost_usd: 4 }] }),
    ]);
    assert.equal(syncRes.status, 200, `round ${round} sync: ${JSON.stringify(syncRes.data)}`);
    assert.equal(saved1.status, 201, `round ${round} a: ${JSON.stringify(saved1.data)}`);
    assert.equal(saved2.status, 201, `round ${round} b: ${JSON.stringify(saved2.data)}`);
  }
  // 50 on the shelf at 1,000 dr all along (Excel's stock did not change): every receipt's base is 50, its shelf 50 + the pieces before it
  const chain = await layersOf(sid);
  assert.equal(chain.length, 16);
  let pieces = 0;
  let value = 50 * 1000;
  for (const [i, l] of chain.entries()) {
    assert.equal(l.stock_base, 50, `layer ${i} base`);
    assert.equal(l.stock_before, 50 + pieces, `layer ${i} shelf`);
    pieces += l.qty;
    value += l.qty * l.landed_unit_amd;
    near(l.avg_after, value / (50 + pieces), `layer ${i} average`);
  }
});

// ---- Codex review of C2 ------------------------------------------------------------------------------------------------------------------
test("codex: a product made in the app (no Excel stock): two receipts of 20 at 2,000 and 4,000 dr give 20 before the second, average 3,000", async () => {
  const id = await product("No Excel stock", { stock: null, landing: 1000 });
  for (const [n, cost] of [["1", 5], ["2", 10]]) {
    const r = await save({ invoice_no: `${RUN}-NX-${n}`, usd_rate: 400, status: "arrived", lines: [{ product_id: id, qty: 20, cost_usd: cost }] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
  }
  const [a, b] = await layersOf(id);
  assert.equal(a.stock_before, 0, "nothing on the shelf before the first");
  assert.equal(b.stock_before, 20, "the first receipt's 20, not -20");
  near(b.avg_after, 3000, "(20 x 2000 + 20 x 4000) / 40");
});

test("codex: a receipt the app's stock does not hold (dated 30 days back) ahead of today's: today's finds the shelf the app shows (20), not 30", async () => {
  // 20 on the shelf at 1,000 dr; A: 10 at 2,000 dr, dated 30 days back (outside the window: the app's stock never adds it); B: 20 at 4,000 dr today
  const id = await product("Outside ahead", { stock: 20, landing: 1000 });
  let r = await save({ invoice_no: `${RUN}-OA-A`, invoice_date: daysAgo(30), usd_rate: 400, status: "arrived", lines: [{ product_id: id, qty: 10, cost_usd: 5 }] });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  r = await save({ invoice_no: `${RUN}-OA-B`, usd_rate: 400, status: "arrived", lines: [{ product_id: id, qty: 20, cost_usd: 10 }] });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const [a, b] = await layersOf(id);
  assert.equal(a.stock_before, 20, "A found the 20");
  near(a.avg_after, (20 * 1000 + 10 * 2000) / 30, "A's average");
  assert.equal(b.stock_before, 20, "B: the app's stock before it (20 + its own 20 now, without its own), A's 10 not counted twice");
  near(b.avg_after, (20 * a.avg_after + 20 * 4000) / 40, "B's average on 20 before");
});
