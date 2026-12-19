// "Propose this price" -> approval -> the price list (docs/data-simplification-plan.md step B6; server/src/products/priceProposals.js).
// Proposed by everybody who can open the cost calculator, decided by the CEO and admin; approving writes the prices with their history and
// takes THAT product out of Excel's price sync (products.prices_from_excel / retail_price_from_excel): the next sync leaves its prices alone and
// still updates the other products, the "from Excel" lock lets the app edit them, the differences screen lists the product as "set in the
// app" and can hand it back. Made-up products and people only. Runs Excel syncs and reads the company-wide switches: isolated-tests.txt.
process.env.ERP_SYNC_KEY = "itest-sync-key";
process.env.E2E_RATE_LIMIT_BYPASS_TOKEN = "itest-bypass";
process.env.SYNC_NOTICE_QUIET_MS = "30";
const KEY = { "X-Sync-Key": "itest-sync-key", "x-e2e-rate-limit-bypass": "itest-bypass" };

import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createProduct, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { excelLockedFields, getExcelSwitches } from "../../src/erp/excelSwitches.js";
import { applyExcelTierPricesTo, tierPriceDifferences } from "../../src/products/tierFromExcel.js";
import { getCostModel } from "../../src/products/costModelStore.js";
import { netCostAtPrice } from "../../src/orders/discountPolicy.js";
import { ROLES, canApprovePriceProposals, canProposePrices } from "../../src/shared/roles.js";

const RUN = `PP${process.pid}${Date.now() % 100000}`;
const people = {};
const cookies = {};
let saved;

test.before(async () => {
  await startTestServer();
  saved = (await pool.query("SELECT excel_sync_switches, tier_prices_from_excel, retail_from_excel FROM app_settings WHERE id = 1")).rows[0];
  // the prices and the retail price follow Excel company-wide, as after the deploy with the retail switch on
  await pool.query("UPDATE app_settings SET excel_sync_switches = '{}', tier_prices_from_excel = true, retail_from_excel = true WHERE id = 1");
  for (const role of ROLES) {
    people[role] = await createUser(role, { name: `PP ${role}` });
    cookies[role] = await loginAs(people[role].email);
  }
  people.ceo2 = await createUser("ceo", { name: "PP second ceo" });
  cookies.ceo2 = await loginAs(people.ceo2.email);
});
test.after(async () => {
  await pool.query("UPDATE app_settings SET excel_sync_switches = $1, tier_prices_from_excel = $2, retail_from_excel = $3 WHERE id = 1", [saved?.excel_sync_switches ?? {}, saved?.tier_prices_from_excel ?? true, saved?.retail_from_excel ?? false]);
  await pool.query("DELETE FROM product_price_history WHERE product_id IN (SELECT id FROM products WHERE name LIKE $1)", [`${RUN}%`]);
  await pool.query("DELETE FROM excel_take_log WHERE taken_by = ANY($1)", [Object.values(people).map((p) => p.id)]);
  // the switch turned off and on below: its log rows would otherwise stay (excelDifferences.test.js expects none of its own run)
  await pool.query("DELETE FROM excel_sync_switch_log WHERE changed_by = ANY($1)", [Object.values(people).map((p) => p.id)]);
  await pool.query("DELETE FROM product_stock_days WHERE product_id IN (SELECT id FROM products WHERE name LIKE $1)", [`${RUN}%`]).catch(() => {});
  await pool.query("DELETE FROM products WHERE name LIKE $1", [`${RUN}%`]);
  await cleanupAll();
  await stopTestServer();
});

const sync = (products) => apiRequest("/api/erp-sync", { method: "POST", body: { force: true, customers: [], products }, headers: KEY });
const excelRow = (id, extra = {}) => ({
  erp_product_id: `${RUN}-${id}`, name: `${RUN} Oil ${id}`, brand: "Castrol", unit: "4L", family: "Edge", unit_price_amd: 10000, bronze_price_amd: 9800,
  silver_price_amd: 9500, gold_price_amd: 9000, retail_price_amd: 12000, stock_qty: 10, active: true, ...extra,
});
const prow = async (id) => (await pool.query("SELECT * FROM products WHERE erp_product_id = $1", [`${RUN}-${id}`])).rows[0];
const byId = async (id) => (await pool.query("SELECT * FROM products WHERE id = $1", [id])).rows[0];
const propose = (who, body) => apiRequest("/api/price-proposals", { method: "POST", cookie: cookies[who], body });
const approve = (who, id, body = {}) => apiRequest(`/api/price-proposals/${id}/approve`, { method: "POST", cookie: cookies[who], body });
const reject = (who, id, body = {}) => apiRequest(`/api/price-proposals/${id}/reject`, { method: "POST", cookie: cookies[who], body });
const proposal = async (id) => (await pool.query("SELECT * FROM price_proposals WHERE id = $1", [id])).rows[0];
const notes = async (userId, type) => (await pool.query("SELECT * FROM notifications WHERE user_id = $1 AND type = $2 ORDER BY id", [userId, type])).rows;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// a product made in the app (not linked to Excel): no lock, the app's prices
let seq = 0;
async function appProduct(prices = {}) {
  seq += 1;
  const p = await createProduct({ name: `${RUN} App ${seq}`, unit: "1L", unit_price_amd: 5000 });
  await pool.query("UPDATE products SET bronze_price_amd = $2, silver_price_amd = $3, gold_price_amd = $4, landing_cost_amd = $5 WHERE id = $1", [
    p.id, prices.bronze ?? 4900, prices.silver ?? 4750, prices.gold ?? 4500, prices.landing ?? 2000,
  ]);
  return byId(p.id);
}

