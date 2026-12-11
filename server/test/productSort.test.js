// One product order in every picker (client/public/js/productSort.js): the same name in two sizes comes smallest first, for products
// with no viscosity too (owner, 2026-12-11: "Antifreeze Coolant Red 5L" was listed before "... 1L"); names compare without case.
import test from "node:test";
import assert from "node:assert/strict";
import { compareProducts } from "../../client/public/js/productSort.js";

const p = (name, unit, brand = "Royal") => ({ name, unit, brand });
const names = (list) => list.map((x) => `${x.name} ${x.unit}`);

test("non-oil products: by name, then the smaller size first", () => {
  const list = [p("Antifreeze Coolant Red", "5L"), p("Antifreeze Coolant Blue", "5L"), p("Antifreeze Coolant Red", "1L"), p("Antifreeze Coolant Blue", "1L"), p("Antifreeze Coolant Green", "1L"), p("Antifreeze Coolant Green", "5L")];
  assert.deepEqual(names(list.sort(compareProducts)), [
    "Antifreeze Coolant Blue 1L",
    "Antifreeze Coolant Blue 5L",
    "Antifreeze Coolant Green 1L",
    "Antifreeze Coolant Green 5L",
    "Antifreeze Coolant Red 1L",
    "Antifreeze Coolant Red 5L",
  ]);
});

test("the same order whatever order the server sent", () => {
  const a = [p("Coolant Blue", "5L"), p("Coolant Blue", "1L")].sort(compareProducts);
  const b = [p("Coolant Blue", "1L"), p("Coolant Blue", "5L")].sort(compareProducts);
  assert.deepEqual(names(a), names(b));
  assert.deepEqual(names(a), ["Coolant Blue 1L", "Coolant Blue 5L"]);
});

test("names ignore case: COOLANT and Coolant sit together, by size", () => {
  const list = [p("COOLANT BLUE", "5L"), p("Coolant Green", "1L"), p("Coolant Blue", "1L")].sort(compareProducts);
  assert.deepEqual(names(list), ["Coolant Blue 1L", "COOLANT BLUE 5L", "Coolant Green 1L"]);
});

test("oils keep their order, and sizes go smallest first", () => {
  const list = [p("Edge 5W-30", "4L", "Castrol"), p("Edge 5W-30", "1L", "Castrol"), p("Edge 5W-30", "208L", "Castrol")].sort(compareProducts);
  assert.deepEqual(names(list), ["Edge 5W-30 1L", "Edge 5W-30 4L", "Edge 5W-30 208L"]);
});
