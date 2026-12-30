/**
 * A record id sent by a client: plain digits (or a whole number) that fit an integer column -> the number; anything else -> null.
 * Why not Number(): Postgres 16 also reads "1_2" as 12 and JavaScript does not, so a check made on Number(id) and a query given the raw
 * text could be about two different records. A list ("customer_id" sent twice) or an object is no id either.
 */
export function plainId(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (!/^\d{1,10}$/.test(String(value))) return null;
  const id = Number(value);
  return id > 0 && id <= 2147483647 ? id : null;
}
