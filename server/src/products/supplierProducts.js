// New purchase > "+ Product" (owner, 2026-12-10: "brand new products which don't exist in our stock and products; add them right from the
// new purchase page"; search + new in one place). A product is put on a supplier's New purchase list:
//  - an existing catalog product (never bought from this supplier): products.purchase_supplier = the supplier;
//  - a brand-new one: created in the catalog with the supplier's price (USD per piece x pieces per box = the Excel's Pack Cost USD), stock 0
//    (known empty: no rep can put it in an order before it arrives -- an unknown stock would pass for staff, orders/orderStock.js), and the
//    selling prices OPTIONAL (owner 2026-12-10: "prices can be optional; a rep cannot sell it because stock will be 0 at that time").
// The selling price is still needed once the goods ARRIVE (then the stock is no longer 0): receiving a purchase with a product that has no
// selling price gives the accountants a task "Set the selling price" (priceMissingTasks below), else the CEO / admin; and until it has one,
// no order can take it (orders/orderStock.js: an app-made product without a selling price is not available, review 2026-12-10).
import { pool } from "../db/pool.js";
import { sameProduct, insertProduct } from "./productCreate.js";
import { applyLandingCosts } from "./landingCalc.js";

export class SupplierProductError extends Error {
  constructor(message, extra = {}) {
    super(message);
    Object.assign(this, extra); // code ("duplicate"), existing
  }
}

const text = (v, max) => (v === undefined || v === null ? "" : String(v).replace(/\s+/g, " ").trim().slice(0, max));
// a non-negative number, or null when empty; `bad` when it is not a number
function amount(v, label, { positive = false, int = false } = {}) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(String(v).replace(",", "."));
  if (!Number.isFinite(n) || n < 0 || (positive && n === 0) || (int && !Number.isInteger(n)) || n > 1e9) throw new SupplierProductError(`${label} must be ${int ? "a whole" : "a"} ${positive ? "positive" : "non-negative"} number`);
  return n;
}

/**
 * Puts a product on `supplier`'s New purchase list. Body: { supplier, product_id } or { supplier, product: { brand, name, size_l, family,
 * cost_usd (a piece), pack_size (pieces in a box), pack_netto_kg, bronze_price_amd, silver_price_amd, gold_price_amd, retail_price_amd,
 * hc_code }, allow_duplicate }. Returns the product row.
 */
export async function addSupplierProduct(body, db = pool, { mayEditProducts = true } = {}) {
  const supplier = text(body?.supplier, 120);
  if (!supplier) throw new SupplierProductError("Choose the supplier");
  if (body?.product_id != null) {
    const id = Number(body.product_id);
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) throw new SupplierProductError("product_id must be a product");
    const { rows: [p] } = await db.query(
      // its stock stays as it is (an unknown stock is sold by staff today; review 2026-12-10): the New purchase list shows it anyway
      // the product card's own supplier (owner 2026-12-10, "Supplier (optional)") is set when the card has none yet -- only by those who
      // may edit a product (canManageProducts); the sales director only puts it on the purchase list (review 2026-12-11)
      `UPDATE products SET purchase_supplier = $2, purchase_supplier_at = now(), updated_at = now(),
              supplier_id = CASE WHEN $3 THEN COALESCE(supplier_id, (SELECT id FROM suppliers WHERE lower(btrim(name)) = lower(btrim($2)) ORDER BY id LIMIT 1))
                                 ELSE supplier_id END
        WHERE id = $1 AND active RETURNING *`,
      [id, supplier, mayEditProducts]
    );
    if (!p) throw new SupplierProductError("Product not found", { code: "not_found" });
    return p;
  }
  const p = body?.product ?? {};
  const name = text(p.name, 120);
  if (!name) throw new SupplierProductError("The product name is required");
  const brand = text(p.brand, 60) || null;
  const family = text(p.family, 40) || null;
  const sizeL = amount(p.size_l, "size_l", { positive: true });
  if (sizeL === null && family !== "Merch") throw new SupplierProductError("The size in liters is required");
  const costUsd = amount(p.cost_usd, "cost_usd");
  const packSize = amount(p.pack_size, "pack_size", { positive: true, int: true });
  const bronze = amount(p.bronze_price_amd, "bronze_price_amd");
  const silver = amount(p.silver_price_amd, "silver_price_amd");
  const retail = amount(p.retail_price_amd, "retail_price_amd");
  const gold = amount(p.gold_price_amd, "gold_price_amd");
  const packKg = amount(p.pack_netto_kg, "pack_netto_kg", { positive: true });
  // a net cost typed by hand (no purchase price to work it out from: Merch)
  const netCost = costUsd === null ? amount(p.net_cost_amd, "net_cost_amd") : null;
  const unit = sizeL ? `${sizeL}L` : null;
  if (body?.allow_duplicate !== true) {
    const same = await sameProduct({ name, brand, unit }, db);
    if (same) throw new SupplierProductError("This product is already in the catalog", { code: "duplicate", existing: same });
  }
  // one transaction: the product, its landing cost and the answer, or nothing (a retry after a failure is not a "duplicate"; review 2026-12-11)
  const client = typeof db.connect === "function" ? await db.connect() : db;
  const own = client !== db;
  try {
    if (own) await client.query("BEGIN");
    const row = await insertProduct(
    // no selling price yet = 0, as a product the Excel sends without one; the arrival task asks for it
    { name, brand, unit, price: bronze ?? 0, retail: retail ?? bronze ?? 0, netCost, silver, family, hcCode: text(p.hc_code, 20) || null, sizeL },
    {
      stockQty: 0,
      // the Excel Products sheet's own pair: Pack Cost USD (a box) and Items per Pack. The box size is never made up: unknown stays empty, so
      // the landing cost is marked an estimate and the order steps are guessed, as for any product (review 2026-12-11); the price is then
      // the price of one piece
      packCostUsd: costUsd === null ? null : Math.round(costUsd * (packSize ?? 1) * 10000) / 10000,
      itemsPerPack: packSize,
      purchaseSupplier: supplier,
      packNettoKg: packKg,
      gold,
    },
    client
    );
    // the landing cost from the supplier's price, as the product card's own create does (landingCalc.js)
    if (row.pack_cost_usd) await applyLandingCosts(client, null, { productIds: [row.id] });
    const { rows: [again] } = await client.query("SELECT * FROM products WHERE id = $1", [row.id]);
    if (own) await client.query("COMMIT");
    return again ?? row;
  } catch (err) {
    if (own) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    if (own) client.release();
  }
}

