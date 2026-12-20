// Excel import for the product catalog (item 28): upload -> parse -> match
// each row against the existing catalog -> classify as new/changed/
// unchanged/duplicate/invalid -> (on apply) write it. Column headers are
// auto-matched against the same schema GET /products/export/xlsx writes,
// so a sheet round-tripped through our own export always imports cleanly;
// a real-world supplier sheet works as long as its headers are close
// enough to one of the aliases below.
import ExcelJS from "exceljs";
import { lockProductsInOrder } from "./productLocks.js";
import { pool } from "../db/pool.js";
import { normalizeErpText, normalizeErpUnitKey } from "../erp/erpTransform.js";
import { excelLockedChanges, excelLockedFields, getExcelSwitches } from "../erp/excelSwitches.js";

const COLUMN_ALIASES = {
  brand: ["brand"],
  category: ["category", "type", "product type", "family"],
  sku: ["product code", "code", "sku"],
  name: ["product name", "name"],
  unit: ["package", "unit", "size", "pack"],
  standard: ["standard price amd", "standard price", "price"],
  special: ["special price amd", "special price"],
  specialFrom: ["special from", "special valid from"],
  specialTo: ["special to", "special valid to"],
  retail: ["retail price amd", "retail price"],
  // net_cost_amd (migration 080) is otherwise purely hand-entered, one
  // product at a time, in the admin Product edit sheet -- there is no ERP
  // source for it at all. A warehouse manager's own cost-tracking sheet
  // (a different workbook than the customer-facing pricelist GET
  // /products/export/xlsx produces, which deliberately never includes
  // internal cost columns -- see net_cost_hint, "not shown to reps") is
  // the realistic way this ever gets populated in bulk, so without this
  // alias its "Net Cost" column was silently dropped on import: reported
  // as "net costs are not showing" on the Warehouse inventory screen.
  netCost: ["net cost amd", "net cost", "cost price", "purchase cost", "purchase cost amd"],
};

function normalizeHeader(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function detectColumns(headerRow) {
  const columns = {};
  headerRow.eachCell((cell, colNumber) => {
    const normalized = normalizeHeader(cell.value);
    for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
      if (aliases.includes(normalized) && columns[field] === undefined) {
        columns[field] = colNumber;
      }
    }
  });
  return columns;
}

function numOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined; // undefined marks "present but invalid"
}

function dateOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const s = String(value).trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : undefined;
}

// Parses the uploaded workbook into row objects. Throws with a
// user-facing message if the header row is missing required columns.
export async function parseImportFile(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error("The workbook has no sheets");

  const headerRow = sheet.getRow(1);
  const columns = detectColumns(headerRow);
  if (!columns.name) {
    throw new Error('Could not find a "Product Name" column in the header row');
  }

  const rows = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const get = (field) => (columns[field] ? row.getCell(columns[field]).value : null);
    // brand/category/name/unit go through normalizeErpText (trim + collapse
    // internal whitespace runs), same cleanup the automatic ERP sync applies
    // (see erpTransform.js) -- otherwise a stray double space or trailing
    // tab in the workbook defeats the identity match below and creates a
    // second row for a product that's already in the catalog. sku is left
    // as a plain trim: it's a code, not prose, so collapsing its internal
    // spacing isn't safe to assume.
    const raw = {
      rowNumber,
      brand: normalizeErpText(get("brand")?.toString()) || null,
      category: normalizeErpText(get("category")?.toString()) || null,
      sku: get("sku")?.toString().trim() || null,
      name: normalizeErpText(get("name")?.toString()) || null,
      unit: normalizeErpText(get("unit")?.toString()) || null,
      standard: numOrNull(get("standard")),
      special: numOrNull(get("special")),
      specialFrom: dateOrNull(get("specialFrom")),
      specialTo: dateOrNull(get("specialTo")),
      retail: numOrNull(get("retail")),
      netCost: numOrNull(get("netCost")),
    };
    // A fully blank row (Excel often pads a few) isn't a data row at all --
    // skip it silently rather than flagging it invalid.
    if (!raw.name && !raw.brand && !raw.sku) return;
    rows.push(raw);
  });
  return rows;
}

