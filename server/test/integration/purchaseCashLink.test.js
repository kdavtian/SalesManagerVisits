// Plan step C6 (owner 2026-12-21): an extra cost of a purchase linked to the Cashflow row that paid it, typed once on either screen.
// "Paid now" on the purchase makes one linked expense row in the mapped category; "For purchase" on Cashflow makes the cost; a correction on
// either side changes both and replays the landed cost; EUR is written to Cashflow in AMD; delete asks (partner=delete removes both,
// unlink / no flag keeps the partner unlinked); Excel rows and rows already linked are refused; a retry makes one pair; both rights are
// needed; a change request on a linked row moves the cost only when approved. Made-up suppliers, products and figures; cleans up its rows.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createProduct, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";
import { mayLink, partnerMode, cashMoneyOfCost, costMoneyFromCash } from "../../src/money/purchaseCashLinkRules.js";
import { ROLES, canEditCashflow, canEditPurchaseCosts } from "../../src/shared/roles.js";
import { categoryForKind } from "../../src/money/purchaseCashLink.js";

const RUN = `C6T${process.pid}${Date.now() % 100000}`;
const SUPPLIER = `${RUN} Supplier`;
const TODAY = yerevanToday();
const cookies = {};
let account, oil, arrived, open; // the test's own Cashflow account; one arrived purchase (posted to the ledger) and one ordered
const cat = {};

const costsUrl = (inv, tail = "") => `/api/purchases/${inv}/costs${tail}`;
const addCost = (inv, body, role = "accountant") => apiRequest(costsUrl(inv), { method: "POST", cookie: cookies[role], body });
const cash = async (id) =>
  (await pool.query("SELECT id, amount::float8 AS amount, currency, fx_rate::float8 AS fx_rate, amount_amd::float8 AS amount_amd, category_id, account_id, entry_date::text AS date, origin FROM cash_entries WHERE id = $1", [id])).rows[0] ?? null;
const cost = async (id) =>
  (await pool.query("SELECT id, invoice_id, kind, amount::float8 AS amount, currency, rate::float8 AS rate, distribution, cash_entry_id FROM purchase_costs WHERE id = $1", [id])).rows[0] ?? null;
const avgOf = async (inv) => (await pool.query("SELECT avg_after::float8 AS a FROM product_cost_layers WHERE invoice_id = $1 ORDER BY line_no LIMIT 1", [inv])).rows[0]?.a ?? null;
const cashLog = async (id) => (await pool.query("SELECT action, note FROM cash_entry_log WHERE entry_id = $1 ORDER BY id", [id])).rows;
const purchaseLog = async (inv, action) => (await pool.query("SELECT details FROM purchase_log WHERE invoice_id = $1 AND action = $2 ORDER BY id", [inv, action])).rows;
const cashRow = (over = {}) => ({ date: TODAY, direction: "out", amount: 20000, currency: "AMD", account_id: account, category_id: cat.transportation, info: `${RUN} unloading`, ...over });
const insertRow = async ({ origin = "manual", amount = -15000, category = cat.transportation, date = TODAY } = {}) =>
  (await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, origin, info) VALUES ($1, $2, 'AMD', $2, $3, $4, $5, $6) RETURNING id",
    [date, amount, category, account, origin, `${RUN} row`]
  )).rows[0].id;

