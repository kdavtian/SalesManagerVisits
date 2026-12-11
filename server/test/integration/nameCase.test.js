// Brand and product-line names are not case sensitive (owner, 2026-12-11: "Castrol and CASTROL are the same"): every report, filter and
// sync that groups or filters by brand treats "Kcase", "KCASE" and " kcase  " as one brand, shown the way most rows write it.
// (The erp-sync brand_volume batch with two spellings lives in erpSync.test.js, which owns the sync's snapshot/restore.)
import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, loginAs, apiRequest, testBaseUrl } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";
import { NAME_DISPLAY_SQL, NAME_KEY_SQL } from "../../src/products/nameKeySql.js";
import { canonicalSpelling, nameKey } from "../../src/shared/nameKey.js";

const stamp = Date.now();
const today = yerevanToday();
// the same brand, three ways (the first is the most frequent spelling below)
const B = `Kcase${stamp}`;
const B_UP = B.toUpperCase();
const B_SPACED = `  ${B.toLowerCase()} `;
const CHANNEL = `NC-${stamp}`;
let admin, cookie, customer;
const products = [];

const line = (orderId, product, qty, brand) =>
  pool.query(
    `INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, brand, product_name, size_l, qty, unit_price_amd, revenue_amd, sales_rep)
     VALUES ($1, $2, $3::date, $4, $5, $6, '1', $7, 1, 100, NULL)`,
    [customer.erp_customer_id, `NC-${stamp}-${orderId}`, today, product.erp_product_id, brand, product.name, qty]
  );

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  cookie = await loginAs(admin.email);
  customer = await createCustomer({ created_by: admin.id, erp_customer_id: `NC-${stamp}` });
  // two products with "Kcase", one "KCASE", one " kcase  "; the line "Mag" / "MAG" the same way
  for (const [i, brand, family] of [
    [1, B, "Magline"],
    [2, B, "Magline"],
    [3, B_UP, "MAGLINE"],
    [4, B_SPACED, "magline "],
  ]) {
    const p = await createProduct({ name: `NameCase ${stamp} ${i}`, unit: "1L" });
    const erp = `NC-${stamp}-P${i}`;
    await pool.query("UPDATE products SET brand = $2, family = $3, erp_product_id = $4, bronze_price_amd = 1000, stock_qty = 5 WHERE id = $1", [p.id, brand, family, erp]);
    products.push({ ...p, brand, family, erp_product_id: erp });
  }
  // liters: Kcase 1 + 2, KCASE 3, " kcase " 4 = 10 L of one brand
  await line(1, products[0], 1, B);
  await line(2, products[1], 2, B);
  await line(3, products[2], 3, B_UP);
  await line(4, products[3], 4, B_SPACED);
  // a brand no product has, in two spellings: still one row (grouped by key), 1 + 1 L
  await line(5, products[0], 1, `Zz${stamp}`);
  await line(6, products[0], 1, `ZZ${stamp}\t`);
});

test.after(async () => {
  await pool.query("DELETE FROM erp_order_lines WHERE order_id LIKE $1", [`NC-${stamp}-%`]);
  await pool.query("DELETE FROM perf_actuals_brand_monthly WHERE channel_code = $1", [CHANNEL]);
  await cleanupAll();
  await stopTestServer();
});

test("volume report: two spellings of a brand are one row, one facet and one filter", async () => {
  const base = `period=today&compare=none&cq=NC-${stamp}`;
  const byBrand = await apiRequest(`/api/volume-report?${base}&group_by=brand`, { cookie });
  assert.equal(byBrand.status, 200, JSON.stringify(byBrand.data).slice(0, 300));
  assert.deepEqual(
    byBrand.data.rows.map((r) => [nameKey(r.label), r.liters]),
    [[B.toLowerCase(), 10], [`zz${stamp}`, 2]],
    "Kcase + KCASE + ' kcase ' = one row of 10 L; Zz + ZZ (no product has it) = one row of 2 L"
  );
  assert.equal(byBrand.data.rows[0].label, B, "written the way most products write it");
  const byFamily = await apiRequest(`/api/volume-report?${base}&group_by=family`, { cookie });
  assert.deepEqual(byFamily.data.rows.map((r) => [r.label, r.liters]), [["Magline", 12]]);
  // the facet lists the brand once
  assert.equal(byBrand.data.facets.brand.filter((f) => f.key.toLowerCase() === B.toLowerCase()).length, 1);
  // a filter with another spelling still finds every line
  for (const spelling of [B, B_UP, B.toLowerCase()]) {
    const res = await apiRequest(`/api/volume-report?${base}&brands=${encodeURIComponent(spelling)}`, { cookie });
    assert.equal(res.data.totals.liters, 10, spelling);
  }
  const fam = await apiRequest(`/api/volume-report?${base}&families=MAGLINE`, { cookie });
  assert.equal(fam.data.totals.liters, 12);
  const zz = await apiRequest(`/api/volume-report?${base}&brands=zZ${stamp}`, { cookie });
  assert.equal(zz.data.totals.liters, 2);
  assert.equal(byBrand.data.facets.brand.filter((f) => nameKey(f.key) === `zz${stamp}`).length, 1);
});