test("the rules: proposers are the calculator's roles, approvers the CEO and admin (admin can do whatever the CEO can)", () => {
  assert.deepEqual(ROLES.filter(canProposePrices).sort(), ["accountant", "admin", "ceo", "operations_director", "sales_director"]);
  assert.deepEqual(ROLES.filter(canApprovePriceProposals).sort(), ["admin", "ceo"]);
});

test("RBAC: who may propose, who may decide, who may read the card; everyone else 403", async () => {
  const p = await appProduct();
  for (const role of ["sales_manager", "warehouse_manager", "delivery_manager"]) {
    assert.equal((await propose(role, { product_id: p.id, unit_price_amd: 5100 })).status, 403, `propose ${role}`);
    assert.equal((await apiRequest(`/api/price-proposals/product/${p.id}`, { cookie: cookies[role] })).status, 403, `read ${role}`);
  }
  const ids = {};
  for (const role of ["admin", "ceo", "operations_director", "sales_director", "accountant"]) {
    const r = await propose(role, { product_id: p.id, unit_price_amd: 5100 + Object.keys(ids).length * 10 });
    assert.equal(r.status, 201, `propose ${role}: ${JSON.stringify(r.data)}`);
    ids[role] = r.data.id;
  }
  const last = ids.accountant;
  for (const role of ["operations_director", "sales_director", "accountant", "sales_manager", "warehouse_manager", "delivery_manager"]) {
    assert.equal((await approve(role, last)).status, 403, `approve ${role}`);
    assert.equal((await reject(role, last, { reason: "no" })).status, 403, `reject ${role}`);
  }
  assert.equal((await apiRequest("/api/price-proposals", { method: "POST", body: { product_id: p.id, unit_price_amd: 1 } })).status, 401);
  // the card: the approvers and the proposer; another proposer who did not ask cannot read it
  assert.equal((await apiRequest(`/api/requests/price_proposal/${last}`, { cookie: cookies.ceo })).status, 200);
  assert.equal((await apiRequest(`/api/requests/price_proposal/${last}`, { cookie: cookies.admin })).status, 200);
  assert.equal((await apiRequest(`/api/requests/price_proposal/${last}`, { cookie: cookies.accountant })).status, 200, "the proposer");
  assert.equal((await apiRequest(`/api/requests/price_proposal/${last}`, { cookie: cookies.sales_director })).status, 403);
  assert.equal((await apiRequest(`/api/requests/price_proposal/${last}`, { cookie: cookies.sales_manager })).status, 403);
  // the Requests list: the approvers see it (and its badge); nobody else
  for (const role of ["admin", "ceo"]) assert.ok((await apiRequest("/api/requests", { cookie: cookies[role] })).data.items.some((i) => i.kind === "price_proposal" && i.id === last), role);
  for (const role of ["accountant", "sales_director", "operations_director"]) assert.ok(!(await apiRequest("/api/requests", { cookie: cookies[role] })).data.items.some((i) => i.kind === "price_proposal"), role);
  // approvers don't ask (owner, 2026-11-19): the CEO's and admin's own proposals apply at once, decided by themselves; the one waiting
  // (the accountant's) is superseded
  const own = await propose("ceo", { product_id: p.id, unit_price_amd: 5300 });
  assert.equal(own.status, 201);
  assert.deepEqual([own.data.applied, own.data.superseded], [true, [last]]);
  assert.deepEqual([(await proposal(own.data.id)).status, (await proposal(own.data.id)).decided_by], ["approved", people.ceo.id]);
  assert.equal(Number((await byId(p.id)).unit_price_amd), 5300);
  assert.equal((await approve("ceo", own.data.id)).data.code, "already_decided");
  const adminOwn = await propose("admin", { product_id: p.id, unit_price_amd: 5500 });
  assert.equal(adminOwn.data.applied, true, "admin's own too");
  assert.equal(Number((await byId(p.id)).unit_price_amd), 5500);
  const log = (await pool.query("SELECT action, acted_by, detail FROM price_proposal_log WHERE proposal_id = $1 ORDER BY id", [adminOwn.data.id])).rows;
  assert.deepEqual(log.map((l) => [l.action, l.acted_by, l.detail.own ?? null]), [["proposed", people.admin.id, null], ["approved", people.admin.id, true]], "the same approval and logs");
});

