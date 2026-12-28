// Products whose box weight cannot be right (shared/packWeight.js): the list with what the cost becomes, and the correction of several at once
// (owner, 2026-12-28). A corrected or confirmed weight is marked checked, so its cost counts over the Excel's old figure and it leaves the list.
import { pool } from "../db/pool.js";
import { excelLockedChanges, excelLockedFields, getExcelSwitches } from "../erp/excelSwitches.js";
import { packWeightProblem } from "../../../client/public/js/shared/packWeight.js";
import { applyLandingCosts, calculatedLandingAmd, getLandingSettings, PURCHASES_SOURCE } from "./landingCalc.js";
import { lockProductsInOrder } from "./productLocks.js";
import { readCostInputs } from "./productCostLog.js";

const num = (v) => (v === null ? null : Number(v));

export async function listWrongWeights(db = pool) {
  const [{ rows }, s, switches] = await Promise.all([
    db.query(`SELECT * FROM products WHERE active AND cost_inputs_checked_at IS NULL AND size_l > 0 AND items_per_pack > 0 AND pack_netto_kg > 0 ORDER BY brand, name, size_l`),
    getLandingSettings(db),
    getExcelSwitches(db),
  ]);
  return rows.flatMap((p) => {
    const problem = packWeightProblem(p);
    if (!problem) return [];
    // a cost that comes from the purchases does not follow the weight (landingCalc.js applyLandingCosts)
    const next = p.landing_source === PURCHASES_SOURCE ? num(p.landing_cost_amd) : problem.suggested && s.enabled ? calculatedLandingAmd({ ...p, pack_netto_kg: problem.suggested }, s.rate, s.rates) : null;
    return [{
      id: p.id, name: p.name, brand: p.brand, unit: p.unit, items_per_pack: num(p.items_per_pack), pack_netto_kg: num(p.pack_netto_kg),
      landing_cost_amd: num(p.landing_cost_amd), silver_price_amd: num(p.silver_price_amd), suggested_kg: problem.suggested, landing_new_amd: next,
      excel_locked: excelLockedFields("product", p, switches).includes("pack_netto_kg"), // the Excel would bring its weight back: corrected there
    }];
  });
}

export class PackWeightError extends Error {
  constructor(message, status = 400, body = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/** items: [{ id, kg }]. A weight that cannot be right is refused, unless it is the one the card has ("it is right"). All or nothing. */
export async function correctWeights(items, userId, db = pool) {
  if (!Array.isArray(items) || !items.length || items.length > 200) throw new PackWeightError("items must be a list of 1 to 200 products");
  const kgOf = new Map();
  for (const i of items) {
    const id = Number(i?.id);
    const kg = Number(i?.kg);
    if (!Number.isInteger(id) || id <= 0 || !(kg > 0) || kg > 2000) throw new PackWeightError("Each item needs a product and its box weight in kg");
    kgOf.set(id, kg);
  }
  const ids = [...kgOf.keys()];
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await lockProductsInOrder(client, ids);
    const { rows } = await client.query("SELECT * FROM products WHERE id = ANY($1::int[])", [ids]);
    if (rows.length !== ids.length) throw new PackWeightError("Product not found", 404);
    const switches = await getExcelSwitches(client);
    for (const p of rows) {
      const kg = Math.round(kgOf.get(p.id) * 1000) / 1000;
      // "it is right": the card's own weight, kept to its last decimal
      const same = p.pack_netto_kg !== null && Math.abs(Number(p.pack_netto_kg) - kgOf.get(p.id)) < 1e-9;
      kgOf.set(p.id, same ? Number(p.pack_netto_kg) : kg);
      if (same) continue;
      if (packWeightProblem({ ...p, pack_netto_kg: kg })) throw new PackWeightError(`${p.name}: this weight cannot be right`, 400, { code: "weight_unlikely", product_id: p.id });
      if (excelLockedChanges("product", p, { pack_netto_kg: kg }, switches).length) throw new PackWeightError(`${p.name}: the Excel is in charge of this weight`, 409, { code: "excel_locked", product_id: p.id });
    }
    const before = await readCostInputs(client, { productIds: ids });
    await client.query(
      `UPDATE products p SET pack_netto_kg = t.kg, cost_inputs_checked_at = now(), updated_at = now()
         FROM unnest($1::int[], $2::numeric[]) AS t(id, kg) WHERE p.id = t.id`,
      [ids, ids.map((id) => kgOf.get(id))]
    );
    await applyLandingCosts(client, null, { productIds: ids, source: "edit", userId, inputsBefore: before });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { updated: ids.length };
}
