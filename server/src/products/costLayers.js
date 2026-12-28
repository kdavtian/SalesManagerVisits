// The cost ledger in the database (plan step C2, owner 2026-12-20; docs/data-simplification-plan.md Phase C): posting a purchase when it
// becomes "arrived", replaying a product's layers when a posted purchase changes, and the company switch "Landed cost from purchases".
// The maths is costLedger.js (pure); the landed cost of each line is the C1 allocation (purchaseCosts.js landedPreview); migration 259.
//
// POSTING (postPurchase, called INSIDE the transaction of every writer of a purchase, after it locked the purchase row):
//   - a purchase posts while it is "arrived", arrived after the ledger started (app_settings.landing_ledger_from: the purchases that arrived
//     before the deploy are in today's stock and landing cost, owner decision C-2), and has its USD rate (without it the sheet says "needs
//     the USD rate"; it posts when the rate is saved);
//   - each line with a catalogue product is one layer: qty = the pieces counted on arrival, else the invoice's; 0 pieces post nothing;
//     landed unit = the line's supplier price per piece in AMD (the invoice's price) + the line's share of the extra costs (import VAT per
//     landing_includes_import_vat) / the pieces RECEIVED (short or over delivery: the freight, customs ... of the line are carried by the
//     pieces that came, so they never fall out of the ledger; owner default to confirm, plan C2);
//   - a purchase with no USD rate yet still writes its layers on arrival, "pending" (no landed cost): its pieces are in the stock from that
//     moment, the average does not move; the rate saved later prices them (costLedger.js: a receipt is never counted twice);
//   - the purchase's cost inputs are kept as a key on its layers: a re-post with the same inputs (a note typed, the invoice number fixed)
//     keeps the stored landed costs, even when a product card's weight changed since; changed inputs are computed with today's data;
//   - every writer calls the same function with the purchase as it is NOW: its layers are rebuilt and each product touched is replayed
//     (costLedger.js replayChain), so a cost added later, an edited quantity or rate, a delete or a move back from "arrived" all end here.
//
// LOCKS (one order everywhere, so two writers wait for each other instead of deadlocking): the purchase row (the caller), erp_order_lines
// (ACCESS SHARE: the stock reads it, the Excel sync truncates it and takes it before the products), the ledger lock (shared for a posting,
// exclusive for the switch), then the products FOR NO KEY UPDATE in id order (lockLedger) (productLocks.js; NO KEY: the purchase
// lines inserted just before hold FOR KEY SHARE on the same products through their foreign key, which FOR UPDATE would wait on: two
// purchases sharing products deadlocked, independent review of C2), then their layers. The bulk product writers (the Excel sync,
// applyLandingCosts, take-Excel) take the products in the same id order; the writers of a purchase retry once on a deadlock (txRetry.js).
//
// THE SWITCH (owner decision C-3, staged release of kad-edit L): while app_settings.landing_from_purchases is off (the default) the layers are
// computed and kept with applied = false and no landing cost changes (shadow: the purchase sheet says what it WOULD do). On, a product with
// layers takes the last average as its landing cost (whole AMD, landing_source 'purchases'); the Excel sync and the formula
// (landingCalc.js applyLandingCosts) then leave its landing cost alone and only keep Excel's figure in landing_workbook_amd.
import { isExciseFree } from "../../../client/public/js/costModel.js";
import { pool } from "../db/pool.js";
import { APP_STOCK_KNOWN_SQL, ARRIVED_IN_APP_STOCK_COND } from "../orders/appStock.js";
import { yerevanToday } from "../utils/yerevanDate.js";
import { compareLayers, isPending, replayChain, sameValue, wholeAmd } from "./costLedger.js";
import { applyLandingCosts } from "./landingCalc.js";
import { lockProductsInOrder } from "./productLocks.js";
import { landedPreview } from "./purchaseCosts.js";
import { writeCostLog } from "./productCostLog.js";

/** Why a product's average changed (product_cost_avg_log.reason, migration 259). */
export const LEDGER_REASONS = Object.freeze([
  "purchase_arrived", "purchase_edited", "purchase_back", "purchase_deleted", "cost_added", "cost_edited", "cost_removed", "switch_on", "switch_off", "replay",
  "opening_corrected", // C4: an admin, CEO or accountant corrected the product's opening (costOpening.js); the chain replayed from it
]);
// The ledger lock: shared by every posting, exclusive for the switch (a posting never runs half before and half after a switch).
const PURCHASES = "purchases";
const LOCK_SQL = (mode) => `SELECT ${mode === "exclusive" ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared"}(hashtext('product_cost_layers'), 0)`;

