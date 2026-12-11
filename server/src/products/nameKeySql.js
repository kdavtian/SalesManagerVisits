// The SQL twin of client/public/js/shared/nameKey.js (owner, 2026-12-11: "Castrol and CASTROL are the same"): brand and product-line
// names compared and grouped without case or extra spaces. One place for the expression, so every query folds the same way.

// Exactly JavaScript's \s (what nameKey collapses and String.trim strips): Postgres' own \s misses the no-break space and the other
// Unicode spaces, so a "Castrol " from the Excel would key differently on the server and on the phone (review 2026-12-11).
const WS_CLASS = "[\\t\\n\\u000b\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+";
// every whitespace run -> one space, then the ends trimmed (collapse first: trim() alone strips only plain spaces)
const TIDY_SQL = (col) => `trim(regexp_replace(${col}, '${WS_CLASS}', ' ', 'g'))`;

// "  CASTROL\tEdge " -> 'castrol edge': the key to compare, join or GROUP BY on, never shown
export const NAME_KEY_SQL = (col) => `lower(${TIDY_SQL(col)})`;

// Aggregate: the spelling to show for a group of rows grouped by NAME_KEY_SQL - the most frequent one; a tie goes to the spelling not in
// all capitals, then the lower code point (the same rule as canonicalSpelling on the phone). The leading 0/1 sorts that tie and is cut
// off again; COLLATE "C" orders by code point whatever the database's locale.
export const NAME_DISPLAY_SQL = (col) => {
  const tidy = TIDY_SQL(col);
  return `substr(mode() WITHIN GROUP (ORDER BY ((CASE WHEN ${tidy} = upper(${tidy}) AND ${tidy} <> lower(${tidy}) THEN '1' ELSE '0' END) || ${tidy}) COLLATE "C"), 2)`;
};

// `col` holds the same name as the bound parameter `param` (e.g. "$2"), whatever the case or spacing of either
export const NAME_EQ_SQL = (col, param) => `${NAME_KEY_SQL(col)} = ${NAME_KEY_SQL(param)}`;

// A LEFT JOIN that gives every row the shown spelling of its name, taken from the products catalogue (small; a scan of the order lines
// on every pivot query was too slow, review 2026-12-11): `alias`.shown is the spelling most products use for the same key; a name no
// product has keeps its own spelling (COALESCE(alias.shown, rowExpr)).
export const NAME_SHOWN_JOIN = (alias, col, rowExpr) =>
  `LEFT JOIN (SELECT ${NAME_KEY_SQL(col)} AS k, ${NAME_DISPLAY_SQL(col)} AS shown FROM products WHERE ${col} IS NOT NULL GROUP BY 1) ${alias}
     ON ${alias}.k = ${NAME_KEY_SQL(rowExpr)}`;
