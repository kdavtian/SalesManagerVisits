import { packFiguresChanged, packWeightProblem } from "../../../../client/public/js/shared/packWeight.js";
import { PackWeightError, correctWeights, listWrongWeights } from "../packWeights.js";
import { sendProductImage } from "../productImageSend.js";
import fs from "node:fs";
import { lockProductsInOrder } from "../productLocks.js";
import { logManualStock } from "../../orders/stockBaseline.js";
import path from "node:path";
import { Router } from "express";
import ExcelJS from "exceljs";
import multer from "multer";
import { inTransaction, pool, runLongWork } from "../../db/pool.js";
import { requireAuth, requireProductManager } from "../../middleware/auth.js";
import { seesProductCosts, canAddProducts } from "../../shared/roles.js";
import { applyLandingCosts, landingPreview } from "../landingCalc.js";
import { cleanSku, productWithSku } from "../productSku.js";
import { shownNetCost } from "../../orders/discountPolicy.js";
import { getCostModel } from "../costModelStore.js";
import { INPUT_LIMITS, checkNumberInput, isExciseFree } from "../../../../client/public/js/costModel.js";
import { getEffectiveProductPricing } from "../pricingService.js";
import { photoUpload, uploadDirPath } from "../../shared/upload.js";
import { matchesDeclaredImageType } from "../../utils/imageSniff.js";
import { parseImportFile, classifyImportRows, applyImportRows } from "../productImport.js";
import { normalizeErpText, normalizeErpUnitKey } from "../../erp/erpTransform.js";
import { yerevanToday } from "../../utils/yerevanDate.js";
import { HOLDS_STOCK_SQL, SUBMITTED_SQL, stockFigureCtes, STOCK_FIGURE_JOINS } from "../../orders/appStock.js";
import { canConfirmOrders, canDeliverOrders, canRecordOrders } from "../../shared/roles.js";
import { NAME_EQ_SQL } from "../nameKeySql.js";
import { nameKey } from "../../shared/nameKey.js";
import { excelLockedBody, excelLockedChanges, excelLockedFields, getExcelSwitches } from "../../erp/excelSwitches.js";
import { EDIT_PRICE_FIELDS, PRICE_HISTORY_FIELD, guardPriceEdit, logPriceChanges } from "../productPriceWriter.js";
import { mineCustomersSql } from "../../customers/customerAccess.js";

const samePrice = (a, b) => (a === null || a === undefined ? null : Number(a)) === (b === null || b === undefined ? null : Number(b));

// In-memory (not disk) -- an import workbook is parsed and discarded, never
// served back, so there's no reason to write it to disk first.
const xlsxUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

export const productsRouter = Router();

productsRouter.use(requireAuth);

// Gold price and every supplier cost (landing, net, pack cost in USD, the workbook's landing figure) are management-only: a sales manager's
// API response simply does not carry them (not merely hidden in the UI). An ALLOW-list, not a deny-list (improvement plan 0.14): a column
// added to products later reaches these roles only once it is named here. test/integration/phase0Permissions.test.js fails until every
// products column is in exactly one of the two lists, so a new column always gets that decision.
export const PRODUCT_FIELDS_FOR_ALL = [
  // the products table
  "id", "name", "sku", "brand", "unit", "unit_price_amd", "active", "created_at", "updated_at", "erp_product_id", "synced_at",
  "manually_edited_at", "family", "bronze_price_amd", "silver_price_amd", "stock_qty", "retail_price_amd", "image_path", "hc_code",
  "description", "approvals", "specs", "is_commercial", "items_per_pack", "pack_netto_kg", "size_l", "erp_retail_price_amd", "viscosity",
  "viscosity_manual", "stock_changed_at",
  // computed by fetchPricedProducts' query
  "reserved_qty", "submitted_qty", "back_on_shelf_qty", "promo_id", "promo_price_amd", "promo_starts_on", "promo_ends_on",
];
// supplier_id (migration 243): who the product is bought from sits with the purchase price, so with the costs
// erp_*_price_amd (migration 247): Excel's own base / tier prices beside the app's ("Tier prices from Excel"), management only like Gold
export const PRODUCT_COST_FIELDS = [
  "gold_price_amd", "landing_cost_amd", "net_cost_amd", "pack_cost_usd", "landing_workbook_amd", "landing_source", "cost_inputs_checked_at", "supplier_id",
  "erp_unit_price_amd", "erp_bronze_price_amd", "erp_silver_price_amd", "erp_gold_price_amd",
  // Excel's other values kept beside the app's (migration 251, the Excel sync switches, erp/excelSwitches.js): only the people who
  // decide between Excel and the app read them, so they travel with the management fields (a rep's product list does not grow)
  "erp_name", "erp_brand", "erp_unit", "erp_family", "erp_stock_qty", "erp_active", "erp_hc_code", "erp_sku",
  "erp_pack_cost_usd", "erp_items_per_pack", "erp_pack_netto_kg", "erp_size_l",
  // per-product "price set in the app, Excel sync off" (migration 257, plan step B6: an approved price proposal): management only
  "prices_from_excel", "retail_price_from_excel",
];
const ALLOWED_FOR_ALL = new Set(PRODUCT_FIELDS_FOR_ALL);

// `rates` = the company cost model (costModelStore.js getCostModel), read once per request by the caller.
function redactProduct(row, role, rates) {
  if (!seesProductCosts(role)) {
    return Object.fromEntries(Object.entries(row).filter(([key]) => ALLOWED_FOR_ALL.has(key)));
  }
  return withComputedNetCost(row, rates);
}

// net_cost_amd in every product answer is the COMPUTED net cost (discountPolicy.js shownNetCost: per pack at the wholesale price, null
// without a landing cost), never Excel's stored number (plan step C5, owner 2026-12-21: "no need it"). The field keeps its name so a phone
// still on an older app shows the computed number, not nothing. `rates` = the company cost model.
export function withComputedNetCost(row, rates) {
  row.net_cost_amd = shownNetCost(row, rates);
  return row;
}