/**
 * The value a new opening takes from the product as it is now: [avg (null: none known), landing_source]. Its landing cost (Excel or the
 * formula) when > 0; a landing cost that comes from the purchases is never an opening: Excel's own figure, else none (C4).
 */
export function openingValue(product) {
  if (product.landing_source === PURCHASES) return Number(product.workbook) > 0 ? [Number(product.workbook), "workbook"] : [null, null];
  return Number(product.landing) > 0 ? [Number(product.landing), product.landing_source ?? null] : [null, null];
}

/** The company switch and where the ledger starts. */
export async function ledgerSettings(db = pool) {
  const { rows: [s] } = await db.query(
    `SELECT s.landing_from_purchases AS on, to_char(s.landing_from_purchases_since, 'YYYY-MM-DD') AS since, s.landing_ledger_from AS ledger_from,
            s.landing_from_purchases_at AS changed_at, u.name AS changed_by_name
       FROM app_settings s LEFT JOIN users u ON u.id = s.landing_from_purchases_by WHERE s.id = 1`
  );
  return { on: Boolean(s?.on), since: s?.since ?? null, ledger_from: s?.ledger_from ?? null, changed_at: s?.changed_at ?? null, changed_by_name: s?.changed_by_name ?? null };
}

// arrived_key: the moment of arrival as sortable text (microseconds; costLedger.js compareLayers)
const ARRIVED_KEY = (col) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;
// the moment itself as text, to the microsecond (a JS Date keeps milliseconds only: written back, it would no longer be the same moment)
const ARRIVED_TS = (col) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const LAYER_COLUMNS = `id, product_id, invoice_id, line_no, line_id, to_char(posted_on, 'YYYY-MM-DD') AS posted_on, ${ARRIVED_KEY("arrived_at")} AS arrived_key,
  ${ARRIVED_TS("arrived_at")} AS arrived_at, seq::float8 AS seq, qty::float8 AS qty, supplier_unit_amd::float8 AS supplier_unit_amd, parts, landed_unit_amd::float8 AS landed_unit_amd,
  weight_kg::float8 AS weight_kg, inputs_key, stock_base::float8 AS stock_base, stock_before::float8 AS stock_before, avg_before::float8 AS avg_before,
  avg_after::float8 AS avg_after, applied, reason`;

// The purchase's own cost inputs as one key: lines (product, pieces, pieces counted, price, litres, typed kg), the USD rate, the extra
// costs and the import VAT setting. The product cards' weights are NOT in it: they are read when the inputs change, never on their own.
async function inputsKey(db, invoiceId, usdRate) {
  const { rows: lines } = await db.query(
    `SELECT l.product_id, l.qty::float8 AS q, l.received_qty::float8 AS r, l.cost_usd::float8 AS c, l.size_l::float8 AS l, l.weight_kg::float8 AS kg,
            COALESCE(p.name, l.product_name) AS name, p.family
       FROM purchase_lines l LEFT JOIN products p ON p.id = l.product_id WHERE l.invoice_id = $1 ORDER BY l.id`,
    [invoiceId]
  );
  const { rows: costs } = await db.query(
    "SELECT kind, amount::float8 AS a, currency, rate::float8 AS r, distribution AS d FROM purchase_costs WHERE invoice_id = $1 ORDER BY id",
    [invoiceId]
  );
  const { rows: [vat] } = await db.query("SELECT landing_includes_import_vat AS v FROM app_settings WHERE id = 1");
  // which lines are antifreeze, only where it matters: a purchase with excise typed on it (excise is not shared over them)
  const free = costs.some((c) => c.kind === "excise") ? lines.flatMap((l, i) => (isExciseFree(l) ? [i] : [])) : [];
  return JSON.stringify({ ...(free.length && { excise_free: free }), rate: usdRate, vat: vat?.v ?? true, lines: lines.map((l) => [l.product_id, l.q, l.r, l.c, l.l, l.kg]), costs: costs.map((c) => [c.kind, c.a, c.currency, c.r, c.d]) });
}

// The current line of each (product, Nth line of that product): the layers point at the lines as they are now (an edit writes them again).
async function currentLineIds(db, invoiceId) {
  const { rows } = await db.query("SELECT id, product_id FROM purchase_lines WHERE invoice_id = $1 AND product_id IS NOT NULL ORDER BY id", [invoiceId]);
  const seen = new Map();
  const out = new Map();
  for (const r of rows) {
    const n = (seen.get(r.product_id) ?? 0) + 1;
    seen.set(r.product_id, n);
    out.set(`${r.product_id}:${n}`, r.id);
  }
  return out;
}