test.before(async () => {
  await startTestServer();
  for (const role of ["accountant", "operations_director", "ceo", "admin", "sales_director"]) cookies[role] = await loginAs((await createUser(role)).email);
  for (const n of ["transportation", "customs", "purchase", "office"]) {
    cat[n] = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = $1 AND NOT is_group", [n])).rows[0].id;
  }
  account = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`${RUN} Box`])).rows[0].id;
  oil = await createProduct({ unit: "4L" });
  await pool.query("UPDATE products SET landing_cost_amd = 5000, stock_qty = 0 WHERE id = $1", [oil.id]);
  const save = async (no, status) => {
    const r = await apiRequest("/api/purchases", {
      method: "POST", cookie: cookies.accountant,
      body: { invoice_no: `${RUN}-${no}`, invoice_date: TODAY, supplier_name: SUPPLIER, usd_rate: 400, status, lines: [{ product_id: oil.id, qty: 100, cost_usd: 12.5 }] },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.id;
  };
  arrived = await save("A", "arrived");
  open = await save("B", "ordered");
});
test.after(async () => {
  const ids = (await pool.query("SELECT id FROM purchase_invoices WHERE supplier_id IN (SELECT id FROM suppliers WHERE name = $1)", [SUPPLIER])).rows.map((r) => r.id);
  const entries = (await pool.query("SELECT id FROM cash_entries WHERE account_id = $1", [account])).rows.map((r) => r.id);
  await pool.query("DELETE FROM purchase_invoices WHERE id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM purchase_log WHERE invoice_id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM suppliers WHERE name = $1", [SUPPLIER]);
  await pool.query("DELETE FROM cash_entry_requests WHERE entry_id = ANY($1::int[])", [entries]);
  await pool.query("DELETE FROM cash_entry_log WHERE entry_id = ANY($1::int[])", [entries]);
  await pool.query("DELETE FROM cash_entries WHERE account_id = $1", [account]);
  await pool.query("DELETE FROM cash_accounts WHERE id = $1", [account]);
  await pool.query("DELETE FROM product_cost_avg_log WHERE product_id = $1", [oil.id]);
  await pool.query("DELETE FROM product_cost_openings WHERE product_id = $1", [oil.id]);
  await cleanupAll();
  await stopTestServer();
});

test("the rules: both rights needed (every role), no flag = unlink, EUR to AMD, the row's money back to the cost", () => {
  // no role has the Cashflow write right without the purchase-cost right today; the rule is the AND of both for every role
  for (const role of ROLES) assert.equal(mayLink(role), canEditCashflow(role) && canEditPurchaseCosts(role), role);
  assert.equal(mayLink("operations_director"), false, "purchase costs without the Cashflow write right");
  assert.equal(mayLink("accountant"), true);
  assert.equal(partnerMode(undefined), "unlink");
  assert.equal(partnerMode("DELETE"), "delete");
  assert.equal(partnerMode("both"), "unlink");
  assert.deepEqual(cashMoneyOfCost({ amount: 100, currency: "EUR", rate: 420.5 }), { currency: "AMD", amount: 42050, fx_rate: null, amount_amd: 42050 });
  assert.deepEqual(cashMoneyOfCost({ amount: 10, currency: "USD", rate: 390 }), { currency: "USD", amount: 10, fx_rate: 390, amount_amd: 3900 });
  assert.equal(costMoneyFromCash({ amount: -42050, currency: "AMD" }, { amount: 100, currency: "EUR", rate: 420.5 }), null, "unchanged EUR stays EUR");
  assert.deepEqual(costMoneyFromCash({ amount: -45000, currency: "AMD" }, { amount: 100, currency: "EUR", rate: 420.5 }), { amount: 45000, currency: "AMD", rate: null });
});

test("paid now from the purchase: one linked expense row, mapped category, negative AMD; a retry with the same client_ref makes one pair", async () => {
  const before = (await pool.query("SELECT count(*)::int AS n FROM cash_entries WHERE account_id = $1", [account])).rows[0].n;
  const avg0 = await avgOf(arrived);
  const body = { kind: "unloading", amount: 20000, currency: "AMD", client_ref: `${RUN}-paid-1`, paid: { mode: "now", account_id: account, date: TODAY } };
  const r = await addCost(arrived, body);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.ok(r.data.cash_entry_id, "the cost names its row");
  assert.equal(r.data.paid_account, `${RUN} Box`);
  const row = await cash(r.data.cash_entry_id);
  assert.deepEqual([row.amount, row.amount_amd, row.currency, row.category_id, row.origin, row.date], [-20000, -20000, "AMD", cat.transportation, "manual", TODAY]);
  const again = await addCost(arrived, body);
  assert.equal(again.status, 200, "a retry returns the cost it made");
  assert.equal(again.data.id, r.data.id);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cash_entries WHERE account_id = $1", [account])).rows[0].n, before + 1, "exactly one row");
  assert.ok((await avgOf(arrived)) > avg0, "the cost replayed the arrived purchase");
  assert.match((await cashLog(row.id))[0].note, /purchase .*-A/);
  // customs kinds go to Customs, documents to Purchase
  const c2 = await addCost(arrived, { kind: "broker", amount: 5000, currency: "AMD", paid: { mode: "now", account_id: account, date: TODAY } });
  assert.equal((await cash(c2.data.cash_entry_id)).category_id, cat.customs);
  const c3 = await addCost(arrived, { kind: "certificates", amount: 3000, currency: "AMD", paid: { mode: "now", account_id: account, date: TODAY } });
  assert.equal((await cash(c3.data.cash_entry_id)).category_id, cat.purchase);
});