// Shared by GET / (the catalog/order-entry list) and the Excel export --
// one query, one pricing computation, so both surfaces show identical
// numbers. `where`/`params` let each caller filter differently (active
// only vs. explicit ids, a name search, etc).
// `excelSwitches` (getExcelSwitches()): each product also says which of its fields the Excel sync is in charge of (`excel_locked`,
// erp/excelSwitches.js), read from the full row before the role's fields are taken out. Only the product's own page asks for it.
export async function fetchPricedProducts(where, params, role, { excelSwitches = null } = {}) {
  // The one promo (if any) covering today, per product -- ORDER BY +
  // LIMIT 1 picks the most recently created if two promo windows somehow
  // overlap, rather than erroring or picking arbitrarily.
  const { rows } = await pool.query(
    `WITH sel AS (SELECT p.id, p.synced_at FROM products p ${where}),
     -- Held by orders (confirmed, packed and out, delivered in the app and not in the Excel yet), wanted by submitted orders (they do not
     -- hold: owner, 2026-11-11), back on the shelf and not in the Excel yet (returns, purchases received): orders/appStock.js, one pass.
     ${stockFigureCtes("sel")}
     SELECT p.*,
            COALESCE(st_held.held, 0)::int AS reserved_qty,
            -- submitted orders do not hold stock, but they already want these pieces: the order screen warns the rep (owner, 2026-11-11)
            COALESCE(st_held.submitted, 0)::int AS submitted_qty,
            COALESCE(st_back.qty, 0)::int AS back_on_shelf_qty,
            promo.id AS promo_id, promo.promo_price_amd, promo.starts_on AS promo_starts_on, promo.ends_on AS promo_ends_on
     FROM products p
     ${STOCK_FIGURE_JOINS}
     LEFT JOIN LATERAL (
       SELECT id, promo_price_amd, starts_on, ends_on FROM product_promos
       WHERE product_id = p.id AND (now() AT TIME ZONE 'Asia/Yerevan')::date BETWEEN starts_on AND ends_on
       ORDER BY created_at DESC, id DESC LIMIT 1
     ) promo ON true
     ${where}
     ORDER BY p.brand NULLS LAST, p.family NULLS LAST, p.name`,
    params
  );
  // Every surface (this list, the pricelist page, PDF/print, Excel) reads
  // its prices through the same canonical function -- see pricingService.js.
  const rates = await getCostModel();
  return rows.map((full) => {
    const excelLocked = excelSwitches ? excelLockedFields("product", full, excelSwitches) : null;
    const row = redactProduct(full, role, rates);
    if (excelLocked) row.excel_locked = excelLocked;
    const pricing = getEffectiveProductPricing(
      row,
      row.promo_id ? { promo_price_amd: row.promo_price_amd, starts_on: row.promo_starts_on, ends_on: row.promo_ends_on } : null
    );
    return {
      ...row,
      // free stock (appStock.js freeStockSql): Excel stock − held by orders + back on the shelf (returns, purchases received) not in Excel yet
      available_qty: row.stock_qty === null || row.stock_qty === undefined ? null : Number(row.stock_qty) - row.reserved_qty + row.back_on_shelf_qty,
      effective_standard_amd: pricing.standard,
      effective_special_amd: pricing.special,
      effective_retail_amd: pricing.retail,
      special_valid_from: pricing.specialValidFrom,
      special_valid_to: pricing.specialValidTo,
    };
  });
}

// Everyone (any logged-in role) can browse the catalog to build an order --
// only editing it is restricted to product managers (see requireProductManager).
productsRouter.get("/", async (req, res) => {
  const { q } = req.query;
  const params = [];
  let where = "WHERE p.active";
  if (q) {
    params.push(`%${q}%`);
    where += ` AND (p.name ILIKE $${params.length} OR p.sku ILIKE $${params.length} OR p.brand ILIKE $${params.length})`;
  }
  res.json(await fetchPricedProducts(where, params, req.user.role));
});

