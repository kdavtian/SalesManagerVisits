// A product's SKU (owner 2026-12-11: "Allow user to add/edit SKU of products"): typed on the product card, Castrol's code from the
// workbook otherwise (the Excel sync writes it over a typed one when the workbook has a code; erpSync.js). One product per code: the
// same code on another product (case and spaces aside, a switched-off product too) is refused with that product named.
import { pool as defaultPool } from "../db/pool.js";

/** "  15665F " -> "15665F" (kept as typed, spaces out); empty -> null; longer than 64 or not text -> undefined (refused). */
export function cleanSku(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).replace(/\s+/g, "");
  if (!text) return null;
  return text.length <= 64 ? text : undefined;
}

/** The other product that already has this code, or null. */
export async function productWithSku(sku, exceptId = null, db = defaultPool) {
  if (!sku) return null;
  const { rows } = await db.query(
    `SELECT id, name, brand, unit, sku, active FROM products
      WHERE upper(regexp_replace(sku, '\\s+', '', 'g')) = upper($1) AND ($2::int IS NULL OR id <> $2)
      ORDER BY active DESC, id LIMIT 1`,
    [sku, exceptId]
  );
  return rows[0] ?? null;
}