test("one pending proposal per product: a new one supersedes the old, both logged; bad input is refused", async () => {
  const p = await appProduct();
  const a = await propose("accountant", { product_id: p.id, unit_price_amd: 5200, note: "first" });
  assert.equal(a.status, 201);
  assert.deepEqual(a.data.superseded, []);
  const b = await propose("sales_director", { product_id: p.id, unit_price_amd: 5250, silver_price_amd: 4999 });
  assert.equal(b.status, 201);
  assert.deepEqual(b.data.superseded, [a.data.id]);
  const old = await proposal(a.data.id);
  assert.deepEqual([old.status, old.superseded_by], ["superseded", b.data.id]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM price_proposals WHERE product_id = $1 AND status = 'pending'", [p.id])).rows[0].n, 1);
  const log = (await pool.query("SELECT proposal_id, action, detail FROM price_proposal_log WHERE product_id = $1 ORDER BY id", [p.id])).rows;
  assert.deepEqual(log.map((l) => [l.proposal_id, l.action]), [[a.data.id, "proposed"], [a.data.id, "superseded"], [b.data.id, "proposed"]]);
  assert.equal(log[1].detail.by, b.data.id);
  assert.equal((await approve("ceo", a.data.id)).status, 409, "a superseded proposal cannot be approved");
  // what the calculator reads: the proposal waiting for the product
  const pending = await apiRequest(`/api/price-proposals/product/${p.id}`, { cookie: cookies.accountant });
  assert.equal(pending.data.pending.id, b.data.id);
  // refused: no base price, a negative / text price, a missing product, nothing changing, an inactive product
  assert.equal((await propose("ceo", { product_id: p.id })).status, 400);
  assert.equal((await propose("ceo", { product_id: p.id, unit_price_amd: -5 })).data.code, "bad_prices");
  assert.equal((await propose("ceo", { product_id: p.id, unit_price_amd: "abc" })).status, 400);
  assert.equal((await propose("ceo", { product_id: 999999999, unit_price_amd: 10 })).status, 404);
  assert.equal((await propose("ceo", { product_id: p.id, unit_price_amd: 5000, silver_price_amd: 4750 })).data.code, "nothing_changes");
  await pool.query("UPDATE products SET active = false WHERE id = $1", [p.id]);
  assert.equal((await propose("ceo", { product_id: p.id, unit_price_amd: 6000 })).data.code, "inactive");
});

test("approve: the prices with their history, the product out of Excel's price sync, the decision recorded, everyone told", async () => {
  assert.equal((await sync([excelRow("A"), excelRow("B")])).status, 200);
  const a = await prow("A");
  assert.equal(a.prices_from_excel, true);
  const before = { requests: (await notes(people.ceo.id, "approval_request")).length, admin: (await notes(people.admin.id, "approval_request")).length, rep: (await notes(people.sales_manager.id, "price_changed")).length };
  const r = await propose("accountant", { product_id: a.id, unit_price_amd: 11000, bronze_price_amd: 10780, silver_price_amd: 10450, gold_price_amd: 9900, retail_price_amd: 13000, note: "new import price" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  // the CEO and admin are asked (both CEOs), the proposer is not
  assert.equal((await notes(people.ceo.id, "approval_request")).length, before.requests + 1);
  assert.equal((await notes(people.admin.id, "approval_request")).length, before.admin + 1);
  assert.equal((await notes(people.accountant.id, "approval_request")).filter((n) => n.url === `/#/requests/price_proposal/${r.data.id}`).length, 0);
  // the card: old -> new for every price, with margins on the landing and the net cost
  const card = (await apiRequest(`/api/requests/price_proposal/${r.data.id}`, { cookie: cookies.ceo })).data;
  assert.equal(card.can_decide, true);
  assert.deepEqual(card.details.rows.map((row) => [row.field, row.old, row.new, row.changed]), [
    ["unit_price_amd", 10000, 11000, true], ["bronze_price_amd", 9800, 10780, true], ["silver_price_amd", 9500, 10450, true], ["gold_price_amd", 9000, 9900, true], ["retail_price_amd", 12000, 13000, true],
  ]);
  assert.equal(card.note, "new import price");

  const ok = await approve("ceo", r.data.id);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const after = await prow("A");
  assert.deepEqual([after.unit_price_amd, after.bronze_price_amd, after.silver_price_amd, after.gold_price_amd, after.retail_price_amd].map(Number), [11000, 10780, 10450, 9900, 13000]);
  assert.deepEqual([after.prices_from_excel, after.retail_price_from_excel], [false, false]);
  assert.equal(after.manually_edited_at, null, "name, brand and unit keep following Excel");
  const hist = (await pool.query("SELECT price_type, old_value::float8 AS o, new_value::float8 AS n, changed_by, note FROM product_price_history WHERE product_id = $1 ORDER BY id", [a.id])).rows;
  assert.deepEqual(hist.map((h) => [h.price_type, h.o, h.n]), [["standard", 10000, 11000], ["bronze", 9800, 10780], ["silver", 9500, 10450], ["gold", 9000, 9900], ["retail", 12000, 13000]]);
  for (const h of hist) assert.deepEqual([h.changed_by, h.note], [people.ceo.id, `Price proposal #${r.data.id}`]);
  const src = (await pool.query("SELECT prices_from_excel, retail_price_from_excel, reason, proposal_id, changed_by FROM product_price_source_log WHERE product_id = $1", [a.id])).rows;
  assert.deepEqual(src, [{ prices_from_excel: false, retail_price_from_excel: false, reason: "proposal_approved", proposal_id: r.data.id, changed_by: people.ceo.id }]);
  const decided = await proposal(r.data.id);
  assert.deepEqual([decided.status, decided.decided_by, Boolean(decided.decided_at)], ["approved", people.ceo.id, true]);
  // the proposer hears the result; the sales team gets the "prices changed" line
  assert.ok((await notes(people.accountant.id, "approval_result")).some((n) => n.url === `/#/requests/price_proposal/${r.data.id}` && /հաստատվեց/.test(n.title)));
  await wait(200);
  assert.ok((await notes(people.sales_manager.id, "price_changed")).length > before.rep, "the sales team is told");
  // double approval / a rejection after it
  assert.equal((await approve("admin", r.data.id)).status, 409);
  assert.equal((await approve("admin", r.data.id)).data.code, "already_decided");
  assert.equal((await reject("admin", r.data.id, { reason: "late" })).status, 409);

  // the next ERP sync: product A keeps the app's prices (Excel's are stored beside them), product B follows Excel
  const res = await sync([excelRow("A", { unit_price_amd: 10500, bronze_price_amd: 10300, silver_price_amd: 10000, gold_price_amd: 9500, retail_price_amd: 12500 }), excelRow("B", { unit_price_amd: 10500, silver_price_amd: 10000, retail_price_amd: 12500 })]);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const a2 = await prow("A");
  const b2 = await prow("B");
  assert.deepEqual([a2.unit_price_amd, a2.bronze_price_amd, a2.silver_price_amd, a2.gold_price_amd, a2.retail_price_amd].map(Number), [11000, 10780, 10450, 9900, 13000], "A: the app's prices");
  assert.deepEqual([a2.erp_unit_price_amd, a2.erp_silver_price_amd, a2.erp_retail_price_amd].map(Number), [10500, 10000, 12500], "A: Excel's stored beside them");
  assert.deepEqual([b2.unit_price_amd, b2.silver_price_amd, b2.retail_price_amd].map(Number), [10500, 10000, 12500], "B: Excel's");
  // the lock lets the app edit A's prices, not B's
  const sw = await getExcelSwitches();
  for (const f of ["unit_price_amd", "bronze_price_amd", "silver_price_amd", "gold_price_amd", "retail_price_amd"]) {
    assert.ok(!excelLockedFields("product", a2, sw).includes(f), `A ${f} free`);
    assert.ok(excelLockedFields("product", b2, sw).includes(f), `B ${f} locked`);
  }
  assert.equal((await apiRequest(`/api/products/${a2.id}`, { method: "PATCH", cookie: cookies.admin, body: { silver_price_amd: 10400 } })).status, 200);
  assert.equal((await apiRequest(`/api/products/${b2.id}`, { method: "PATCH", cookie: cookies.admin, body: { silver_price_amd: 10400 } })).status, 409);
  // turning the price switch off and on again does not hand A back
  assert.equal((await apiRequest("/api/settings/excel-sync/product_prices", { method: "PUT", cookie: cookies.admin, body: { on: false } })).status, 200);
  assert.equal((await apiRequest("/api/settings/excel-sync/product_prices", { method: "PUT", cookie: cookies.admin, body: { on: true } })).status, 200);
  assert.equal(Number((await prow("A")).unit_price_amd), 11000);
  assert.ok(!(await tierPriceDifferences()).some((d) => d.id === a.id), "A is not a difference of the switch");

  // the differences screen: A is listed as "price set in the app"; hand it back -> Excel's prices now and on the next sync
  const switches = (await apiRequest("/api/settings/excel-sync", { cookie: cookies.ceo })).data.switches;
  assert.ok(switches.find((s) => s.key === "product_prices").app_set >= 1);
  const diff = (await apiRequest("/api/settings/excel-sync/product_prices/differences", { cookie: cookies.ceo })).data;
  const listed = diff.app_set.find((i) => i.id === a.id);
  assert.ok(listed, "listed as set in the app");
  assert.equal(listed.set_by_name, "PP ceo");
  assert.deepEqual(listed.fields.find((f) => f.field === "unit_price_amd"), { field: "unit_price_amd", app: 11000, excel: 10500 });
  assert.ok(listed.fields.some((f) => f.field === "retail_price_amd"));
  assert.ok(!diff.items.some((i) => i.id === a.id));
  for (const role of ["accountant", "sales_director", "operations_director"]) {
    assert.equal((await apiRequest("/api/settings/excel-sync/product_prices/hand-back", { method: "POST", cookie: cookies[role], body: { ids: [a.id] } })).status, 403, role);
  }
  assert.equal((await apiRequest("/api/settings/excel-sync/product_prices/hand-back", { method: "POST", cookie: cookies.ceo, body: { ids: [] } })).status, 400);
  const back = await apiRequest("/api/settings/excel-sync/product_prices/hand-back", { method: "POST", cookie: cookies.ceo, body: { ids: [a.id] } });
  assert.deepEqual(back.data, { changed: 1, ids: [a.id] });
  const a3 = await prow("A");
  assert.deepEqual([a3.unit_price_amd, a3.silver_price_amd, a3.retail_price_amd].map(Number), [10500, 10000, 12500], "Excel's prices taken now");
  assert.deepEqual([a3.prices_from_excel, a3.retail_price_from_excel], [true, true]);
  assert.equal((await pool.query("SELECT reason FROM product_price_source_log WHERE product_id = $1 ORDER BY id DESC LIMIT 1", [a.id])).rows[0].reason, "handed_back");
  // the hand-back's price history: every price it changed, the base (standard) price too, under the person
  const backHist = (await pool.query("SELECT price_type, old_value::float8 AS o, new_value::float8 AS n, changed_by FROM product_price_history WHERE product_id = $1 AND note LIKE 'Prices handed back%' ORDER BY price_type", [a.id])).rows;
  assert.deepEqual(backHist.map((h) => [h.price_type, h.o, h.n, h.changed_by]), [
    ["bronze", 10780, 10300, people.ceo.id], ["gold", 9900, 9500, people.ceo.id], ["retail", 13000, 12500, people.ceo.id], ["silver", 10400, 10000, people.ceo.id], ["standard", 11000, 10500, people.ceo.id],
  ]);
  assert.ok((await pool.query("SELECT 1 FROM excel_take_log WHERE key = 'product_prices' AND $1 = ANY(record_ids)", [a.id])).rowCount);
  assert.deepEqual((await apiRequest("/api/settings/excel-sync/product_prices/hand-back", { method: "POST", cookie: cookies.ceo, body: { ids: [a.id] } })).data, { changed: 0, ids: [] }, "twice: nothing left");
  await sync([excelRow("A", { unit_price_amd: 10600 }), excelRow("B")]);
  assert.equal(Number((await prow("A")).unit_price_amd), 10600, "the sync writes A again");
});

test("reject: a reason is required, the proposer is told, nothing changes", async () => {
  const p = await appProduct();
  const r = await propose("operations_director", { product_id: p.id, unit_price_amd: 7000 });
  assert.equal((await reject("ceo", r.data.id, {})).status, 400);
  assert.equal((await reject("ceo", r.data.id, { reason: "  " })).data.code, "reason_required");
  const no = await reject("ceo", r.data.id, { reason: "too high for the market" });
  assert.equal(no.status, 200);
  const row = await proposal(r.data.id);
  assert.deepEqual([row.status, row.decision_reason, row.decided_by], ["rejected", "too high for the market", people.ceo.id]);
  assert.equal(Number((await byId(p.id)).unit_price_amd), 5000);
  assert.equal((await byId(p.id)).prices_from_excel, true);
  const told = (await notes(people.operations_director.id, "approval_result")).find((n) => n.url === `/#/requests/price_proposal/${r.data.id}`);
  assert.ok(told && /մերժվեց/.test(told.title) && /too high/.test(told.body));
  assert.equal((await approve("ceo", r.data.id)).status, 409);
  const card = (await apiRequest(`/api/requests/price_proposal/${r.data.id}`, { cookie: cookies.operations_director })).data;
  assert.deepEqual([card.status, card.decision_reason, card.can_decide], ["rejected", "too high for the market", false]);
});

test("the product's prices changed since the proposal: approval refused with 409, nothing written", async () => {
  const p = await appProduct();
  const r = await propose("sales_director", { product_id: p.id, unit_price_amd: 5600 });
  assert.equal((await apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie: cookies.admin, body: { silver_price_amd: 4800 } })).status, 200);
  const card = (await apiRequest(`/api/requests/price_proposal/${r.data.id}`, { cookie: cookies.ceo })).data;
  assert.equal(card.details.prices_changed, true);
  const refused = await approve("ceo", r.data.id);
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "prices_changed");
  assert.match(refused.data.error, /review again/);
  assert.equal(Number((await byId(p.id)).unit_price_amd), 5000);
  assert.equal((await proposal(r.data.id)).status, "pending");
});