// Real .xlsx (not HTML dressed up as one) for the Products & Pricelist
// export -- open to any authenticated role, same as GET / above, since a
// sales manager generating their own pricelist needs this as much as the
// CEO does. Optional filters: brand, family, ids (comma-separated) --
// mirrors whatever the pricelist page currently has selected. Column
// visibility (standard/special/retail) is controlled by the caller via
// cols=standard,special,retail (defaults to all three).
productsRouter.get("/export/xlsx", async (req, res) => {
  const { brand, family, ids, cols } = req.query;
  const params = [];
  let where = "WHERE p.active";
  if (ids) {
    const idList = String(ids).split(",").map(Number).filter(Number.isInteger);
    if (idList.length) {
      params.push(idList);
      where += ` AND p.id = ANY($${params.length})`;
    }
  } else {
    // brand and line without case or extra spaces: "CASTROL" exports the "Castrol" products too (owner, 2026-12-11)
    if (brand) {
      params.push(brand);
      where += ` AND ${NAME_EQ_SQL("p.brand", `$${params.length}`)}`;
    }
    if (family) {
      params.push(family);
      where += ` AND ${NAME_EQ_SQL("p.family", `$${params.length}`)}`;
    }
  }

  const products = await fetchPricedProducts(where, params, req.user.role);
  const columns = new Set(cols ? String(cols).split(",") : ["standard", "special", "retail"]);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "KAD Motors";
  workbook.created = new Date();
  const sheet = workbook.addWorksheet("Pricelist", { views: [{ state: "frozen", ySplit: 1 }] });

  const cols_def = [
    { header: "Brand", key: "brand", width: 14 },
    { header: "Category", key: "category", width: 16 },
    { header: "Product Code", key: "sku", width: 16 },
    { header: "Product Name", key: "name", width: 34 },
    { header: "Package", key: "unit", width: 10 },
  ];
  if (columns.has("standard")) cols_def.push({ header: "Standard Price (AMD)", key: "standard", width: 18 });
  if (columns.has("special")) {
    cols_def.push({ header: "Special Price (AMD)", key: "special", width: 18 });
    cols_def.push({ header: "Special From", key: "specialFrom", width: 14 });
    cols_def.push({ header: "Special To", key: "specialTo", width: 14 });
  }
  if (columns.has("retail")) cols_def.push({ header: "Retail Price (AMD)", key: "retail", width: 18 });
  sheet.columns = cols_def;

  sheet.getRow(1).font = { bold: true };
  sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEFF1F5" } };
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols_def.length } };

  const priceFmt = "#,##0";
  for (const p of products) {
    const row = sheet.addRow({
      brand: p.brand || "",
      category: p.family || "",
      sku: p.sku || "",
      name: p.name,
      unit: p.unit || "",
      standard: p.effective_standard_amd,
      special: p.effective_special_amd ?? null,
      specialFrom: p.special_valid_from || "",
      specialTo: p.special_valid_to || "",
      retail: p.effective_retail_amd,
    });
    if (columns.has("standard")) row.getCell("standard").numFmt = priceFmt;
    if (columns.has("special")) row.getCell("special").numFmt = priceFmt;
    if (columns.has("retail")) row.getCell("retail").numFmt = priceFmt;
  }

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="kad-pricelist-${yerevanToday()}.xlsx"`);
  await workbook.xlsx.write(res);
  res.end();
});

// Any authenticated role can view a product photo (it's shown on the
// catalog/pricelist to everyone) -- only uploading/removing one is
// restricted, same split as the rest of this router.
productsRouter.get("/:id/image", async (req, res) => {
  const { rows } = await pool.query("SELECT image_path FROM products WHERE id = $1", [req.params.id]);
  const imagePath = rows[0]?.image_path;
  if (!imagePath) return res.status(404).json({ error: "No image set" });
  await sendProductImage(req, res, imagePath);
});

// Which orders hold a product's stock right now (owner, 2026-11-11: "I can't find the 17 pcs in other orders"): the very orders behind
// reserved_qty, with their status, so the number can be explained. A rep sees the customer only on their own orders (made by them, or for a
// customer of their own, customers/customerAccess.js); the roles that handle every order (confirm / deliver / record them) see every customer.
productsRouter.get("/:id/holding-orders", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return res.status(404).json({ error: "Not found" });
  const params = [id, req.user.id];
  const mine = await mineCustomersSql(req.user, "c", params); // a customer of his own (customers/customerAccess.js)
  const { rows } = await pool.query(
    `SELECT o.id, o.order_code, o.status, (o.user_id = $2 OR COALESCE(${mine}, false)) AS mine, c.name AS customer_name, SUM(oi.quantity)::int AS quantity,
            to_char(COALESCE((SELECT max(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = CASE WHEN o.status = 'recorded' THEN 'delivered' ELSE o.status END AND h.old_status IS DISTINCT FROM 'recorded'), o.updated_at) AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS since
     FROM order_items oi JOIN orders o ON o.id = oi.order_id LEFT JOIN customers c ON c.id = o.customer_id
     WHERE oi.product_id = $1 AND (${HOLDS_STOCK_SQL} OR ${SUBMITTED_SQL})
     GROUP BY o.id, c.name, c.assigned_manager_id, c.sales_channel
     ORDER BY array_position(ARRAY['submitted', 'confirmed', 'packed_stock_out', 'delivered', 'recorded'], o.status), o.id DESC LIMIT 200`,
    params
  );
  const all = canConfirmOrders(req.user.role) || canDeliverOrders(req.user.role) || canRecordOrders(req.user.role);
  res.json(rows.map(({ mine, ...r }) => (all || mine ? r : { ...r, order_code: null, customer_name: null })));
});

// ---- the product card form (owner 2026-12-10): add a product -- also from the New order page -- with the purchase side ----------------
// The product managers and the sales director (canAddProducts); these routes sit before the managers-only gate below.
const requireProductAdder = (req, res, next) => (canAddProducts(req.user?.role) ? next() : res.status(403).json({ error: "Not allowed" }));
// The purchase side (suppliers, purchase price, landing cost) only for an adder who also sees costs: the sales director adds a product
// with its sale prices only, and never learns a cost from the preview.
const requireCostAdder = (req, res, next) =>
  canAddProducts(req.user?.role) && seesProductCosts(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" });

// The suppliers to pick on the card (id, name and a transporter's real supplier; the Purchases module keeps the rest)
productsRouter.get("/card-suppliers", requireCostAdder, async (_req, res) => {
  // goods_from: a transporter's real supplier, so New purchase's "Castrol" card can choose "Sole Trans" (purchaseSuggestions.js)
  const { rows } = await pool.query("SELECT id, name, NULLIF(btrim(goods_from), '') AS goods_from FROM suppliers WHERE active ORDER BY lower(name)");
  res.json(rows);
});

// The card's live figures while it is typed: the landing cost from the purchase price (and whether it is an estimate)
productsRouter.post("/card-preview", requireCostAdder, async (req, res) => {
  const b = req.body ?? {};
  const num = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) || Number(v) < 0 ? null : Number(v));
  res.json(await landingPreview({ name: b.name ? String(b.name).slice(0, 200) : null, family: b.family ? String(b.family).slice(0, 60) : null, brand: b.brand ? String(b.brand).slice(0, 60) : null, size_l: num(b.size_l), items_per_pack: num(b.items_per_pack), pack_netto_kg: num(b.pack_netto_kg), pack_cost_usd: num(b.pack_cost_usd) }, undefined, { excel: b.excel === true, hasWorkbook: b.has_workbook === undefined ? b.excel === true : b.has_workbook === true }));
});

productsRouter.post("/", requireProductAdder, async (req, res) => {
  const costs = seesProductCosts(req.user.role);
  // a role that does not see costs cannot set them either (Gold, purchase price, supplier): they are dropped. A net cost sent by an
  // older app is ignored for everyone: it is computed, never stored (plan step C5).
  const body = costs ? (req.body ?? {}) : { ...(req.body ?? {}), gold_price_amd: undefined, pack_cost_usd: undefined, supplier_id: undefined };
  const { name, sku, brand, unit, unit_price_amd, retail_price_amd, silver_price_amd, family, hc_code, size_l, allow_duplicate } = body;
  // the product card's purchase side (owner 2026-12-10): all optional; the landing cost is calculated from them below
  const extra = {};
  for (const key of ["gold_price_amd", "pack_cost_usd", "items_per_pack", "pack_netto_kg"]) {
    const v = body[key];
    if (v === undefined || v === null || v === "") continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1e9) return res.status(400).json({ error: `${key} must be a non-negative number` });
    if (n === 0) {
      extra[key] = null; // 0 = not known, as before
      continue;
    }
    // the purchase figures within the limits the phone checks too (costModel.js INPUT_LIMITS, plan step B4); the same 400 as the edit
    const limited = LIMITED_FIELDS.includes(key) ? limitError(key, v) : null;
    if (limited) return res.status(400).json({ error: limited });
    extra[key] = n;
  }
  if (body.supplier_id !== undefined && body.supplier_id !== null && body.supplier_id !== "") {
    const supplierId = Number(body.supplier_id);
    if (!Number.isInteger(supplierId) || supplierId <= 0 || supplierId > 2147483647) return res.status(400).json({ error: "Unknown supplier" });
    const { rows: sup } = await pool.query("SELECT id FROM suppliers WHERE id = $1", [supplierId]);
    if (!sup[0]) return res.status(400).json({ error: "Unknown supplier" });
    extra.supplier_id = supplierId;
  }
  const price = Number(unit_price_amd);
  if (!name || !Number.isFinite(price) || price < 0) {
    return res.status(400).json({ error: "name and a non-negative unit_price_amd are required" });
  }
  const retail = retail_price_amd !== undefined && retail_price_amd !== null ? Number(retail_price_amd) : price;
  if (!Number.isFinite(retail) || retail < 0) {
    return res.status(400).json({ error: "retail_price_amd must be a non-negative number" });
  }
  const silver = silver_price_amd !== undefined && silver_price_amd !== null && silver_price_amd !== "" ? Number(silver_price_amd) : null;
  if (silver !== null && (!Number.isFinite(silver) || silver < 0)) return res.status(400).json({ error: "silver_price_amd must be a non-negative number" });
  const sizeL = size_l !== undefined && size_l !== null && size_l !== "" ? strictNumber(size_l) : null;
  if (sizeL !== null && limitError("size_l", sizeL)) return res.status(400).json({ error: limitError("size_l", sizeL) });
  const skuVal = cleanSku(sku);
  if (skuVal === undefined) return res.status(400).json({ error: "sku must be text up to 64 characters" });
  const skuOwner = await productWithSku(skuVal);
  if (skuOwner) return res.status(409).json({ error: "Another product has this SKU", code: "sku_taken", existing: skuOwner });
  // The same brand + name + size already in the catalog (owner, 2026-11-07: one product, not two): said back with the existing one, saved
  // only when the person confirms it is a different product (allow_duplicate). Same comparison as the Excel sync's claim step.
  if (allow_duplicate !== true) {
    const { rows: same } = await pool.query(
      `SELECT id, name, brand, unit, sku, active FROM products
        WHERE lower(regexp_replace(trim(name), '\\s+', ' ', 'g')) = lower(regexp_replace(trim($1), '\\s+', ' ', 'g'))
          AND lower(regexp_replace(trim(coalesce(brand, '')), '\\s+', ' ', 'g')) = lower(regexp_replace(trim(coalesce($2, '')), '\\s+', ' ', 'g'))
          AND lower(regexp_replace(trim(coalesce(unit, '')), '\\s+', '', 'g')) = lower(regexp_replace(trim(coalesce($3, '')), '\\s+', '', 'g'))
        ORDER BY active DESC, id LIMIT 1`,
      [String(name), brand || null, unit || null]
    );
    if (same[0]) return res.status(409).json({ error: "This product is already in the catalog", code: "duplicate", existing: same[0] });
  }
  // The product, its landing cost and the start of its cost history are ONE change (plan step B3): all or nothing.
  const saved = await inTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO products (name, sku, brand, unit, unit_price_amd, bronze_price_amd, retail_price_amd, silver_price_amd, family, hc_code, size_l,
                             gold_price_amd, pack_cost_usd, items_per_pack, pack_netto_kg, supplier_id)
       VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
      [String(name).trim(), skuVal, brand ? String(brand).trim() : null, unit || null, price, retail, silver, family ? String(family).trim() : null, hc_code ? String(hc_code).trim() : null, sizeL,
       extra.gold_price_amd ?? null, extra.pack_cost_usd ?? null, extra.items_per_pack ?? null, extra.pack_netto_kg ?? null, extra.supplier_id ?? null]
    );
    // the landing cost from the purchase price (exact with the pack figures, else an estimate), as the Excel sync does for its products;
    // the cost history starts with the figures the product was made with, a purchase price or not (productCostLog.js)
    await applyLandingCosts(client, null, { productIds: [rows[0].id], source: "edit", userId: req.user.id, inputsBefore: new Map([[rows[0].id, {}]]) });
    return (await client.query("SELECT * FROM products WHERE id = $1", [rows[0].id])).rows[0];
  });
  res.status(201).json(redactProduct(saved, req.user.role, await getCostModel()));
});

productsRouter.use(requireProductManager);

// Product managers also see inactive (discontinued) products, for the
// catalog management screen -- the public GET above hides them from order
// entry.
productsRouter.get("/all", async (req, res) => {
  const [{ rows }, switches, rates] = await Promise.all([pool.query("SELECT * FROM products ORDER BY active DESC, brand NULLS LAST, name"), getExcelSwitches(), getCostModel()]);
  // excel_locked: the fields the Excel sync is in charge of (the edit sheet shows them as "from Excel"; erp/excelSwitches.js);
  // net_cost_amd: the computed one (C5; an older admin form prefills its net cost field with it, the edit ignores it)
  res.json(rows.map((p) => ({ ...withComputedNetCost({ ...p }, rates), excel_locked: excelLockedFields("product", p, switches) })));
});

// Landing cost (migration 064) is entirely ERP-sync-fed -- the app itself
// never writes it, only /api/erp-sync's products upsert does (see that
// route's comment on why it's applied unconditionally, independent of
// manually_edited_at). So "a synced product has no landing cost" can only
// mean the sync payload itself never carried a value for it, not an
// in-app bug -- this exists to make that visible without needing direct
// DB access, since support requests for "landing cost isn't showing" have
// no other way to distinguish "sync never sent it" from "app dropped it".
// Until plan step C5 (1.686.0) this also listed Excel net costs that could not be right (net_cost_suspect). The net cost is computed now
// (discountPolicy.js), never read from Excel: an older app still reads net_cost_suspect_count, so it is sent as 0 (no banner), and
// missing_net_cost counts the active products whose net cost is unknown (no landing cost).
// Box weights that cannot be right, and their correction (../packWeights.js)
productsRouter.get("/pack-weights", async (req, res) => {
  res.json({ products: await listWrongWeights() });
});
productsRouter.post("/pack-weights", async (req, res) => {
  try {
    res.json(await correctWeights(req.body?.items, req.user.id));
  } catch (err) {
    if (!(err instanceof PackWeightError)) throw err;
    res.status(err.status).json({ error: err.message, ...err.body });
  }
});

productsRouter.get("/sync-diagnostics", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT
       count(*) FILTER (WHERE erp_product_id IS NOT NULL) AS synced_count,
       count(*) FILTER (WHERE erp_product_id IS NOT NULL AND landing_cost_amd IS NULL) AS missing_landing_cost,
       count(*) FILTER (WHERE NOT COALESCE(landing_cost_amd > 0, false)) AS missing_net_cost,
       max(synced_at) AS last_synced_at
     FROM products
     WHERE active`
  );
  const r = rows[0];
  res.json({
    net_cost_suspect_count: 0,
    net_cost_suspect: [],
    synced_count: Number(r.synced_count),
    missing_landing_cost: Number(r.missing_landing_cost),
    missing_net_cost: Number(r.missing_net_cost),
    last_synced_at: r.last_synced_at,
  });
});

