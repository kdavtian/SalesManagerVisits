// The one search rule (a 5-digit query is an exact ERP customer ID) lives in client/public/js/shared/searchQuery.js, shared by the server
// and the phone app (like roles.js and searchKey.js).
export * from "../../../client/public/js/shared/searchQuery.js";

import { exactErpId } from "../../../client/public/js/shared/searchQuery.js";

/**
 * The SQL form of the money screens' rule (sameAmount): for a 5-digit `query`, a condition "the customer's ERP ID or the amount, exactly".
 * `erpIdSql` is the ERP ID test with ?ID where the number goes (as ::text), `amountSql` the amount column (whole AMD; compared without its
 * sign, as ::numeric): one parameter, typed at each use, so the order of the two parts never matters.
 * Pushes the number onto `params`. Returns null when the query is not 5 digits (search the text as usual).
 */
export function exactIdOrAmountSql(query, params, { erpIdSql, amountSql }) {
  const id = exactErpId(query);
  if (!id) return null;
  params.push(id);
  const p = "$" + params.length;
  return `(${erpIdSql.replaceAll("?ID", `${p}::text`)} OR abs(${amountSql}) = ${p}::numeric)`;
}