test("EUR cost -> AMD Cashflow row (amount x rate); USD stays USD with its rate", async () => {
  const e = await addCost(open, { kind: "freight", amount: 1000, currency: "EUR", rate: 420.5, paid: { mode: "now", account_id: account, date: TODAY } });
  assert.equal(e.status, 201, JSON.stringify(e.data));
  const row = await cash(e.data.cash_entry_id);
  assert.deepEqual([row.amount, row.currency, row.amount_amd], [-420500, "AMD", -420500]);
  const u = await addCost(open, { kind: "freight", amount: 500, currency: "USD", rate: 390, paid: { mode: "now", account_id: account, date: TODAY } });
  const urow = await cash(u.data.cash_entry_id);
  assert.deepEqual([urow.amount, urow.currency, urow.fx_rate, urow.amount_amd], [-500, "USD", 390, -195000]);
});

test("For purchase on Cashflow: the row makes the cost (kind from the category), linked; a retry makes one pair; not for money in", async () => {
  const ref = `${RUN}-cf-1`;
  const body = { ...cashRow({ amount: 12000, category_id: cat.customs }), purchase: { invoice_id: arrived, client_ref: ref } };
  const r = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const c = await cost(r.data.cost_id);
  assert.deepEqual([c.invoice_id, c.kind, c.amount, c.currency, c.distribution, c.cash_entry_id], [arrived, "customs_duty", 12000, "AMD", "value", r.data.id]);
  const again = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body });
  assert.equal(again.status, 200);
  assert.deepEqual([again.data.id, again.data.cost_id], [r.data.id, r.data.cost_id]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM purchase_costs WHERE client_ref = $1", [ref])).rows[0].n, 1);
  const list = await apiRequest(`/api/cashflow/entries?q=${encodeURIComponent(`${RUN} unloading`)}`, { cookie: cookies.accountant });
  const shown = list.data.entries.find((x) => x.id === r.data.id);
  assert.deepEqual([shown.purchase_id, shown.purchase_kind, shown.purchase_no], [arrived, "customs_duty", `${RUN}-A`], "the list says which purchase it paid");
  const kindPick = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body: { ...cashRow({ amount: 3300, info: `${RUN} other` }), purchase: { invoice_id: open, kind: "storage" } } });
  assert.equal((await cost(kindPick.data.cost_id)).kind, "storage", "the person's kind wins");
  const notGoods = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body: { ...cashRow({ category_id: cat.office, amount: 1234 }), purchase: { invoice_id: arrived } } });
  assert.equal(notGoods.status, 400);
  const income = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body: { ...cashRow({ direction: "in", amount: 1235 }), purchase: { invoice_id: arrived } } });
  assert.equal(income.status, 400);
  const meta = await apiRequest("/api/cashflow/meta", { cookie: cookies.accountant });
  assert.ok(meta.data.purchase_link.category_ids.includes(cat.transportation));
  assert.equal(meta.data.purchase_link.default_kind[cat.customs], "customs_duty");
  assert.equal(meta.data.purchase_link.can_link, true);
  const picker = await apiRequest(`/api/cashflow/purchase-link/purchases?q=${encodeURIComponent(`${RUN}-A`)}`, { cookie: cookies.accountant });
  assert.deepEqual(picker.data.purchases.map((p) => p.id), [arrived]);
});