// Classifies parsed rows against the current catalog. Pure/no DB writes --
// used by both the preview endpoint and, as the first step, by apply.
export async function classifyImportRows(rows) {
  // the whole row: the "from Excel" lock below reads the product's Excel side (erp/excelSwitches.js)
  const [{ rows: existing }, switches] = await Promise.all([pool.query("SELECT * FROM products WHERE active"), getExcelSwitches()]);
  // a SKU two products share (the workbook's SKU is synced since 2026-11-27, and one Castrol code can sit on two sizes) matches nothing:
  // such a row falls back to the brand+name+unit identity below instead of silently updating whichever product came last (review)
  const skuCount = new Map();
  for (const p of existing) if (p.sku) skuCount.set(p.sku.toLowerCase(), (skuCount.get(p.sku.toLowerCase()) ?? 0) + 1);
  const bySku = new Map(existing.filter((p) => p.sku && skuCount.get(p.sku.toLowerCase()) === 1).map((p) => [p.sku.toLowerCase(), p]));
  // Existing rows go through the same normalizeErpText cleanup the
  // workbook rows already got when parsed (see parseImportFile) before
  // this identity key is built -- a pre-existing row's own stored
  // brand/name/unit can still carry stray whitespace from before this
  // normalization existed (or from the automatic ERP sync, which only
  // started collapsing it with this same fix), and comparing that
  // unnormalized text against the now-normalized workbook text would
  // silently miss the match and create a duplicate row again.
  // unit strips whitespace entirely rather than just collapsing it --
  // "4.5L" and "4.5 L" are the same size regardless of whether there's a
  // space before the L at all, unlike brand/name where a word-boundary
  // space is meaningful (see erpTransform.js's normalizeErpUnitKey).
  const identityKeyOf = (brand, name, unit) =>
    `${(normalizeErpText(brand) || "").toLowerCase()}|${(normalizeErpText(name) || "").toLowerCase()}|${normalizeErpUnitKey(unit)}`;
  const byIdentity = new Map(existing.map((p) => [identityKeyOf(p.brand, p.name, p.unit), p]));

  const seenKeys = new Set();
  const newProducts = [];
  const changedPrices = [];
  const unchanged = [];
  const duplicates = [];
  const invalidRows = [];
  // rows that would change a price the Excel sync is in charge of: shown in the preview, never applied (the whole row is left out)
  const excelLocked = [];
  const referencedIds = new Set();

  for (const row of rows) {
    if (!row.name) {
      invalidRows.push({ rowNumber: row.rowNumber, reason: "Missing product name" });
      continue;
    }
    if (row.standard === undefined || row.special === undefined || row.retail === undefined || row.netCost === undefined) {
      invalidRows.push({ rowNumber: row.rowNumber, reason: "A price column has a non-numeric value" });
      continue;
    }
    if ((row.special !== null && (row.specialFrom === undefined || row.specialTo === undefined)) || (row.specialFrom && !row.specialTo) || (row.specialTo && !row.specialFrom)) {
      invalidRows.push({ rowNumber: row.rowNumber, reason: "Special price needs both a valid From and To date" });
      continue;
    }

    // a row is "the same product twice" when its SKU AND its brand+name+unit repeat: one workbook SKU can sit on two sizes (Codex review
    // 2026-11-27), and the 4L must not be dropped as a duplicate of the 1L
    const key = `${row.sku ? `sku:${row.sku.toLowerCase()}|` : ""}id:${identityKeyOf(row.brand, row.name, row.unit)}`;
    if (seenKeys.has(key)) {
      duplicates.push({ rowNumber: row.rowNumber, name: row.name, reason: "Same product appears more than once in this file" });
      continue;
    }
    seenKeys.add(key);

    const identityKey = identityKeyOf(row.brand, row.name, row.unit);
    // SKU match first, but always fall back to the brand+name+unit identity
    // match rather than only trying it when the row has no SKU at all.
    // ERP-synced products used to have no sku (since 2026-11-27 the sync
    // writes the workbook's SKU when it has one), so a row that
    // legitimately matches an existing ERP-synced product by name/brand/
    // unit, but happens to also carry a Product Code the ERP feed never
    // set, used to fail the SKU lookup and fall through to "new product",
    // creating a second row for the same physical item (reported live as
    // duplicate catalog entries, e.g. the same product appearing twice
    // with two different stock counts).
    const match = (row.sku && bySku.get(row.sku.toLowerCase())) || byIdentity.get(identityKey);

    if (!match) {
      if (row.standard === null) {
        invalidRows.push({ rowNumber: row.rowNumber, reason: "New product needs a Standard Price" });
        continue;
      }
      newProducts.push({
        rowNumber: row.rowNumber,
        name: row.name,
        brand: row.brand,
        sku: row.sku,
        unit: row.unit,
        standard: row.standard,
        retail: row.retail ?? row.standard,
        special: row.special,
        specialFrom: row.specialFrom,
        specialTo: row.specialTo,
        netCost: row.netCost,
      });
      continue;
    }

    referencedIds.add(match.id);
    const oldStandard = match.bronze_price_amd === null ? null : Number(match.bronze_price_amd);
    const oldRetail = match.retail_price_amd === null ? null : Number(match.retail_price_amd);
    const oldNetCost = match.net_cost_amd === null ? null : Number(match.net_cost_amd);
    const fileStandard = row.standard ?? oldStandard;
    const fileRetail = row.retail ?? oldRetail;
    const newNetCost = row.netCost ?? oldNetCost;
    const hasSpecial = row.special !== null && row.specialFrom && row.specialTo;

    // The "from Excel" lock: the Standard price is the product's base and Bronze price, the Retail price its retail price. A row that
    // would change one the Excel sync is in charge of is not applied at all (the next sync would bring Excel's price back).
    const lockedFields = excelLockedChanges(
      "product",
      match,
      { ...(fileStandard !== oldStandard ? { unit_price_amd: fileStandard, bronze_price_amd: fileStandard } : {}), ...(fileRetail !== oldRetail ? { retail_price_amd: fileRetail } : {}) },
      switches
    );
    if (lockedFields.length) {
      excelLocked.push({ rowNumber: row.rowNumber, productId: match.id, name: row.name, fields: lockedFields });
      continue;
    }
    // A locked price that is no locked change (the file has Excel's price rounded: 6364 for 6363.6364) is UNCHANGED: it is never
    // written, or the import would replace Excel's exact price with the rounded one. Each column on its own (review 2026-12-17).
    const lockedNow = new Set(excelLockedFields("product", match, switches));
    const writeUnit = fileStandard !== oldStandard && !lockedNow.has("unit_price_amd");
    const writeBronze = fileStandard !== oldStandard && !lockedNow.has("bronze_price_amd");
    const writeRetail = fileRetail !== oldRetail && !lockedNow.has("retail_price_amd");
    const newStandard = writeUnit || writeBronze ? fileStandard : oldStandard;
    const newRetail = writeRetail ? fileRetail : oldRetail;
    const priceChanged = newStandard !== oldStandard || newRetail !== oldRetail || newNetCost !== oldNetCost;

    if (priceChanged || hasSpecial) {
      changedPrices.push({
        rowNumber: row.rowNumber,
        productId: match.id,
        name: row.name,
        oldStandard,
        newStandard,
        oldRetail,
        newRetail,
        oldNetCost,
        newNetCost,
        writeUnit,
        writeBronze,
        writeRetail,
        special: hasSpecial ? row.special : null,
        specialFrom: hasSpecial ? row.specialFrom : null,
        specialTo: hasSpecial ? row.specialTo : null,
      });
    } else {
      unchanged.push({ rowNumber: row.rowNumber, productId: match.id, name: row.name });
    }
  }

  const missingProducts = existing
    .filter((p) => !referencedIds.has(p.id) && !newProducts.some((n) => n.sku && p.sku && n.sku === p.sku))
    .map(({ id, sku, brand, name, unit, bronze_price_amd, retail_price_amd, net_cost_amd }) => ({ id, sku, brand, name, unit, bronze_price_amd, retail_price_amd, net_cost_amd }));

  return { newProducts, changedPrices, unchanged, duplicates, invalidRows, missingProducts, excelLocked };
}