test("below net cost: allowed, but only with the approver's tick (the server checks it); the card says which prices", async () => {
  const p = await appProduct({ landing: 4000 });
  const rates = await getCostModel();
  const net = (price) => Math.round(netCostAtPrice(p, price, null, rates));
  // 4,300 is above the landing cost but below the net cost (commission, overhead and taxes on top)
  assert.ok(4300 < net(4300) && 4300 > 4000, `the made-up numbers: net ${net(4300)}`);
  const r = await propose("accountant", { product_id: p.id, unit_price_amd: 4300, bronze_price_amd: 4300, silver_price_amd: 9000 });
  const card = (await apiRequest(`/api/requests/price_proposal/${r.data.id}`, { cookie: cookies.admin })).data;
  assert.equal(card.details.any_below_net_cost, true);
  const unit = card.details.rows.find((row) => row.field === "unit_price_amd");
  assert.equal(unit.net_cost, net(4300), "the card's net cost is discountPolicy's");
  assert.equal(unit.below_net_cost, true);
  assert.equal(card.details.rows.find((row) => row.field === "silver_price_amd").below_net_cost, false);
  const refused = await approve("admin", r.data.id);
  assert.equal(refused.status, 400);
  assert.equal(refused.data.code, "below_net_cost_unconfirmed");
  assert.deepEqual(refused.data.fields.sort(), ["bronze_price_amd", "unit_price_amd"]);
  assert.equal((await approve("admin", r.data.id, { confirm_below_net_cost: "yes" })).status, 400, "only true counts");
  const ok = await approve("admin", r.data.id, { confirm_below_net_cost: true });
  assert.equal(ok.status, 200);
  assert.equal((await proposal(r.data.id)).below_net_cost_confirmed, true);
  assert.equal(Number((await byId(p.id)).unit_price_amd), 4300);
  // above net cost: no tick needed, and none is recorded (an approver's own: applied at once)
  const fine = await propose("ceo", { product_id: p.id, unit_price_amd: 9000, confirm_below_net_cost: true });
  assert.equal(fine.data.applied, true);
  assert.equal((await proposal(fine.data.id)).below_net_cost_confirmed, false);
  // an approver's own below net cost: refused without the tick, and then NOTHING is saved; with it, applied and recorded
  const count = async () => (await pool.query("SELECT count(*)::int AS n FROM price_proposals WHERE product_id = $1", [p.id])).rows[0].n;
  const n = await count();
  const own = await propose("admin", { product_id: p.id, unit_price_amd: 4300 });
  assert.deepEqual([own.status, own.data.code], [400, "below_net_cost_unconfirmed"]);
  assert.equal(await count(), n, "no proposal left waiting");
  assert.equal(Number((await byId(p.id)).unit_price_amd), 9000);
  const ownTicked = await propose("admin", { product_id: p.id, unit_price_amd: 4300, confirm_below_net_cost: true });
  assert.deepEqual([ownTicked.status, ownTicked.data.applied], [201, true]);
  assert.deepEqual([(await proposal(ownTicked.data.id)).below_net_cost_confirmed, (await proposal(ownTicked.data.id)).decided_by], [true, people.admin.id]);
  assert.equal(Number((await byId(p.id)).unit_price_amd), 4300);
});

