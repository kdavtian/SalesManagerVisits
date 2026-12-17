// Product detail card (photos, description, approvals, specifications), the
// per-user pricelist PDF, and the pricelist-workbook importer. Mounted on
// /api/products BEFORE productsRouter (whose router-wide manager gate would
// otherwise swallow these); numeric-id guards let anything else fall through.
import { sendProductImage } from "../productImageSend.js";
import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import multer from "multer";
import { pool } from "../../db/pool.js";
import { requireAuth, requireProductManager } from "../../middleware/auth.js";
import { seesProductCosts, canManageProducts, canPrintCostColumns, seesTierPrices } from "../../shared/roles.js";
import { photoUpload, uploadDirPath } from "../../shared/upload.js";
import { matchesDeclaredImageType } from "../../utils/imageSniff.js";
import { fetchPricedProducts } from "./products.js";
import { buildPricelistPdf, PDF_COLUMN_ORDER, PDF_INTERNAL_COLUMNS, OFFICE_PHONE } from "../pricelistPdf.js";
import { parsePricelistWorkbook, matchGroupsToProducts } from "../pricelistImport.js";
import { applyMatchedGroups } from "../pricelistApply.js";
import { yerevanToday } from "../../utils/yerevanDate.js";
import { litersOfUnit } from "../../../../client/public/js/costModel.js";
import { nameKey } from "../../shared/nameKey.js";
import { NAME_KEY_SQL } from "../nameKeySql.js";
import { getExcelSwitches } from "../../erp/excelSwitches.js";

export const productDetailsRouter = Router();
productDetailsRouter.use(requireAuth);

const isId = (v) => /^\d+$/.test(String(v));

function imageUrl(productId, imageId) {
  return `/api/products/${productId}/images/${imageId}`;
}

async function loadImages(productId) {
  const { rows } = await pool.query(
    "SELECT id, kind, is_main, sort_order, created_at FROM product_images WHERE product_id = $1 ORDER BY is_main DESC, sort_order, id",
    [productId]
  );
  return rows.map((r) => ({ ...r, url: imageUrl(productId, r.id) }));
}

async function syncMainImagePath(client, productId) {
  await client.query(
    "UPDATE products SET image_path = (SELECT path FROM product_images WHERE product_id = $1 AND is_main) WHERE id = $1",
    [productId]
  );
}

// ---- read ------------------------------------------------------------------

productDetailsRouter.get("/:id", async (req, res, next) => {
  if (!isId(req.params.id)) return next();
  // excel_locked: the fields the Excel sync is in charge of, for the people who can edit the product (the edit card shows them as
  // "from Excel"; erp/excelSwitches.js). Read on every open of the card, so a switch changed a minute ago is already in it.
  const excelSwitches = canManageProducts(req.user.role) ? await getExcelSwitches() : null;
  const [product] = await fetchPricedProducts("WHERE p.id = $1", [Number(req.params.id)], req.user.role, { excelSwitches });
  if (!product) return res.status(404).json({ error: "Product not found" });
  // Inactive products are only for product managers (same as the catalog list).
  if (!product.active && !canManageProducts(req.user.role)) return res.status(404).json({ error: "Product not found" });
  // the product card's monthly sales volume (owner 2026-12-10): the Excel's sales of the last 90 days / 3, in pieces and litres
  const { rows: [sales] } = await pool.query(
    `SELECT COALESCE(SUM(l.qty), 0)::float8 AS qty_90d
       FROM erp_order_lines l JOIN products p ON p.erp_product_id = l.product_id
      WHERE p.id = $1 AND l.order_date > (now() AT TIME ZONE 'Asia/Yerevan')::date - 90`,
    [product.id]
  );
  const monthlyQty = Math.round((sales.qty_90d / 3) * 10) / 10;
  const liters = Number(product.size_l) > 0 ? Number(product.size_l) : litersOfUnit(product.unit);
  const extra = { monthly_qty: monthlyQty, monthly_liters: liters > 0 ? Math.round(monthlyQty * liters * 10) / 10 : null };
  // the supplier's name goes with the costs (supplier_id is a cost field)
  if (seesProductCosts(req.user.role) && product.supplier_id) {
    const { rows: [sup] } = await pool.query("SELECT name FROM suppliers WHERE id = $1", [product.supplier_id]);
    extra.supplier_name = sup?.name ?? null;
  }
  res.json({ ...product, ...extra, images: await loadImages(product.id) });
});