/**
 * What a purchase should have in the ledger NOW. { state, layers, reuse }
 * state: 'posted' (it has priced layers), 'needs_rate' (arrived, no USD rate: pending layers that only hold their pieces), 'not_arrived',
 * 'before_ledger' (FIRST arrived before the ledger started), 'nothing' (no line to post: no catalogue product, or 0 pieces came), 'gone'.
 * layers: [{ product_id, line_no, line_id, posted_on, arrived_key, arrived_at, qty, supplier_unit_amd, parts, landed_unit_amd, weight_kg,
 * inputs_key }] (no seq: given once the products are locked). reuse: the stored layers stand as they are (same inputs, same arrival).
 */
export async function wantedLayers(db, invoiceId, settings, { removing = false, stored = [] } = {}) {
  const { rows: [inv] } = await db.query(
    `SELECT id, status, usd_rate::float8 AS usd_rate, ${ARRIVED_TS("arrived_at")} AS arrived_at, COALESCE(first_arrived_at, arrived_at) AS first_arrived_at,
            ${ARRIVED_KEY("arrived_at")} AS arrived_key, to_char((arrived_at AT TIME ZONE 'Asia/Yerevan')::date, 'YYYY-MM-DD') AS arrived_on
       FROM purchase_invoices WHERE id = $1`,
    [invoiceId]
  );
  if (!inv || removing) return { state: "gone", layers: [] };
  if (inv.status !== "arrived" || !inv.arrived_at) return { state: "not_arrived", layers: [] };
  // the FIRST arrival: one that arrived before the ledger started, moved back and marked Arrived again stays out (review of C2)
  if (settings.ledger_from && new Date(inv.first_arrived_at) < new Date(settings.ledger_from)) return { state: "before_ledger", layers: [] };
  const rated = inv.usd_rate > 0;
  const key = await inputsKey(db, invoiceId, inv.usd_rate);
  const head = { posted_on: inv.arrived_on, arrived_key: inv.arrived_key, arrived_at: inv.arrived_at, inputs_key: key };
  if (stored.length && stored.every((l) => l.inputs_key === key && l.arrived_key === inv.arrived_key)) {
    // nothing that makes the cost changed (a note, the invoice number): the stored layers stand, pointed at the lines as they are now
    const ids = await currentLineIds(db, invoiceId);
    return { state: stored.some((l) => l.landed_unit_amd !== null) ? "posted" : "needs_rate", reuse: true, layers: stored.map((l) => ({ ...l, line_id: ids.get(`${l.product_id}:${l.line_no}`) ?? l.line_id })) };
  }
  const { rows: counted } = await db.query(
    "SELECT id, product_id, qty::float8 AS qty, received_qty::float8 AS received_qty FROM purchase_lines WHERE invoice_id = $1 ORDER BY id",
    [invoiceId]
  );
  const preview = rated ? await landedPreview(invoiceId, db) : null;
  const priced = new Map((preview?.lines ?? []).map((l) => [l.id, l]));
  const seen = new Map();
  const layers = [];
  for (const line of counted) {
    if (!line.product_id) continue;
    // the Nth line of this product on the invoice (stable through an edit that writes the lines again)
    const lineNo = (seen.get(line.product_id) ?? 0) + 1;
    seen.set(line.product_id, lineNo);
    const qty = line.received_qty === null ? Number(line.qty) : Number(line.received_qty);
    if (!(qty > 0) || !(Number(line.qty) > 0)) continue;
    const l = priced.get(line.id);
    const base = { ...head, product_id: line.product_id, line_no: lineNo, line_id: line.id, qty };
    if (!l || l.landed_amd === null || l.supplier_amd === null) {
      layers.push({ ...base, supplier_unit_amd: null, parts: {}, landed_unit_amd: null, weight_kg: l?.weight_kg ?? null });
      continue;
    }
    // the supplier's price per piece is the invoice's; the line's extra costs are carried by the pieces that came (review of C2)
    const supplierUnit = Number(l.supplier_amd) / Number(line.qty);
    const extra = Number(l.landed_amd) - Number(l.supplier_amd);
    const parts = Object.fromEntries(Object.entries(l.parts ?? {}).filter(([, v]) => Number(v) > 0).map(([k, v]) => [k, Number(v) / qty]));
    if (l.excluded_amd > 0) parts.import_vat_excluded = true;
    layers.push({ ...base, supplier_unit_amd: supplierUnit, parts, landed_unit_amd: supplierUnit + extra / qty, weight_kg: l.weight_kg ?? null });
  }
  return { state: !layers.length ? "nothing" : rated ? "posted" : "needs_rate", layers };
}

