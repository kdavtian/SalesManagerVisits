// Plan step C3 (owner 2026-12-20): "How this cost was built" on a real database (src/products/costHistory.js, GET /api/products/:id/
// cost-history). Only the people who see product costs read it (roles.js seesProductCosts; a sales rep gets 403); the receipts come in the
// chain's order with the numbers product_cost_layers holds; a receipt waiting for its USD rate is "pending" with its pieces only; while
// the company switch is off the sheet says the average is a shadow and the cost in use stays Excel's; decision C-3: once the cost comes
// from purchases Excel's figure is beside it (here and on the Cost card) for 2 months from the first receipt, then no more. A product
// with no purchase gives an empty chain. Global state (the company switch): listed in isolated-tests.txt. Made-up figures only.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs, trackProduct } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { ROLES, seesProductCosts } from "../../src/shared/roles.js";
import { compareLayers, excelBesideUntil, showsExcelBeside } from "../../src/products/costLedger.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const RUN = `CH${process.pid}${Date.now() % 100000}`;
const SUPPLIER = `${RUN} Supplier`;
const TODAY = yerevanToday();
const cookies = {};
let P; // bought three times: A (priced, with freight), B (no USD rate: pending), C (priced)
let E; // never bought
let A, B, C;
let saved;

const save = (body, id = null) =>
  apiRequest(id ? `/api/purchases/${id}` : "/api/purchases", { method: id ? "PUT" : "POST", cookie: cookies.accountant, body: { supplier_name: SUPPLIER, invoice_date: TODAY, ...body } });
const history = (id, role = "accountant") => apiRequest(`/api/products/${id}/cost-history`, { cookie: cookies[role] });
const card = (id, role = "accountant") => apiRequest(`/api/products/${id}/cost`, { cookie: cookies[role] });
const switchTo = (on) => apiRequest("/api/settings/landing-from-purchases", { method: "PUT", cookie: cookies.admin, body: { on } });
// a Yerevan date + 2 calendar months, clamped to the month's end (what the C-3 window should give)
const plus2Months = (iso) => {
  const [y, m, d] = iso.split("-").map(Number);
  const last = new Date(Date.UTC(y, m + 2, 0)).getUTCDate();
  return new Date(Date.UTC(y, m + 1, Math.min(d, last))).toISOString().slice(0, 10);
};
const near = (a, b, msg) => assert.ok(Math.abs(Number(a) - Number(b)) < 1e-6, `${msg ?? ""} ${a} != ${b}`);
const layersOf = async (productId) =>
  (await pool.query(
    `SELECT invoice_id, line_no, to_char(posted_on, 'YYYY-MM-DD') AS posted_on, qty::float8 AS qty, supplier_unit_amd::float8 AS supplier_unit_amd, parts,
            landed_unit_amd::float8 AS landed_unit_amd, stock_before::float8 AS stock_before, avg_before::float8 AS avg_before, avg_after::float8 AS avg_after, applied
       FROM product_cost_layers WHERE product_id = $1 ORDER BY posted_on, arrived_at, seq, line_no`,
    [productId]
  )).rows;

