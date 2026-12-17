// API coverage for ERP synchronization (server/src/erp/routes/erpSync.js):
// missing/wrong X-Sync-Key (a "missing external service"/auth case -- the
// route rejects everything when ERP_SYNC_KEY isn't configured at all,
// which is this app's actual production default per app.js's startup log),
// a valid sync end-to-end, malformed payload shape, and the
// TRUNCATE-and-replace semantics for erp_customer_data.
//
// ERP_SYNC_KEY must be set BEFORE app.js is imported (helpers.js ->
// app.js reads it at request time via process.env, but the route logs a
// permanent "sync endpoint disabled" warning at import time if it's unset
// -- see app.js's own startup check) -- set here, first, in this file's
// own process.
process.env.ERP_SYNC_KEY = "itest-sync-key";
// Lets this file make more than the sync limiter's 20 calls (see syncKeyLimiter's skip).
process.env.E2E_RATE_LIMIT_BYPASS_TOKEN = "itest-bypass";
const BYPASS = { "x-e2e-rate-limit-bypass": "itest-bypass" };

import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createCustomer, createUser, apiRequest, apiFormRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { invalidateCostModelCache } from "../../src/products/costModelStore.js";

// POST /api/erp-sync unconditionally TRUNCATEs erp_customer_data on every
// successful call (see erpSync.js's "whole table replaced on every sync"
// comment) -- real behavior this file deliberately exercises below. But
// this test suite is also run by deploy/deploy.sh directly against the
// production database (there is no separate disposable test database in
// that environment), so without this snapshot/restore, every deploy that
// reaches this file would silently wipe real ERP debt/aging data down to
// just this file's fake test rows, restored only whenever the next real
// sync from the Windows PC pipeline happens to run. Snapshotting the whole
// table before and restoring it in test.after (which node:test still runs
// even if a test above throws) closes that window back down to the
// duration of this file's own run instead of leaving it open indefinitely.
let erpCustomerDataSnapshot;

