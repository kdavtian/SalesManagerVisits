// The one search rule of every search box (owner, 2026-12-13: "If user types a 5-digit id (10001), search should bring exact ERP id
// matches only. No approximate matches for search by id. Everywhere."). Shared by the server and the phone app (like roles.js and
// searchKey.js; server/src/shared/searchQuery.js re-exports it).
//
// A query that is exactly 5 digits (spaces around it ignored) is a customer's Excel / ERP ID: it finds only the rows of the customer whose
// erp_customer_id is that number, never a phone with those digits, a TIN that starts with them, an order code that contains them or a name
// one letter off. Any other query (4 digits, 6+ digits such as a phone, words) is searched as before: both scripts, one typo in a long word
// (searchKey.js).
import { matchKind, prepareSearchText } from "./searchKey.js";

export const ERP_ID_DIGITS = 5;
const ERP_ID_RE = /^\d{5}$/;

/** The ERP ID typed in `query` ("10001" from " 10001 "), or null when the query is not exactly 5 digits. */
export function exactErpId(query) {
  const q = String(query ?? "").trim();
  return ERP_ID_RE.test(q) ? q : null;
}

export const isExactErpId = (query) => exactErpId(query) !== null;

/** True when a row's ERP customer ID (a string or number, possibly with spaces) is exactly `erpId`. */
export const sameErpId = (value, erpId) => value != null && erpId != null && String(value).trim() === String(erpId);

/**
 * The money screens' exception (owner, 2026-12-13: typing 50000 must still find a 50,000 payment): on Bank desk, Cashflow, Payments and
 * the ERP payments report a 5-digit query is the customer's ERP ID OR the amount, exactly -- whole AMD, the sign ignored (money out is
 * negative in the cash book); never 150,000 or a note that contains the digits.
 */
export const sameAmount = (amount, erpId) => amount != null && amount !== "" && erpId != null && Math.abs(Number(amount)) === Number(erpId);

/**
 * How well a row matches `query`, best first: 4 its customer's ERP ID typed exactly, 3 as typed, 2 the other script, 1 one letter off,
 * 0 no match. `erpId` is the ERP ID of the row's customer (null / omitted when the row has none: a 5-digit query then never finds it);
 * `text` is everything else searchable on the row (or `prepared`, made once with prepareSearchText and kept with the row).
 * `exactAmount: true` (the money screens only) lets a 5-digit query also find the row whose `amount` is exactly that number (sameAmount).
 * An empty query matches everything (3).
 */
export function searchKind(query, { erpId = null, text = "", prepared = null, amount = null, exactAmount = false } = {}) {
  const id = exactErpId(query);
  if (id) return sameErpId(erpId, id) || (exactAmount && sameAmount(amount, id)) ? 4 : 0;
  return matchKind(prepared ?? prepareSearchText(text), String(query ?? ""));
}

/** The yes/no of searchKind: does this row match the query? */
export const searchMatches = (query, fields) => searchKind(query, fields) > 0;