test("retail only when typed: a proposal without it leaves the retail price and its Excel sync alone", async () => {
  assert.equal((await sync([excelRow("R")])).status, 200);
  const p = await prow("R");
  const r = await propose("admin", { product_id: p.id, unit_price_amd: 10200 });
  assert.equal(r.data.applied, true, "admin's own: applied at once");
  const after = await prow("R");
  assert.deepEqual([Number(after.unit_price_amd), Number(after.retail_price_amd), after.prices_from_excel, after.retail_price_from_excel], [10200, 12000, false, true]);
  await sync([excelRow("R", { unit_price_amd: 10100, retail_price_amd: 12300 })]);
  const synced = await prow("R");
  assert.deepEqual([Number(synced.unit_price_amd), Number(synced.retail_price_amd)], [10200, 12300], "the base stays the app's, the retail price follows Excel");
});

test("which sync an approval stops: only the side that changes (a retail-only proposal leaves the other prices following Excel)", async () => {
  assert.equal((await sync([excelRow("RO")])).status, 200);
  const p = await prow("RO");
  const r = await propose("accountant", { product_id: p.id, unit_price_amd: 10000, retail_price_amd: 12900 });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal((await approve("ceo", r.data.id)).status, 200);
  const after = await prow("RO");
  assert.deepEqual([Number(after.retail_price_amd), after.prices_from_excel, after.retail_price_from_excel], [12900, true, false]);
  await sync([excelRow("RO", { unit_price_amd: 10400, retail_price_amd: 12100 })]);
  const synced = await prow("RO");
  assert.deepEqual([Number(synced.unit_price_amd), Number(synced.retail_price_amd)], [10400, 12900], "the base follows Excel, the retail price stays the app's");
});