// Each product's stock base for a new layer. The chain gives a layer the stock before = its base + the pieces of every layer ahead of it
// (costLedger.js), and that must be the shelf it found: the pieces on hand now (orders/appStock.js, an unknown Excel stock = 0) without
// the pieces the app's stock holds of this purchase and of every purchase with a layer of the product (ARRIVED_IN_APP_STOCK_COND, the same
// SQL as the stock, so the two never drift), and without the pieces of the layers ahead whose purchase the stock does NOT hold (an invoice
// dated before the 14-day window, not in Excel): the chain adds them back though the shelf never had them. Codex review of C2: a NULL Excel
// stock lost the receipts too (stock before -20), and a receipt outside the stock ahead of another raised its shelf by its pieces.
// Returns Map productId -> (layer, before) => base.
async function stockBases(db, productIds, invoiceId) {
  if (!productIds.length) return new Map();
  const { rows } = await db.query(
    `SELECT p.id, (${APP_STOCK_KNOWN_SQL})::float8 AS stock,
            COALESCE((SELECT SUM(COALESCE(l.received_qty, l.qty)) FROM purchase_lines l JOIN purchase_invoices i ON i.id = l.invoice_id
                       WHERE l.product_id = p.id AND ${ARRIVED_IN_APP_STOCK_COND}
                         AND (i.id = $2 OR i.id IN (SELECT c.invoice_id FROM product_cost_layers c WHERE c.product_id = p.id))), 0)::float8 AS ledger,
            ARRAY(SELECT DISTINCT i.id FROM purchase_invoices i
                   WHERE (i.id = $2 OR i.id IN (SELECT c.invoice_id FROM product_cost_layers c WHERE c.product_id = p.id))
                     AND ${ARRIVED_IN_APP_STOCK_COND}) AS held
       FROM products p WHERE p.id = ANY($1::int[])`,
    [productIds, invoiceId]
  );
  return new Map(rows.map((r) => {
    const held = new Set((r.held ?? []).map(Number));
    return [r.id, (_layer, before = []) => {
      const outside = before.filter((b) => !held.has(Number(b.invoice_id))).reduce((s, b) => s + Number(b.qty), 0);
      return Math.round((Number(r.stock) - Number(r.ledger) - outside) * 1000) / 1000;
    }];
  }));
}

/**
 * The ledger's locks, in the one order every writer takes them (second review of C2): erp_order_lines (the stock reads it; the Excel sync
 * takes it first too, then the products, so a sync and a posting wait for each other instead of deadlocking), the ledger lock (shared;
 * the switch takes it exclusive), then the products in id order. A wait longer than 10 s (an Excel sync running) ends the save with a
 * "busy" 409 (app.js) instead of hanging the phone.
 */
export async function lockLedger(client, productIds = []) {
  await client.query("SET LOCAL lock_timeout = '10s'");
  await client.query("LOCK TABLE erp_order_lines IN ACCESS SHARE MODE");
  await client.query(LOCK_SQL("shared"));
  if (productIds.length) await lockProductsInOrder(client, productIds);
}

/**
 * Posts (or re-posts, or takes out) one purchase. Runs in the caller's transaction (`client`), the purchase row already locked by it.
 * removing = the purchase is being deleted (its layers go). reason = LEDGER_REASONS (why its own layers changed; later layers of other
 * purchases that move with them are 'replay'). Returns { state, products: [ids replayed] }.
 */
