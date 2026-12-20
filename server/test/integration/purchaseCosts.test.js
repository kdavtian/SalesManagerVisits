// Plan step C1 (owner 2026-12-20): the extra costs of a purchase (freight, customs, excise, import VAT ...) typed on it, who may type and
// read them, the history, and the landed-cost preview whose shares add up to every typed total to the last dram. No product cost changes.
// Made-up suppliers and products only; cleans up its own rows (not isolated).
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createProduct, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const SUPPLIER = `C1 Test Supplier ${Date.now()}`;
const cookies = {};
let invoiceId, oilLine, drumLine, oil, drum, stand;
test.before(async () => {
  await startTestServer();
  for (const role of ["accountant", "operations_director", "ceo", "admin", "sales_director", "sales_manager", "warehouse_manager"]) {
    cookies[role] = await loginAs((await createUser(role)).email);
  }
  oil = await createProduct({ unit: "4L" });
  drum = await createProduct({ unit: "208L" });
  stand = await createProduct({ unit: "pcs" });
  // the 4 L oil has its box weight (4 bottles, 15.2 kg); the drum only its litres (estimated weight); the stand neither
  await pool.query("UPDATE products SET pack_netto_kg = 15.2, items_per_pack = 4, size_l = 4 WHERE id = $1", [oil.id]);
  const r = await apiRequest("/api/purchases", {
    method: "POST", cookie: cookies.accountant,
    body: { invoice_no: "C1-1", invoice_date: "2026-12-01", supplier_name: SUPPLIER, usd_rate: 400, lines: [{ product_id: oil.id, qty: 100, cost_usd: 12.5 }, { product_id: drum.id, qty: 2, cost_usd: 700 }, { product_id: stand.id, qty: 1, cost_usd: 50 }] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  invoiceId = r.data.id;
  [oilLine, drumLine] = r.data.lines;
});
test.after(async () => {
  await pool.query("DELETE FROM purchase_invoices WHERE supplier_id IN (SELECT id FROM suppliers WHERE name = $1)", [SUPPLIER]);
  await pool.query("DELETE FROM purchase_log WHERE invoice_id = $1", [invoiceId]);
  await pool.query("DELETE FROM suppliers WHERE name = $1", [SUPPLIER]);
  await cleanupAll();
  await stopTestServer();
});

const costs = (cookie, method = "GET", body, path = "") => apiRequest(`/api/purchases/${invoiceId}/costs${path}`, { method, cookie, body });

test("who may: the accountant, operations director, CEO and admin type; the sales director only reads; a rep and the warehouse nothing", async () => {
  const body = { kind: "bank_fee", amount: 1000, currency: "AMD" };
  for (const role of ["accountant", "operations_director", "ceo", "admin"]) {
    const r = await costs(cookies[role], "POST", { ...body, note: role });
    assert.equal(r.status, 201, `${role}: ${JSON.stringify(r.data)}`);
    assert.equal((await costs(cookies[role], "DELETE", undefined, `/${r.data.id}`)).status, 204, `${role} removes`);
  }
  assert.equal((await costs(cookies.sales_director, "POST", body)).status, 403);
  assert.equal((await costs(cookies.sales_director)).status, 200, "the sales director sees the purchases and their costs");
  assert.equal((await apiRequest(`/api/purchases/${invoiceId}/landed-preview`, { cookie: cookies.sales_director })).status, 200);
  for (const role of ["sales_manager", "warehouse_manager"]) {
    assert.equal((await costs(cookies[role])).status, 403, `${role} reads nothing`);
    assert.equal((await costs(cookies[role], "POST", body)).status, 403, `${role} types nothing`);
    assert.equal((await apiRequest(`/api/purchases/${invoiceId}/landed-preview`, { cookie: cookies[role] })).status, 403);
  }
});

test("validation: 400 with the field; 404 for a purchase or cost that does not exist", async () => {
  const bad = [
    [{ kind: "taxi", amount: 10 }, "kind"],
    [{ kind: "freight", amount: 0 }, "amount"],
    [{ kind: "freight", amount: "ten" }, "amount"],
    [{ kind: "freight", amount: 10, currency: "USD" }, "rate"],
    [{ kind: "freight", amount: 10, currency: "GBP", rate: 500 }, "currency"],
    [{ kind: "freight", amount: 10, distribution: "volume" }, "distribution"],
  ];
  for (const [body, field] of bad) {
    const r = await costs(cookies.accountant, "POST", body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.data.field, field);
  }
  assert.equal((await apiRequest("/api/purchases/999999999/costs", { method: "POST", cookie: cookies.accountant, body: { kind: "freight", amount: 10 } })).status, 404);
  assert.equal((await apiRequest("/api/purchases/999999999/landed-preview", { cookie: cookies.accountant })).status, 404);
  assert.equal((await costs(cookies.accountant, "PATCH", { amount: 5 }, "/999999999")).status, 404);
  assert.equal((await costs(cookies.accountant, "DELETE", undefined, "/999999999")).status, 404);
  // checked after rounding to what the columns keep (a value that rounds to 0 used to be a 500), and the AMD it makes is 1 .. 1e13
  for (const [body, field] of [
    [{ kind: "freight", amount: 0.004 }, "amount"],
    [{ kind: "freight", amount: 0.4 }, "amount"],
    [{ kind: "freight", amount: 10, currency: "USD", rate: 0.00004 }, "rate"],
    [{ kind: "freight", amount: 1e11, currency: "USD", rate: 400 }, "amount"],
  ]) {
    const r = await costs(cookies.accountant, "POST", body);
    assert.equal(r.status, 400, `${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.data)}`);
    assert.equal(r.data.field, field);
  }
});

test("a typed \"150,000\" is 150,000 dr, not 150; one client_ref on two purchases at once: one saved, the other a coded 409", async () => {
  const r = await costs(cookies.accountant, "POST", { kind: "unloading", amount: "150,000", currency: "AMD" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.amount, 150000);
  assert.equal((await costs(cookies.accountant, "DELETE", undefined, `/${r.data.id}`)).status, 204);
  const other = await apiRequest("/api/purchases", {
    method: "POST", cookie: cookies.accountant,
    body: { invoice_no: "C1-2", invoice_date: "2026-12-02", supplier_name: SUPPLIER, usd_rate: 400, lines: [{ product_id: oil.id, qty: 1, cost_usd: 1 }] },
  });
  const ref = `c1-race-${Date.now()}`;
  const [a, b] = await Promise.all(
    [invoiceId, other.data.id].map((id) => apiRequest(`/api/purchases/${id}/costs`, { method: "POST", cookie: cookies.accountant, body: { kind: "broker", amount: 1000, client_ref: ref } }))
  );
  assert.deepEqual([a.status, b.status].sort(), [201, 409], `${a.status} ${b.status}`);
  assert.equal([a, b].find((x) => x.status === 409).data.code, "client_ref_used");
  const won = [a, b].find((x) => x.status === 201).data;
  await apiRequest(`/api/purchases/${won.invoice_id}/costs/${won.id}`, { method: "DELETE", cookie: cookies.accountant });
});

test("add -> preview: shares add up to every typed total; landed per unit; a retry with the same client_ref makes no second cost", async () => {
  const add = (body) => costs(cookies.accountant, "POST", body);
  const freight = await add({ kind: "freight", amount: 1500, currency: "USD", rate: 398.5, client_ref: `c1-${invoiceId}-freight` });
  assert.equal(freight.status, 201, JSON.stringify(freight.data));
  assert.equal(freight.data.distribution, "weight", "freight: by weight by default");
  const again = await add({ kind: "freight", amount: 1500, currency: "USD", rate: 398.5, client_ref: `c1-${invoiceId}-freight` });
  assert.equal(again.status, 200);
  assert.equal(again.data.id, freight.data.id);
  const duty = await add({ kind: "customs_duty", amount: 123457, currency: "AMD" });
  assert.equal(duty.data.distribution, "value");
  const vat = await add({ kind: "import_vat", amount: 211111, currency: "AMD", note: "declaration 1" });
  const excise = await add({ kind: "excise", amount: 99999, currency: "AMD" });
  assert.equal(excise.data.distribution, "weight");
  assert.equal(vat.data.created_by_name !== undefined, true);
  const list = (await costs(cookies.accountant)).data.costs;
  assert.equal(list.length, 4);

  const p = (await apiRequest(`/api/purchases/${invoiceId}/landed-preview`, { cookie: cookies.accountant })).data;
  assert.equal(p.include_import_vat, true, "owner 2026-12-20: import VAT is in the landed cost");
  for (const c of p.costs) {
    const sum = p.lines.reduce((a, l) => a + l.shares[c.id], 0);
    const amd = c.currency === "AMD" ? Math.round(c.amount) : Math.round(c.amount * c.rate);
    assert.equal(sum, amd, `${c.kind}: the shares add up to the typed total`);
  }
  const oilRow = p.lines.find((l) => l.id === oilLine.id);
  const drumRow = p.lines.find((l) => l.id === drumLine.id);
  const standRow = p.lines.find((l) => l.product_id === stand.id);
  assert.equal(oilRow.weight_source, "product");
  assert.equal(oilRow.weight_kg, 380, "15.2 kg a box of 4 x 100 pieces");
  assert.equal(drumRow.weight_source, "estimate", "208 L x 0.9 x 2");
  assert.equal(drumRow.weight_kg, 374.4);
  assert.equal(standRow.weight_source, null);
  // no weight: its share of the freight is taken by value, never left on the weighed lines (review 2026-12-20)
  assert.ok(standRow.parts.freight > 0, "an unweighed line still carries freight");
  assert.equal(p.costs.find((c) => c.kind === "freight").partial_fallback, 1);
  assert.equal(p.costs.find((c) => c.kind === "customs_duty").partial_fallback, 0);
  assert.equal(p.weight_unknown_lines, 1);
  assert.equal(oilRow.supplier_unit_amd, 5000);
  assert.equal(oilRow.landed_unit_amd, Math.round(((oilRow.supplier_amd + oilRow.extra_amd) / 100) * 100) / 100);
  assert.ok(oilRow.parts.import_vat > 0);
  // the product's own landing cost did not move (C1 changes no cost)
  const { rows: [prod] } = await pool.query("SELECT landing_cost_amd FROM products WHERE id = $1", [oil.id]);
  assert.equal(prod.landing_cost_amd, null);
});

test("edit and delete are logged with who and before -> after; a line weight typed on the purchase survives an edit of the purchase", async () => {
  const list = (await costs(cookies.accountant)).data.costs;
  const duty = list.find((c) => c.kind === "customs_duty");
  const ed = await costs(cookies.ceo, "PATCH", { amount: 150000, distribution: "qty" }, `/${duty.id}`);
  assert.equal(ed.status, 200, JSON.stringify(ed.data));
  assert.equal(ed.data.amount, 150000);
  assert.equal(ed.data.distribution, "qty");
  assert.equal(ed.data.kind, "customs_duty", "fields not sent stay");
  assert.ok(ed.data.updated_by_name);
  assert.equal((await costs(cookies.ceo, "PATCH", { currency: "EUR" }, `/${duty.id}`)).status, 400, "a foreign currency needs its rate");
  const excise = list.find((c) => c.kind === "excise");
  assert.equal((await costs(cookies.admin, "DELETE", undefined, `/${excise.id}`)).status, 204);
  assert.equal((await costs(cookies.admin, "DELETE", undefined, `/${excise.id}`)).status, 404);
  const { rows: log } = await pool.query("SELECT action, details FROM purchase_log WHERE invoice_id = $1 AND action LIKE 'cost_%' ORDER BY id", [invoiceId]);
  const edit = log.find((g) => g.action === "cost_edit");
  assert.equal(edit.details.before.amount, 123457);
  assert.equal(edit.details.after.amount, 150000);
  assert.equal(log.at(-1).action, "cost_delete");
  assert.equal(log.at(-1).details.cost.kind, "excise");
  // the purchase screen's history lists them
  const full = (await apiRequest(`/api/purchases/${invoiceId}`, { cookie: cookies.accountant })).data;
  assert.ok(full.log.some((g) => g.action === "cost_add"));

  // a typed line weight (the API takes weight_kg on a line) is kept when an edit does not send it
  const lines = full.lines.map((l) => ({ product_id: l.product_id, qty: l.qty, cost_usd: l.cost_usd, ...(l.product_id === drum.id ? { weight_kg: 400 } : {}) }));
  assert.equal((await apiRequest(`/api/purchases/${invoiceId}`, { method: "PUT", cookie: cookies.accountant, body: { ...full, lines } })).status, 200);
  const noWeight = lines.map(({ weight_kg: _w, ...l }) => l);
  assert.equal((await apiRequest(`/api/purchases/${invoiceId}`, { method: "PUT", cookie: cookies.accountant, body: { ...full, lines: noWeight } })).status, 200);
  const p = (await apiRequest(`/api/purchases/${invoiceId}/landed-preview`, { cookie: cookies.accountant })).data;
  const d = p.lines.find((l) => l.product_id === drum.id);
  assert.equal(d.weight_kg, 400);
  assert.equal(d.weight_source, "line");
  assert.equal((await apiRequest(`/api/purchases/${invoiceId}`, { method: "PUT", cookie: cookies.accountant, body: { ...full, lines: lines.map((l) => ({ ...l, weight_kg: -1 })) } })).status, 400);
  const tiny = await apiRequest(`/api/purchases/${invoiceId}`, { method: "PUT", cookie: cookies.accountant, body: { ...full, lines: lines.map((l) => ({ ...l, weight_kg: 0.0004 })) } });
  assert.equal(tiny.status, 400, "0.0004 kg rounds to 0: refused, not a 500");
  assert.equal(tiny.data.field, "weight_kg");

  // the quantity changes and the edit sends no weight: the kept TOTAL weight follows the quantity (2 drums 400 kg -> 1 drum 200 kg)
  const halved = noWeight.map((l) => (l.product_id === drum.id ? { ...l, qty: 1 } : l));
  assert.equal((await apiRequest(`/api/purchases/${invoiceId}`, { method: "PUT", cookie: cookies.accountant, body: { ...full, lines: halved } })).status, 200);
  const weightOf = async () => Number((await pool.query("SELECT weight_kg FROM purchase_lines WHERE invoice_id = $1 AND product_id = $2", [invoiceId, drum.id])).rows[0].weight_kg);
  assert.equal(await weightOf(), 200);
  // every weight change is in the history: typed (none -> 400) and scaled (400 -> 200)
  const { rows: ups } = await pool.query("SELECT details FROM purchase_log WHERE invoice_id = $1 AND action = 'update' AND details ? 'weights' ORDER BY id", [invoiceId]);
  const changes = ups.flatMap((u) => u.details.weights);
  assert.ok(changes.some((w) => w.before === null && w.after === 400), JSON.stringify(changes));
  assert.ok(changes.some((w) => w.before === 400 && w.after === 200), JSON.stringify(changes));

  // weights only from who types the purchase costs: the sales director's weight is ignored (no 403, an old form keeps working), the stored
  // one stays and still follows a changed quantity
  const sd = await apiRequest(`/api/purchases/${invoiceId}`, { method: "PUT", cookie: cookies.sales_director, body: { ...full, lines: halved.map((l) => (l.product_id === drum.id ? { ...l, qty: 2, weight_kg: 999 } : l)) } });
  assert.equal(sd.status, 200, JSON.stringify(sd.data));
  assert.equal(await weightOf(), 400, "999 ignored; 200 kg for 1 drum scaled to 2 drums");
  // the costs stay with the purchase through the edit; deleting the purchase takes them along
  assert.equal((await costs(cookies.accountant)).data.costs.length, 3);
});

test("two lines of one product: the weight and the count on arrival stay on their own line through an edit (Codex review of #798)", async () => {
  const made = await apiRequest("/api/purchases", {
    method: "POST", cookie: cookies.accountant,
    body: { invoice_no: "C1-TWO", invoice_date: "2026-12-02", supplier_name: SUPPLIER, usd_rate: 400, lines: [{ product_id: drum.id, qty: 2, cost_usd: 700 }, { product_id: drum.id, qty: 3, cost_usd: 690 }] },
  });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const id = made.data.id;
  try {
    // only the SECOND line has a weight and a count on arrival
    const [, second] = made.data.lines;
    await pool.query("UPDATE purchase_lines SET weight_kg = 600, received_qty = 2 WHERE id = $1", [second.id]);
    const rowsNow = async () => (await pool.query("SELECT qty::float8 AS qty, cost_usd::float8 AS cost_usd, weight_kg::float8 AS kg, received_qty::float8 AS got FROM purchase_lines WHERE invoice_id = $1 ORDER BY id", [id])).rows;
    const head = { invoice_no: "C1-TWO", invoice_date: "2026-12-02", supplier_name: SUPPLIER, usd_rate: 400, status: "arrived" };
    const plain = [{ product_id: drum.id, qty: 2, cost_usd: 700 }, { product_id: drum.id, qty: 3, cost_usd: 690 }];

    // an older client (no line ids) changes only the note: each value stays on its own line, by position
    const r1 = await apiRequest(`/api/purchases/${id}`, { method: "PUT", cookie: cookies.accountant, body: { ...head, note: "a note", lines: plain } });
    assert.equal(r1.status, 200, JSON.stringify(r1.data));
    assert.deepEqual(await rowsNow(), [{ qty: 2, cost_usd: 700, kg: null, got: null }, { qty: 3, cost_usd: 690, kg: 600, got: 2 }]);

    // the form (1.682.0) sends the line ids: the values follow the line even when the lines come in another order
    const [a, b] = (await apiRequest(`/api/purchases/${id}`, { cookie: cookies.accountant })).data.lines;
    const r2 = await apiRequest(`/api/purchases/${id}`, { method: "PUT", cookie: cookies.accountant, body: { ...head, note: "another note", lines: [{ id: b.id, ...plain[1] }, { id: a.id, ...plain[0] }] } });
    assert.equal(r2.status, 200, JSON.stringify(r2.data));
    assert.deepEqual(await rowsNow(), [{ qty: 3, cost_usd: 690, kg: 600, got: 2 }, { qty: 2, cost_usd: 700, kg: null, got: null }]);

    // with ids, a line without one is new: it takes nothing from a removed line of the same product
    const [c] = (await apiRequest(`/api/purchases/${id}`, { cookie: cookies.accountant })).data.lines;
    const r3 = await apiRequest(`/api/purchases/${id}`, { method: "PUT", cookie: cookies.accountant, body: { ...head, lines: [{ id: c.id, ...plain[1] }, plain[0]] } });
    assert.equal(r3.status, 200, JSON.stringify(r3.data));
    assert.deepEqual(await rowsNow(), [{ qty: 3, cost_usd: 690, kg: 600, got: 2 }, { qty: 2, cost_usd: 700, kg: null, got: null }]);
    // the review case: A (2 drums, 600 kg, 3 counted) and B (nothing). A form that still holds the ids from before someone else saved
    // deletes A and sends B with its old id: 409 purchase_changed, nothing saved (B must never take A's 600 kg and count)
    const put = (lines, note = null) => apiRequest(`/api/purchases/${id}`, { method: "PUT", cookie: cookies.accountant, body: { ...head, note, lines } });
    assert.equal((await put(plain)).status, 200);
    const [oldA, oldB] = (await apiRequest(`/api/purchases/${id}`, { cookie: cookies.accountant })).data.lines;
    await pool.query("UPDATE purchase_lines SET weight_kg = 600, received_qty = 3 WHERE id = $1", [oldA.id]);
    await pool.query("UPDATE purchase_lines SET weight_kg = NULL, received_qty = NULL WHERE id = $1", [oldB.id]);
    assert.equal((await put(plain, "someone else saved it")).status, 200); // the lines are written again: oldA / oldB ids are gone
    const idsBefore = (await pool.query("SELECT id FROM purchase_lines WHERE invoice_id = $1 ORDER BY id", [id])).rows.map((r) => r.id);
    const stale = await put([{ id: oldB.id, ...plain[1] }]);
    assert.equal(stale.status, 409, JSON.stringify(stale.data));
    assert.equal(stale.data.code, "purchase_changed");
    assert.deepEqual(await rowsNow(), [{ qty: 2, cost_usd: 700, kg: 600, got: 3 }, { qty: 3, cost_usd: 690, kg: null, got: null }], "nothing saved");
    assert.deepEqual((await pool.query("SELECT id FROM purchase_lines WHERE invoice_id = $1 ORDER BY id", [id])).rows.map((r) => r.id), idsBefore);
    // so is an id of another purchase's line, of another product, or the same id twice
    assert.equal((await put([{ id: drumLine.id, ...plain[1] }])).status, 409);
    assert.equal((await put([{ id: idsBefore[0], ...plain[0] }, { id: idsBefore[0], ...plain[0] }])).status, 409);
    assert.equal((await put([{ id: idsBefore[0], product_id: oil.id, qty: 2, cost_usd: 700 }])).status, 409);

    // an older client (no ids) deletes the FIRST line, which is empty: the remaining line keeps its own weight and count (matched by
    // the same quantity and price before the position)
    await pool.query("UPDATE purchase_lines SET weight_kg = NULL, received_qty = NULL WHERE id = $1", [idsBefore[0]]);
    await pool.query("UPDATE purchase_lines SET weight_kg = 900, received_qty = 3 WHERE id = $1", [idsBefore[1]]);
    assert.equal((await put([plain[1]])).status, 200);
    assert.deepEqual(await rowsNow(), [{ qty: 3, cost_usd: 690, kg: 900, got: 3 }]);
  } finally {
    await pool.query("DELETE FROM purchase_invoices WHERE id = $1", [id]);
    await pool.query("DELETE FROM purchase_log WHERE invoice_id = $1", [id]);
  }
});

test("the company switch: import VAT out of the landed cost, still shown as its own part", async () => {
  const before = (await apiRequest(`/api/purchases/${invoiceId}/landed-preview`, { cookie: cookies.accountant })).data;
  await pool.query("UPDATE app_settings SET landing_includes_import_vat = false WHERE id = 1");
  try {
    const after = (await apiRequest(`/api/purchases/${invoiceId}/landed-preview`, { cookie: cookies.accountant })).data;
    assert.equal(after.include_import_vat, false);
    const vat = after.totals.by_kind.import_vat;
    assert.equal(after.totals.excluded_amd, vat);
    assert.equal(Math.round(before.totals.landed_amd - after.totals.landed_amd), vat);
    assert.ok(after.lines.every((l) => l.parts.import_vat === l.excluded_amd));
  } finally {
    await pool.query("UPDATE app_settings SET landing_includes_import_vat = true WHERE id = 1");
  }
});