test("a correction on either side updates both and replays the landed cost; both histories say so", async () => {
  const add = await addCost(arrived, { kind: "unloading", amount: 20000, currency: "AMD", paid: { mode: "now", account_id: account, date: TODAY } });
  const entryId = add.data.cash_entry_id;
  const costId = add.data.id;
  const avg1 = await avgOf(arrived);
  // purchase side: 20,000 -> 22,000
  const p = await apiRequest(costsUrl(arrived, `/${costId}`), { method: "PATCH", cookie: cookies.accountant, body: { amount: 22000 } });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.equal((await cash(entryId)).amount, -22000);
  const avg2 = await avgOf(arrived);
  assert.ok(avg2 > avg1, `average moved ${avg1} -> ${avg2}`);
  assert.ok((await cashLog(entryId)).some((l) => l.action === "update" && /cost changed/.test(l.note)));
  // cashflow side: 22,000 -> 18,000 (the date, account, note stay the row's own)
  const c = await apiRequest(`/api/cashflow/entries/${entryId}`, { method: "PUT", cookie: cookies.accountant, body: cashRow({ amount: 18000 }) });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.equal((await cost(costId)).amount, 18000);
  const avg3 = await avgOf(arrived);
  assert.ok(avg3 < avg2, `average moved back ${avg2} -> ${avg3}`);
  const edits = await purchaseLog(arrived, "cost_edit");
  assert.ok(edits.some((g) => g.details.link?.how === "cash_changed" && g.details.link.cash_entry_id === entryId), "the purchase history names the Cashflow row");
  // a linked row stays money out
  assert.equal((await apiRequest(`/api/cashflow/entries/${entryId}`, { method: "PUT", cookie: cookies.accountant, body: cashRow({ direction: "in", amount: 18000 }) })).status, 409);
  // the cost's kind / note alone does not touch the row
  const before = await cash(entryId);
  await apiRequest(costsUrl(arrived, `/${costId}`), { method: "PATCH", cookie: cookies.accountant, body: { note: "dock B" } });
  assert.deepEqual(await cash(entryId), before);
});

test("delete: partner=delete removes both, partner=unlink and no flag keep the partner unlinked (from either side)", async () => {
  const mk = async () => (await addCost(open, { kind: "storage", amount: 7000, currency: "AMD", paid: { mode: "now", account_id: account, date: TODAY } })).data;
  // purchase side
  let x = await mk();
  assert.equal((await apiRequest(costsUrl(open, `/${x.id}?partner=delete`), { method: "DELETE", cookie: cookies.accountant })).status, 204);
  assert.equal(await cash(x.cash_entry_id), null, "both gone");
  x = await mk();
  assert.equal((await apiRequest(costsUrl(open, `/${x.id}?partner=unlink`), { method: "DELETE", cookie: cookies.accountant })).status, 204);
  assert.ok(await cash(x.cash_entry_id), "the row stays");
  assert.ok((await cashLog(x.cash_entry_id)).some((l) => /unlinked/.test(l.note ?? "")));
  x = await mk();
  assert.equal((await apiRequest(costsUrl(open, `/${x.id}`), { method: "DELETE", cookie: cookies.accountant })).status, 204, "an old client");
  assert.ok(await cash(x.cash_entry_id), "no flag = unlink only");
  // cashflow side
  x = await mk();
  assert.equal((await apiRequest(`/api/cashflow/entries/${x.cash_entry_id}?partner=delete`, { method: "DELETE", cookie: cookies.accountant })).status, 200);
  assert.equal(await cost(x.id), null, "both gone");
  assert.ok((await purchaseLog(open, "cost_delete")).some((g) => g.details.link?.how === "deleted_both"));
  x = await mk();
  assert.equal((await apiRequest(`/api/cashflow/entries/${x.cash_entry_id}`, { method: "DELETE", cookie: cookies.accountant })).status, 200);
  const kept = await cost(x.id);
  assert.ok(kept, "the cost stays");
  assert.equal(kept.cash_entry_id, null, "unpaid now");
  x = await mk();
  assert.equal((await apiRequest(`/api/cashflow/entries/${x.cash_entry_id}?partner=unlink`, { method: "DELETE", cookie: cookies.accountant })).status, 200);
  assert.equal((await cost(x.id)).cash_entry_id, null);
});