export async function postPurchase(client, invoiceId, { userId = null, reason = "purchase_edited", removing = false } = {}) {
  if (!LEDGER_REASONS.includes(reason)) throw new Error(`unknown ledger reason ${reason}`);
  const { rows: had } = await client.query(`SELECT ${LAYER_COLUMNS} FROM product_cost_layers WHERE invoice_id = $1`, [invoiceId]);
  // cheap way out for the common case: a purchase that is not arrived and never posted (Ordered, On the way)
  const { rows: [head] } = await client.query("SELECT status FROM purchase_invoices WHERE id = $1", [invoiceId]);
  if (!had.length && (removing || !head || head.status !== "arrived")) return { state: head ? "not_arrived" : "gone", products: [] };
  await lockLedger(client);
  const settings = await ledgerSettings(client);
  const wanted = await wantedLayers(client, invoiceId, settings, { removing, stored: had });
  if (wanted.reuse) {
    // same inputs: nothing moves; only the pointers to the lines written again
    const moved = wanted.layers.filter((l) => had.some((h) => h.id === l.id && h.line_id !== l.line_id));
    if (moved.length) await client.query("UPDATE product_cost_layers c SET line_id = t.line_id FROM unnest($1::bigint[], $2::int[]) AS t(id, line_id) WHERE c.id = t.id", [moved.map((l) => l.id), moved.map((l) => l.line_id)]);
    return { state: wanted.state, products: [] };
  }
  const productIds = [...new Set([...had.map((r) => r.product_id), ...wanted.layers.map((l) => l.product_id)])].sort((a, b) => a - b);
  if (!productIds.length) return { state: wanted.state, products: [] };
  await lockLedger(client, productIds);
  // one seq per purchase: kept from its first posting, else the next one now that its products are locked
  const oldSeq = had.length ? Math.min(...had.map((l) => Number(l.seq))) : null;
  const seq = oldSeq ?? (wanted.layers.length ? Number((await client.query("SELECT nextval('product_cost_layer_seq')::float8 AS seq")).rows[0].seq) : null);
  const fresh = await stockBases(client, wanted.layers.length ? productIds : [], invoiceId);
  for (const productId of productIds) {
    const mine = wanted.layers.filter((l) => l.product_id === productId).map((l) => ({ ...l, seq }));
    await replayProduct(client, productId, {
      changes: new Map([[invoiceId, mine]]), freshStock: (l, before) => fresh.get(productId)?.(l, before) ?? 0, settings, userId, reason, invoiceId,
    });
  }
  return { state: wanted.state, products: productIds };
}

/**
 * Replays one product's chain (locked by the caller) and writes what changed: the layers, the opening, the average's log and, while the
 * switch is on, the product's landing cost (+ its cost history). changes / freshStock as costLedger.js replayChain.
 */
