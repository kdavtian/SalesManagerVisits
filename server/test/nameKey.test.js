// Brand and product-line names without case or extra spaces (owner, 2026-12-11: "Castrol and CASTROL are the same"):
// client/public/js/shared/nameKey.js (phone and server) and its SQL twin server/src/products/nameKeySql.js.
import test from "node:test";
import assert from "node:assert/strict";
import { canonicalSpelling, displayNames, groupByName, nameKey, sameName } from "../src/shared/nameKey.js";
import { NAME_DISPLAY_SQL, NAME_EQ_SQL, NAME_KEY_SQL } from "../src/products/nameKeySql.js";
import { sortedBrands, compareProducts } from "../../client/public/js/productSort.js";
import { brandOrder, groupByModel, ofBrand, pdfBrands } from "../src/products/pricelistPdf.js";

test("nameKey: trimmed, inner spaces collapsed, lower case; empty for nothing", () => {
  assert.equal(nameKey("  CASTROL   Edge\t"), "castrol edge");
  assert.equal(nameKey("Castrol"), "castrol");
  assert.equal(nameKey(null), "");
  assert.equal(nameKey(undefined), "");
  assert.equal(nameKey(""), "");
  // tabs, line breaks, the no-break space and the other Unicode spaces fold like a space (review 2026-12-11)
  for (const v of ["Castrol\t", "Castrol\u00a0", "\nCastrol", "\u2003Castrol\u3000", " CASTROL\r\n"]) assert.equal(nameKey(v), "castrol", JSON.stringify(v));
  assert.equal(nameKey("Castrol\u00a0\t Edge"), "castrol edge");
});

test("sameName: Castrol, CASTROL and ' castrol ' are one name; other names are not", () => {
  assert.ok(sameName("Castrol", "CASTROL"));
  assert.ok(sameName("Castrol", "  castrol "));
  assert.ok(sameName("Castrol  Edge", "castrol edge"));
  assert.ok(!sameName("Castrol", "Castro"));
  assert.ok(sameName(null, ""));
});

test("canonicalSpelling: the most frequent spelling; a tie goes to the one not in capitals, then alphabetical", () => {
  // most frequent wins, even in capitals
  assert.equal(canonicalSpelling(["CASTROL", "CASTROL", "Castrol"]).get("castrol"), "CASTROL");
  // tie: not all-caps
  assert.equal(canonicalSpelling(["CASTROL", "Castrol"]).get("castrol"), "Castrol");
  assert.equal(canonicalSpelling(["Castrol", "CASTROL"]).get("castrol"), "Castrol");
  // tie between two not-all-caps spellings: the lower code point (capital letters first), as the server's COLLATE "C"
  assert.equal(canonicalSpelling(["castrol", "Castrol"]).get("castrol"), "Castrol");
  // spaces do not make a new spelling: "Castrol " counts as "Castrol"
  assert.equal(canonicalSpelling(["Castrol ", " Castrol", "CASTROL"]).get("castrol"), "Castrol");
  // blanks are skipped
  assert.equal(canonicalSpelling(["", null, "  "]).size, 0);
  // a name made of no letters is not "all capitals"
  assert.equal(canonicalSpelling(["5W-30"]).get("5w-30"), "5W-30");
});

test("displayNames: one entry per name, alphabetical (the product card's brand and line choosers use it)", () => {
  assert.deepEqual(displayNames(["Lotos", "CASTROL", "Castrol", "castrol ", "Castrol", "", null, "LOTOS ", "Royal"]), ["Castrol", "Lotos", "Royal"]);
});

test("groupByName: items grouped by name in first-seen order, under the shown spelling; no name -> the blank key", () => {
  const items = [{ b: "CASTROL" }, { b: "Lotos" }, { b: "Castrol" }, { b: null }, { b: "Castrol " }];
  const g = groupByName(items, (x) => x.b, "—");
  assert.deepEqual([...g.keys()], ["Castrol", "Lotos", "—"]);
  assert.equal(g.get("Castrol").length, 3);
});

test("sortedBrands: one entry per brand, priority order kept, the most frequent spelling shown", () => {
  const products = [{ brand: "Royal" }, { brand: "CASTROL" }, { brand: "Castrol" }, { brand: "Castrol" }, { brand: "lotos" }, { brand: "Shell" }, { brand: "SHELL" }, { brand: "" }];
  assert.deepEqual(sortedBrands(products), ["Castrol", "lotos", "Royal", "Shell"]);
});

test("compareProducts: an unranked brand in two spellings sorts as one block", () => {
  const list = [
    { name: "X 5W-30", brand: "Shell", family: "Helix", unit: "4L" },
    { name: "X 5W-30", brand: "Zeta", family: "", unit: "1L" },
    { name: "X 5W-30", brand: "SHELL", family: "Helix", unit: "1L" },
  ];
  assert.deepEqual([...list].sort(compareProducts).map((p) => `${p.brand} ${p.unit}`), ["SHELL 1L", "Shell 4L", "Zeta 1L"]);
});

test("pricelist PDF: brandOrder ranks CASTROL as Castrol; one model group per name whatever the brand's case", () => {
  assert.deepEqual(brandOrder(["Zeta", "LOTOS", "CASTROL"]), ["CASTROL", "LOTOS", "Zeta"]);
  const groups = groupByModel([
    { name: "Magnatec 5W-30 1L", brand: "Castrol", unit: "1L" },
    { name: "Magnatec 5W-30 4L", brand: "CASTROL", unit: "4L" },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].items.length, 2);
});

test("SQL twin: one expression for the key, a display aggregate, an equality", () => {
  // collapse first, then trim; the whitespace class is spelled out (Postgres' \\s misses the no-break space); checked against Postgres in
  // integration/nameCase.test.js
  assert.match(NAME_KEY_SQL("p.brand"), /^lower\(trim\(regexp_replace\(p\.brand, '\[.*\\u00a0.*\]\+', ' ', 'g'\)\)\)$/);
  assert.equal(NAME_EQ_SQL("p.brand", "$1"), `${NAME_KEY_SQL("p.brand")} = ${NAME_KEY_SQL("$1")}`);
  assert.match(NAME_DISPLAY_SQL("brand"), /^substr\(mode\(\) WITHIN GROUP \(ORDER BY /);
});

test("pricelist PDF: a brand of spaces only still prints (in the other section), a product with no brand does not", () => {
  const products = [{ brand: "Castrol" }, { brand: "CASTROL" }, { brand: "  " }, { brand: null }, { brand: "" }];
  const brands = pdfBrands(products);
  assert.deepEqual(brands, ["Castrol", "  "]);
  assert.equal(products.filter(ofBrand("Castrol")).length, 2);
  assert.deepEqual(products.filter(ofBrand("  ")), [{ brand: "  " }]);
});