test("brand volume (team performance and reports): two spellings in one month are one row", async () => {
  const month = `${today.slice(0, 7)}-01`;
  await pool.query(
    "INSERT INTO perf_actuals_brand_monthly (channel_code, month, brand, liters) VALUES ($1, $2, $3, 5), ($1, $2, $4, 7), ($1, $2, $5, 1)",
    [CHANNEL, month, B, B_UP, `${B} `]
  );
  const summary = await apiRequest("/api/team-performance/brand-actuals-summary", { cookie });
  assert.equal(summary.status, 200);
  const mine = summary.data.filter((r) => r.brand.trim().toLowerCase() === B.toLowerCase());
  assert.equal(mine.length, 1, JSON.stringify(mine));
  assert.equal(Number(mine[0].liters), 13);
  assert.equal(mine[0].brand, B, "the spelling most rows use");

  const report = await apiRequest(`/api/reports/brand-volume?month=${today.slice(0, 7)}&sales_channel=${encodeURIComponent(CHANNEL)}`, { cookie });
  assert.equal(report.status, 200, JSON.stringify(report.data).slice(0, 300));
  assert.deepEqual(report.data.rows.map((r) => [r.brand, Number(r.liters)]), [[B, 13]]);
  assert.deepEqual(report.data.by_brand.map((r) => [r.brand, Number(r.total_liters)]), [[B, 13]]);
});

test("warehouse inventory: the brand filter ignores case and spacing; the brand list has the brand once", async () => {
  const ids = new Set(products.map((p) => p.id));
  for (const spelling of [B, B_UP, ` ${B.toLowerCase()}`]) {
    const res = await apiRequest(`/api/warehouse/inventory?brand=${encodeURIComponent(spelling)}`, { cookie });
    assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 300));
    assert.equal(res.data.filter((r) => ids.has(r.id)).length, 4, spelling);
  }
  const brands = await apiRequest("/api/warehouse/inventory/brands", { cookie });
  assert.deepEqual(
    brands.data.filter((b) => b.trim().toLowerCase() === B.toLowerCase()),
    [B]
  );
});

test("products: Excel export and bulk price update by brand ignore case and spacing", async () => {
  const csrf = cookie.match(/csrf_token=([^;]+)/)[1];
  const res = await fetch(`${testBaseUrl()}/api/products/export/xlsx?brand=${encodeURIComponent(B_UP)}&family=magline&cols=standard`, {
    headers: { Cookie: cookie, "X-CSRF-Token": csrf },
  });
  assert.equal(res.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  const names = [];
  wb.getWorksheet("Pricelist").eachRow((row, n) => n > 1 && names.push(row.getCell(4).value));
  assert.deepEqual(names.filter((n) => String(n).startsWith(`NameCase ${stamp}`)).sort(), products.map((p) => p.name).sort());

  const preview = await apiRequest("/api/products/bulk-price-update", {
    method: "POST",
    cookie,
    body: { brand: B.toLowerCase(), price_field: "bronze_price_amd", operation: "fixed", value: 10, apply: false },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data).slice(0, 300));
  assert.equal(preview.data.count, 4, "every spelling of the brand is in the change list");
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM products WHERE id = ANY($1) AND bronze_price_amd = 1000", [products.map((p) => p.id)]);
  assert.equal(rows[0].n, 4, "a preview writes nothing");
});

test("SQL and phone keys agree on tabs, line breaks and the no-break space; the display tie-break is the same", async () => {
  const inputs = ["Castrol\t", "Castrol\u00a0", "\nCastrol", "Castrol ", " CASTROL\r\n", "\u2003castrol\u3000", "Castrol\u00a0\u00a0Edge", "Castrol\t \nEdge"];
  for (const v of inputs) {
    const { rows } = await pool.query(`SELECT ${NAME_KEY_SQL("$1::text")} AS k`, [v]);
    assert.equal(rows[0].k, nameKey(v), JSON.stringify(v));
  }
  assert.deepEqual(inputs.map(nameKey).slice(0, 6), Array(6).fill("castrol"));
  // the shown spelling: SQL mode() and the phone's canonicalSpelling pick the same one, ties included
  for (const values of [["castrol", "Castrol"], ["Castrol", "CASTROL"], ["CASTROL", "CASTROL", "Castrol"], ["castrol", "Castrol", "cASTROL"]]) {
    const { rows } = await pool.query(`SELECT ${NAME_DISPLAY_SQL("v")} AS shown FROM unnest($1::text[]) v`, [values]);
    assert.equal(rows[0].shown, canonicalSpelling(values).get("castrol"), JSON.stringify(values));
  }
});

test("pivot: a filter on 'KCASE' finds the lines spelled 'Kcase' and ' kcase '; the brand shows one spelling", async () => {
  const run = (filterValue, op = "in") =>
    apiRequest("/api/pivot/run", {
      method: "POST",
      cookie,
      body: {
        spec: {
          source: "sales",
          mode: "list",
          fields: ["order", "brand"],
          filters: [
            { field: "order", op: "contains", value: `NC-${stamp}-` },
            { field: "brand", op, value: filterValue },
          ],
        },
      },
    });
  const r = await run([B_UP]);
  assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));
  assert.equal(r.data.rows.length, 4);
  assert.deepEqual([...new Set(r.data.rows.map((row) => row[1]))], [B]);
  assert.equal((await run(` ${B.toLowerCase()}\t`, "eq")).data.rows.length, 4);
  assert.equal((await run([B_UP], "not_in")).data.rows.length, 2, "only the two Zz lines");
});

test("products: a bulk price update by a blank brand or line is refused", async () => {
  for (const body of [{ brand: "   " }, { family: "\t" }, { brand: B, family: " " }]) {
    const res = await apiRequest("/api/products/bulk-price-update", {
      method: "POST",
      cookie,
      body: { ...body, price_field: "bronze_price_amd", operation: "fixed", value: 10, apply: false },
    });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
});