// Surfaces active products that share the same name+brand+unit identity --
// the same signal classifyImportRows (productImport.js) and the ERP-sync
// claim step (erpSync.js) both now use to match a row against the
// catalog, so this is "which existing rows would that matching logic
// itself treat as the same product" rather than a separate heuristic.
// Both of those write paths now guard against creating this going
// forward (an Excel-imported row falls back to identity match when its
// SKU doesn't hit, and a newly-synced erp_product_id claims a
// never-synced row with the same identity instead of inserting a second
// one) -- this exists for whatever pairs already exist from before that
// fix, which nothing auto-merges: two rows sharing a name can still
// legitimately be different SKUs/counts in the real world, so resolving
// one (typically deactivating the stale row via the existing product
// edit sheet's Active toggle) is left to a person who can look at both.
// Identity collapses whitespace (not just case) before comparing, same as
// erpSync.js's claim step and productImport.js's identity match -- a pair
// that only differs by a stray double space or trailing tab in one row's
// name/brand/unit used to never show up here at all, which is exactly the
// kind of pair those two matchers also used to miss (reported live as the
// same product listed twice with two different stock counts, e.g. "Orlen
// 5w40 4.5L" at both 32 and 33 units).
productsRouter.get("/duplicates", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.*
     FROM products p
     JOIN (
       SELECT lower(regexp_replace(trim(name), '\\s+', ' ', 'g')) AS ident_name,
              lower(regexp_replace(trim(coalesce(brand, '')), '\\s+', ' ', 'g')) AS ident_brand,
              lower(regexp_replace(trim(coalesce(unit, '')), '\\s+', '', 'g')) AS ident_unit
       FROM products
       WHERE active
       GROUP BY 1, 2, 3
       HAVING count(*) > 1
     ) dup
       ON lower(regexp_replace(trim(p.name), '\\s+', ' ', 'g')) = dup.ident_name
       AND lower(regexp_replace(trim(coalesce(p.brand, '')), '\\s+', ' ', 'g')) = dup.ident_brand
       AND lower(regexp_replace(trim(coalesce(p.unit, '')), '\\s+', '', 'g')) = dup.ident_unit
     WHERE p.active
     ORDER BY dup.ident_brand, dup.ident_name, dup.ident_unit, p.id`
  );
  // net_cost_amd carries the computed net cost here too (C5: Excel's stored number never reaches a client)
  const rates = await getCostModel();
  for (const p of rows) withComputedNetCost(p, rates);
  const groups = new Map();
  for (const p of rows) {
    const key = `${(normalizeErpText(p.brand) || "").toLowerCase()}|${(normalizeErpText(p.name) || "").toLowerCase()}|${normalizeErpUnitKey(p.unit)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  res.json([...groups.values()]);
});