test("an inactive product at approval: 409, nothing written", async () => {
  const p = await appProduct();
  const r = await propose("accountant", { product_id: p.id, unit_price_amd: 5800 });
  await pool.query("UPDATE products SET active = false WHERE id = $1", [p.id]);
  const refused = await approve("ceo", r.data.id);
  assert.deepEqual([refused.status, refused.data.code], [409, "inactive"]);
  assert.equal((await proposal(r.data.id)).status, "pending");
  assert.equal(Number((await byId(p.id)).unit_price_amd), 5000);
});

test("superseded or decided: the approvers' notifications of that proposal are marked read", async () => {
  const p = await appProduct();
  const a = await propose("accountant", { product_id: p.id, unit_price_amd: 5150 });
  const unread = async (id) => (await pool.query("SELECT user_id FROM notifications WHERE url = $1 AND read_at IS NULL AND type = 'approval_request'", [`/#/requests/price_proposal/${id}`])).rows.map((r) => r.user_id);
  assert.ok((await unread(a.data.id)).includes(people.ceo.id));
  const b = await propose("sales_director", { product_id: p.id, unit_price_amd: 5160 });
  assert.deepEqual(await unread(a.data.id), [], "superseded: nothing left to decide");
  assert.ok((await unread(b.data.id)).includes(people.admin.id));
  assert.equal((await reject("ceo", b.data.id, { reason: "no" })).status, 200);
  await wait(50);
  assert.deepEqual(await unread(b.data.id), [], "decided: closed for every approver");
});

