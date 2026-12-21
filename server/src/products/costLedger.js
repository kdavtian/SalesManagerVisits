// The cost ledger's maths (plan step C2, owner 2026-12-20; docs/data-simplification-plan.md Phase C): the moving weighted average landed
// cost of one product, built from its layers (one per received purchase line). Pure: no database (costLayers.js loads, locks and writes).
//
//   new average = (stock before x average before + qty x landed unit cost) / (stock before + qty)
//   stock before <= 0 (or no average before) -> the receipt's own landed unit cost
//
// Every value stays unrounded in the ledger; the product's landing cost is the last average in whole AMD (wholeAmd), rounded once, at the end.
//
// REPLAY. A change to a posted purchase (a cost typed later, a quantity, the rate, the count on arrival, a delete, a move back from
// "arrived") recomputes the product's whole chain from its opening, in (posted_on, arrived_at, seq, line_no) order (the order the goods
// came in), so every later average follows. Replaying twice gives the same numbers (nothing in it depends on the stored averages, only on
// the opening, the quantities, the landed costs and the stored stock bases).
//
// STOCK BEFORE. The app keeps no reliable stock history, so each layer keeps the stock it found when its purchase ARRIVED as a base: the
// pieces on hand then, without its own and without the pieces of every other layer of the product (stock_base). Its stock before is that
// base + the pieces of the layers before it in the chain as they are NOW: an earlier receipt edited, deleted or costed later (a purchase
// that waited for its USD rate is a "pending" layer from its arrival: its pieces count, the average does not move) changes every later
// stock before by exactly its own pieces, and a receipt is never counted twice (independent review of C2).

/** Below this many pieces the stock counts as none (the ledger keeps 3 decimals). */
const EMPTY_STOCK = 0.0005;
const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));

/** The average after one receipt (unrounded). avgBefore null = no cost known for the stock on hand: the receipt's own cost. */
export function nextAverage({ stockBefore, avgBefore, qty, landedUnit }) {
  const s = Number(stockBefore) || 0;
  const q = Number(qty) || 0;
  const u = Number(landedUnit);
  if (!(s > EMPTY_STOCK) || avgBefore === null || avgBefore === undefined || !Number.isFinite(Number(avgBefore))) return u;
  return (s * Number(avgBefore) + q * u) / (s + q);
}

/** A ledger value in whole AMD, the way the product's landing cost is stored (null stays null). */
export const wholeAmd = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));

/** The order of a product's layers: the day it arrived, the moment it arrived, the order of first posting (seq), the line's place. */
export function compareLayers(a, b) {
  const d = String(a.posted_on).slice(0, 10).localeCompare(String(b.posted_on).slice(0, 10));
  if (d) return d;
  const t = String(a.arrived_key ?? "").localeCompare(String(b.arrived_key ?? ""));
  if (t) return t;
  return Number(a.seq) - Number(b.seq) || Number(a.line_no) - Number(b.line_no) || Number(a.invoice_id) - Number(b.invoice_id);
}

export const layerKey = (l) => `${l.invoice_id}:${l.line_no}`;

/** A layer that only holds its pieces (its purchase has no USD rate yet): the average does not move. */
export const isPending = (l) => l.landed_unit_amd === null || l.landed_unit_amd === undefined;

/**
 * Replays ONE product's chain. Pure.
 *   stored:  the layers as stored now [{ invoice_id, line_no, posted_on, arrived_key, seq, qty, landed_unit_amd, stock_base, ... }]
 *   opening: the average the stock before the first layer is valued at (null = unknown)
 *   changes: for the invoices being (re)posted, the layers they should have now: Map invoiceId -> [{ line_no, posted_on, arrived_key, seq,
 *            qty, landed_unit_amd (null = pending), ...rest }]; an invoice mapped to [] loses its layers. Others keep theirs as stored.
 *   freshStock: (layer, before) => a new layer's stock base (asked only for a layer that is new; `before` = the layers ahead of it in the
 *            chain, whose pieces the chain adds back): its stock before (base + their pieces) must be the shelf it found.
 * Returns { layers: [{ ...layer, stock_base, stock_before, avg_before, avg_after, status: 'kept' | 'changed' | 'added' }], removed: [stored
 *           layers], avg_before: the stored chain's last average, avg_after: the last average now (null: no layers), priced: some layer
 *           of the chain has a landed cost }.
 */