productDetailsRouter.get("/:id/images/:imageId", async (req, res, next) => {
  if (!isId(req.params.id) || !isId(req.params.imageId)) return next();
  const { rows } = await pool.query("SELECT path FROM product_images WHERE id = $1 AND product_id = $2", [req.params.imageId, req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Image not found" });
  await sendProductImage(req, res, rows[0].path);
});

// ---- photo management (product managers) ---------------------------------

productDetailsRouter.post(
  "/:id/images",
  requireProductManager,
  (req, res, next) => {
    if (!isId(req.params.id)) return next("route");
    photoUpload.single("image")(req, res, (err) => (err ? res.status(400).json({ error: err.message }) : next()));
  },
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "image file is required" });
    const cleanup = () => fs.unlink(path.join(uploadDirPath, req.file.filename), () => {});
    if (!matchesDeclaredImageType(req.file.path, req.file.mimetype)) {
      cleanup();
      return res.status(400).json({ error: "The uploaded file is not a valid image" });
    }
    const productId = Number(req.params.id);
    const { rows: exists } = await pool.query("SELECT id FROM products WHERE id = $1", [productId]);
    if (!exists[0]) {
      cleanup();
      return res.status(404).json({ error: "Product not found" });
    }
    const kind = ["front", "back", "other"].includes(req.body?.kind) ? req.body.kind : "other";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows: countRows } = await client.query("SELECT count(*)::int AS n, coalesce(max(sort_order), 0) AS max_order FROM product_images WHERE product_id = $1", [productId]);
      const first = countRows[0].n === 0;
      const { rows } = await client.query(
        `INSERT INTO product_images (product_id, path, kind, is_main, sort_order, created_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [productId, req.file.filename, first && kind === "other" ? "front" : kind, first, countRows[0].max_order + 1, req.user.id]
      );
      await syncMainImagePath(client, productId);
      await client.query("COMMIT");
      res.status(201).json({ id: rows[0].id, images: await loadImages(productId) });
    } catch (err) {
      await client.query("ROLLBACK");
      cleanup();
      throw err;
    } finally {
      client.release();
    }
  }
);

productDetailsRouter.patch("/:id/images/:imageId", requireProductManager, async (req, res, next) => {
  if (!isId(req.params.id) || !isId(req.params.imageId)) return next();
  const productId = Number(req.params.id);
  const imageId = Number(req.params.imageId);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT id FROM product_images WHERE id = $1 AND product_id = $2 FOR UPDATE", [imageId, productId]);
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Image not found" });
    }
    if (["front", "back", "other"].includes(req.body?.kind)) {
      await client.query("UPDATE product_images SET kind = $1 WHERE id = $2", [req.body.kind, imageId]);
    }
    if (req.body?.is_main === true) {
      await client.query("UPDATE product_images SET is_main = false WHERE product_id = $1 AND id <> $2", [productId, imageId]);
      await client.query("UPDATE product_images SET is_main = true WHERE id = $1", [imageId]);
    }
    await syncMainImagePath(client, productId);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  res.json({ images: await loadImages(productId) });
});

productDetailsRouter.delete("/:id/images/:imageId", requireProductManager, async (req, res, next) => {
  if (!isId(req.params.id) || !isId(req.params.imageId)) return next();
  const productId = Number(req.params.id);
  const client = await pool.connect();
  let removedPath = null;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("DELETE FROM product_images WHERE id = $1 AND product_id = $2 RETURNING path, is_main", [req.params.imageId, productId]);
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Image not found" });
    }
    removedPath = rows[0].path;
    if (rows[0].is_main) {
      // The next photo (front first) becomes the main one.
      await client.query(
        `UPDATE product_images SET is_main = true
         WHERE id = (SELECT id FROM product_images WHERE product_id = $1 ORDER BY (kind = 'front') DESC, sort_order, id LIMIT 1)`,
        [productId]
      );
    }
    await syncMainImagePath(client, productId);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  if (removedPath) fs.unlink(path.join(uploadDirPath, removedPath), () => {});
  res.json({ images: await loadImages(productId) });
});

// ---- pricelist PDF ---------------------------------------------------------

// Management may print gold; landing / net cost only admin, CEO and operations
// director (an internal sheet, marked as such in the PDF).
function allowedPdfColumns(role) {
  return PDF_COLUMN_ORDER.filter((c) => {
    if (!seesTierPrices(role)) return c === "retail"; // the warehouse manager prints the retail column only
    if (PDF_INTERNAL_COLUMNS.includes(c)) return canPrintCostColumns(role);
    if (c === "gold") return seesProductCosts(role);
    return true;
  });
}

productDetailsRouter.post("/pricelist.pdf", async (req, res) => {
  const body = req.body ?? {};
  const allowed = allowedPdfColumns(req.user.role);
  const columns = (Array.isArray(body.columns) ? body.columns : ["silver", "retail"]).filter((c) => allowed.includes(c));
  if (!columns.length) return res.status(400).json({ error: "Choose at least one price column" });
  const validUntil = /^\d{4}-\d{2}-\d{2}$/.test(String(body.valid_until ?? "")) ? body.valid_until : null;
  if (!validUntil) return res.status(400).json({ error: "valid_until (YYYY-MM-DD) is required" });

  let where = "WHERE p.active";
  const params = [];
  if (Array.isArray(body.brands) && body.brands.length) {
    // a brand picked as "Castrol" prints the "CASTROL" products too (owner, 2026-12-11)
    params.push(body.brands.map(nameKey));
    where += ` AND ${NAME_KEY_SQL("p.brand")} = ANY($${params.length})`;
  }
  const products = (await fetchPricedProducts(where, params, req.user.role)).filter((p) =>
    // A product with none of the chosen price tiers set has nothing to print.
    columns.some((c) => {
      if (c === "retail") return p.effective_retail_amd;
      if (c === "landing") return p.landing_cost_amd;
      if (c === "net") return p.net_cost_amd;
      return p[`${c}_price_amd`];
    })
  );

  const isRep = req.user.role === "sales_manager" || req.user.role === "sales_director";
  const { rows: profileRows } = await pool.query("SELECT email FROM company_profile WHERE id = 1");
  const doc = buildPricelistPdf({
    products,
    columns,
    validUntil,
    includePhotos: body.include_photos !== false,
    includeCommercial: body.include_commercial !== false,
    contact: {
      mode: isRep ? "rep" : "office",
      name: req.user.name,
      phone: req.user.phone || null,
      email: profileRows[0]?.email || req.user.email,
      officePhone: OFFICE_PHONE,
    },
    uploadDir: uploadDirPath,
  });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="kad-pricelist-${yerevanToday()}.pdf"`);
  doc.pipe(res);
  doc.end();
});