export async function replayProduct(client, productId, { changes = new Map(), freshStock = () => 0, settings, userId, reason, invoiceId = null }) {
  const { rows: stored } = await client.query(`SELECT ${LAYER_COLUMNS} FROM product_cost_layers WHERE product_id = $1 FOR UPDATE`, [productId]);
  const { rows: [product] } = await client.query(
    "SELECT landing_cost_amd::float8 AS landing, landing_source, landing_workbook_amd::float8 AS workbook FROM products WHERE id = $1",
    [productId]
  );
  let { rows: [opening] } = await client.query("SELECT avg_amd::float8 AS avg, landing_source, source FROM product_cost_openings WHERE product_id = $1", [productId]);
  const adds = [...changes.values()].some((ls) => ls.length);
  if (opening && opening.avg === null && opening.source === "snapshot" && adds && !stored.length) {
    // the C4 snapshot found no landing cost (0 or none on its day): the first receipt still values the shelf at the landing cost of ITS
    // moment, as in C2 (independent review of C4: else the receipt's own cost would re-value the whole shelf). The row keeps its qty, becomes
    // a first-receipt opening, and the fill is logged.
    const [avg, src] = openingValue(product);
    if (avg !== null) {
      ({ rows: [opening] } = await client.query(
        `UPDATE product_cost_openings SET avg_amd = $2, landing_source = $3, source = 'first_receipt', set_at = now() WHERE product_id = $1
         RETURNING avg_amd::float8 AS avg, landing_source, source, qty::float8 AS qty`,
        [productId, avg, src]
      ));
      await client.query(
        `INSERT INTO product_cost_opening_log (product_id, kind, avg_before, avg_after, qty_before, qty_after, note, changed_by)
         VALUES ($1, 'first_receipt', NULL, $2, $3, $3, 'filled at the first receipt', $4)`,
        [productId, avg, opening.qty, userId]
      );
    }
  }
  if (!opening && adds) {
    // the first receipt of a product with no opening (made after the C4 snapshot, or inactive then): the stock on hand is valued at its
    // landing cost of this moment (Excel or the formula); never at a purchases' average (Excel's own figure instead). costOpening.js
    // corrects it.
    const [avg, src] = openingValue(product);
    ({ rows: [opening] } = await client.query(
      `INSERT INTO product_cost_openings (product_id, avg_amd, landing_source, source, set_at) VALUES ($1, $2, $3, 'first_receipt', now())
       ON CONFLICT (product_id) DO UPDATE SET product_id = EXCLUDED.product_id RETURNING avg_amd::float8 AS avg, landing_source, source`,
      [productId, avg, src]
    ));
  }
  const result = replayChain({ stored, opening: opening?.avg ?? null, changes, freshStock });
  const applied = settings.on;
  if (result.removed.length) await client.query("DELETE FROM product_cost_layers WHERE id = ANY($1::bigint[])", [result.removed.map((l) => l.id)]);
  // the stored rows whose values move (each written once, in one statement) and the new ones
  const upd = [];
  const ins = [];
  for (const l of result.layers) {
    const own = changes.has(Number(l.invoice_id));
    const why = own ? reason : "replay";
    if (l.status === "added") {
      ins.push({ ...l, reason: why });
      continue;
    }
    const was = stored.find((x) => x.id === l.id);
    const moved =
      !sameValue(was.qty, l.qty) || !sameValue(was.landed_unit_amd, l.landed_unit_amd) || !sameValue(was.supplier_unit_amd, l.supplier_unit_amd) ||
      !sameValue(was.stock_before, l.stock_before) || !sameValue(was.avg_before, l.avg_before) || !sameValue(was.avg_after, l.avg_after) ||
      !sameValue(was.weight_kg, l.weight_kg) || was.inputs_key !== l.inputs_key || was.arrived_key !== l.arrived_key ||
      was.applied !== applied || String(was.posted_on) !== String(l.posted_on) || (l.line_id ?? null) !== (was.line_id ?? null) ||
      JSON.stringify(was.parts ?? {}) !== JSON.stringify(l.parts ?? {});
    // a layer of another purchase keeps its reason unless its numbers moved (then 'replay'); the switch only flips applied
    const numbersMoved = !sameValue(was.avg_after, l.avg_after) || !sameValue(was.stock_before, l.stock_before) || !sameValue(was.avg_before, l.avg_before);
    if (moved) upd.push({ ...l, reason: own || numbersMoved ? why : was.reason });
  }
  const cols = (list) => [
    list.map((l) => l.line_id ?? null), list.map((l) => l.posted_on), list.map((l) => l.arrived_at), list.map((l) => l.qty), list.map((l) => l.supplier_unit_amd ?? null),
    list.map((l) => JSON.stringify(l.parts ?? {})), list.map((l) => l.landed_unit_amd ?? null), list.map((l) => l.weight_kg ?? null), list.map((l) => l.inputs_key ?? null),
    list.map((l) => l.stock_base), list.map((l) => l.stock_before), list.map((l) => l.avg_before), list.map((l) => l.avg_after), list.map((l) => l.reason),
  ];
  const T = `$2::int[], $3::date[], $4::timestamptz[], $5::numeric[], $6::numeric[], $7::jsonb[], $8::numeric[], $9::numeric[], $10::text[], $11::numeric[],
             $12::numeric[], $13::numeric[], $14::numeric[], $15::text[]`;
  const TCOLS = "line_id, posted_on, arrived_at, qty, supplier_unit_amd, parts, landed_unit_amd, weight_kg, inputs_key, stock_base, stock_before, avg_before, avg_after, reason";
  if (upd.length) {
    await client.query(
      `UPDATE product_cost_layers c SET line_id = t.line_id, posted_on = t.posted_on, arrived_at = t.arrived_at, qty = t.qty, supplier_unit_amd = t.supplier_unit_amd,
              parts = t.parts, landed_unit_amd = t.landed_unit_amd, weight_kg = t.weight_kg, inputs_key = t.inputs_key, stock_base = t.stock_base,
              stock_before = t.stock_before, avg_before = t.avg_before, avg_after = t.avg_after, applied = $16, reason = t.reason, replayed_at = now()
         FROM unnest($1::bigint[], ${T}) AS t(id, ${TCOLS})
        WHERE c.id = t.id`,
      [upd.map((l) => l.id), ...cols(upd), applied]
    );
  }
  if (ins.length) {
    await client.query(
      `INSERT INTO product_cost_layers (product_id, invoice_id, line_no, seq, ${TCOLS}, applied, created_by)
       SELECT $18, t.invoice_id, t.line_no, t.seq, ${TCOLS.split(", ").map((c) => `t.${c}`).join(", ")}, $16, $17
         FROM unnest($1::int[], ${T}, $19::int[], $20::bigint[]) AS t(invoice_id, ${TCOLS}, line_no, seq)`,
      [ins.map((l) => l.invoice_id), ...cols(ins), applied, userId, productId, ins.map((l) => l.line_no), ins.map((l) => l.seq)]
    );
  }
  // no layer left: an opening the first receipt wrote goes with it (the next first receipt writes it again); the C4 snapshot and a
  // corrected opening stay (they are the product's base whether or not a purchase was counted)
  if (!result.layers.length) await client.query("DELETE FROM product_cost_openings WHERE product_id = $1 AND source = 'first_receipt'", [productId]);
  if (!sameValue(result.avg_before, result.avg_after)) {
    await client.query(
      "INSERT INTO product_cost_avg_log (product_id, invoice_id, reason, avg_before, avg_after, applied, changed_by) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [productId, invoiceId, reason, result.avg_before, result.avg_after, applied, userId]
    );
  }
  // on: the landing cost follows the average (only once a receipt is priced: pending ones hold pieces, no cost); off (shadow) or nothing
  // priced: a product the ledger had set goes back to what it was before the ledger
  if (applied && result.priced) await applyAverage(client, productId, result.avg_after, { userId, product });
  else if (product.landing_source === PURCHASES) await applyAverage(client, productId, null, { userId, product, opening });
  return result;
}

