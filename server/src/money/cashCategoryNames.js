// The Armenian names of the Cashflow categories for a screen (migration 275): { "running costs": "Ընթացիկ ծախսեր", ... } by lower-case name.
// Every answer that names a category carries this map as `category_names`; the client words them (client/public/js/cashCategoryNames.js).
import { pool } from "../db/pool.js";

export async function categoryNames(db = pool) {
  const { rows } = await db.query("SELECT lower(name) AS k, name_hy FROM cash_categories WHERE name_hy IS NOT NULL");
  return Object.fromEntries(rows.map((r) => [r.k, r.name_hy]));
}

/** The Armenian name for a message the server words itself. */
export const nameHy = (names, name) => names[String(name ?? "").toLowerCase()] ?? name;