// ---- import from the pricelist workbook ------------------------------------

const workbookUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

productDetailsRouter.post(
  "/import-pricelist",
  requireProductManager,
  (req, res, next) => workbookUpload.single("file")(req, res, (err) => (err ? res.status(400).json({ error: err.message }) : next())),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: "xlsx file is required" });
    const apply = String(req.body?.apply) === "1";
    const overwrite = String(req.body?.overwrite) === "1";
    let groups;
    try {
      groups = await parsePricelistWorkbook(req.file.buffer);
    } catch {
      return res.status(400).json({ error: "Could not read this file as an .xlsx workbook" });
    }
    const { rows: products } = await pool.query("SELECT id, name, brand, unit, description, is_commercial, image_path FROM products WHERE active");
    const { matches, unmatchedProducts } = matchGroupsToProducts(groups, products);

    const report = {
      groups: groups.length,
      groups_with_photo: groups.filter((g) => g.image).length,
      matched_groups: matches.size,
      unmatched_groups: groups.filter((g) => !matches.has(g)).map((g) => `${g.sheet}: ${g.name}`),
      matched_products: [...matches.values()].reduce((n, list) => n + list.length, 0),
      unmatched_products: unmatchedProducts.length,
      applied: { photos: 0, commercial: 0 },
    };

    if (apply) report.applied = await applyMatchedGroups(matches, { overwrite, userId: req.user.id });
    res.json(report);
  }
);