test.before(async () => {
  await startTestServer();
  erpCustomerDataSnapshot = (await pool.query("SELECT * FROM erp_customer_data")).rows;
});
test.after(async () => {
  await cleanupAll();
  await pool.query("TRUNCATE erp_customer_data");
  if (erpCustomerDataSnapshot.length) {
    for (const row of erpCustomerDataSnapshot) {
      await pool.query(
        `INSERT INTO erp_customer_data
           (erp_customer_id, assigned_sales_rep, debt_amd, last_payment_date, days_since_payment, aging_bucket, recent_orders, synced_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          row.erp_customer_id,
          row.assigned_sales_rep,
          row.debt_amd,
          row.last_payment_date,
          row.days_since_payment,
          row.aging_bucket,
          JSON.stringify(row.recent_orders),
          row.synced_at,
        ]
      );
    }
  }
  await stopTestServer();
});

const SYNC_KEY = "itest-sync-key";

async function syncRequest(body, headers = {}) {
  return apiRequest("/api/erp-sync", { method: "POST", body, headers });
}

// --- Missing / wrong sync key (missing external service / auth) --------------------

test("POST /api/erp-sync: no X-Sync-Key header is a 401", async () => {
  const res = await syncRequest({ customers: [] });
  assert.equal(res.status, 401);
});

test("POST /api/erp-sync: a wrong X-Sync-Key is a 401", async () => {
  const res = await syncRequest({ customers: [] }, { "X-Sync-Key": "wrong-key" });
  assert.equal(res.status, 401);
});

// --- Malformed payload ---------------------------------------------------------------

test("POST /api/erp-sync: customers must be an array", async () => {
  const res = await syncRequest({ customers: "not-an-array" }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
  assert.equal(res.status, 400);
});

test("POST /api/erp-sync: order_lines, if present, must be an array", async () => {
  const res = await syncRequest({ customers: [], order_lines: "nope" }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
  assert.equal(res.status, 400);
});

// --- Valid sync end-to-end + TRUNCATE-and-replace semantics -------------------------

test("POST /api/erp-sync: a valid payload syncs customers and reports counts", async () => {
  const manager = await createUser("sales_manager");
  const customer = await createCustomer({ created_by: manager.id, erp_customer_id: `ITEST-ERPSYNC-${Date.now()}` });

  const res = await syncRequest(
    {
      customers: [
        { erp_customer_id: customer.erp_customer_id, customer_name: customer.name, debt_amd: 15000, assigned_sales_rep: "Some Rep" },
      ],
    },
    { "X-Sync-Key": SYNC_KEY, ...BYPASS }
  );
  assert.equal(res.status, 200);
  assert.equal(res.data.synced, 1);

  const { rows } = await pool.query("SELECT debt_amd FROM erp_customer_data WHERE erp_customer_id = $1", [customer.erp_customer_id]);
  assert.equal(Number(rows[0].debt_amd), 15000);
});

test("POST /api/erp-sync: customer tier follows the workbook Tier column (competitors untouched, blanks ignored)", async () => {
  const manager = await createUser("sales_manager");
  const stamp = Date.now();
  const a = await createCustomer({ created_by: manager.id, erp_customer_id: `ITEST-TIER-A-${stamp}` });
  const b = await createCustomer({ created_by: manager.id, erp_customer_id: `ITEST-TIER-B-${stamp}` });
  const c = await createCustomer({ created_by: manager.id, erp_customer_id: `ITEST-TIER-C-${stamp}` });
  await pool.query("UPDATE customers SET customer_tier = 'bronze' WHERE id = $1", [a.id]);
  await pool.query("UPDATE customers SET customer_tier = 'competitor' WHERE id = $1", [b.id]);
  await pool.query("UPDATE customers SET customer_tier = 'silver' WHERE id = $1", [c.id]);
  const res = await syncRequest(
    {
      customers: [
        { erp_customer_id: a.erp_customer_id, customer_name: a.name, erp_tier: "Gold" },
        { erp_customer_id: b.erp_customer_id, customer_name: b.name, erp_tier: "gold" },
        { erp_customer_id: c.erp_customer_id, customer_name: c.name, erp_tier: "" },
      ],
    },
    { "X-Sync-Key": SYNC_KEY, ...BYPASS }
  );
  assert.equal(res.status, 200);
  const tierOf = async (id) => (await pool.query("SELECT customer_tier FROM customers WHERE id = $1", [id])).rows[0].customer_tier;
  assert.equal(await tierOf(a.id), "gold");
  assert.equal(await tierOf(b.id), "competitor");
  assert.equal(await tierOf(c.id), "silver");
  const audit = await pool.query("SELECT old_tier, new_tier FROM customer_level_audit WHERE customer_id = $1", [a.id]);
  assert.deepEqual(audit.rows, [{ old_tier: "bronze", new_tier: "gold" }]);
});

test("POST /api/erp-sync: TIN, legal name and legal address are filled from the workbook only where empty", async () => {
  const manager = await createUser("sales_manager");
  const stamp = Date.now();
  const a = await createCustomer({ created_by: manager.id, erp_customer_id: `ITEST-LEG-A-${stamp}` });
  const b = await createCustomer({ created_by: manager.id, erp_customer_id: `ITEST-LEG-B-${stamp}` });
  await pool.query("UPDATE customers SET tin = '11111111', legal_name = 'Typed LLC', legal_address = 'Typed St 1' WHERE id = $1", [b.id]);
  const res = await syncRequest(
    {
      customers: [
        { erp_customer_id: a.erp_customer_id, customer_name: a.name, tin: 22222222, legal_name: "  Excel LLC ", legal_address: " Excel St 5 " },
        { erp_customer_id: b.erp_customer_id, customer_name: b.name, tin: "33333333", legal_name: "Other LLC", legal_address: "Other St 9" },
      ],
    },
    { "X-Sync-Key": SYNC_KEY, ...BYPASS }
  );
  assert.equal(res.status, 200);
  const rowOf = async (id) => (await pool.query("SELECT tin, legal_name, legal_address FROM customers WHERE id = $1", [id])).rows[0];
  assert.deepEqual(await rowOf(a.id), { tin: "22222222", legal_name: "Excel LLC", legal_address: "Excel St 5" });
  assert.deepEqual(await rowOf(b.id), { tin: "11111111", legal_name: "Typed LLC", legal_address: "Typed St 1" });
});

test("POST /api/erp-sync: customer_legal fills TIN/legal info for customers outside the customers[] extract, without creating erp_customer_data rows", async () => {
  const manager = await createUser("sales_manager");
  const stamp = Date.now();
  const a = await createCustomer({ created_by: manager.id, erp_customer_id: `ITEST-CL-A-${stamp}` });
  const res = await syncRequest(
    {
      customers: [],
      customer_legal: [
        { erp_customer_id: a.erp_customer_id, tin: "44444444", legal_name: "Legal Only LLC", legal_address: "Addr 7" },
        { erp_customer_id: `ITEST-CL-MISSING-${stamp}`, tin: "55555555" },
        { erp_customer_id: a.erp_customer_id, tin: "bad" },
      ],
    },
    { "X-Sync-Key": SYNC_KEY, ...BYPASS }
  );
  assert.equal(res.status, 200);
  const row = (await pool.query("SELECT tin, legal_name, legal_address FROM customers WHERE id = $1", [a.id])).rows[0];
  assert.deepEqual(row, { tin: "44444444", legal_name: "Legal Only LLC", legal_address: "Addr 7" });
  const erp = await pool.query("SELECT 1 FROM erp_customer_data WHERE erp_customer_id = $1", [a.erp_customer_id]);
  assert.equal(erp.rowCount, 0);
  const bad = await syncRequest({ customers: [], customer_legal: "x" }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
  assert.equal(bad.status, 400);
});

test("POST /api/erp-sync: customer_legal restores the leading zeros Excel drops from a numeric TIN", async () => {
  const manager = await createUser("sales_manager");
  const a = await createCustomer({ created_by: manager.id, erp_customer_id: `ITEST-CL-Z-${Date.now()}` });
  const res = await syncRequest(
    { customers: [], customer_legal: [{ erp_customer_id: a.erp_customer_id, tin: 4108 }] },
    { "X-Sync-Key": SYNC_KEY, ...BYPASS }
  );
  assert.equal(res.status, 200);
  const row = (await pool.query("SELECT tin FROM customers WHERE id = $1", [a.id])).rows[0];
  assert.equal(row.tin, "00004108");
});

// Regression: a pre-existing, never-synced product whose stored
// name/brand/unit had drifted whitespace ("Orlen   5w40", a double space)
// used to fail the claim-by-identity match against an incoming sync row
// with normal spacing, inserting a brand-new row instead of linking to the
// one that's already there -- reported live as the same product listed
// twice with two different stock counts (e.g. "Orlen 5w40 4.5L" at both
// 32 and 33 units).
test("POST /api/erp-sync: a pre-existing product with whitespace-drifted name is claimed, not duplicated", async () => {
  const erpId = `ITEST-CLAIM-${Date.now()}`;
  const { rows: created } = await pool.query(
    "INSERT INTO products (name, brand, unit, unit_price_amd, active) VALUES ($1, $2, $3, 1000, true) RETURNING id",
    ["Orlen   5w40", "Orlen", "4.5L"]
  );
  const productId = created[0].id;
  try {
    const res = await syncRequest(
      { customers: [], products: [{ erp_product_id: erpId, name: "Orlen 5w40", brand: "Orlen", unit: "4.5 L", unit_price_amd: 25000, stock_qty: 33 }] },
      { "X-Sync-Key": SYNC_KEY, ...BYPASS }
    );
    assert.equal(res.status, 200);

    const { rows: matches } = await pool.query("SELECT id, stock_qty FROM products WHERE erp_product_id = $1", [erpId]);
    assert.equal(matches.length, 1, "exactly one product should carry this erp_product_id -- no duplicate inserted");
    assert.equal(matches[0].id, productId, "the pre-existing row must have been claimed, not left orphaned with a new row inserted alongside it");
    assert.equal(Number(matches[0].stock_qty), 33);
  } finally {
    await pool.query("DELETE FROM products WHERE id = $1 OR erp_product_id = $2", [productId, erpId]);
  }
});

// net_cost_amd has no current source column in the extract (see
// docs/erp-sync-contract.md), but the sync accepts it when sent, the same
// gated way as every other admin-editable field -- and critically must
// never clobber an existing value to null just because a later sync omits
// the field, unlike name/brand/price which the extract always sends.
test("POST /api/erp-sync: net_cost_amd syncs when sent, and is never cleared by a later sync that omits it", async () => {
  const erpId = `ITEST-NETCOST-${Date.now()}`;
  try {
    let res = await syncRequest(
      { customers: [], products: [{ erp_product_id: erpId, name: "Net Cost Test Oil", unit_price_amd: 10000, net_cost_amd: 7700 }] },
      { "X-Sync-Key": SYNC_KEY, ...BYPASS }
    );
    assert.equal(res.status, 200);
    let row = (await pool.query("SELECT net_cost_amd FROM products WHERE erp_product_id = $1", [erpId])).rows[0];
    assert.equal(Number(row.net_cost_amd), 7700);

    res = await syncRequest(
      { customers: [], products: [{ erp_product_id: erpId, name: "Net Cost Test Oil", unit_price_amd: 10500 }] },
      { "X-Sync-Key": SYNC_KEY, ...BYPASS }
    );
    assert.equal(res.status, 200);
    row = (await pool.query("SELECT net_cost_amd, unit_price_amd FROM products WHERE erp_product_id = $1", [erpId])).rows[0];
    assert.equal(Number(row.net_cost_amd), 7700, "omitting net_cost_amd on a later sync must not clear the existing value");
    assert.equal(Number(row.unit_price_amd), 10500, "other fields still update normally");
  } finally {
    await pool.query("DELETE FROM products WHERE erp_product_id = $1", [erpId]);
  }
});

// HC (ՀԾ-Հաշվապահ) product code from the workbook's Products sheet: applied
// when present (even on a manually edited product), kept as text with its
// leading zeros, and never wiped by a later sync where the sheet cell is blank.
test("POST /api/erp-sync: tier prices and net cost refresh even for a manually edited product", async () => {
  const erpId = `ITEST-PRICES-${Date.now()}`;
  try {
    await syncRequest({ customers: [], products: [{ erp_product_id: erpId, name: "Manual Price Oil", unit_price_amd: 9000, bronze_price_amd: 9000, silver_price_amd: 8000 }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    await pool.query("UPDATE products SET manually_edited_at = now(), name = 'Renamed By Hand' WHERE erp_product_id = $1", [erpId]);
    const res = await syncRequest(
      { customers: [], products: [{ erp_product_id: erpId, name: "Manual Price Oil", unit_price_amd: 9700, bronze_price_amd: 9700, silver_price_amd: 8700, gold_price_amd: 6000, net_cost_amd: 5315 }] },
      { "X-Sync-Key": SYNC_KEY, ...BYPASS }
    );
    assert.equal(res.status, 200);
    const row = (await pool.query("SELECT name, bronze_price_amd, silver_price_amd, gold_price_amd, net_cost_amd FROM products WHERE erp_product_id = $1", [erpId])).rows[0];
    assert.equal(row.name, "Renamed By Hand", "name stays gated by manually_edited_at");
    assert.deepEqual([row.bronze_price_amd, row.silver_price_amd, row.gold_price_amd, row.net_cost_amd].map(Number), [9700, 8700, 6000, 5315]);
  } finally {
    await pool.query("DELETE FROM products WHERE erp_product_id = $1", [erpId]);
  }
});

test("POST /api/erp-sync: stock follows the workbook even for a manually edited product; a blank stock never wipes it", async () => {
  const erpId = `ITEST-STOCK-${Date.now()}`;
  try {
    await syncRequest({ customers: [], products: [{ erp_product_id: erpId, name: "Stock Test Oil", unit_price_amd: 9000, stock_qty: 40 }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    await pool.query("UPDATE products SET manually_edited_at = now(), name = 'Renamed By Hand' WHERE erp_product_id = $1", [erpId]);
    const res = await syncRequest({ customers: [], products: [{ erp_product_id: erpId, name: "Stock Test Oil", unit_price_amd: 9000, stock_qty: 25 }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    assert.equal(res.status, 200);
    let row = (await pool.query("SELECT name, stock_qty FROM products WHERE erp_product_id = $1", [erpId])).rows[0];
    assert.equal(row.name, "Renamed By Hand", "the name stays gated");
    assert.equal(row.stock_qty, 25, "the stock follows Excel (it used to stay at 40 for ever)");
    // every sync leaves today's row of the stock history, one per product per day: the second sync of the day replaced the first
    const { rows: history } = await pool.query("SELECT h.stock_qty, h.free_qty FROM product_stock_days h JOIN products p ON p.id = h.product_id WHERE p.erp_product_id = $1", [erpId]);
    assert.deepEqual(history, [{ stock_qty: 25, free_qty: 25 }]);
    await syncRequest({ customers: [], products: [{ erp_product_id: erpId, name: "Stock Test Oil", unit_price_amd: 9000 }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    row = (await pool.query("SELECT stock_qty FROM products WHERE erp_product_id = $1", [erpId])).rows[0];
    assert.equal(row.stock_qty, 25, "a payload without stock leaves it");
  } finally {
    await pool.query("DELETE FROM products WHERE erp_product_id = $1", [erpId]);
  }
});

test("POST /api/erp-sync: SKU status decides what is active, family follows the workbook, inactive products are not created", async () => {
  const stamp = Date.now();
  const keep = `ITEST-ACT-KEEP-${stamp}`;
  const drop = `ITEST-ACT-DROP-${stamp}`;
  const never = `ITEST-ACT-NEVER-${stamp}`;
  const ids = [keep, drop, never];
  try {
    await syncRequest({ customers: [], products: [
      { erp_product_id: keep, name: "Active Oil", unit_price_amd: 9000, family: "Old Family" },
      { erp_product_id: drop, name: "Soon Inactive Oil", unit_price_amd: 9000 },
    ] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    await pool.query("UPDATE products SET manually_edited_at = now() WHERE erp_product_id = $1", [keep]);
    const res = await syncRequest({ customers: [], products: [
      { erp_product_id: keep, name: "Active Oil", unit_price_amd: 9100, family: "Edge", active: true },
      { erp_product_id: drop, name: "Soon Inactive Oil", unit_price_amd: 9000, active: false },
      { erp_product_id: never, name: "Never Active Oil", unit_price_amd: 0, active: false },
    ] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    assert.equal(res.status, 200);
    const rows = Object.fromEntries((await pool.query("SELECT erp_product_id, active, family, unit_price_amd FROM products WHERE erp_product_id = ANY($1)", [ids])).rows.map((r) => [r.erp_product_id, r]));
    assert.equal(rows[keep].active, true);
    assert.equal(rows[keep].family, "Edge", "family from the workbook applies even to a manually edited product");
    assert.equal(Number(rows[keep].unit_price_amd), 9100);
    assert.equal(rows[drop].active, false);
    assert.equal(rows[never], undefined, "an inactive product the app never had is not created");
    // No status sent (older workbook) leaves active untouched.
    await syncRequest({ customers: [], products: [{ erp_product_id: drop, name: "Soon Inactive Oil", unit_price_amd: 9000 }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    assert.equal((await pool.query("SELECT active FROM products WHERE erp_product_id = $1", [drop])).rows[0].active, false);
  } finally {
    await pool.query("DELETE FROM products WHERE erp_product_id = ANY($1)", [ids]);
  }
});

test("POST /api/erp-sync: hc_code syncs as text, applies to manually edited products, and a blank later value keeps it", async () => {
  const erpId = `ITEST-HC-${Date.now()}`;
  try {
    let res = await syncRequest({ customers: [], products: [{ erp_product_id: erpId, name: "HC Test Oil", unit_price_amd: 10000, hc_code: " 000010 " }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    assert.equal(res.status, 200);
    let row = (await pool.query("SELECT hc_code FROM products WHERE erp_product_id = $1", [erpId])).rows[0];
    assert.equal(row.hc_code, "000010");

    await pool.query("UPDATE products SET manually_edited_at = now() WHERE erp_product_id = $1", [erpId]);
    res = await syncRequest({ customers: [], products: [{ erp_product_id: erpId, name: "HC Test Oil", unit_price_amd: 10000, hc_code: "00686-14" }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    row = (await pool.query("SELECT hc_code FROM products WHERE erp_product_id = $1", [erpId])).rows[0];
    assert.equal(row.hc_code, "00686-14", "a manually edited product still gets its HC code from the sheet");

    res = await syncRequest({ customers: [], products: [{ erp_product_id: erpId, name: "HC Test Oil", unit_price_amd: 10000, hc_code: "" }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    row = (await pool.query("SELECT hc_code FROM products WHERE erp_product_id = $1", [erpId])).rows[0];
    assert.equal(row.hc_code, "00686-14", "a blank sheet cell must not wipe the stored code");
  } finally {
    await pool.query("DELETE FROM products WHERE erp_product_id = $1", [erpId]);
  }
});

test("POST /api/erp-sync: TRUNCATE-and-replace -- a customer absent from the new payload no longer appears", async () => {
  const manager = await createUser("sales_manager");
  const staleId = `ITEST-STALE-${Date.now()}`;
  const keptCustomer = await createCustomer({ created_by: manager.id, erp_customer_id: `ITEST-KEPT-${Date.now()}` });

  // First sync seeds two ERP customers.
  const first = await syncRequest(
    {
      customers: [
        { erp_customer_id: staleId, customer_name: "Stale Co", debt_amd: 1000 },
        { erp_customer_id: keptCustomer.erp_customer_id, customer_name: keptCustomer.name, debt_amd: 2000 },
      ],
    },
    { "X-Sync-Key": SYNC_KEY, ...BYPASS }
  );
  assert.equal(first.status, 200);
  assert.equal(first.data.synced, 2);

  const { rows: beforeRows } = await pool.query("SELECT erp_customer_id FROM erp_customer_data WHERE erp_customer_id = $1", [staleId]);
  assert.equal(beforeRows.length, 1);

  // Second sync omits the stale one entirely (debt fully paid, dropped out
  // of the extract) -- the whole-table TRUNCATE must remove it, not merge.
  const second = await syncRequest(
    { customers: [{ erp_customer_id: keptCustomer.erp_customer_id, customer_name: keptCustomer.name, debt_amd: 2500 }] },
    { "X-Sync-Key": SYNC_KEY, ...BYPASS }
  );
  assert.equal(second.status, 200);
  assert.equal(second.data.synced, 1);

  const { rows: afterRows } = await pool.query("SELECT erp_customer_id FROM erp_customer_data WHERE erp_customer_id = $1", [staleId]);
  assert.equal(afterRows.length, 0, "a customer dropped from the extract must not survive the sync");
});

// --- Combined sync notification (item 4: "I receive 4 notifications, want 1") ----

test("POST /api/erp-sync/daily-report and /reports: two calls in quick succession land as ONE combined notification, not two", async () => {
  process.env.SYNC_NOTICE_QUIET_MS = "700"; // a wide window: the two calls below are a few ms apart on a fast machine, 60+ ms on a loaded runner
  const admin = await createUser("admin");
  const cookie = await loginAs(admin.email);

  const dailyReport = await apiRequest("/api/erp-sync/daily-report", {
    method: "POST",
    body: { report_date: "2026-09-23", sales: {}, payments: {}, balance: {} },
    headers: { "X-Sync-Key": SYNC_KEY, ...BYPASS },
  });
  assert.equal(dailyReport.status, 200);

  const form = new FormData();
  form.append("report_type", "sales_director");
  form.append("report_date", "2026-09-23");
  form.append("file", new Blob([Buffer.from("PK\x03\x04")], { type: "application/octet-stream" }), "report.xlsx");
  const reportUpload = await apiFormRequest("/api/erp-sync/reports", { form, headers: { "X-Sync-Key": SYNC_KEY, ...BYPASS } });
  assert.equal(reportUpload.status, 200);

  // The debounce window is shortened to 50ms in tests (NODE_ENV === "test",
  // see erpSync.js) -- wait past it before checking what actually got sent.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  delete process.env.SYNC_NOTICE_QUIET_MS;

  const notifications = await apiRequest("/api/notifications", { cookie });
  assert.equal(notifications.status, 200);
  const combined = notifications.data.filter((n) => n.type === "sync_reports_ready");
  assert.equal(combined.length, 1, "two erp-sync calls close together must produce exactly one notification, not one per call");
  assert.match(combined[0].body, /Օրական հաշվետվություն/);
  assert.match(combined[0].body, /Sales Director/);
});

// Landing cost calculated by the app from the pack data (owner, 2026-10-19) and Retail price from Excel.
// The landing settings as they were before a test: the switch, the company cost model (products/costModelStore.js, where the USD rate and
// the landing rates live since migration 253) with its history rows of this test removed, and the two older keys it mirrors.
async function restoreCostSettings(saved) {
  await pool.query(
    "UPDATE app_settings SET landing_calc_enabled = $1, landing_usd_rate = $2, landing_cost_rates = $3::jsonb, cost_model = $4::jsonb, cost_model_version = $5 WHERE id = 1",
    [saved.landing_calc_enabled, saved.landing_usd_rate, JSON.stringify(saved.landing_cost_rates), JSON.stringify(saved.cost_model), saved.cost_model_version]
  );
  await pool.query("DELETE FROM cost_model_log WHERE version > $1", [saved.cost_model_version]);
  invalidateCostModelCache();
}

// Settings are restored afterwards: this suite also runs against the production database on deploy.
test("POST /api/erp-sync: landing cost is calculated from the pack USD price; no pack data or an outlier keeps the workbook's value", async () => {
  const stamp = Date.now();
  const ids = { ok: `ITEST-LC-OK-${stamp}`, none: `ITEST-LC-NONE-${stamp}`, bad: `ITEST-LC-BAD-${stamp}` };
  // (the USD rate is part of the company cost model since migration 253: the model is put back with it)
  const saved = (await pool.query("SELECT landing_calc_enabled, landing_usd_rate, landing_cost_rates, cost_model, cost_model_version FROM app_settings WHERE id = 1")).rows[0];
  const admin = await createUser("admin");
  const cookie = await loginAs(admin.email);
  const send = (products) => syncRequest({ customers: [], products }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
  const landing = async (id) => (await pool.query("SELECT landing_cost_amd, landing_workbook_amd, landing_source FROM products WHERE erp_product_id = $1", [id])).rows[0];
  try {
    await apiRequest("/api/settings", { method: "PATCH", cookie, body: { landing_calc_enabled: true, landing_usd_rate: 366 } });
    // Edge 4L-like pack: 4 items of 1 L, 3.6 kg a pack, 24 USD a pack. The workbook (377.5) says 3,900 AMD per item.
    const pack = { brand: "Castrol", unit: "1L", unit_price_amd: 9000, pack_cost_usd: 24, items_per_pack: 4, pack_netto_kg: 3.6, size_l: 1 };
    const res = await send([
      { ...pack, erp_product_id: ids.ok, name: "LC Test Ok", landing_cost_amd: 3900 },
      { erp_product_id: ids.none, name: "LC Test No Pack", brand: "Castrol", unit: "1L", unit_price_amd: 9000, landing_cost_amd: 4100 },
      // pack data wrong in Excel (cost 10x): the calculation is far from the workbook's number, so the workbook's value stays
      { ...pack, erp_product_id: ids.bad, name: "LC Test Outlier", pack_cost_usd: 240, landing_cost_amd: 3900 },
    ]);
    assert.equal(res.status, 200);

    const ok = await landing(ids.ok);
    assert.equal(ok.landing_source, "calculated");
    assert.equal(Number(ok.landing_workbook_amd), 3900);
    const { landingCost, COST_RATES_DEFAULT } = await import("../../../client/public/js/costModel.js");
    const expected = landingCost({ brand: "Castrol", size: 1, items: 4, packKg: 3.6, packCostUsd: 24 }, { ...COST_RATES_DEFAULT, rate: 366 }).amd;
    assert.ok(Math.abs(Number(ok.landing_cost_amd) - expected) < 0.01, `expected ${expected}, got ${ok.landing_cost_amd}`);

    const none = await landing(ids.none);
    assert.equal(none.landing_source, "workbook");
    assert.equal(Number(none.landing_cost_amd), 4100);
    const bad = await landing(ids.bad);
    assert.equal(bad.landing_source, "workbook", "an outlier keeps the workbook's value");
    assert.equal(Number(bad.landing_cost_amd), 3900);

    // A new rate recalculates every product at once; switching the calculation off falls back to the workbook everywhere.
    await apiRequest("/api/settings", { method: "PATCH", cookie, body: { landing_usd_rate: 400 } });
    const higher = await landing(ids.ok);
    assert.ok(Number(higher.landing_cost_amd) > Number(ok.landing_cost_amd) * 1.05, "a higher rate raises the landing cost");
    await apiRequest("/api/settings", { method: "PATCH", cookie, body: { landing_calc_enabled: false } });
    const off = await landing(ids.ok);
    assert.equal(off.landing_source, "workbook");
    assert.equal(Number(off.landing_cost_amd), 3900);

    // A later sync from an older bot (no pack fields) neither clears the pack data nor the calculated value.
    await apiRequest("/api/settings", { method: "PATCH", cookie, body: { landing_calc_enabled: true, landing_usd_rate: 366 } });
    await send([{ erp_product_id: ids.ok, name: "LC Test Ok", brand: "Castrol", unit: "1L", unit_price_amd: 9000, landing_cost_amd: 3900 }]);
    const again = await landing(ids.ok);
    assert.equal(again.landing_source, "calculated");
    assert.ok(Math.abs(Number(again.landing_cost_amd) - expected) < 0.01);

    const bounds = await apiRequest("/api/settings", { method: "PATCH", cookie, body: { landing_usd_rate: 5 } });
    assert.equal(bounds.status, 400);
  } finally {
    await pool.query("DELETE FROM products WHERE erp_product_id = ANY($1)", [Object.values(ids)]);
    await restoreCostSettings(saved);
  }
});

// Freight, customs, excise, ... set in App configuration (owner, 2026-10-20) feed the same calculation.
// Settings are restored afterwards: this suite also runs against the production database on deploy.
test("PATCH /api/settings landing_rates: freight, customs and excise recalculate every landing cost; bad values are refused; null resets", async () => {
  const erpId = `ITEST-LR-${Date.now()}`;
  const saved = (await pool.query("SELECT landing_calc_enabled, landing_usd_rate, landing_cost_rates, cost_model, cost_model_version FROM app_settings WHERE id = 1")).rows[0];
  const admin = await createUser("admin");
  const cookie = await loginAs(admin.email);
  const patch = (landing_rates) => apiRequest("/api/settings", { method: "PATCH", cookie, body: { landing_rates } });
  const landing = async () => Number((await pool.query("SELECT landing_cost_amd FROM products WHERE erp_product_id = $1", [erpId])).rows[0].landing_cost_amd);
  try {
    await apiRequest("/api/settings", { method: "PATCH", cookie, body: { landing_calc_enabled: true, landing_usd_rate: 366 } });
    await patch({ tRealCastrol: null, customs: null, excise: null }); // start from the built-in values
    const sync = await syncRequest(
      { customers: [], products: [{ erp_product_id: erpId, name: "LR Test", brand: "Castrol", unit: "1L", unit_price_amd: 9000, pack_cost_usd: 24, items_per_pack: 4, pack_netto_kg: 3.6, size_l: 1, landing_cost_amd: 3900 }] },
      { "X-Sync-Key": SYNC_KEY, ...BYPASS }
    );
    assert.equal(sync.status, 200);
    const { landingCost, COST_RATES_DEFAULT } = await import("../../../client/public/js/costModel.js");
    const pack = { brand: "Castrol", size: 1, items: 4, packKg: 3.6, packCostUsd: 24 };
    const base = await landing();
    assert.ok(Math.abs(base - landingCost(pack, { ...COST_RATES_DEFAULT, rate: 366 }).amd) < 0.01);

    const get = await apiRequest("/api/settings", { cookie });
    assert.equal(get.data.landing_rates.customs, COST_RATES_DEFAULT.customs);
    assert.equal(get.data.landing_rate_defaults.excise, COST_RATES_DEFAULT.excise);

    // dearer freight, customs and excise raise the cost at once, and the response carries the rates now in use
    const changed = await patch({ tRealCastrol: 0.4, customs: 10, excise: 900 });
    assert.equal(changed.status, 200);
    assert.equal(changed.data.landing_rates.customs, 10);
    const expected = landingCost(pack, { ...COST_RATES_DEFAULT, rate: 366, tRealCastrol: 0.4, customs: 10, excise: 900 }).amd;
    const after = await landing();
    assert.ok(after > base, "dearer rates raise the landing cost");
    assert.ok(Math.abs(after - expected) < 0.01, `expected ${expected}, got ${after}`);

    // a value equal to the built-in one is not stored as an override
    await patch({ customs: COST_RATES_DEFAULT.customs });
    assert.equal(((await pool.query("SELECT landing_cost_rates FROM app_settings WHERE id = 1")).rows[0].landing_cost_rates).customs, undefined);

    // refused: unknown key, outside the allowed range, not a number, not an object -- and nothing was saved
    for (const bad of [{ nonsense: 1 }, { customs: 500 }, { excise: -1 }, { vat: "abc" }, [1, 2]]) {
      assert.equal((await patch(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await apiRequest("/api/settings", { cookie })).data.landing_rates.excise, 900);

    // null puts a rate back to the built-in value and the landing cost returns to the original
    await patch({ tRealCastrol: null, excise: null });
    assert.ok(Math.abs((await landing()) - base) < 0.01);
  } finally {
    await pool.query("DELETE FROM products WHERE erp_product_id = $1", [erpId]);
    await restoreCostSettings(saved);
  }
});

test("POST /api/erp-sync: Retail price from Excel is stored, listed as a difference, and only applied while the switch is on", async () => {
  const erpId = `ITEST-RETAIL-${Date.now()}`;
  const saved = (await pool.query("SELECT retail_from_excel FROM app_settings WHERE id = 1")).rows[0];
  const admin = await createUser("admin");
  const cookie = await loginAs(admin.email);
  const send = (retail) =>
    syncRequest({ customers: [], products: [{ erp_product_id: erpId, name: "Retail Test Oil", brand: "Castrol", unit: "1L", unit_price_amd: 9000, retail_price_amd: retail }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
  const row = async () => (await pool.query("SELECT id, retail_price_amd, erp_retail_price_amd, manually_edited_at FROM products WHERE erp_product_id = $1", [erpId])).rows[0];
  try {
    await apiRequest("/api/settings", { method: "PATCH", cookie, body: { retail_from_excel: false } });
    await send(12000);
    let p = await row();
    assert.equal(Number(p.erp_retail_price_amd), 12000, "the workbook's retail price is always stored");
    assert.notEqual(Number(p.retail_price_amd), 12000, "but not applied while the switch is off");
    // an admin hand-edit must not stop Excel from winning once the switch is on (the owner's rule for every Excel price)
    await pool.query("UPDATE products SET retail_price_amd = 11000, manually_edited_at = now() WHERE id = $1", [p.id]);

    const diff = await apiRequest("/api/settings/retail-differences", { cookie });
    assert.equal(diff.status, 200);
    const mine = diff.data.products.find((d) => d.id === p.id);
    assert.deepEqual([mine.app_retail, mine.excel_retail], [11000, 12000]);

    const on = await apiRequest("/api/settings", { method: "PATCH", cookie, body: { retail_from_excel: true } });
    assert.equal(on.data.retail_from_excel, true);
    p = await row();
    assert.equal(Number(p.retail_price_amd), 12000);
    const history = (await pool.query("SELECT old_value, new_value FROM product_price_history WHERE product_id = $1 AND price_type = 'retail' ORDER BY id DESC LIMIT 1", [p.id])).rows[0];
    assert.deepEqual([Number(history.old_value), Number(history.new_value)], [11000, 12000]);

    await send(12500); // Excel changes the price: the next upload follows
    assert.equal(Number((await row()).retail_price_amd), 12500);
    await send(null); // a blank Retail Price never wipes the stored one
    assert.equal(Number((await row()).retail_price_amd), 12500);

    const forRep = await apiRequest("/api/settings/retail-differences", { cookie: await loginAs((await createUser("sales_manager")).email) });
    assert.equal(forRep.status, 403);
  } finally {
    await pool.query("DELETE FROM product_price_history WHERE product_id IN (SELECT id FROM products WHERE erp_product_id = $1)", [erpId]);
    await pool.query("DELETE FROM products WHERE erp_product_id = $1", [erpId]);
    await pool.query("UPDATE app_settings SET retail_from_excel = $1 WHERE id = 1", [saved.retail_from_excel]);
  }
});

test("POST /api/erp-sync: Tier prices from Excel -- on = Excel writes them (also hand-edited), off = the app keeps its prices, Excel's are stored and listed", async () => {
  const stamp = Date.now();
  const erpId = `ITEST-TIER-${stamp}`;
  const edited = `ITEST-TIER-ED-${stamp}`;
  const fresh = `ITEST-TIER-NEW-${stamp}`;
  const saved = (await pool.query("SELECT tier_prices_from_excel FROM app_settings WHERE id = 1")).rows[0];
  const admin = await createUser("admin");
  const cookie = await loginAs(admin.email);
  const product = (id, base, extra = {}) => ({ erp_product_id: id, name: `Tier Oil ${id}`, brand: "Castrol", unit: "4L", unit_price_amd: base, bronze_price_amd: base, silver_price_amd: base - 500, gold_price_amd: base - 900, stock_qty: 10, net_cost_amd: 4000, ...extra });
  const send = (products) => syncRequest({ customers: [], products }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
  const row = async (id) =>
    (await pool.query("SELECT id, name, unit_price_amd, bronze_price_amd, silver_price_amd, gold_price_amd, erp_unit_price_amd, erp_bronze_price_amd, erp_silver_price_amd, erp_gold_price_amd, stock_qty, net_cost_amd FROM products WHERE erp_product_id = $1", [id])).rows[0];
  const prices = (p) => [p.unit_price_amd, p.bronze_price_amd, p.silver_price_amd, p.gold_price_amd].map(Number);
  try {
    // default ON (migration 247): today's behaviour, Excel writes the prices, also of a product edited by hand
    assert.equal((await apiRequest("/api/settings", { cookie })).data.tier_prices_from_excel, saved.tier_prices_from_excel);
    await apiRequest("/api/settings", { method: "PATCH", cookie, body: { tier_prices_from_excel: true } });
    await send([product(erpId, 10000), product(edited, 20000)]);
    await pool.query("UPDATE products SET manually_edited_at = now(), name = 'Edited By Hand' WHERE erp_product_id = $1", [edited]);
    await send([product(erpId, 10200), product(edited, 20200)]);
    assert.deepEqual(prices(await row(erpId)), [10200, 10200, 9700, 9300]);
    assert.deepEqual(prices(await row(edited)), [20200, 20200, 19700, 19300], "a hand edit does not freeze Excel's prices while on");

    // OFF: shown differences first (none yet), then the app is the source
    let diff = await apiRequest("/api/settings/tier-price-differences", { cookie });
    assert.equal(diff.status, 200);
    const plainId = (await row(erpId)).id;
    assert.ok(!diff.data.products.some((d) => d.id === plainId), "app = Excel while on: nothing listed");
    const off = await apiRequest("/api/settings", { method: "PATCH", cookie, body: { tier_prices_from_excel: false } });
    assert.equal(off.data.tier_prices_from_excel, false);
    assert.equal((await apiRequest("/api/settings", { cookie })).data.tier_prices_from_excel, false);
    // the app changes a price by hand; Excel uploads new ones, new stock, a new net cost and a new name
    await pool.query("UPDATE products SET bronze_price_amd = 10500 WHERE id = $1", [plainId]);
    const historyBefore = Number((await pool.query("SELECT count(*) FROM product_price_history WHERE product_id IN (SELECT id FROM products WHERE erp_product_id = ANY($1))", [[erpId, edited]])).rows[0].count);
    await send([product(erpId, 11000, { stock_qty: 7, net_cost_amd: 4100, name: "Tier Oil Renamed" }), product(edited, 21000, { stock_qty: 3, net_cost_amd: 4200 }), product(fresh, 30000)]);
    let p = await row(erpId);
    assert.deepEqual(prices(p), [10200, 10500, 9700, 9300], "an upload no longer changes an existing product's prices");
    assert.deepEqual([p.erp_unit_price_amd, p.erp_bronze_price_amd, p.erp_silver_price_amd, p.erp_gold_price_amd].map(Number), [11000, 11000, 10500, 10100], "Excel's values are stored");
    assert.deepEqual([p.stock_qty, Number(p.net_cost_amd), p.name], [7, 4100, "Tier Oil Renamed"], "stock, net cost and name follow their own rules");
    const e = await row(edited);
    assert.deepEqual(prices(e), [20200, 20200, 19700, 19300], "a hand-edited product keeps the app's prices too");
    assert.deepEqual([e.stock_qty, Number(e.net_cost_amd), e.name], [3, 4200, "Edited By Hand"]);
    assert.deepEqual(prices(await row(fresh)), [30000, 30000, 29500, 29100], "a NEW product still starts with Excel's prices");
    const historyAfter = Number((await pool.query("SELECT count(*) FROM product_price_history WHERE product_id IN (SELECT id FROM products WHERE erp_product_id = ANY($1))", [[erpId, edited]])).rows[0].count);
    assert.equal(historyAfter, historyBefore, "no tier price change is logged (so no price_changed notification) while off");

    // the differences list: app next to Excel per price
    diff = await apiRequest("/api/settings/tier-price-differences", { cookie });
    const mine = diff.data.products.find((d) => d.id === p.id);
    assert.deepEqual([mine.app_unit, mine.excel_unit, mine.app_bronze, mine.excel_bronze, mine.app_gold, mine.excel_gold], [10200, 11000, 10500, 11000, 9300, 10100]);
    const freshId = (await row(fresh)).id;
    assert.ok(!diff.data.products.some((d) => d.id === freshId), "a product equal to Excel is not listed");
    // a blank Silver / Gold cell is stored blank (the copy never keeps a price Excel no longer has) and is not a difference
    // (the whole workbook again: a product an upload does not name has left the workbook and keeps no stored Excel price, 1.672.0)
    await send([product(erpId, 11000, { stock_qty: 7, net_cost_amd: 4100, name: "Tier Oil Renamed" }), product(edited, 21000, { silver_price_amd: null, gold_price_amd: null }), product(fresh, 30000)]);
    const blank = await row(edited);
    assert.deepEqual([blank.erp_silver_price_amd, blank.erp_gold_price_amd], [null, null]);
    assert.deepEqual(prices(blank), [20200, 20200, 19700, 19300], "the app keeps its prices while off");
    // an inactive product keeps its prices when the switch goes on (its Excel copy may be old; the list never showed it)
    await pool.query("UPDATE products SET active = false WHERE erp_product_id = $1", [fresh]);
    await pool.query("UPDATE products SET erp_bronze_price_amd = 99999 WHERE erp_product_id = $1", [fresh]);

    // ON again: Excel's stored prices apply at once, tier changes go to the price history
    const on = await apiRequest("/api/settings", { method: "PATCH", cookie, body: { tier_prices_from_excel: true } });
    assert.equal(on.data.tier_prices_from_excel, true);
    assert.ok(on.data.tier_prices_changed >= 2);
    assert.deepEqual(prices(await row(erpId)), [11000, 11000, 10500, 10100]);
    assert.deepEqual(prices(await row(edited)), [21000, 21000, 19700, 19300], "a price Excel leaves blank keeps the app's");
    assert.equal(Number((await row(fresh)).bronze_price_amd), 30000, "an inactive product is not changed");
    const h = (await pool.query("SELECT old_value, new_value, changed_by, note FROM product_price_history WHERE product_id = $1 AND price_type = 'bronze' ORDER BY id DESC LIMIT 1", [p.id])).rows[0];
    assert.deepEqual([Number(h.old_value), Number(h.new_value), h.changed_by, h.note], [10500, 11000, admin.id, "Tier prices from Excel: on"]);
    // already on: saving "on" again applies nothing
    await pool.query("UPDATE products SET bronze_price_amd = 10800 WHERE id = $1", [p.id]);
    const again = await apiRequest("/api/settings", { method: "PATCH", cookie, body: { tier_prices_from_excel: true } });
    assert.equal(again.data.tier_prices_changed, 0);
    assert.equal(Number((await row(erpId)).bronze_price_amd), 10800);

    // RBAC and validation: only who may change app settings
    const rep = await loginAs((await createUser("sales_manager")).email);
    assert.equal((await apiRequest("/api/settings/tier-price-differences", { cookie: rep })).status, 403);
    assert.equal((await apiRequest("/api/settings", { method: "PATCH", cookie: rep, body: { tier_prices_from_excel: false } })).status, 403);
    assert.equal((await apiRequest("/api/settings", { method: "PATCH", cookie, body: { tier_prices_from_excel: "no" } })).status, 400);
    assert.equal((await pool.query("SELECT tier_prices_from_excel FROM app_settings WHERE id = 1")).rows[0].tier_prices_from_excel, true);
  } finally {
    await pool.query("DELETE FROM product_price_history WHERE product_id IN (SELECT id FROM products WHERE erp_product_id = ANY($1))", [[erpId, edited, fresh]]);
    await pool.query("DELETE FROM products WHERE erp_product_id = ANY($1)", [[erpId, edited, fresh]]);
    await pool.query("UPDATE app_settings SET tier_prices_from_excel = $1 WHERE id = 1", [saved.tier_prices_from_excel]);
  }
});

// 2026-10-24: the returns step threw on a database without migration 143 and the whole sync rolled back, so nothing was updated. An optional
// step now runs in a SAVEPOINT: its failure is reported, the rest of the transaction (the sync) goes on.
test("optionalSyncStep: a failing derived step is skipped, the transaction stays usable and the failure is reported", async () => {
  const { optionalSyncStep } = await import("../../src/erp/routes/erpSync.js");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const warnings = [];
    const out = await optionalSyncStep(client, "match returns", () => client.query("SELECT 1 FROM table_that_does_not_exist_144"), warnings);
    assert.equal(out, null);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /match returns/);
    assert.equal((await client.query("SELECT 7 AS n")).rows[0].n, 7, "the transaction must still be usable");
    assert.equal(await optionalSyncStep(client, "ok step", async () => 42, warnings), 42);
    assert.equal(warnings.length, 1);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

// Owner, 2026-11-27: the purchase Excel must carry the workbook's SKU (Castrol's code), not the product id.
test("POST /api/erp-sync: sku syncs from the workbook; a blank later value keeps it", async () => {
  const erpId = `ITEST-SKU-${Date.now()}`;
  try {
    let res = await syncRequest({ customers: [], products: [{ erp_product_id: erpId, name: "SKU Test Oil", unit_price_amd: 10000, sku: " 15D5A2 " }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal((await pool.query("SELECT sku FROM products WHERE erp_product_id = $1", [erpId])).rows[0].sku, "15D5A2");
    res = await syncRequest({ customers: [], products: [{ erp_product_id: erpId, name: "SKU Test Oil", unit_price_amd: 10000 }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    assert.equal(res.status, 200);
    assert.equal((await pool.query("SELECT sku FROM products WHERE erp_product_id = $1", [erpId])).rows[0].sku, "15D5A2", "an older bot without sku keeps it");
    res = await syncRequest({ customers: [], products: [{ erp_product_id: erpId, name: "SKU Test Oil", unit_price_amd: 10000, sku: "15D5B0" }] }, { "X-Sync-Key": SYNC_KEY, ...BYPASS });
    assert.equal((await pool.query("SELECT sku FROM products WHERE erp_product_id = $1", [erpId])).rows[0].sku, "15D5B0");
  } finally {
    await pool.query("DELETE FROM products WHERE erp_product_id = $1", [erpId]);
  }
});

// Owner, 2026-12-11 ("Castrol and CASTROL are the same"): a batch with two spellings of a brand for one channel and month made the insert's
// ON CONFLICT fail ("cannot affect row a second time") and the whole sync roll back. Now they are one row, liters summed, written the way
// most rows of the batch write the brand.
test("POST /api/erp-sync: brand_volume with 'Castrol' and 'CASTROL' for one channel and month is one row, liters summed", async () => {
  const before = (await pool.query("SELECT channel_code, month, brand, liters FROM perf_actuals_brand_monthly")).rows;
  const channel = `ITEST-BV-${Date.now()}`;
  try {
    const res = await syncRequest(
      {
        customers: [],
        brand_volume: [
          { channel_code: channel, month: "2026-11-01", brand: "Castrol", liters: 10 },
          { channel_code: channel, month: "2026-11-01", brand: "CASTROL", liters: 5 },
          { channel_code: channel, month: "2026-11-01", brand: "castrol ", liters: 1.5 },
          { channel_code: channel, month: "2026-11-01", brand: "Lotos", liters: 2 },
          { channel_code: channel, month: "2026-10-01", brand: "Castrol", liters: 3 },
        ],
      },
      { "X-Sync-Key": SYNC_KEY, ...BYPASS }
    );
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const { rows } = await pool.query(
      "SELECT to_char(month, 'YYYY-MM') AS month, brand, liters::float8 AS liters FROM perf_actuals_brand_monthly WHERE channel_code = $1 ORDER BY month, brand",
      [channel]
    );
    assert.deepEqual(rows, [
      { month: "2026-10", brand: "Castrol", liters: 3 },
      { month: "2026-11", brand: "Castrol", liters: 16.5 },
      { month: "2026-11", brand: "Lotos", liters: 2 },
    ]);
  } finally {
    await pool.query("TRUNCATE perf_actuals_brand_monthly");
    for (const r of before) {
      await pool.query("INSERT INTO perf_actuals_brand_monthly (channel_code, month, brand, liters) VALUES ($1, $2, $3, $4)", [r.channel_code, r.month, r.brand, r.liters]);
    }
  }
});