test("link an existing row: candidates are unlinked app rows; an Excel row or an already linked row is a 409; unlink with paid none", async () => {
  const free = await insertRow({ amount: -15000 });
  const excel = await insertRow({ origin: "excel", amount: -15000 });
  const office = await insertRow({ amount: -15000, category: cat.office });
  const far = await insertRow({ amount: -15000, date: "2020-01-01" });
  const cand = await apiRequest(costsUrl(arrived, "/cash-candidates?amount_amd=15000"), { cookie: cookies.accountant });
  assert.equal(cand.status, 200, JSON.stringify(cand.data));
  const ids = cand.data.entries.map((e) => e.id);
  assert.ok(ids.includes(free));
  for (const no of [excel, office, far]) assert.ok(!ids.includes(no), `row ${no} is not offered`);
  assert.equal(ids[0], free, "closest amount first");
  const ex = await addCost(arrived, { kind: "freight", amount: 15000, currency: "AMD", paid: { mode: "link", cash_entry_id: excel } });
  assert.equal(ex.status, 409);
  assert.equal(ex.data.code, "excel_row");
  const ok = await addCost(arrived, { kind: "freight", amount: 14000, currency: "AMD", paid: { mode: "link", cash_entry_id: free } });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.amount, 15000, "the row is what was paid");
  assert.equal((await cash(free)).amount, -15000, "the row did not change");
  const twice = await addCost(arrived, { kind: "storage", amount: 15000, currency: "AMD", paid: { mode: "link", cash_entry_id: free } });
  assert.equal(twice.status, 409);
  assert.equal(twice.data.code, "already_linked");
  const un = await apiRequest(costsUrl(arrived, `/${ok.data.id}`), { method: "PATCH", cookie: cookies.accountant, body: { paid: { mode: "none" } } });
  assert.equal(un.status, 200);
  assert.equal(un.data.cash_entry_id, null);
  assert.ok(await cash(free), "unlink keeps the row");
  // pay an unpaid cost later, from its edit sheet: Excel holds the same movement (the Excel row above), so it asks first
  const twin = await apiRequest(costsUrl(arrived, `/${ok.data.id}`), { method: "PATCH", cookie: cookies.accountant, body: { paid: { mode: "now", account_id: account, date: TODAY } } });
  assert.equal(twin.status, 409);
  assert.equal(twin.data.code, "excel_twin");
  assert.equal((await cost(ok.data.id)).cash_entry_id, null, "nothing written on the question");
  const later = await apiRequest(costsUrl(arrived, `/${ok.data.id}`), { method: "PATCH", cookie: cookies.accountant, body: { paid: { mode: "now", account_id: account, date: TODAY, confirm_twin: true } } });
  assert.equal(later.status, 200, JSON.stringify(later.data));
  assert.equal((await cash(later.data.cash_entry_id)).amount, -15000);
});

test("permissions: both rights needed on the server; missing either is a 403 and nothing is written", async () => {
  const n = async () => (await pool.query("SELECT count(*)::int AS n FROM cash_entries WHERE account_id = $1", [account])).rows[0].n;
  const before = await n();
  // the operations director types purchase costs but has no Cashflow write right
  const od = await addCost(arrived, { kind: "unloading", amount: 1000, currency: "AMD", paid: { mode: "now", account_id: account, date: TODAY } }, "operations_director");
  assert.equal(od.status, 403);
  assert.equal((await apiRequest(costsUrl(arrived, "/cash-candidates"), { cookie: cookies.operations_director })).status, 403);
  const plain = await addCost(arrived, { kind: "unloading", amount: 1000, currency: "AMD" }, "operations_director");
  assert.equal(plain.status, 201, "a not-paid cost as before");
  assert.equal((await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.operations_director, body: { ...cashRow(), purchase: { invoice_id: arrived } } })).status, 403);
  assert.equal((await apiRequest("/api/cashflow/purchase-link/purchases", { cookie: cookies.operations_director })).status, 403);
  assert.equal((await apiRequest("/api/cashflow/meta", { cookie: cookies.operations_director })).data.purchase_link.can_link, false);
  // the sales director sees purchases, has neither right
  assert.equal((await addCost(arrived, { kind: "unloading", amount: 1000, currency: "AMD", paid: { mode: "now", account_id: account, date: TODAY } }, "sales_director")).status, 403);
  // a linked cost's money changed by someone without the cash right: 403, nothing moved
  const linked = (await addCost(arrived, { kind: "unloading", amount: 2500, currency: "AMD", paid: { mode: "now", account_id: account, date: TODAY } })).data;
  const odEdit = await apiRequest(costsUrl(arrived, `/${linked.id}`), { method: "PATCH", cookie: cookies.operations_director, body: { amount: 2600 } });
  assert.equal(odEdit.status, 403);
  assert.equal((await cost(linked.id)).amount, 2500);
  assert.equal((await cash(linked.cash_entry_id)).amount, -2500);
  // partner=delete from the purchase without the cash right: 403
  assert.equal((await apiRequest(costsUrl(arrived, `/${linked.id}?partner=delete`), { method: "DELETE", cookie: cookies.operations_director })).status, 403);
  assert.equal(await n(), before + 1, "only the accountant's row was written");
});