// The switch is on: the product's landing cost = the last average in whole AMD (source 'purchases'). avg null = the ledger gives it back:
// first the value it had before the ledger (the opening: a product the formula cannot price again, e.g. made in the app with no Excel
// figure and the calculation off, would keep the average otherwise; review of C2), then Excel / the formula recompute it (applyLandingCosts)
// where they can. Every change is a row of the product's cost history (source 'purchases').
async function applyAverage(client, productId, avg, { userId, product, opening = null }) {
  if (avg === null) {
    if (product.landing_source !== PURCHASES) return;
    const back = opening ? opening.avg : product.landing;
    const { rows: [r] } = await client.query(
      `UPDATE products p SET landing_cost_amd = $2, landing_source = $3 FROM (SELECT id, landing_cost_amd AS old FROM products WHERE id = $1) s
        WHERE p.id = s.id RETURNING s.old::float8 AS old_value`,
      [productId, back === null ? null : wholeAmd(back), opening ? opening.landing_source ?? null : null]
    );
    if (r && !sameValue(r.old_value, back === null ? null : wholeAmd(back))) {
      await writeCostLog(client, [{ product_id: productId, field: "landing_cost_amd", old_value: r.old_value, new_value: back === null ? null : wholeAmd(back), landing_source: opening?.landing_source ?? null }], { source: "purchases", userId });
    }
    await applyLandingCosts(client, null, { productIds: [productId], source: "purchases", userId });
    return;
  }
  const amount = wholeAmd(avg);
  const { rows: [r] } = await client.query(
    `UPDATE products p SET landing_cost_amd = $2, landing_source = 'purchases' FROM (SELECT id, landing_cost_amd AS old FROM products WHERE id = $1) s
      WHERE p.id = s.id AND (p.landing_cost_amd IS DISTINCT FROM $2::numeric OR p.landing_source IS DISTINCT FROM 'purchases')
      RETURNING s.old::float8 AS old_value`,
    [productId, amount]
  );
  if (r && !sameValue(r.old_value, amount)) {
    await writeCostLog(client, [{ product_id: productId, field: "landing_cost_amd", old_value: r.old_value, new_value: amount, landing_source: "purchases" }], { source: "purchases", userId });
  }
}

/**
 * Turns "Landed cost from purchases" on or off (Settings; admin, CEO, accountant: roles.js canEditCostModel). One transaction with the ledger
 * lock exclusive: on = every product with layers takes its average (whole AMD, source 'purchases'); off = they go back to Excel / the formula,
 * the layers stay (shadow). Returns { settings, changed: number of products whose landing cost moved }.
 */
