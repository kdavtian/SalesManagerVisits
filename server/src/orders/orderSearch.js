// The Orders search (owner 2026-12-01: "add search in orders to search with products names"). Every word typed must match the order:
// its code, its customer (both scripts, one typo allowed -- customerSearch.js: "jrvej" finds "Ջրվեժ"), the rep who placed it, or a
// product on it (the line's name, the catalogue name or the SKU). Shared by GET /api/orders and the region list
// (/api/order-meta/list), so both answer the same search. A word that is a date ("12.11") also finds that day's orders.
import { customerIdsMatching } from "../customers/customerSearch.js";
import { exactErpId } from "../shared/searchQuery.js";

const MAX_WORDS = 5;
/** An ILIKE pattern that finds `word` anywhere (its %, _ and backslash taken literally). */
export const like = (word) => `%${word.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

/** The words of a search, as the server uses them (at most 5, blanks dropped). */
export function searchWords(q) {
  return String(q ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, MAX_WORDS);
}

/**
 * Adds one condition per word to `conditions` (pushing its values onto `params`). The query must alias orders as `o`, users
 * (the rep) as `u` and customers as `c`. Returns the words used, for productMatchesSql (none for an ERP ID search).
 */
export async function addOrderSearch(q, params, conditions) {
  // a 5-digit search is a customer's ERP ID (shared/searchQuery.js, owner 2026-12-13): that customer's orders only, never an order code,
  // a product SKU or a phone that merely contains the digits (order codes have 8 digits and keep being found by their own search)
  if (exactErpId(q)) {
    params.push(await customerIdsMatching(q));
    conditions.push(`o.customer_id = ANY($${params.length}::int[])`);
    return [];
  }
  const words = searchWords(q);
  for (const word of words) {
    params.push(like(word));
    const p = params.length;
    params.push(await customerIdsMatching(word, { exactId: false })); // one word of a longer search: the 5-digit rule is for a whole query
    conditions.push(
      // the product part is one set of order ids per word (hashed once), not a lookup per order: a rare word must not walk the
      // whole order history line by line. The sales channel matches too, as the old on-phone search did.
      `(o.order_code ILIKE $${p} OR o.customer_id = ANY($${p + 1}::int[]) OR u.name ILIKE $${p} OR c.sales_channel ILIKE $${p}
        OR o.id IN (SELECT si.order_id FROM order_items si LEFT JOIN products sp ON sp.id = si.product_id
                    WHERE si.product_name ILIKE $${p} OR sp.name ILIKE $${p} OR sp.sku ILIKE $${p})${dateMatchSql(word, params)})`
    );
  }
  return words;
}

/**
 * A word that is a date finds the orders placed that day, Yerevan time (owner 2026-12-01: the old on-phone search found "12.11"):
 * "12.11" (any year), "12.11.2026" / "12.11.26", "12/11", "2026-11-12". Returns an extra "OR ..." for the word's condition, or "".
 */
export function parseSearchDate(word) {
  let day;
  let month;
  let year = null;
  let m = /^(\d{1,2})[./](\d{1,2})(?:[./](\d{2}|\d{4}))?$/.exec(word);
  if (m) {
    [day, month] = [Number(m[1]), Number(m[2])];
    if (m[3]) year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  } else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(word))) {
    [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  } else return null;
  if (day < 1 || day > 31 || month < 1 || month > 12) return null;
  return { day, month, year };
}

function dateMatchSql(word, params) {
  const d = parseSearchDate(word);
  if (!d) return "";
  params.push(d.day, d.month, d.year);
  const n = params.length;
  const at = "(o.created_at AT TIME ZONE 'Asia/Yerevan')";
  return `
        OR (extract(day FROM ${at}) = $${n - 2}::int AND extract(month FROM ${at}) = $${n - 1}::int
            AND ($${n}::int IS NULL OR extract(year FROM ${at}) = $${n}::int))`;
}

/**
 * A select column `matched_products`: the order's product lines that best match the words (name and quantity), so the list can
 * show WHY an order was found. Each line counts how many of the words it matches and only the lines with the most are shown:
 * "castrol edge" shows the EDGE line, not every Castrol line on the order. NULL when nothing is searched or no line matches
 * (the order was found by its code, customer or rep). The words are pushed onto `params` here.
 */
export function productMatchesSql(words, params) {
  if (!words.length) return "NULL::json AS matched_products";
  params.push(words.map(like));
  const p = params.length;
  return `(SELECT json_agg(json_build_object('name', m.product_name, 'qty', m.quantity) ORDER BY m.id)
             FROM (SELECT h.*, max(h.hits) OVER () AS best
                     FROM (SELECT mi.id, mi.product_name, mi.quantity,
                                  (SELECT count(*) FROM unnest($${p}::text[]) AS w(pat)
                                    WHERE mi.product_name ILIKE w.pat OR mp.name ILIKE w.pat OR mp.sku ILIKE w.pat) AS hits
                             FROM order_items mi LEFT JOIN products mp ON mp.id = mi.product_id
                            WHERE mi.order_id = o.id) h
                    WHERE h.hits > 0) m
            WHERE m.hits = m.best) AS matched_products`;
}