// Applies a classified import inside one transaction -- new products are
// created, changed prices are written with a price_history row each
// (note: "Excel import"), and a special row with dates creates a promo.
// Skips duplicates/invalid rows entirely (the caller already surfaced
// those in the preview; apply only ever touches the clean subset).
export async function applyImportRows(classified, userId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let created = 0;
    let updated = 0;
    let specialsCreated = 0;

    for (const p of classified.newProducts) {
      const { rows } = await client.query(
        `INSERT INTO products (name, sku, brand, unit, unit_price_amd, bronze_price_amd, retail_price_amd, net_cost_amd)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7) RETURNING id`,
        [p.name, p.sku || null, p.brand || null, p.unit || null, p.standard, p.retail, p.netCost ?? null]
      );
      created++;
      if (p.special !== null && p.specialFrom && p.specialTo) {
        await client.query(
          `INSERT INTO product_promos (product_id, promo_price_amd, starts_on, ends_on, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [rows[0].id, p.special, p.specialFrom, p.specialTo, userId]
        );
        specialsCreated++;
      }
    }

    // the products whose prices change, in id order first (productLocks.js; 2nd review of C2: row by row they would be taken in file order)
    await lockProductsInOrder(client, [...new Set(classified.changedPrices.map((c) => c.productId))].sort((a, b) => a - b));
    for (const c of classified.changedPrices) {
      if (c.newStandard !== c.oldStandard || c.newRetail !== c.oldRetail || c.newNetCost !== c.oldNetCost) {
        // only the prices that changed are written, and never one the Excel sync is in charge of (classifyImportRows decides which:
        // an untouched or locked Standard price must not rewrite the base price; erp/excelSwitches.js)
        await client.query(
          `UPDATE products SET unit_price_amd = CASE WHEN $5 THEN $1 ELSE unit_price_amd END, bronze_price_amd = CASE WHEN $6 THEN $1 ELSE bronze_price_amd END,
                  retail_price_amd = CASE WHEN $7 THEN $2 ELSE retail_price_amd END, net_cost_amd = $3, updated_at = now(), manually_edited_at = now() WHERE id = $4`,
          [c.newStandard, c.newRetail, c.newNetCost, c.productId, c.writeUnit === true, c.writeBronze === true, c.writeRetail === true]
        );
        if (c.newStandard !== c.oldStandard) {
          await client.query(
            `INSERT INTO product_price_history (product_id, price_type, old_value, new_value, changed_by, note)
             VALUES ($1, 'standard', $2, $3, $4, 'Excel import')`,
            [c.productId, c.oldStandard, c.newStandard, userId]
          );
        }
        if (c.newRetail !== c.oldRetail) {
          await client.query(
            `INSERT INTO product_price_history (product_id, price_type, old_value, new_value, changed_by, note)
             VALUES ($1, 'retail', $2, $3, $4, 'Excel import')`,
            [c.productId, c.oldRetail, c.newRetail, userId]
          );
        }
        updated++;
      }
      if (c.special !== null && c.specialFrom && c.specialTo) {
        await client.query(
          `INSERT INTO product_promos (product_id, promo_price_amd, starts_on, ends_on, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [c.productId, c.special, c.specialFrom, c.specialTo, userId]
        );
        await client.query(
          `INSERT INTO product_price_history (product_id, price_type, old_value, new_value, changed_by, note)
           VALUES ($1, 'special', NULL, $2, $3, 'Excel import')`,
          [c.productId, c.special, userId]
        );
        specialsCreated++;
      }
    }

    await client.query("COMMIT");
    // the rows left out because the Excel sync is in charge of their price: the result says so (count + names), not only the preview
    const excelLocked = classified.excelLocked ?? [];
    return { created, updated, specialsCreated, excelLockedCount: excelLocked.length, excelLocked };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