const EDITABLE_FIELDS = [
  "name",
  "sku",
  "brand",
  "unit",
  "unit_price_amd",
  "active",
  "family",
  "bronze_price_amd",
  "silver_price_amd",
  "gold_price_amd",
  "retail_price_amd",
  // net_cost_amd: no longer editable (plan step C5: computed, never stored); an older app still sends it with the whole form: ignored
  "stock_qty",
  // ՀԾ-Հաշվապահ product code (Lily integration); editing it alone must not
  // lock the product against catalog price sync -- see the PATCH below.
  "hc_code",
  // Detail card content (see migration 089) -- like hc_code, editing these
  // must not lock the product against catalog price sync.
  "description",
  "approvals",
  "specs",
  "is_commercial",
  // "5W-30" (migration 216): typed = kept as typed; empty = filled from the name again by the database
  "viscosity",
  // the product card's purchase side (owner 2026-12-10); a product in the Excel gets them back from the next sync
  "size_l",
  "pack_cost_usd",
  "items_per_pack",
  "pack_netto_kg",
  "supplier_id",
];
// sku too: a typed code must not freeze the product's prices against the Excel sync (the sync writes its own code anyway)
const DETAIL_FIELDS = new Set(["hc_code", "sku", "description", "approvals", "specs", "is_commercial", "viscosity"]);
const NUMERIC_FIELDS = new Set([
  "unit_price_amd",
  "bronze_price_amd",
  "silver_price_amd",
  "gold_price_amd",
  "retail_price_amd",
  "stock_qty",
  "size_l",
  "pack_cost_usd",
  "items_per_pack",
  "pack_netto_kg",
  "supplier_id",
]);
// A number as the API takes it: a JSON number, or a text that is a plain number ("4", "0.5"); anything else ("", "0,5", "1 234", "4L",
// true) is NaN, so it is refused, never stored as NaN or 0 (plan step B4 review).
function strictNumber(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\s*[+-]?(\d+(\.\d*)?|\.\d+)\s*$/.test(value)) return Number(value);
  return NaN;
}
// The product fields with input limits (costModel.js INPUT_LIMITS, shared with the phone): the same check and 400 text on create and edit.
// The Excel sync, "take the Excel's value" and the price-list import write these too and are not limited (the workbook is the source).
const LIMITED_FIELDS = ["size_l", "pack_cost_usd", "items_per_pack", "pack_netto_kg"];
function limitError(key, value) {
  const lim = INPUT_LIMITS[key];
  const n = strictNumber(value);
  if (!checkNumberInput(Number.isFinite(n) ? n : "x", lim).error) return null;
  return `${key} must be ${lim.int ? "a whole number" : "a number"} ${lim.minOpen ? "above" : "from"} ${lim.min} to ${lim.max}, or empty`;
}
const LANDING_INPUTS = new Set(["brand", "size_l", "pack_cost_usd", "items_per_pack", "pack_netto_kg"]);
// Which editable fields count as a "price" for history-logging purposes: ../productPriceWriter.js (shared with the price proposals).

