// Excel product/pricelist import (server/src/products/productImport.js): a net cost
// column is ignored (plan step C5: computed, never stored), and the brand+name+unit identity fallback that stops a
// re-import from creating a duplicate catalog row for a product that was
// never ERP-synced (see erpSync.js's own claim step for the mirror-image
// fix on that side).
import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import { classifyImportRows, applyImportRows } from "../src/products/productImport.js";
import { pool } from "../src/db/pool.js";
import { createUser, cleanupAll, trackProduct } from "./integration/helpers.js";

test.after(async () => {
  await cleanupAll();
});

async function insertProduct(overrides = {}) {
  const { rows } = await pool.query(
    `INSERT INTO products (name, sku, brand, unit, unit_price_amd, bronze_price_amd, retail_price_amd, net_cost_amd, erp_product_id, active)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, true) RETURNING *`,
    [
      overrides.name,
      overrides.sku ?? null,
      overrides.brand ?? null,
      overrides.unit ?? null,
      overrides.standard ?? 5000,
      overrides.retail ?? 6000,
      overrides.net_cost_amd ?? null,
      overrides.erp_product_id ?? null,
    ]
  );
  trackProduct(rows[0].id);
  return rows[0];
}

test("classifyImportRows: a row whose SKU matches nothing still matches an existing never-synced product by brand+name+unit, instead of being classified as new", async () => {
  const existing = await insertProduct({
    name: "Itest Duplicate Guard Oil",
    brand: "Itest Brand",
    unit: "4L",
    standard: 5000,
    retail: 6000,
  });

  const rows = [
    {
      rowNumber: 2,
      brand: "Itest Brand",
      name: "Itest Duplicate Guard Oil",
      unit: "4L",
      sku: "ITEST-SKU-NEW",
      standard: 5200,
      special: null,
      specialFrom: null,
      specialTo: null,
      retail: 6100,
      netCost: 3000,
    },
  ];
  const classified = await classifyImportRows(rows);

  assert.equal(classified.newProducts.length, 0, "must not classify as a new product");
  assert.equal(classified.changedPrices.length, 1);
  assert.equal(classified.changedPrices[0].productId, existing.id);
  assert.equal("newNetCost" in classified.changedPrices[0], false, "C5: no net cost in the import");
});

test("classifyImportRows/applyImportRows: a different net cost in the sheet is no change and is never written (plan step C5)", async () => {
  const existing = await insertProduct({
    name: "Itest Net Cost Oil",
    brand: "Itest Brand",
    unit: "1L",
    standard: 4000,
    retail: 4800,
    net_cost_amd: 2000,
  });
  const user = await createUser("admin");

  const rows = [
    {
      rowNumber: 2,
      brand: "Itest Brand",
      name: "Itest Net Cost Oil",
      unit: "1L",
      sku: null,
      standard: 4000,
      special: null,
      specialFrom: null,
      specialTo: null,
      retail: 4800,
      netCost: 2500,
    },
  ];
  const classified = await classifyImportRows(rows);
  assert.equal(classified.changedPrices.length, 0, "only the net cost differs: unchanged");
  assert.deepEqual(classified.unchanged.map((u) => u.productId), [existing.id]);
  // with a price change too: the price is written, the stored net cost is left as it was
  const priced = await classifyImportRows([{ ...rows[0], standard: 4100 }]);
  assert.equal(priced.changedPrices.length, 1);
  await applyImportRows(priced, user.id);

  const { rows: after } = await pool.query("SELECT net_cost_amd, bronze_price_amd FROM products WHERE id = $1", [existing.id]);
  assert.deepEqual([Number(after[0].net_cost_amd), Number(after[0].bronze_price_amd)], [2000, 4100]);
});

test("classifyImportRows/applyImportRows: a brand-new product's Net Cost column is NOT stored (plan step C5: computed from the landing cost)", async () => {
  const user = await createUser("admin");
  const rows = [
    {
      rowNumber: 2,
      brand: "Itest Brand",
      name: "Itest Brand New Oil",
      unit: "4L",
      sku: null,
      standard: 7000,
      special: null,
      specialFrom: null,
      specialTo: null,
      retail: 8000,
      netCost: 4500,
    },
  ];
  const classified = await classifyImportRows(rows);
  assert.equal(classified.newProducts.length, 1);
  assert.equal("netCost" in classified.newProducts[0], false);

  const result = await applyImportRows(classified, user.id);
  assert.equal(result.created, 1);

  const { rows: created } = await pool.query(
    "SELECT id, net_cost_amd FROM products WHERE name = $1 AND brand = $2",
    ["Itest Brand New Oil", "Itest Brand"]
  );
  assert.equal(created.length, 1);
  trackProduct(created[0].id);
  assert.equal(created[0].net_cost_amd, null);
});

// Review 2026-11-27: the ERP sync now writes the workbook's SKU, and one Castrol code can sit on two products (two sizes). A shared SKU
// must not pick whichever product came last: the row falls back to brand+name+unit.
test("classifyImportRows: a SKU two products share matches by brand+name+unit instead", async () => {
  const sku = `ITEST-SHARED-${Date.now()}`;
  await insertProduct({ name: "Itest Shared Sku Oil", brand: "Itest Brand", unit: "1L", sku, standard: 3000, retail: 3600 });
  const fourL = await insertProduct({ name: "Itest Shared Sku Oil", brand: "Itest Brand", unit: "4L", sku, standard: 9000, retail: 10000 });
  const oneL = (await pool.query("SELECT id FROM products WHERE sku = $1 AND unit = '1L'", [sku])).rows[0];
  const classified = await classifyImportRows([
    { rowNumber: 2, brand: "Itest Brand", name: "Itest Shared Sku Oil", unit: "1L", sku, standard: 3100, special: null, specialFrom: null, specialTo: null, retail: 3700, netCost: null },
    { rowNumber: 3, brand: "Itest Brand", name: "Itest Shared Sku Oil", unit: "4L", sku, standard: 9500, special: null, specialFrom: null, specialTo: null, retail: 10500, netCost: null },
  ]);
  assert.equal(classified.newProducts.length, 0);
  assert.equal(classified.duplicates.length, 0, "both sizes of one SKU are imported (Codex review)");
  assert.equal(classified.changedPrices.length, 2);
  assert.deepEqual(classified.changedPrices.map((c) => c.productId).sort((a, b) => a - b), [oneL.id, fourL.id].sort((a, b) => a - b), "each size by its name and size, not the last product with that SKU");
  assert.ok(!classified.missingProducts.some((m) => m.id === oneL.id || m.id === fourL.id));
});