test("an older linked row: the accountant's edit goes through a request; the cost changes only when management approves", async () => {
  const add = (await addCost(arrived, { kind: "local_transport", amount: 9000, currency: "AMD", paid: { mode: "now", account_id: account, date: TODAY } })).data;
  await pool.query("UPDATE cash_entries SET created_at = now() - interval '10 days', updated_at = now() - interval '10 days' WHERE id = $1", [add.cash_entry_id]);
  // the purchase side cannot go around the request: 409 needs_request, nothing changed
  const direct = await apiRequest(costsUrl(arrived, `/${add.id}`), { method: "PATCH", cookie: cookies.accountant, body: { amount: 9500 } });
  assert.equal(direct.status, 409);
  assert.equal(direct.data.code, "needs_request");
  assert.equal((await cost(add.id)).amount, 9000);
  const req = await apiRequest(`/api/cashflow/entries/${add.cash_entry_id}/requests`, { method: "POST", cookie: cookies.accountant, body: { action: "update", data: cashRow({ amount: 9900, category_id: cat.transportation }), reason: "receipt said 9,900" } });
  assert.equal(req.status, 201, JSON.stringify(req.data));
  assert.equal((await cost(add.id)).amount, 9000, "waiting: the cost has not moved");
  const avgBefore = await avgOf(arrived);
  const ok = await apiRequest(`/api/cashflow/requests/${req.data.id}/approve`, { method: "POST", cookie: cookies.ceo, body: {} });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await cash(add.cash_entry_id)).amount, -9900);
  assert.equal((await cost(add.id)).amount, 9900, "approved: the cost follows");
  assert.ok((await avgOf(arrived)) > avgBefore, "and the landed cost replayed");
  // a rejected request changes nothing
  const req2 = await apiRequest(`/api/cashflow/entries/${add.cash_entry_id}/requests`, { method: "POST", cookie: cookies.accountant, body: { action: "update", data: cashRow({ amount: 1 }), reason: "typo" } });
  assert.equal((await apiRequest(`/api/cashflow/requests/${req2.data.id}/reject`, { method: "POST", cookie: cookies.ceo, body: { reason: "no" } })).status, 200);
  assert.equal((await cost(add.id)).amount, 9900);
  // a delete request with "Delete both", approved: both go
  const req3 = await apiRequest(`/api/cashflow/entries/${add.cash_entry_id}/requests`, { method: "POST", cookie: cookies.accountant, body: { action: "delete", partner: "delete", reason: "double" } });
  assert.equal(req3.status, 201);
  assert.ok(await cost(add.id), "still there while waiting");
  assert.equal((await apiRequest(`/api/cashflow/requests/${req3.data.id}/approve`, { method: "POST", cookie: cookies.ceo, body: {} })).status, 200);
  assert.equal(await cash(add.cash_entry_id), null);
  assert.equal(await cost(add.id), null);
});

// ---- independent review of C6 (N1-N7) ---------------------------------------------------------------------------------------------------

// another session links `rowId` to a cost of `inv` the way "Link a Cashflow row" does (purchase, then the row, locked), and keeps the
// locks until release(); meanwhile the request under test reads the row unlinked and waits for the row's lock
async function linkInAnotherSession(inv, rowId) {
  const other = await pool.connect();
  await other.query("BEGIN");
  await other.query("SELECT id FROM purchase_invoices WHERE id = $1 FOR UPDATE", [inv]);
  const { rows: [r] } = await other.query("SELECT amount::float8 AS amount FROM cash_entries WHERE id = $1 FOR UPDATE", [rowId]);
  const { rows: [c] } = await other.query(
    "INSERT INTO purchase_costs (invoice_id, kind, amount, currency, distribution, cash_entry_id) VALUES ($1, 'storage', $2, 'AMD', 'value', $3) RETURNING id",
    [inv, Math.abs(r.amount), rowId]
  );
  return {
    costId: c.id,
    release: async () => {
      await other.query("COMMIT");
      other.release();
    },
  };
}
const waitForLockWait = async () => {
  for (let i = 0; i < 100; i++) {
    const { rows: [w] } = await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()");
    if (w.n > 0) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("the request never waited for the row");
};

test("N1: a row linked while a Cashflow edit waits for it: the edit runs again on the linked path, both sides stay equal", async () => {
  const rowId = await insertRow({ amount: -14000 });
  const other = await linkInAnotherSession(open, rowId);
  const put = apiRequest(`/api/cashflow/entries/${rowId}`, { method: "PUT", cookie: cookies.accountant, body: cashRow({ amount: 17000, info: `${RUN} raced` }) });
  await waitForLockWait();
  await other.release();
  const r = await put;
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await cash(rowId)).amount, -17000);
  assert.equal((await cost(other.costId)).amount, 17000, "the cost followed the edit made after it was linked");
  assert.ok((await cashLog(rowId)).some((l) => /cost follows/.test(l.note ?? "")), "the second run took the linked path");
});