/** Inside the arrival's transaction: a task "Set the selling price" per product of the invoice that has none (once while one is open). */
export async function priceMissingTasks(client, invoiceId) {
  const { rows: missing } = await client.query(
    `SELECT DISTINCT p.id, p.name, p.brand, p.unit FROM purchase_lines l JOIN products p ON p.id = l.product_id
      WHERE l.invoice_id = $1 AND COALESCE(NULLIF(p.bronze_price_amd, 0), NULLIF(p.unit_price_amd, 0), NULLIF(p.silver_price_amd, 0)) IS NULL
        AND p.family IS DISTINCT FROM 'Merch'
        -- only the app-made ones: an Excel product's prices come from the Excel (orders/orderStock.js counts it the same way; review 2026-12-11)
        AND p.erp_product_id IS NULL
      ORDER BY p.name`,
    [invoiceId]
  );
  if (!missing.length) return 0;
  let assignees = (await client.query("SELECT id FROM users WHERE role = 'accountant' AND status = 'active' ORDER BY id")).rows.map((r) => r.id);
  if (!assignees.length) {
    assignees = (await client.query("SELECT id FROM users WHERE role IN ('ceo', 'admin') AND status = 'active' ORDER BY CASE role WHEN 'ceo' THEN 0 ELSE 1 END, id LIMIT 1")).rows.map((r) => r.id);
  }
  let made = 0;
  for (const p of missing) {
    const title = `Նշել վաճառքի գինը՝ ${[p.brand, p.name, p.unit].filter(Boolean).join(" ")}`.slice(0, 120);
    for (const a of assignees) {
      const { rows: open } = await client.query("SELECT 1 FROM tasks WHERE auto_kind = 'product_price_missing' AND assignee_id = $1 AND title = $2 AND status = 'open' LIMIT 1", [a, title]);
      if (open.length) continue;
      const { rows: [t] } = await client.query(
        "INSERT INTO tasks (title, creator_id, assignee_id, due_date, auto_kind) VALUES ($1, $2, $2, (now() AT TIME ZONE 'Asia/Yerevan')::date, 'product_price_missing') RETURNING id",
        [title, a]
      );
      await client.query("INSERT INTO task_items (task_id, text, sort_order) VALUES ($1, $2, 0)", [
        t.id, "Ապրանքը ստացվել է, բայց վաճառքի գին չունի․ Գնացուցակում նշել Bronze / Silver / Retail գները, որ գործակալները կարողանան վաճառել",
      ]);
      made += 1;
    }
  }
  return made;
}
