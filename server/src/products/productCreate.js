// Creating a catalog product for New purchase's "New product" (supplierProducts.js); the product card's own create (routes/products.js)
// makes the same duplicate check.
// The same brand + name + size already in the catalog (owner, 2026-11-07: one product, not two) is said back with the existing one, and saved
// only when the person confirms it is a different product (allow_duplicate). Same comparison as the Excel sync's claim step, so when the
// Excel later has the product it links to this one.
import { pool } from "../db/pool.js";

/** The product with the same brand, name and size (case and spaces ignored), or null. */
export async function sameProduct({ name, brand = null, unit = null }, db = pool) {
  const { rows } = await db.query(
    `SELECT id, name, brand, unit FROM products
      WHERE lower(regexp_replace(trim(name), '\\s+', ' ', 'g')) = lower(regexp_replace(trim($1), '\\s+', ' ', 'g'))
        AND lower(regexp_replace(trim(coalesce(brand, '')), '\\s+', ' ', 'g')) = lower(regexp_replace(trim(coalesce($2, '')), '\\s+', ' ', 'g'))
        AND lower(regexp_replace(trim(coalesce(unit, '')), '\\s+', '', 'g')) = lower(regexp_replace(trim(coalesce($3, '')), '\\s+', '', 'g'))
      LIMIT 1`,
    [String(name), brand || null, unit || null]
  );
  return rows[0] ?? null;
}

/**
 * Inserts the product (values already checked by the caller). `extra` = the New purchase fields: stock_qty (0 = known empty, so nobody can
 * sell it before it arrives), pack_cost_usd / items_per_pack (the supplier's price, as the Excel Products sheet holds it), purchase_supplier.
 */
export async function insertProduct(p, extra = {}, db = pool) {
  const { rows } = await db.query(
    `INSERT INTO products (name, sku, brand, unit, unit_price_amd, bronze_price_amd, retail_price_amd, net_cost_amd, silver_price_amd, family, hc_code, size_l,
                           stock_qty, pack_cost_usd, items_per_pack, purchase_supplier, purchase_supplier_at, pack_netto_kg, gold_price_amd, supplier_id)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, CASE WHEN $15::text IS NULL THEN NULL ELSE now() END, $16, $17,
             -- the card's supplier: the one it is bought from, when that name is a supplier
             (SELECT id FROM suppliers WHERE $15::text IS NOT NULL AND lower(btrim(name)) = lower(btrim($15::text)) ORDER BY id LIMIT 1)) RETURNING *`,
    [
      String(p.name).trim(), p.sku || null, p.brand ? String(p.brand).trim() : null, p.unit || null, p.price, p.retail, p.netCost ?? null, p.silver ?? null,
      p.family ? String(p.family).trim() : null, p.hcCode ? String(p.hcCode).trim() : null, p.sizeL ?? null,
      extra.stockQty ?? null, extra.packCostUsd ?? null, extra.itemsPerPack ?? null, extra.purchaseSupplier ?? null, extra.packNettoKg ?? null,
      extra.gold ?? null,
    ]
  );
  return rows[0];
}
