// Brand and product-line names compared without case or extra spaces (owner, 2026-12-11: "all products, brands, etc should be not case
// sensitive, so Castrol and CASTROL are the same"). The Excel sync and people write the same name as "Castrol", "CASTROL", "castrol ".
// Every place that groups, filters, compares or dedupes by brand/family uses these; the server's SQL twin is
// server/src/products/nameKeySql.js. The same file runs in the browser and on the server (server/src/shared/nameKey.js re-exports it).

// "  CASTROL\tEdge " -> "castrol edge": the matching key, never shown. Every whitespace run (\s: tabs, line breaks, the no-break space
// and the other Unicode spaces) becomes one space, then the ends are trimmed -- the same set and order as NAME_KEY_SQL on the server.
export function nameKey(s) {
  return tidy(s).toLowerCase();
}

const tidy = (s) =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();

export function sameName(a, b) {
  return nameKey(a) === nameKey(b);
}

const allCaps = (s) => s === s.toUpperCase() && s !== s.toLowerCase();

// The one spelling shown for a key: the most frequent among the rows; a tie goes to the one not in all capitals, then the lower code
// point (as NAME_DISPLAY_SQL's COLLATE "C", so the phone and the server pick the same one).
// `spellings` is a Map spelling -> count.
function bestSpelling(spellings) {
  return [...spellings.entries()].sort((a, b) => b[1] - a[1] || allCaps(a[0]) - allCaps(b[0]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0][0];
}

// key -> display spelling, for every name in `values` (blank ones skipped)
export function canonicalSpelling(values) {
  const byKey = new Map();
  for (const raw of values) {
    const v = tidy(raw);
    if (!v) continue;
    const k = nameKey(v);
    const spellings = byKey.get(k) ?? new Map();
    spellings.set(v, (spellings.get(v) ?? 0) + 1);
    byKey.set(k, spellings);
  }
  const out = new Map();
  for (const [k, sp] of byKey) out.set(k, bestSpelling(sp));
  return out;
}

// One display spelling per name, alphabetical.
export function displayNames(values) {
  return [...canonicalSpelling(values).values()].sort((a, b) => a.localeCompare(b));
}

// Items grouped by a name without case or extra spaces: Map shown spelling -> items, in first-seen order. Items with no name go under
// `blank`.
export function groupByName(items, nameOf, blank = "") {
  const shown = canonicalSpelling(items.map(nameOf));
  const out = new Map();
  for (const it of items) {
    const name = shown.get(nameKey(nameOf(it))) ?? blank;
    if (!out.has(name)) out.set(name, []);
    out.get(name).push(it);
  }
  return out;
}