test.before(async () => {
  await startTestServer();
  saved = (await pool.query("SELECT landing_from_purchases, landing_from_purchases_since, landing_from_purchases_by, landing_from_purchases_at FROM app_settings WHERE id = 1")).rows[0];
  await pool.query("UPDATE app_settings SET landing_from_purchases = false WHERE id = 1");
  for (const role of ROLES) {
    const u = await createUser(role, { name: `${RUN} ${role}` });
    cookies[role] = await loginAs(u.email);
  }
  const insert = async (name) => {
    const { rows: [p] } = await pool.query(
      `INSERT INTO products (name, brand, unit, unit_price_amd, active, stock_qty, landing_cost_amd, landing_workbook_amd, landing_source)
       VALUES ($1, 'Royal', '1L', 3000, true, 20, 1000, 1000, 'workbook') RETURNING id`,
      [name]
    );
    trackProduct(p.id);
    return p.id;
  };
  P = await insert(`${RUN} Oil P`);
  E = await insert(`${RUN} Oil E`);
  // A: 80 pieces at 3 USD x 400 = 1,200 dr + 8,000 dr freight over 80 pieces = 100 dr a piece
  const a = await save({ invoice_no: `${RUN}-A`, usd_rate: 400, status: "arrived", lines: [{ product_id: P, qty: 80, cost_usd: 3 }] });
  assert.equal(a.status, 201, JSON.stringify(a.data));
  A = a.data.id;
  const f = await apiRequest(`/api/purchases/${A}/costs`, { method: "POST", cookie: cookies.accountant, body: { kind: "freight", amount: 8000, currency: "AMD", distribution: "qty" } });
  assert.equal(f.status, 201, JSON.stringify(f.data));
  // B: no USD rate yet, received: a pending layer
  const b = await save({ invoice_no: `${RUN}-B`, status: "ordered", lines: [{ product_id: P, qty: 10, cost_usd: 2 }] });
  assert.equal(b.status, 201, JSON.stringify(b.data));
  B = b.data.id;
  const r = await apiRequest(`/api/purchase-receiving/${B}/receive`, { method: "POST", cookie: cookies.warehouse_manager, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  // C: 20 pieces at 2.5 USD x 400 = 1,000 dr
  const c = await save({ invoice_no: `${RUN}-C`, usd_rate: 400, status: "arrived", lines: [{ product_id: P, qty: 20, cost_usd: 2.5 }] });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  C = c.data.id;
  assert.equal((await layersOf(P)).length, 3);
});

test.after(async () => {
  if (!saved.landing_from_purchases) await switchTo(false);
  await pool.query("UPDATE app_settings SET landing_from_purchases = $1, landing_from_purchases_since = $2, landing_from_purchases_by = $3, landing_from_purchases_at = $4 WHERE id = 1", [
    saved.landing_from_purchases, saved.landing_from_purchases_since, saved.landing_from_purchases_by, saved.landing_from_purchases_at,
  ]);
  const ids = (await pool.query("SELECT id FROM purchase_invoices WHERE supplier_id IN (SELECT id FROM suppliers WHERE name LIKE $1 || '%')", [SUPPLIER])).rows.map((x) => x.id);
  await pool.query("DELETE FROM purchase_invoices WHERE id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM purchase_log WHERE invoice_id = ANY($1::int[])", [ids]);
  await pool.query("DELETE FROM tasks WHERE auto_kind = 'purchase_difference' AND title LIKE $1", [`%${SUPPLIER}%`]);
  await pool.query("DELETE FROM suppliers WHERE name LIKE $1 || '%'", [SUPPLIER]);
  await pool.query("DELETE FROM product_price_history WHERE product_id = ANY($1::int[])", [[P, E]]);
  await pool.query("DELETE FROM products WHERE id = ANY($1::int[])", [[P, E]]);
  await cleanupAll();
  await stopTestServer();
});

test("who reads it: the people who see product costs (200), everybody else 403; no id = 404", async () => {
  for (const role of ROLES) {
    const res = await history(P, role);
    assert.equal(res.status, seesProductCosts(role) ? 200 : 403, `${role}: ${res.status}`);
  }
  assert.equal((await history(P, "sales_manager")).status, 403, "a sales rep (sales_manager) never reads costs");
  assert.equal((await apiRequest("/api/products/999999999/cost-history", { cookie: cookies.accountant })).status, 404);
});

test("the receipts in the chain's order, with the numbers product_cost_layers holds; B is pending: pieces only", async () => {
  const res = await history(P);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const h = res.data;
  const stored = await layersOf(P);
  assert.deepEqual(h.layers.map((l) => l.invoice_id), [A, B, C], "the order the goods came in");
  assert.deepEqual(h.layers.map((l) => l.invoice_id), stored.map((l) => l.invoice_id));
  h.layers.forEach((l, i) => {
    const s = stored[i];
    assert.equal(l.posted_on, s.posted_on);
    assert.equal(l.qty, s.qty);
    assert.equal(l.stock_before, s.stock_before);
    assert.equal(l.landed_unit_amd, s.landed_unit_amd);
    assert.equal(l.avg_before, s.avg_before);
    assert.equal(l.avg_after, s.avg_after);
    assert.equal(l.applied, false, "shadow");
    assert.equal(l.supplier_name, SUPPLIER);
    assert.equal(l.invoice_no, `${RUN}-${"ABC"[i]}`);
  });
  const [la, lb, lc] = h.layers;
  near(la.supplier_unit_amd, 1200);
  near(la.parts.freight, 100, "8,000 dr over 80 pieces");
  near(la.landed_unit_amd, 1300);
  assert.equal(la.pending, false);
  assert.equal(lb.pending, true, "no USD rate");
  assert.equal(lb.landed_unit_amd, null);
  assert.deepEqual(lb.parts, {});
  assert.equal(lb.qty, 10);
  near(lc.landed_unit_amd, 1000);
  near(h.average_amd, stored.at(-1).avg_after, "the chain's last average");
  assert.equal(h.opening.avg_amd, 1000, "the opening: Excel's landing cost at the first receipt");
  assert.equal(h.opening.landing_source, "workbook");
  assert.ok(h.changes.length >= 2, "the average's changes are listed");
  assert.ok(h.changes.every((c) => typeof c.reason === "string" && c.changed_at));
  assert.ok(h.changes.some((c) => c.reason === "cost_added" && c.invoice_no === `${RUN}-A`), "the freight typed later");
});

test("shadow: the switch off = 'would be', the cost in use stays Excel's, nothing beside it", async () => {
  const h = (await history(P)).data;
  assert.equal(h.on, false);
  assert.equal(h.used, false);
  assert.equal(h.landing_amd, 1000, "Excel's landing cost is the one in use");
  assert.equal(h.landing_source, "workbook");
  assert.ok(h.average_amd > 1000, "the average it would be");
  assert.equal(h.excel_beside_amd, null, "Excel IS the cost: not 'beside'");
  assert.equal((await card(P)).data.excel_beside_amd, null);
});

test("on: the cost from purchases, Excel's figure beside it for 2 months from the later of the first receipt and the switch-on day (C-3), here and on the Cost card", async () => {
  assert.equal((await switchTo(true)).status, 200);
  const h = (await history(P)).data;
  assert.equal(h.on, true);
  assert.equal(h.used, true);
  assert.equal(h.landing_source, "purchases");
  assert.equal(h.landing_amd, Math.round(h.average_amd));
  assert.ok(h.layers.filter((l) => !l.pending).every((l) => l.applied));
  assert.equal(h.excel_beside_amd, 1000, "first receipt today: Excel beside");
  assert.equal(h.excel_beside_until, plus2Months(TODAY), "switched on today, first receipt today: until today + 2 months");
  const c = (await card(P)).data;
  assert.equal(c.source, "purchases");
  assert.equal(c.workbook_amd, 1000, "the card's own field stays (old clients)");
  assert.equal(c.excel_beside_amd, 1000);

  const firstAt = (await pool.query("SELECT arrived_at FROM product_cost_layers WHERE invoice_id = $1 AND product_id = $2", [A, P])).rows[0].arrived_at;
  const { rows: [{ since }] } = await pool.query("SELECT to_char(landing_from_purchases_since, 'YYYY-MM-DD') AS since FROM app_settings WHERE id = 1");
  assert.equal(since, TODAY);
  const setSince = (sql) => pool.query(`UPDATE app_settings SET landing_from_purchases_since = ${sql} WHERE id = 1`);
  try {
    // receipts counted in the shadow 3 months ago, the switch turned on today: the 2 months start today (review of C3)
    await pool.query("UPDATE product_cost_layers SET arrived_at = now() - interval '3 months' WHERE invoice_id = $1 AND product_id = $2", [A, P]);
    await setSince("(now() AT TIME ZONE 'Asia/Yerevan')::date");
    let h3 = (await history(P)).data;
    assert.equal(h3.excel_beside_amd, 1000, "shadow receipt 3 months ago, switch on today: Excel beside");
    assert.equal(h3.excel_beside_until, plus2Months(TODAY), "until = today + 2 months");
    assert.equal((await card(P)).data.excel_beside_amd, 1000, "the card too");
    // the switch on 3 months ago, the first receipt 3 months ago: the 2 months are over
    await setSince("(now() AT TIME ZONE 'Asia/Yerevan')::date - interval '3 months'");
    h3 = (await history(P)).data;
    assert.equal(h3.excel_beside_amd, null, "3 months: no Excel beside");
    assert.equal((await card(P)).data.excel_beside_amd, null, "the card too");
    assert.equal((await card(P)).data.workbook_amd, 1000);
    // the switch on 3 months ago, the first receipt 1 month ago: shown (the later of the two)
    await pool.query("UPDATE product_cost_layers SET arrived_at = now() - interval '1 month' WHERE invoice_id = $1 AND product_id = $2", [A, P]);
    assert.equal((await history(P)).data.excel_beside_amd, 1000, "1 month: Excel beside");
    assert.equal((await card(P)).data.excel_beside_amd, 1000);
  } finally {
    await pool.query("UPDATE product_cost_layers SET arrived_at = $3 WHERE invoice_id = $1 AND product_id = $2", [A, P, firstAt]);
    await setSince(`'${since}'::date`);
  }
});

test("chain order: a receipt that arrived earlier but was posted later comes first, as costLedger.js compareLayers sorts the layers", async () => {
  // D posted now (the highest seq), then its arrival moved to yesterday: the chain puts it before A, B and C
  const d = await save({ invoice_no: `${RUN}-D`, usd_rate: 400, status: "arrived", lines: [{ product_id: P, qty: 5, cost_usd: 2 }] });
  assert.equal(d.status, 201, JSON.stringify(d.data));
  const D = d.data.id;
  await pool.query(
    "UPDATE product_cost_layers SET arrived_at = arrived_at - interval '1 day', posted_on = posted_on - 1 WHERE invoice_id = $1 AND product_id = $2",
    [D, P]
  );
  const { rows } = await pool.query(
    `SELECT invoice_id, line_no, to_char(posted_on, 'YYYY-MM-DD') AS posted_on, seq::float8 AS seq,
            to_char(arrived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS arrived_key
       FROM product_cost_layers WHERE product_id = $1`,
    [P]
  );
  const expected = [...rows].sort(compareLayers).map((l) => l.invoice_id);
  assert.equal(expected[0], D, "the earlier arrival first");
  assert.ok(rows.find((l) => l.invoice_id === D).seq > rows.find((l) => l.invoice_id === C).seq, "though posted last");
  assert.deepEqual((await history(P)).data.layers.map((l) => l.invoice_id), expected);
});

test("a product never bought: no receipts, the cost is Excel's", async () => {
  const h = (await history(E)).data;
  assert.deepEqual(h.layers, []);
  assert.equal(h.opening, null);
  assert.equal(h.average_amd, null);
  assert.equal(h.used, false);
  assert.equal(h.landing_amd, 1000);
  assert.equal(h.excel_beside_amd, null);
});

test("the 2-month window (pure): Yerevan dates, clamped to the month's end", () => {
  const on = { since: "2026-01-01" }; // the switch on long before
  assert.equal(excelBesideUntil(null, on), null);
  assert.equal(excelBesideUntil("2026-10-15T08:00:00Z"), null, "the switch never turned on: nothing beside");
  assert.equal(excelBesideUntil("2026-10-15T08:00:00Z", on), "2026-12-15");
  assert.equal(excelBesideUntil("2026-10-31T08:00:00Z", on), "2026-12-31");
  assert.equal(excelBesideUntil("2026-12-31T08:00:00Z", on), "2027-02-28", "no 31 February");
  assert.equal(excelBesideUntil("2026-10-31T21:00:00Z", on), "2027-01-01", "01:00 on 1 November in Yerevan");
  assert.equal(excelBesideUntil("2026-08-10T08:00:00Z", { since: "2026-12-14" }), "2027-02-14", "the switch on after the receipt: from the switch-on day");
  assert.equal(showsExcelBeside("2026-12-15", "2026-12-14"), true);
  assert.equal(showsExcelBeside("2026-12-15", "2026-12-15"), false, "the day it ends: gone");
  assert.equal(showsExcelBeside(null, "2026-12-15"), false);
});