export function replayChain({ stored = [], opening = null, changes = new Map(), freshStock = () => 0 }) {
  const storedSorted = [...stored].sort(compareLayers);
  const before = storedSorted.length ? num(storedSorted[storedSorted.length - 1].avg_after) : null;
  const storedByKey = new Map(storedSorted.map((l) => [layerKey(l), l]));
  // the chain as it will be: the stored layers of the invoices not changing + the new layers of those that are
  const next = storedSorted.filter((l) => !changes.has(Number(l.invoice_id)));
  for (const [invoiceId, layers] of changes) for (const l of layers) next.push({ ...l, invoice_id: invoiceId });
  next.sort(compareLayers);
  const removed = storedSorted.filter((l) => changes.has(Number(l.invoice_id)) && !next.some((n) => layerKey(n) === layerKey(l)));
  const out = [];
  let avg = num(opening);
  let priced = false;
  let piecesBefore = 0;
  for (const l of next) {
    const old = storedByKey.get(layerKey(l));
    // a new layer's base: the shelf now without its own purchase and without every other layer's pieces (the caller measures it; the chain
    // adds every layer's pieces back). A line added later to a purchase that arrived earlier gets the same base, so its stock before is the
    // shelf now minus the pieces of the layers after it: the shelf at its arrival, but for the sales since (no stock history to know them).
    const base = old && old.stock_base !== null && old.stock_base !== undefined ? Number(old.stock_base) : round3(Number(freshStock(l, out)) || 0);
    const stock = round3(base + piecesBefore);
    const avgBefore = avg;
    if (!isPending(l)) {
      avg = nextAverage({ stockBefore: stock, avgBefore, qty: l.qty, landedUnit: l.landed_unit_amd });
      priced = true;
    }
    piecesBefore += Number(l.qty);
    const status = old ? (changes.has(Number(l.invoice_id)) ? "changed" : "kept") : "added";
    out.push({ ...(old ?? {}), ...l, stock_base: base, stock_before: stock, avg_before: avgBefore, avg_after: avg, status });
  }
  return { layers: out, removed, avg_before: before, avg_after: out.length ? avg : null, priced };
}

const round3 = (n) => Math.round(Number(n) * 1000) / 1000;

/** Two ledger values are the same (stored with 6 decimals). */
export const sameValue = (a, b) => (a === null || a === undefined ? b === null || b === undefined : b !== null && b !== undefined && Math.abs(Number(a) - Number(b)) < 1e-6);

/** Owner decision C-3: once a product's cost comes from its purchases, Excel's own figure is shown beside it for this many months. */
export const EXCEL_BESIDE_MONTHS = 2;

/**
 * The first Yerevan day Excel's figure is NOT shown any more (C-3; independent review of C3): 2 calendar months (clamped to the month's
 * end: 31 Oct -> 31 Dec, 31 Dec -> 28/29 Feb) from the day the app's average really replaced Excel's, i.e. the LATER of the Yerevan date of
 * the product's first in-app receipt (its first layer's arrived_at) and the day the company switch was turned on (since, "YYYY-MM-DD"):
 * receipts counted in the shadow do not use up the 2 months. No receipt or no switch-on day = null (nothing beside: Excel is the cost).
 * firstArrivedAt: a Date or an ISO moment. The last day it IS shown is the day before.
 */
export function excelBesideUntil(firstArrivedAt, { since = null, months = EXCEL_BESIDE_MONTHS } = {}) {
  if (!firstArrivedAt || !since) return null;
  const at = new Date(firstArrivedAt);
  if (Number.isNaN(at.getTime()) || !/^\d{4}-\d{2}-\d{2}$/.test(String(since))) return null;
  const firstDay = new Date(at.getTime() + 4 * 60 * 60 * 1000).toISOString().slice(0, 10); // Yerevan, UTC+4 all year (utils/yerevanDate.js)
  const start = firstDay > since ? firstDay : String(since);
  const [y, m0, d] = start.split("-").map(Number);
  const m = m0 - 1 + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

/** Excel's figure still beside the purchases' average on `today` (Yerevan "YYYY-MM-DD"): before the day excelBesideUntil gives. */
export const showsExcelBeside = (until, today) => Boolean(until) && String(today) < String(until);