export async function setLandingFromPurchases(on, user, db = pool) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(LOCK_SQL("exclusive"));
    const { rows: [now] } = await client.query("SELECT landing_from_purchases AS on FROM app_settings WHERE id = 1 FOR UPDATE");
    if (Boolean(now?.on) === Boolean(on)) {
      await client.query("COMMIT");
      return { settings: await ledgerSettings(), changed: 0, unchanged: true };
    }
    await client.query(
      `UPDATE app_settings SET landing_from_purchases = $1, landing_from_purchases_since = CASE WHEN $1 THEN $2::date ELSE landing_from_purchases_since END,
              landing_from_purchases_by = $3, landing_from_purchases_at = now() WHERE id = 1`,
      [Boolean(on), yerevanToday(), user.id]
    );
    const settings = await ledgerSettings(client);
    const { rows: products } = await client.query(
      `SELECT id FROM products WHERE id IN (SELECT DISTINCT product_id FROM product_cost_layers) OR landing_source = 'purchases' ORDER BY id FOR NO KEY UPDATE`
    );
    const { rows: [before] } = await client.query("SELECT count(*)::int AS n FROM product_cost_log WHERE source = 'purchases'");
    for (const p of products) await replayProduct(client, p.id, { settings, userId: user.id, reason: on ? "switch_on" : "switch_off" });
    const { rows: [after] } = await client.query("SELECT count(*)::int AS n FROM product_cost_log WHERE source = 'purchases'");
    await client.query("COMMIT");
    return { settings, changed: after.n - before.n, unchanged: false };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * What Settings shows: the switch, since when, who changed it, and what the ledger holds: products with layers, layers, and per product the
 * landing cost now and the average (what turning it on would set, or what it set), largest difference first (at most `limit`).
 */
export async function ledgerStatus({ limit = 50, db = pool } = {}) {
  const settings = await ledgerSettings(db);
  const { rows } = await db.query(
    `SELECT p.id, p.name, p.brand, p.unit, p.landing_cost_amd::float8 AS landing_now, p.landing_source, p.landing_workbook_amd::float8 AS excel_amd,
            last.avg_after::float8 AS average, cnt.n::int AS layers
       FROM (SELECT product_id, count(*) AS n FROM product_cost_layers WHERE landed_unit_amd IS NOT NULL GROUP BY product_id) cnt
       JOIN products p ON p.id = cnt.product_id
       JOIN LATERAL (SELECT avg_after FROM product_cost_layers c WHERE c.product_id = p.id ORDER BY posted_on DESC, arrived_at DESC, seq DESC, line_no DESC LIMIT 1) last ON true`
  );
  const products = rows
    .map((r) => ({ ...r, average_amd: wholeAmd(r.average), would_change: wholeAmd(r.average) !== wholeAmd(r.landing_now) || r.landing_source !== "purchases" }))
    .sort((a, b) => Math.abs((b.average_amd ?? 0) - (b.landing_now ?? 0)) - Math.abs((a.average_amd ?? 0) - (a.landing_now ?? 0)) || a.id - b.id);
  return {
    ...settings,
    products_with_layers: products.length,
    layers: products.reduce((n, p) => n + p.layers, 0),
    differ: products.filter((p) => wholeAmd(p.average) !== wholeAmd(p.landing_now)).length,
    products: products.slice(0, Math.min(Math.max(Number(limit) || 50, 1), 200)).map(({ average, ...p }) => p),
  };
}

/**
 * The purchase sheet's view of the ledger (C2: minimal; C3 shows the whole chain): the state of the purchase and, per line id, the average
 * before -> after of its layer (whole AMD) and whether it is applied or only "would be" (shadow).
 */
export async function purchaseLedger(invoiceId, db = pool) {
  const settings = await ledgerSettings(db);
  const { rows: [inv] } = await db.query(
    "SELECT status, usd_rate::float8 AS usd_rate, arrived_at, COALESCE(first_arrived_at, arrived_at) AS first_arrived_at FROM purchase_invoices WHERE id = $1",
    [invoiceId]
  );
  if (!inv) return null;
  const { rows: all } = await db.query(`SELECT ${LAYER_COLUMNS} FROM product_cost_layers WHERE invoice_id = $1 ORDER BY product_id, line_no`, [invoiceId]);
  const layers = all.filter((l) => !isPending(l)); // a pending layer (no USD rate yet) has no average to show
  let state = "posted";
  if (!layers.length) {
    if (inv.status !== "arrived" || !inv.arrived_at) state = "not_arrived";
    else if (settings.ledger_from && new Date(inv.first_arrived_at) < new Date(settings.ledger_from)) state = "before_ledger";
    else if (!(inv.usd_rate > 0)) state = "needs_rate";
    else state = "nothing";
  }
  return {
    state,
    on: settings.on,
    since: settings.since,
    ledger_from: settings.ledger_from,
    lines: layers.sort(compareLayers).map((l) => ({
      line_id: l.line_id, product_id: l.product_id, qty: l.qty, landed_unit_amd: wholeAmd(l.landed_unit_amd), stock_before: l.stock_before,
      avg_before: wholeAmd(l.avg_before), avg_after: wholeAmd(l.avg_after), applied: l.applied,
    })),
  };
}