productsRouter.patch("/:id", async (req, res) => {
  let updates = Object.entries(req.body ?? {}).filter(([key]) => EDITABLE_FIELDS.includes(key));
  // an older app may send only the net cost it showed or someone typed: no longer editable (C5), answered as "nothing to change"
  const legacyNetOnly = Object.hasOwn(req.body ?? {}, "net_cost_amd");
  if (!updates.length && !legacyNetOnly) return res.status(400).json({ error: "No editable fields provided" });

  const { rows: beforeRows } = await pool.query("SELECT * FROM products WHERE id = $1", [req.params.id]);
  const before = beforeRows[0];
  if (!before) return res.status(404).json({ error: "Product not found" });

  // The "from Excel" lock (erp/excelSwitches.js): a field the Excel sync is in charge of cannot be changed here, and then nothing of
  // the request is saved. A locked field sent with its current value (an older app sends the whole form) is no change: it is left out
  // of the UPDATE, so a rounded price is not written over the workbook's exact one.
  // prices from a form opened before another change (productPriceWriter.js guardPriceEdit): 409, reopen; an older app's derived price dropped
  const guard = guardPriceEdit(before, req.body ?? {});
  if (guard.conflict) return res.status(409).json({ error: "Prices changed since you opened this; reopen it", code: "prices_changed" });
  updates = updates.filter(([key]) => !guard.drop.includes(key));

  const switches = await getExcelSwitches();
  const lockedChanges = excelLockedChanges("product", before, Object.fromEntries(updates), switches);
  if (lockedChanges.length) return res.status(409).json(excelLockedBody(lockedChanges));
  const locked = excelLockedFields("product", before, switches);
  updates = updates.filter(([key]) => !locked.includes(key));
  if (!updates.length) return res.json({ ...withComputedNetCost({ ...before }, await getCostModel()), excel_locked: locked });

  const setClauses = updates.map(([key], i) => `${key} = $${i + 1}`);
  const visc = updates.find(([key]) => key === "viscosity");
  if (visc) setClauses.push(`viscosity_manual = ${visc[1] && String(visc[1]).trim() ? "true" : "false"}`);
  // approvals: short list of strings; specs: [{label, value}] -- both capped
  // and trimmed so a malformed client cannot store junk.
  for (const [key, value] of updates) {
    // the purchase figures: the limits the calculator and the Cost card check too (costModel.js INPUT_LIMITS, plan step B4). Only the
    // fields sent are checked; a value is a JSON number or a plain number text ("0,5", "1 234", "" are refused: the phone sends numbers).
    if (LIMITED_FIELDS.includes(key) && value !== null) {
      const error = limitError(key, value);
      if (error) return res.status(400).json({ error });
    }
    // any other number field: never NaN or Infinity in the database (Postgres keeps NaN in a numeric column, and NaN > 0 is true there)
    if (NUMERIC_FIELDS.has(key) && value !== null && !Number.isFinite(Number(value))) return res.status(400).json({ error: `${key} must be a number` });
    if (key === "supplier_id" && value !== null) {
      const supplierId = Number(value);
      const ok = Number.isInteger(supplierId) && supplierId > 0 && supplierId <= 2147483647 && (await pool.query("SELECT 1 FROM suppliers WHERE id = $1", [supplierId])).rowCount;
      if (!ok) return res.status(400).json({ error: "Unknown supplier" });
    }
    if (key === "approvals" && !(Array.isArray(value) && value.length <= 40 && value.every((a) => typeof a === "string" && a.length <= 120))) {
      return res.status(400).json({ error: "approvals must be a list of short strings" });
    }
    if (key === "specs" && !(Array.isArray(value) && value.length <= 40 && value.every((s) => s && typeof s.label === "string" && typeof s.value === "string" && s.label.length <= 60 && s.value.length <= 160))) {
      return res.status(400).json({ error: "specs must be a list of {label, value}" });
    }
    if (key === "description" && value !== null && (typeof value !== "string" || value.length > 4000)) {
      return res.status(400).json({ error: "description must be text up to 4000 characters" });
    }
    if (key === "sku") {
      const v = cleanSku(value);
      if (v === undefined) return res.status(400).json({ error: "sku must be text up to 64 characters" });
      const owner = await productWithSku(v, Number(req.params.id));
      if (owner) return res.status(409).json({ error: "Another product has this SKU", code: "sku_taken", existing: owner });
    }
    if (key === "viscosity" && value !== null && String(value).trim() !== "" && !/^\d{1,2}\s*w\s*-?\s*\d{1,3}$/i.test(String(value).trim())) {
      return res.status(400).json({ error: "viscosity must be like 5W-30" });
    }
  }
  const values = updates.map(([key, value]) => {
    if (key === "specs") return JSON.stringify(value.map((s) => ({ label: s.label.trim(), value: s.value.trim() })).filter((s) => s.label));
    if (key === "approvals") return value.map((a) => a.trim()).filter(Boolean);
    if (key === "viscosity") {
      const m = value && String(value).trim().match(/^(\d{1,2})\s*w\s*-?\s*(\d{1,3})$/i);
      return m ? `${Number(m[1])}W-${Number(m[2])}` : null;
    }
    if (key === "sku") return cleanSku(value);
    if (LIMITED_FIELDS.includes(key) && value !== null) return strictNumber(value); // checked above: a finite number within the limits
    return NUMERIC_FIELDS.has(key) && value !== null ? Number(value) : value;
  });
  values.push(req.params.id);

  // The edit, its price history, the landing cost that follows and the cost history are ONE change (plan step B3): a failed history
  // write leaves the product as it was, never a saved change with no history. Only `client` inside.
  // The stale-price check is made again on the LOCKED row (product first, the same lock order as the price proposals): a price change
  // committed between the first read and this UPDATE (an approval, another edit) answers 409 instead of being overwritten.
  const sendsPrice = updates.some(([key]) => EDIT_PRICE_FIELDS.includes(key));
  // the stock's "changed" moment only when the quantity really changes (third review L5): a save of the same number is no new baseline
  // (orders/appStock.js afterStockBaselineSql). The parameter that SETs stock_qty, compared with the old value inside the same UPDATE.
  const stockSet = setClauses.find((c) => /^stock_qty\s*=/.test(c));
  const stockParam = stockSet ? stockSet.split("=")[1].trim() : null;
  let after;
  try {
    after = await inTransaction(async (client) => {
      const locked = (await client.query("SELECT * FROM products WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
      if (!locked) throw Object.assign(new Error("Product not found"), { status: 404 });
      if (sendsPrice && (guardPriceEdit(locked, req.body ?? {}).conflict || EDIT_PRICE_FIELDS.some((f) => !samePrice(locked[f], before[f])) || locked.prices_from_excel !== before.prices_from_excel)) {
        throw Object.assign(new Error("Prices changed since you opened this; reopen it"), { status: 409, code: "prices_changed" });
      }
      const { rows } = await client.query(
        `UPDATE products SET ${setClauses.join(", ")}, updated_at = now()${stockParam ? `, stock_changed_at = CASE WHEN stock_qty IS DISTINCT FROM ${stockParam} THEN now() ELSE stock_changed_at END` : ""}${updates.every(([key]) => DETAIL_FIELDS.has(key)) ? "" : ", manually_edited_at = now()"} WHERE id = $${values.length} RETURNING *`,
        values
      );
      // pack figures changed by hand: their cost counts over the Excel's old one, unless the weight still cannot be right (packWeights.js)
      if (packFiguresChanged(locked, rows[0])) {
        rows[0].cost_inputs_checked_at = (await client.query(`UPDATE products SET cost_inputs_checked_at = ${packWeightProblem(rows[0]) ? "NULL" : "now()"} WHERE id = $1 RETURNING cost_inputs_checked_at`, [rows[0].id])).rows[0].cost_inputs_checked_at;
      }
      await logPriceChanges(locked, rows[0], req.user.id, null, client);
      // a hand edit of the stock is a new baseline (plan X4): logged per product, like an applied stock count (orders/stockBaseline.js)
      if (stockParam) await logManualStock(client, locked, rows[0], req.user.id);
      // a changed purchase price or pack figure: the landing cost follows (exact, or an estimate when a pack figure is missing);
      // the changed cost inputs and the landing cost go to the product's cost history (productCostLog.js)
      // (a new name or group counts only when it makes the product antifreeze, or no longer: its excise)
      if (!updates.some(([key]) => LANDING_INPUTS.has(key)) && isExciseFree(locked) === isExciseFree(rows[0])) return rows[0];
      await applyLandingCosts(client, null, { productIds: [rows[0].id], source: "edit", userId: req.user.id, inputsBefore: new Map([[before.id, before]]) });
      return (await client.query("SELECT * FROM products WHERE id = $1", [rows[0].id])).rows[0];
    });
  } catch (err) {
    if (err.status === 404) return res.status(404).json({ error: err.message });
    if (err.code === "prices_changed") return res.status(409).json({ error: err.message, code: "prices_changed" });
    throw err;
  }

  res.json({ ...withComputedNetCost({ ...after }, await getCostModel()), excel_locked: excelLockedFields("product", after, switches) });
});

// Bulk KAD sku -> HC code mapping: [{ sku, hc_code }]. Unknown skus are
// reported back, not created.
productsRouter.post("/hc-codes", async (req, res) => {
  const mappings = req.body?.mappings;
  if (!Array.isArray(mappings) || !mappings.length) return res.status(400).json({ error: "mappings must be a non-empty array" });
  let updated = 0;
  const unknown = [];
  // a product whose HC code the Excel sync is in charge of keeps it (erp/excelSwitches.js): reported back, the rest of the list is saved
  const lockedSkus = [];
  const switches = await getExcelSwitches();
  for (const m of mappings) {
    if (!m?.sku) continue;
    const hcCode = m.hc_code ? String(m.hc_code) : null;
    const { rows: found } = await pool.query("SELECT * FROM products WHERE sku = $1", [String(m.sku)]);
    if (!found.length) {
      unknown.push(m.sku);
      continue;
    }
    const free = found.filter((p) => !excelLockedChanges("product", p, { hc_code: hcCode }, switches).length);
    if (free.length < found.length) lockedSkus.push(m.sku);
    if (!free.length) continue;
    // several rows at once: in id order first, in one transaction (productLocks.js; 2nd review of C2)
    const rowCount = await inTransaction(async (client) => {
      await lockProductsInOrder(client, free.map((p) => p.id));
      return (await client.query("UPDATE products SET hc_code = $2, updated_at = now() WHERE id = ANY($1::int[])", [free.map((p) => p.id), hcCode])).rowCount;
    });
    updated += rowCount;
  }
  res.json({ updated, unknown_skus: unknown, excel_locked_skus: lockedSkus });
});

// Full price-change trail for one product -- standard/retail edits and
// special-price create/cancel events, newest first.
productsRouter.get("/:id/price-history", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT h.*, u.name AS changed_by_name
     FROM product_price_history h
     LEFT JOIN users u ON u.id = h.changed_by
     WHERE h.product_id = $1
     ORDER BY h.changed_at DESC
     LIMIT 200`,
    [req.params.id]
  );
  res.json(rows);
});

// Clears a manual-edit lock so the next sync is free to update this
// product again -- otherwise a one-time manual correction would keep
// blocking every future price update from the catalog forever.
productsRouter.post("/:id/resync", async (req, res) => {
  const { rows } = await pool.query(
    "UPDATE products SET manually_edited_at = NULL WHERE id = $1 RETURNING *",
    [req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: "Product not found" });
  res.json(withComputedNetCost(rows[0], await getCostModel()));
});

// Deactivates rather than deletes (item 41: no silent deletion). A hard
// delete would CASCADE away product_promos and product_price_history --
// wiping exactly the audit trail this module exists to keep -- and every
// past order_items row referencing this product would lose its link
// (though not its snapshotted name/price). "Delete" in the UI means this.
productsRouter.delete("/:id", async (req, res) => {
  // a product Excel marks as sold comes back with the next sync: refused while the Excel sync is in charge of the status (excelSwitches.js)
  const { rows: [product] } = await pool.query("SELECT * FROM products WHERE id = $1", [req.params.id]);
  if (product) {
    const lockedChanges = excelLockedChanges("product", product, { active: false }, await getExcelSwitches());
    if (lockedChanges.length) return res.status(409).json(excelLockedBody(lockedChanges));
  }
  const { rowCount } = await pool.query(
    "UPDATE products SET active = false, updated_at = now() WHERE id = $1",
    [req.params.id]
  );
  if (!rowCount) return res.status(404).json({ error: "Product not found" });
  res.status(204).end();
});

productsRouter.post(
  "/:id/image",
  (req, res, next) => {
    photoUpload.single("image")(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message });
      next();
    });
  },
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "image file is required" });
    if (!matchesDeclaredImageType(req.file.path, req.file.mimetype)) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: "The uploaded file is not a valid image" });
    }

    // Legacy single-photo endpoint (Product Catalog admin screen): replaces the
    // product's MAIN photo; the gallery lives in product_images.
    const { rows } = await pool.query("SELECT id FROM products WHERE id = $1", [req.params.id]);
    if (!rows[0]) {
      fs.unlink(path.join(uploadDirPath, req.file.filename), () => {});
      return res.status(404).json({ error: "Product not found" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: old } = await client.query("DELETE FROM product_images WHERE product_id = $1 AND is_main RETURNING path", [req.params.id]);
      await client.query("INSERT INTO product_images (product_id, path, kind, is_main, sort_order, created_by) VALUES ($1, $2, 'front', true, 0, $3)", [req.params.id, req.file.filename, req.user.id]);
      await client.query("UPDATE products SET image_path = $1 WHERE id = $2", [req.file.filename, req.params.id]);
      await client.query("COMMIT");
      for (const o of old) fs.unlink(path.join(uploadDirPath, o.path), () => {});
    } catch (err) {
      await client.query("ROLLBACK");
      fs.unlink(path.join(uploadDirPath, req.file.filename), () => {});
      throw err;
    } finally {
      client.release();
    }
    res.status(201).json({ ok: true });
  }
);

productsRouter.delete("/:id/image", async (req, res) => {
  const { rows } = await pool.query("DELETE FROM product_images WHERE product_id = $1 AND is_main RETURNING path", [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "No image set" });
  fs.unlink(path.join(uploadDirPath, rows[0].path), () => {});
  // Promote the next photo (if any) so the product keeps a main image.
  await pool.query(
    `UPDATE product_images SET is_main = true
     WHERE id = (SELECT id FROM product_images WHERE product_id = $1 ORDER BY (kind = 'front') DESC, sort_order, id LIMIT 1)`,
    [req.params.id]
  );
  await pool.query("UPDATE products SET image_path = (SELECT path FROM product_images WHERE product_id = $1 AND is_main) WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// Date-ranged promo ("special period") pricing. Past promos are kept (not
// deleted) as a record of what ran when; only the currently-active one (if
// any) is surfaced on the public GET / above.
productsRouter.get("/:id/promos", async (req, res) => {
  const { rows } = await pool.query(
    "SELECT * FROM product_promos WHERE product_id = $1 ORDER BY starts_on DESC",
    [req.params.id]
  );
  res.json(rows);
});

productsRouter.post("/:id/promos", async (req, res) => {
  const { promo_price_amd, starts_on, ends_on, note } = req.body ?? {};
  const price = Number(promo_price_amd);
  if (!Number.isFinite(price) || price < 0) {
    return res.status(400).json({ error: "promo_price_amd must be a non-negative number" });
  }
  if (!starts_on || !ends_on || new Date(ends_on) < new Date(starts_on)) {
    return res.status(400).json({ error: "starts_on and ends_on are required, and ends_on must not be before starts_on" });
  }
  const { rows } = await pool.query(
    `INSERT INTO product_promos (product_id, promo_price_amd, starts_on, ends_on, created_by)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [req.params.id, price, starts_on, ends_on, req.user.id]
  );
  await pool.query(
    `INSERT INTO product_price_history (product_id, price_type, old_value, new_value, changed_by, note)
     VALUES ($1, 'special', NULL, $2, $3, $4)`,
    [req.params.id, price, req.user.id, note || null]
  );
  res.status(201).json(rows[0]);
});