test("an approval and a new proposal for the same product at the same moment: never a deadlock (500)", async () => {
  const p = await appProduct();
  for (let i = 0; i < 12; i += 1) {
    const r = await propose("accountant", { product_id: p.id, unit_price_amd: 6000 + i * 10 });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const [ok, next] = await Promise.all([approve("ceo", r.data.id), propose("sales_director", { product_id: p.id, unit_price_amd: 7000 + i * 10 })]);
    assert.ok([200, 409].includes(ok.status), `approve ${ok.status} ${JSON.stringify(ok.data)}`);
    assert.ok([201, 409].includes(next.status), `propose ${next.status} ${JSON.stringify(next.data)}`);
    // whatever is left waiting is rejected for the next round
    const left = (await pool.query("SELECT id FROM price_proposals WHERE product_id = $1 AND status = 'pending'", [p.id])).rows;
    for (const l of left) assert.equal((await reject("ceo", l.id, { reason: "next round" })).status, 200);
    if (ok.status === 409) assert.match(ok.data.code, /already_decided|prices_changed/);
  }
});

test("the product edit forms: an approved Bronze survives a rename from the admin sheet; a form opened before a price change gets 409", async () => {
  assert.equal((await sync([excelRow("ED")])).status, 200);
  const p = await prow("ED");
  assert.deepEqual([Number(p.unit_price_amd), Number(p.bronze_price_amd)], [10000, 9800]);
  const r = await propose("accountant", { product_id: p.id, unit_price_amd: 11000, bronze_price_amd: 10780 });
  assert.equal((await approve("ceo", r.data.id)).status, 200);
  const patch = (body) => apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie: cookies.admin, body });
  // the 1.679.0 admin sheet: Bronze = its single "standard" field, sent with every save (here a rename)
  const old = await patch({ name: `${RUN} Oil ED renamed`, unit_price_amd: 11000, bronze_price_amd: 11000 });
  assert.equal(old.status, 200, JSON.stringify(old.data));
  let now = await byId(p.id);
  assert.deepEqual([now.name, Number(now.unit_price_amd), Number(now.bronze_price_amd)], [`${RUN} Oil ED renamed`, 11000, 10780], "the approved Bronze is kept");
  // the 1.679.0 full card: the untouched Bronze field shows up as a changed base price
  assert.equal((await patch({ unit_price_amd: 10780 })).status, 200);
  assert.equal(Number((await byId(p.id)).unit_price_amd), 11000, "the base price is kept");
  // the new forms send only what changed, with the prices they loaded
  const seen = { unit: 11000, bronze: 10780, silver: 9500, gold: 9000, retail: 12000 };
  assert.equal((await patch({ name: `${RUN} Oil ED again` })).status, 200, "no price: no prices_seen needed");
  const ok = await patch({ silver_price_amd: 9600, prices_seen: seen });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  now = await byId(p.id);
  assert.deepEqual([Number(now.unit_price_amd), Number(now.bronze_price_amd), Number(now.silver_price_amd)], [11000, 10780, 9600]);
  // opened before that change: refused, nothing saved
  const stale = await patch({ gold_price_amd: 9100, name: `${RUN} Oil ED stale`, prices_seen: seen });
  assert.deepEqual([stale.status, stale.data.code], [409, "prices_changed"]);
  assert.match(stale.data.error, /reopen/);
  now = await byId(p.id);
  assert.deepEqual([Number(now.gold_price_amd), now.name], [9000, `${RUN} Oil ED again`]);
  // a product still following Excel: an old app's form is taken as before (its prices are locked anyway)
});