test("N4: an approved request on a row linked meanwhile runs again (retry) and moves the cost too", async () => {
  const rowId = await insertRow({ amount: -6000 });
  await pool.query("UPDATE cash_entries SET created_at = now() - interval '10 days', updated_at = now() - interval '10 days' WHERE id = $1", [rowId]);
  const req = await apiRequest(`/api/cashflow/entries/${rowId}/requests`, { method: "POST", cookie: cookies.accountant, body: { action: "update", data: cashRow({ amount: 6600 }), reason: "receipt" } });
  assert.equal(req.status, 201, JSON.stringify(req.data));
  const other = await linkInAnotherSession(open, rowId);
  const approve = apiRequest(`/api/cashflow/requests/${req.data.id}/approve`, { method: "POST", cookie: cookies.ceo, body: {} });
  await waitForLockWait();
  await other.release();
  const r = await approve;
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await cash(rowId)).amount, -6600);
  assert.equal((await cost(other.costId)).amount, 6600);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM cash_entry_log WHERE entry_id = $1 AND action = 'approve'", [rowId])).rows[0].n, 1, "approved once");
});

test("N2: the category of a kind is always a leaf under Goods & import (a same-name category or alias elsewhere is not picked)", async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [office] } = await client.query("SELECT parent_id FROM cash_categories WHERE id = $1", [cat.office]);
    // Customs moved out of the group, and its name pointing at Office: neither may be picked
    await client.query("UPDATE cash_categories SET parent_id = $2 WHERE id = $1", [cat.customs, office.parent_id]);
    await client.query("INSERT INTO cash_category_aliases (name, category_id) VALUES ('customs', $1) ON CONFLICT (name) DO UPDATE SET category_id = EXCLUDED.category_id", [cat.office]);
    const picked = await categoryForKind(client, "broker");
    assert.ok(picked, "a fallback leaf of Goods & import");
    assert.notEqual(picked, cat.customs);
    assert.notEqual(picked, cat.office);
    const { rowCount } = await client.query(
      "SELECT 1 FROM cash_categories c JOIN cash_categories g ON g.id = c.parent_id WHERE c.id = $1 AND lower(g.name) = 'goods & import'",
      [picked]
    );
    assert.equal(rowCount, 1);
    assert.equal(await categoryForKind(client, "freight"), cat.transportation, "the mapped leaf when it is in the group");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("N3: deleting a purchase keeps its paid Cashflow rows, unlinked, with a history line on each", async () => {
  const r = await apiRequest("/api/purchases", {
    method: "POST", cookie: cookies.accountant,
    body: { invoice_no: `${RUN}-D`, invoice_date: TODAY, supplier_name: SUPPLIER, usd_rate: 400, status: "ordered", lines: [{ product_id: oil.id, qty: 5, cost_usd: 10 }] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const inv = r.data.id;
  const paid = await addCost(inv, { kind: "freight", amount: 7700, currency: "AMD", paid: { mode: "now", account_id: account, date: TODAY } });
  assert.equal(paid.status, 201, JSON.stringify(paid.data));
  const del = await apiRequest(`/api/purchases/${inv}`, { method: "DELETE", cookie: cookies.ceo });
  assert.equal(del.status, 204);
  assert.equal((await cash(paid.data.cash_entry_id)).amount, -7700, "the money was really paid: the row stays");
  const log = await cashLog(paid.data.cash_entry_id);
  assert.match(log.at(-1).note, new RegExp(`unlinked: purchase deleted · purchase ${RUN}-D`));
  assert.equal((await purchaseLog(inv, "delete"))[0].details.cash_rows_unlinked, 1);
  await pool.query("DELETE FROM purchase_log WHERE invoice_id = $1", [inv]);
});

test("N5: a linked row stays under Goods & import: a Cashflow edit or a category move / rename / removal out of the group is a 409", async () => {
  const linked = (await addCost(open, { kind: "unloading", amount: 4100, currency: "AMD", paid: { mode: "now", account_id: account, date: TODAY } })).data;
  const put = await apiRequest(`/api/cashflow/entries/${linked.cash_entry_id}`, { method: "PUT", cookie: cookies.accountant, body: cashRow({ amount: 4100, category_id: cat.office }) });
  assert.equal(put.status, 409);
  assert.equal(put.data.code, "not_goods");
  assert.equal((await cash(linked.cash_entry_id)).category_id, cat.transportation, "unchanged");
  const { rows: [officeParent] } = await pool.query("SELECT parent_id FROM cash_categories WHERE id = $1", [cat.office]);
  const { rows: [goods] } = await pool.query("SELECT parent_id AS id FROM cash_categories WHERE id = $1", [cat.transportation]);
  const move = await apiRequest(`/api/cashflow/categories/${cat.transportation}`, { method: "PATCH", cookie: cookies.ceo, body: { parent_id: officeParent.parent_id } });
  assert.equal(move.status, 409, JSON.stringify(move.data));
  assert.equal(move.data.code, "linked_rows");
  assert.ok(move.data.rows >= 1);
  const rename = await apiRequest(`/api/cashflow/categories/${goods.id}`, { method: "PATCH", cookie: cookies.ceo, body: { name: `${RUN} Goods` } });
  assert.equal(rename.status, 409);
  const remove = await apiRequest(`/api/cashflow/categories/${cat.transportation}?move_to=${cat.office}`, { method: "DELETE", cookie: cookies.ceo });
  assert.equal(remove.status, 409);
  assert.equal((await pool.query("SELECT parent_id FROM cash_categories WHERE id = $1", [cat.transportation])).rows[0].parent_id, goods.id, "still in the group");
  // the leaf kept in the group (same parent) is still saved
  const note = await apiRequest(`/api/cashflow/categories/${cat.transportation}`, { method: "PATCH", cookie: cookies.ceo, body: { parent_id: goods.id } });
  assert.equal(note.status, 200, JSON.stringify(note.data));
});

test("N6: who does not see Cashflow reads the costs without how they were paid", async () => {
  const sd = await apiRequest(costsUrl(arrived), { cookie: cookies.sales_director });
  assert.equal(sd.status, 200, JSON.stringify(sd.data));
  assert.ok(sd.data.costs.length > 0);
  for (const c of sd.data.costs) for (const k of ["cash_entry_id", "paid_account", "paid_date"]) assert.ok(!(k in c), `${k} left out`);
  const preview = await apiRequest(`/api/purchases/${arrived}/landed-preview`, { cookie: cookies.sales_director });
  for (const c of preview.data.costs) assert.ok(!("cash_entry_id" in c) && !("paid_account" in c));
  const acc = await apiRequest(costsUrl(arrived), { cookie: cookies.accountant });
  assert.ok(acc.data.costs.some((c) => c.cash_entry_id && c.paid_account), "the accountant still sees them");
});

test("N7: a retry of For purchase after its row was unlinked or deleted is a 409 cash_gone, not a 200 without a row", async () => {
  const ref = `${RUN}-cf-gone`;
  const body = { ...cashRow({ amount: 2200, info: `${RUN} gone` }), purchase: { invoice_id: open, client_ref: ref } };
  const r = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal((await apiRequest(`/api/cashflow/entries/${r.data.id}`, { method: "DELETE", cookie: cookies.accountant })).status, 200, "no flag: unlink, the cost stays");
  const again = await apiRequest("/api/cashflow/entries", { method: "POST", cookie: cookies.accountant, body });
  assert.equal(again.status, 409, JSON.stringify(again.data));
  assert.equal(again.data.code, "cash_gone");
  assert.equal((await cost(r.data.cost_id)).cash_entry_id, null);
});