productsRouter.delete("/:id/promos/:promoId", async (req, res) => {
  const { rows } = await pool.query(
    "DELETE FROM product_promos WHERE id = $1 AND product_id = $2 RETURNING promo_price_amd",
    [req.params.promoId, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: "Promo not found" });
  await pool.query(
    `INSERT INTO product_price_history (product_id, price_type, old_value, new_value, changed_by, note)
     VALUES ($1, 'special', $2, NULL, $3, 'Cancelled')`,
    [req.params.id, Number(rows[0].promo_price_amd), req.user.id]
  );
  res.status(204).end();
});

const BULK_PRICE_FIELDS = new Set(["bronze_price_amd", "retail_price_amd"]);

// Preview-then-apply bulk price editing across a filtered set of products
// (explicit ids, or all products matching a brand/family). `apply: false`
// (the default) computes and returns the same change list without writing
// anything -- the frontend renders that as the confirmation screen before
// a second call with `apply: true` commits it. Both calls share this one
// function so the numbers a user confirms are exactly the numbers applied.
productsRouter.post("/bulk-price-update", async (req, res) => {
  const { product_ids, brand, family, price_field, operation, value, apply } = req.body ?? {};

  if (!BULK_PRICE_FIELDS.has(price_field)) {
    return res.status(400).json({ error: `price_field must be one of: ${[...BULK_PRICE_FIELDS].join(", ")}` });
  }
  if (!["percent", "fixed", "exact"].includes(operation)) {
    return res.status(400).json({ error: "operation must be one of: percent, fixed, exact" });
  }
  const amount = Number(value);
  if (!Number.isFinite(amount)) {
    return res.status(400).json({ error: "value must be a number" });
  }
  if (operation === "exact" && amount < 0) {
    return res.status(400).json({ error: "value must be non-negative for an exact price" });
  }

  const params = [];
  let where = "WHERE active";
  if (Array.isArray(product_ids) && product_ids.length) {
    params.push(product_ids.map(Number));
    where += ` AND id = ANY($${params.length})`;
  } else {
    // the same brand/line whatever its case or spacing (owner, 2026-12-11), as the pricelist screen groups it. A brand or line of spaces
    // only would match every product without one: refused (review 2026-12-11).
    if ((brand && !nameKey(brand)) || (family && !nameKey(family))) {
      return res.status(400).json({ error: "brand and family must not be blank" });
    }
    if (brand) {
      params.push(brand);
      where += ` AND ${NAME_EQ_SQL("brand", `$${params.length}`)}`;
    }
    if (family) {
      params.push(family);
      where += ` AND ${NAME_EQ_SQL("family", `$${params.length}`)}`;
    }
    if (!brand && !family) {
      return res.status(400).json({ error: "Provide product_ids, brand, and/or family to select which products to update" });
    }
  }

  const { rows: selected } = await pool.query(`SELECT *, ${price_field} AS old_value FROM products ${where}`, params);
  // The "from Excel" lock (erp/excelSwitches.js): a product whose price the Excel sync is in charge of is left out of the change (the
  // next sync would bring Excel's price back) and counted, in the preview and in the apply alike. Nothing left to change = refused.
  const switches = await getExcelSwitches();
  const products = selected.filter((p) => !excelLockedFields("product", p, switches).includes(price_field));
  const excelLocked = selected.length - products.length;
  if (excelLocked && !products.length) return res.status(409).json({ ...excelLockedBody([price_field]), excel_locked: excelLocked });

  const changes = products
    .map((p) => {
      const oldValue = p.old_value === null ? null : Number(p.old_value);
      if (oldValue === null) return null; // nothing to base a percent/fixed change on
      let newValue;
      if (operation === "percent") newValue = oldValue * (1 + amount / 100);
      else if (operation === "fixed") newValue = oldValue + amount;
      else newValue = amount;
      newValue = Math.max(0, Math.round(newValue));
      return { id: p.id, name: p.name, brand: p.brand, old_value: oldValue, new_value: newValue, diff: newValue - oldValue };
    })
    .filter(Boolean);

  if (!apply) {
    return res.json({ count: changes.length, changes: changes.slice(0, 500), excel_locked: excelLocked });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const change of changes) {
      if (change.new_value === change.old_value) continue;
      await client.query(`UPDATE products SET ${price_field} = $1, updated_at = now(), manually_edited_at = now() WHERE id = $2`, [
        change.new_value,
        change.id,
      ]);
      await client.query(
        `INSERT INTO product_price_history (product_id, price_type, old_value, new_value, changed_by, note)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [change.id, PRICE_HISTORY_FIELD[price_field], change.old_value, change.new_value, req.user.id, "Bulk update"]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  res.json({ count: changes.length, changes: changes.slice(0, 500), excel_locked: excelLocked });
});

// Excel import (item 28): upload -> preview (no writes) -> a second
// confirmed call actually applies it. Both parse+classify the same file
// through the exact same functions so what the preview shows is exactly
// what apply does -- see productImport.js.
productsRouter.post(
  "/import/preview",
  (req, res, next) => {
    xlsxUpload.single("file")(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message });
      next();
    });
  },
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "file is required" });
    try {
      const rows = await parseImportFile(req.file.buffer);
      const classified = await classifyImportRows(rows);
      res.json(classified);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }
);

productsRouter.post(
  "/import/apply",
  (req, res, next) => {
    xlsxUpload.single("file")(req, res, (err) => {
      if (err) return res.status(400).json({ error: err.message });
      next();
    });
  },
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "file is required" });
    try {
      const rows = await parseImportFile(req.file.buffer);
      const classified = await classifyImportRows(rows);
      const result = await runLongWork(() => applyImportRows(classified, req.user.id));
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }
);

