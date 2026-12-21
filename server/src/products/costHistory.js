// "How this cost was built" (plan step C3, owner 2026-12-20; docs/data-simplification-plan.md Phase C): the product's cost ledger read back
// for its Cost card. The opening (the average the stock before the first receipt is valued at, and where it came from), every receipt in
// the chain's order (posted_on, arrived_at, seq, line_no: costLedger.js compareLayers) with its supplier price, each extra cost's share and
// the landed cost of one piece, the stock and the average before -> after, and the log of the average's changes (who, why, when).
// Read only; the maths is costLedger.js, the writing costLayers.js (C2). Values unrounded: the client rounds once, to whole AMD.
// Decision C-3 (Excel's figure beside the purchases' average for 2 months from the later of the first in-app receipt and the day the
// switch was turned on) lives here once, for this sheet and the Cost card (productCost.js) alike.
import { pool } from "../db/pool.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { excelBesideUntil, showsExcelBeside } from "./costLedger.js";
import { ledgerSettings } from "./costLayers.js";

const positive = (v) => (v !== null && v !== undefined && Number(v) > 0 ? Number(v) : null);
const CHANGES_LIMIT = 50;

/** The product's first in-app receipt (its first layer's arrival), or null. */
async function firstReceiptAt(productId, db) {
  const { rows: [r] } = await db.query("SELECT min(arrived_at) AS at FROM product_cost_layers WHERE product_id = $1", [productId]);
  return r?.at ?? null;
}

/**
 * Excel's figure beside the landing cost (C-3). row: the product ({ id, landing_source, landing_workbook_amd }). Only a landing cost that
 * comes from the purchases has it (the switch on), and only for 2 months from the later of the first receipt and the switch-on day.
 * -> { excel_beside_amd: number | null, excel_beside_until: "YYYY-MM-DD" | null, first_receipt_at }
 */
export async function excelBeside(row, { db = pool, firstAt, settings, today = yerevanToday() } = {}) {
  if (row.landing_source !== "purchases") return { excel_beside_amd: null, excel_beside_until: null, first_receipt_at: null };
  const [first, s] = await Promise.all([firstAt === undefined ? firstReceiptAt(row.id, db) : firstAt, settings ?? ledgerSettings(db)]);
  // the switch off: Excel is the cost in use again, nothing "beside"; on: 2 months from the later of the first receipt and the switch-on day
  const until = s.on ? excelBesideUntil(first, { since: s.since }) : null;
  const amd = showsExcelBeside(until, today) ? positive(row.landing_workbook_amd) : null;
  return { excel_beside_amd: amd, excel_beside_until: until, first_receipt_at: first };
}

/**
 * The sheet's data for one product, or null (no such product).
 * {
 *   product_id, name, active, on (company switch), since, used (the product's landing cost IS the purchases' average now),
 *   landing_amd (the cost in use), landing_source, workbook_amd (Excel's own figure), average_amd (the chain's last average; null: nothing
 *   priced), excel_beside_amd, excel_beside_until, first_receipt_at,
 *   opening: { avg_amd, landing_source, source ('snapshot' | 'first_receipt' | 'corrected'), taken_at, qty, set_at, set_by_name, note } | null,
 *   opening_log: [{ kind ('snapshot' | 'corrected'), avg_before, avg_after, qty_before, qty_after, note, changed_by_name, changed_at }] (newest first),
 *   layers: [{ invoice_id, invoice_no, invoice_date, supplier_id, supplier_name, posted_on, arrived_at, line_no, qty, pending,
 *              supplier_unit_amd, parts: { kind: amd per piece }, import_vat_excluded, landed_unit_amd, stock_before, avg_before,
 *              avg_after, applied }],   (chain order)
 *   changes: [{ reason, invoice_id, invoice_no, avg_before, avg_after, applied, changed_by_name, changed_at }]   (newest first, 50)
 * }
 */
