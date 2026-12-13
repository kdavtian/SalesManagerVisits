// How close an Excel order is to an app order, in facts staff can read (owner, 2026-12-13): the app order of 13 Nov (339,700) had the
// SAME products as Excel order 26111301 (338,200) but other quantities, and nothing said it was close, while another Excel order of the
// next day was offered as the exact twin. The shop buys the same assortment almost daily, so several Excel orders look alike: every
// candidate of GET /orders/:id/erp-candidates now carries these numbers, and an order with the same products and quantities a little
// off (<= 15 %) is a "close match": shown, never suggested and never linked by itself (the exact-twin rules stay in the route).
//
// Items are { pid, qty } per product: pid = lower(trim(product code)) or null when a line has no code; qty = the summed quantity, null
// when an Excel line's quantity is unknown. Only quantities > 0 count (as productsKey does); an unknown quantity is kept so it is seen.

export const CLOSE_MATCH_MAX_QTY_PCT = 15;

// { products_same, products_total, qty_diff_pct, total_diff_pct } -- products_same: codes in both orders; products_total: codes in either
// (a line without a code counts as a product of its own that matches nothing); qty_diff_pct: sum over all those products of |app qty -
// Excel qty|, as a share of the Excel order's total quantity, whole percent, 0 only when identical (a tiny difference shows as 1), null
// when a quantity is unknown; total_diff_pct: |app total - Excel total| / Excel total, one decimal, 0 only within 1 AMD (a smaller gap
// shows as 0.1, so 400 AMD on 1,000,000 never reads "the same"), null without an Excel total.
export function compareErpOrder(appItems, erpItems, appTotal, erpTotal) {
  const app = toMap(appItems, "app");
  const erp = toMap(erpItems, "erp");
  const keys = new Set([...app.keys(), ...erp.keys()]);
  let same = 0;
  let qtyUnknown = false;
  let diff = 0;
  let erpQty = 0;
  for (const k of keys) {
    if (app.has(k) && erp.has(k)) same++;
    const a = app.has(k) ? app.get(k) : 0;
    const e = erp.has(k) ? erp.get(k) : 0;
    if (a == null || e == null) {
      qtyUnknown = true;
      continue;
    }
    diff += Math.abs(a - e);
    erpQty += e;
  }
  const rawQty = qtyUnknown || erpQty <= 0 ? null : (diff / erpQty) * 100;
  const qty_diff_pct = rawQty == null ? null : rawQty > 0 ? Math.max(1, Math.round(rawQty)) : 0;
  const et = Math.round(Number(erpTotal));
  const gap = Math.abs(Math.round(Number(appTotal)) - et);
  const total_diff_pct = et > 0 ? (gap <= 1 ? 0 : Math.max(0.1, Math.round((gap / et) * 1000) / 10)) : null;
  return { products_same: same, products_total: keys.size, qty_diff_pct, total_diff_pct, qty_diff_raw: rawQty };
}

// the same product codes (every product of both orders has one), quantities known and off by more than 0 and at most 15 % (the number
// shown, so "15 %" on the screen is a close match and "16 %" is not)
export function isCloseMatch(cmp) {
  return cmp.products_total > 0 && cmp.products_same === cmp.products_total && cmp.qty_diff_pct != null && cmp.qty_diff_pct > 0 && cmp.qty_diff_pct <= CLOSE_MATCH_MAX_QTY_PCT;
}

// List order (owner, 2026-12-13): the suggested twin, or else the closest match, first, then the "also similar" one (neither falls past
// the 20 listed), then the Excel orders in the date window, the exact twins (same total or same products and quantities) next, then the
// most products in common, the smallest quantity difference (unknown last), the nearest date, the nearest total.
export function compareCandidates(a, b) {
  return (
    Number(b.suggest) - Number(a.suggest) ||
    Number(Boolean(b.closest)) - Number(Boolean(a.closest)) ||
    Number(Boolean(b.also_similar)) - Number(Boolean(a.also_similar)) ||
    Number(b.in_window) - Number(a.in_window) ||
    Number(b.matches) - Number(a.matches) ||
    b.products_same - a.products_same ||
    (a.qty_diff_pct ?? Infinity) - (b.qty_diff_pct ?? Infinity) ||
    a.days_apart - b.days_apart ||
    a.diff_amd - b.diff_amd
  );
}

// the close match to offer on the order's sheet: only one in the date window that no other app order claims (c.taken, set by the route:
// another unlinked order is its exact twin or a closer close match; review of wip-qtydiff), then the smallest quantity difference, the
// nearest date. An out-of-window or claimed close match keeps only its badge in the list.
export function bestCloseMatch(candidates) {
  const close = candidates.filter((c) => c.close && c.in_window && !c.taken);
  close.sort((a, b) => a.qty_diff_raw - b.qty_diff_raw || a.days_apart - b.days_apart || a.diff_amd - b.diff_amd);
  return close[0] ?? null;
}

let noCode = 0;
function toMap(items, side) {
  const m = new Map();
  for (const r of items ?? []) {
    const qty = r.qty == null ? null : Number(r.qty);
    if (qty != null && !(qty > 0)) continue;
    const key = r.pid ? `p:${r.pid}` : `none:${side}:${noCode++}`; // a line without a code matches nothing
    const prev = m.has(key) ? m.get(key) : 0;
    m.set(key, prev == null || qty == null ? null : prev + qty);
  }
  return m;
}