test("an app older than 1.680.0 is not shown price proposals: not in its list or badge, its card is 'not found'", async () => {
  const p = await appProduct();
  const r = await propose("accountant", { product_id: p.id, unit_price_amd: 5170 });
  const list = async (version) => (await apiRequest("/api/requests", { cookie: cookies.ceo, headers: version ? { "X-App-Version": version } : {} })).data.items.some((i) => i.kind === "price_proposal" && i.id === r.data.id);
  assert.equal(await list("1.679.0"), false);
  assert.equal(await list("1.680.0"), true);
  assert.equal(await list(null), true, "no header (the bot, scripts): everything");
  const badge = async (version) => (await apiRequest("/api/badges", { cookie: cookies.ceo, headers: { "X-App-Version": version } })).data.requests;
  assert.equal((await badge("1.680.0")) - (await badge("1.679.0")) >= 1, true);
  assert.equal((await apiRequest(`/api/requests/price_proposal/${r.data.id}`, { cookie: cookies.ceo, headers: { "X-App-Version": "1.679.0" } })).status, 404);
  assert.equal((await apiRequest(`/api/requests/price_proposal/${r.data.id}`, { cookie: cookies.ceo, headers: { "X-App-Version": "1.680.0" } })).status, 200);
});

// Two races (Codex review of #796): a write that read the product before another change committed must not overwrite that change.
// The first change holds the product's row lock while the second write starts, then commits.
async function holdingProduct(id, sql, params, during) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT 1 FROM products WHERE id = $1 FOR UPDATE", [id]);
    await c.query(sql, params);
    const pending = during();
    await wait(300);
    await c.query("COMMIT");
    return await pending;
  } finally {
    c.release();
  }
}

test("a product edit that read the prices before another price change committed: 409, the newer price kept", async () => {
  const p = await appProduct();
  const seen = { unit: 5000, bronze: 4900, silver: 4750, gold: 4500, retail: p.retail_price_amd === null ? null : Number(p.retail_price_amd) };
  const res = await holdingProduct(p.id, "UPDATE products SET bronze_price_amd = 7777 WHERE id = $1", [p.id], () =>
    apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie: cookies.admin, body: { silver_price_amd: 4800, prices_seen: seen } })
  );
  assert.deepEqual([res.status, res.data.code], [409, "prices_changed"], JSON.stringify(res.data));
  const now = await byId(p.id);
  assert.deepEqual([Number(now.bronze_price_amd), Number(now.silver_price_amd)], [7777, 4750]);
});

test("the tier-price switch turned on while an approval takes the product out of Excel's sync: the approved prices stay", async () => {
  assert.equal((await sync([excelRow("RC")])).status, 200);
  const p = await prow("RC");
  await pool.query("UPDATE products SET bronze_price_amd = 9700 WHERE id = $1", [p.id]); // differs from Excel's, so the switch would write it
  const changed = await holdingProduct(p.id, "UPDATE products SET prices_from_excel = false, bronze_price_amd = 10780 WHERE id = $1", [p.id], () =>
    applyExcelTierPricesTo(pool, { productIds: [p.id] })
  );
  assert.deepEqual(changed, []);
  const now = await byId(p.id);
  assert.deepEqual([now.prices_from_excel, Number(now.bronze_price_amd)], [false, 10780]);
});