export async function productCostHistory(productId, { db = pool, today = yerevanToday() } = {}) {
  const { rows: [p] } = await db.query(
    `SELECT id, name, active, landing_cost_amd::float8 AS landing_cost_amd, landing_source, landing_workbook_amd::float8 AS landing_workbook_amd
       FROM products WHERE id = $1`,
    [productId]
  );
  if (!p) return null;
  const [settings, layers, opening, changes] = await Promise.all([
    ledgerSettings(db),
    db.query(
      `SELECT c.invoice_id, i.invoice_no, to_char(i.invoice_date, 'YYYY-MM-DD') AS invoice_date, i.supplier_id, s.name AS supplier_name,
              to_char(c.posted_on, 'YYYY-MM-DD') AS posted_on, c.arrived_at, c.line_no, c.qty::float8 AS qty,
              c.supplier_unit_amd::float8 AS supplier_unit_amd, c.parts, c.landed_unit_amd::float8 AS landed_unit_amd,
              c.stock_before::float8 AS stock_before, c.avg_before::float8 AS avg_before, c.avg_after::float8 AS avg_after, c.applied
         FROM product_cost_layers c
         JOIN purchase_invoices i ON i.id = c.invoice_id
         LEFT JOIN suppliers s ON s.id = i.supplier_id
        WHERE c.product_id = $1
        ORDER BY c.posted_on, c.arrived_at, c.seq, c.line_no, c.invoice_id`,
      [productId]
    ),
    db.query(
      `SELECT o.avg_amd::float8 AS avg_amd, o.landing_source, o.source, o.taken_at, o.qty::float8 AS qty, o.set_at, o.note, u.name AS set_by_name
         FROM product_cost_openings o LEFT JOIN users u ON u.id = o.set_by WHERE o.product_id = $1`,
      [productId]
    ),
    db.query(
      `SELECT g.reason, g.invoice_id, i.invoice_no, g.avg_before::float8 AS avg_before, g.avg_after::float8 AS avg_after, g.applied,
              u.name AS changed_by_name, g.changed_at
         FROM product_cost_avg_log g
         LEFT JOIN purchase_invoices i ON i.id = g.invoice_id
         LEFT JOIN users u ON u.id = g.changed_by
        WHERE g.product_id = $1
        ORDER BY g.changed_at DESC, g.id DESC
        LIMIT ${CHANGES_LIMIT}`,
      [productId]
    ),
  ]);
  // the opening's changes (C4: the snapshot and every correction, with the reason typed), newest first
  const { rows: openingLog } = await db.query(
    `SELECT g.kind, g.avg_before::float8 AS avg_before, g.avg_after::float8 AS avg_after, g.qty_before::float8 AS qty_before,
            g.qty_after::float8 AS qty_after, g.note, u.name AS changed_by_name, g.changed_at
       FROM product_cost_opening_log g LEFT JOIN users u ON u.id = g.changed_by
      WHERE g.product_id = $1
      ORDER BY g.changed_at DESC, g.id DESC
      LIMIT ${CHANGES_LIMIT}`,
    [productId]
  );
  const chain = layers.rows.map((l) => {
    const pending = l.landed_unit_amd === null;
    const { import_vat_excluded: excluded, ...rest } = l.parts ?? {};
    const parts = Object.fromEntries(Object.entries(rest).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v)]));
    return { ...l, pending, parts, import_vat_excluded: Boolean(excluded) };
  });
  const lastPriced = chain.findLast((l) => !l.pending && l.avg_after !== null);
  const firstAt = chain.length ? chain.reduce((m, l) => (new Date(l.arrived_at) < new Date(m) ? l.arrived_at : m), chain[0].arrived_at) : null;
  const beside = await excelBeside(p, { db, firstAt, settings, today });
  return {
    product_id: p.id,
    name: p.name,
    active: p.active,
    on: settings.on,
    since: settings.since,
    used: settings.on && p.landing_source === "purchases",
    landing_amd: positive(p.landing_cost_amd),
    landing_source: p.landing_source ?? null,
    workbook_amd: positive(p.landing_workbook_amd),
    average_amd: lastPriced ? lastPriced.avg_after : null,
    ...beside,
    first_receipt_at: firstAt,
    // qty: the pieces the opening values (display only; C4). An opening the first receipt wrote has none stored: the stock that receipt found.
    opening: opening.rows[0] ? { ...opening.rows[0], qty: opening.rows[0].qty ?? chain[0]?.stock_before ?? null } : null,
    opening_log: openingLog,
    layers: chain,
    changes: changes.rows,
  };
}
