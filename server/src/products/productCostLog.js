// The product's cost history (plan step B3, migration 254): who changed which cost input of a product, when, from what to what, and every
// change of the stored landing cost that followed. Written in ONE insert per call (never a row-by-row loop) by the one place that
// recalculates landing costs (landingCalc.js applyLandingCosts): the product edit, the Excel sync, an Excel switch turned on, "take
// Excel's" on the differences screen and the company cost model all end there. Read by the product page's Cost card (productCost.js).
import { pool } from "../db/pool.js";

/** The cost inputs of a product: what the landing cost is calculated from (the brand too, but that is the product's identity, not a cost). */
export const COST_INPUT_FIELDS = Object.freeze(["pack_cost_usd", "items_per_pack", "pack_netto_kg", "size_l"]);
export const COST_LOG_SOURCES = Object.freeze(["edit", "excel_sync", "cost_model", "take_excel", "recalc", "purchases"]);
export const COST_LOG_LIMIT = 50;

const numOrNull = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
// stored as numeric(…) with up to 4-6 decimals: 12 and "12.0000" are the same value
const same = (a, b) => (a === null ? b === null : b !== null && Math.abs(a - b) < 1e-9);

/**
 * The cost inputs that differ between two rows of the same product: [{ field, old, new }] (pure).
 * `before` may be undefined (nothing known before): then nothing is reported.
 */
export function costInputChanges(before, after) {
  if (!before || !after) return [];
  const out = [];
  for (const field of COST_INPUT_FIELDS) {
    const o = numOrNull(before[field]);
    const n = numOrNull(after[field]);
    if (!same(o, n)) out.push({ field, old: o, new: n });
  }
  return out;
}

/** The cost inputs (and landing cost) of products, by id: the "before" a writer hands to applyLandingCosts. One query. */
export async function readCostInputs(db = pool, { productIds = null, erpIds = null } = {}) {
  const { rows } = await db.query(
    `SELECT id, ${COST_INPUT_FIELDS.join(", ")}, landing_cost_amd FROM products
      WHERE ($1::int[] IS NULL OR id = ANY($1)) AND ($2::text[] IS NULL OR erp_product_id = ANY($2))`,
    [productIds, erpIds]
  );
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Writes the rows in ONE insert. rows: [{ product_id, field, old_value, new_value, landing_source? }]; source one of COST_LOG_SOURCES.
 * `db` = a pool or the caller's transaction client (the history is then part of the same change).
 */
export async function writeCostLog(db, rows, { source = "recalc", userId = null } = {}) {
  if (!rows.length) return 0;
  if (!COST_LOG_SOURCES.includes(source)) throw new Error(`unknown cost log source ${source}`);
  await db.query(
    `INSERT INTO product_cost_log (product_id, field, old_value, new_value, landing_source, source, changed_by)
     SELECT t.product_id, t.field, t.old_value, t.new_value, t.landing_source, $6, $7
       FROM unnest($1::int[], $2::text[], $3::numeric[], $4::numeric[], $5::text[]) AS t(product_id, field, old_value, new_value, landing_source)`,
    [rows.map((r) => r.product_id), rows.map((r) => r.field), rows.map((r) => r.old_value), rows.map((r) => r.new_value), rows.map((r) => r.landing_source ?? null), source, userId]
  );
  return rows.length;
}

/** The newest history rows of one product (one query, the name of who changed it joined in). */
export async function listProductCostLog(productId, { limit = COST_LOG_LIMIT, db = pool } = {}) {
  const { rows } = await db.query(
    `SELECT l.id, l.field, l.old_value::float8 AS old_value, l.new_value::float8 AS new_value, l.landing_source, l.source, l.changed_at,
            u.name AS changed_by_name
       FROM product_cost_log l LEFT JOIN users u ON u.id = l.changed_by
      WHERE l.product_id = $1
      ORDER BY l.changed_at DESC, l.id DESC LIMIT $2`,
    [productId, Math.min(Math.max(Number(limit) || COST_LOG_LIMIT, 1), 200)]
  );
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}
