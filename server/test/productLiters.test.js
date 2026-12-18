// Plan step B4: one litre rule (productLiters / lineLiters / litersOfUnit), one definition of margin and markup, and the input limits the
// calculator, the product's Cost card and the server's product edit share. The SQL twin of the litre rule (migration 255) is checked
// against this same table in test/integration/productLitersSql.test.js. Made-up values only.
import test from "node:test";
import assert from "node:assert/strict";
import {
  litersOfUnit,
  productLiters,
  lineLiters,
  marginOf,
  markupOf,
  parseDecimal,
  checkNumberInput,
  INPUT_LIMITS,
  COST_MODEL_FIELDS,
  costFieldLimits,
  costItemLimits,
} from "../../client/public/js/costModel.js";
import { sizeLiters } from "../../client/public/js/shared/purchaseSuggestion.js";
import { maxQtyFor } from "../src/orders/appOrders.js";
import { lineLiters as blankLineLiters } from "../src/orders/orderBlankPdf.js";
import { LITRE_CASES } from "./litreCases.js";


test("litersOfUnit and lineLiters: the table (a plain number is litres only on an ERP line, whose column is in litres)", () => {
  for (const [text, unit, line] of LITRE_CASES) {
    assert.equal(litersOfUnit(text), unit, `unit ${JSON.stringify(text)}`);
    assert.equal(lineLiters(text), line, `line ${JSON.stringify(text)}`);
  }
});

test("productLiters: the size field first, else the unit text; 0 for a product without litres (a filter, merch)", () => {
  for (const [text, unit] of LITRE_CASES) {
    assert.equal(productLiters({ unit: text }), unit, `no size, unit ${JSON.stringify(text)}`);
    assert.equal(productLiters({ size_l: 5, unit: text }), 5, `size 5, unit ${JSON.stringify(text)}`);
    assert.equal(productLiters({ size_l: "5.000", unit: text }), 5, "a numeric column read as text");
    assert.equal(productLiters({ size_l: 0, unit: text }), unit, "size 0 = no size");
    assert.equal(productLiters({ size_l: null, unit: text }), unit);
  }
  assert.equal(productLiters(null), 0);
  assert.equal(productLiters({ size_l: 4, unit: "12 pcs" }), 4, "the size field wins over a unit that says nothing about litres");
  assert.equal(productLiters({ size_l: 1, unit: "4L" }), 1, "and over a unit text that disagrees");
});

test("every former litre reader now follows the rule", () => {
  // the purchase screens: "12 pcs" was 12 L, "5 lb" 5 L
  assert.equal(sizeLiters({ unit: "12 pcs" }), null);
  assert.equal(sizeLiters({ unit: "5 lb" }), null);
  assert.equal(sizeLiters({ unit: "4 L" }), 4);
  assert.equal(sizeLiters({ size_l: 20, unit: "4L" }), 20);
  // app order limits by pack size: "4 L" and "4x1L" are 4 L packs (they had no size before)
  const settings = { limits_enabled: true, limits: { 4: 6, 208: 1 }, limit_default: 50 };
  assert.equal(maxQtyFor({ unit: "4 L" }, settings), 6);
  assert.equal(maxQtyFor({ unit: "4x1L" }, settings), 6);
  assert.equal(maxQtyFor({ unit: "pcs", size_l: "208.000" }, settings), 1);
  assert.equal(maxQtyFor({ unit: "pcs" }, settings), 50);
  assert.equal(maxQtyFor("4L", settings), 6, "a unit text alone still works");
  // a size near a pack size of the table counts as that pack (within 10 %): a US quart (0.946 L) is the 1 L pack, as when "1L" was read
  const defaults = { limits_enabled: true, limits: { 1: 48, 4: 16, 5: 16, 7: 12, 60: 4, 180: 4, 205: 4, 208: 4 }, limit_default: 12 };
  assert.equal(maxQtyFor({ unit: "1L", size_l: "0.946" }, defaults), 48);
  assert.equal(maxQtyFor({ unit: "Drum", size_l: "208.000" }, defaults), 4);
  assert.equal(maxQtyFor({ unit: "4x1L" }, defaults), 16, "4x1L counts as 4 L");
  assert.equal(maxQtyFor({ unit: "2 L" }, defaults), 12, "no pack size within 10 %: the default");
  assert.equal(maxQtyFor({ unit: "pcs" }, defaults), 12);
  // the printed order blank: the product's size first, else its unit text; "4", "4L", "0,5" as before
  assert.equal(blankLineLiters({ size_l: "4L", quantity: 6 }), 24);
  assert.equal(blankLineLiters({ size_l: "4 L", quantity: 2 }), 8);
  assert.equal(blankLineLiters({ size_l: "12 pcs", quantity: 3 }), 0);
  assert.equal(blankLineLiters({ size_l: "pcs", product_size_l: "1.000", quantity: 3 }), 3);
});

test("margin and markup: margin over the price, markup over the cost", () => {
  assert.equal(marginOf(100, 75), 0.25);
  assert.equal(markupOf(100, 75), 1 / 3);
  assert.equal(marginOf(100, 120), -0.2);
  assert.equal(markupOf(100, 120), -1 / 6);
  assert.equal(marginOf(0, 50), null, "no price, no margin");
  assert.equal(markupOf(100, 0), null, "no cost, no markup (never Infinity)");
  assert.equal(marginOf("31000", "15500"), 0.5);
  assert.equal(marginOf(NaN, 1), null);
  // a 25 % margin is a 33.3 % markup: the two are never the same number for a profit
  for (const [p, c] of [[31000, 25109], [20000, 14033], [5000, 4999]]) assert.ok(markupOf(p, c) > marginOf(p, c));
});

test("parseDecimal: comma decimals, spaces as thousands, junk is NaN, empty is null", () => {
  assert.equal(parseDecimal("0,5"), 0.5);
  assert.equal(parseDecimal("1 234,5"), 1234.5);
  assert.equal(parseDecimal("1234.5"), 1234.5);
  assert.equal(parseDecimal(" 7 "), 7);
  assert.equal(parseDecimal(""), null);
  assert.equal(parseDecimal(null), null);
  assert.ok(Number.isNaN(parseDecimal("12abc")));
  assert.ok(Number.isNaN(parseDecimal("1.2.3")));
  assert.ok(Number.isNaN(parseDecimal("1e5")), "no exponent: a typo, not a number people type");
  assert.ok(Number.isNaN(parseDecimal(Infinity)));
});

test("checkNumberInput: the calculator's limits", () => {
  const ok = (raw, key) => checkNumberInput(raw, INPUT_LIMITS[key]);
  assert.deepEqual(ok("-5", "price"), { value: null, error: "range" }, "no negative price");
  assert.deepEqual(ok("0", "price"), { value: null, error: "range" }, "a price of 0 is no price");
  assert.deepEqual(ok("31 000", "price"), { value: 31000, error: null });
  assert.deepEqual(ok("", "price"), { value: null, error: null }, "empty is not wrong (not entered yet)");
  assert.deepEqual(checkNumberInput("", INPUT_LIMITS.price, { required: true }), { value: null, error: "number" });
  assert.deepEqual(ok("abc", "landing"), { value: null, error: "number" });
  assert.deepEqual(ok("0,5", "size_l"), { value: 0.5, error: null }, "comma decimal");
  assert.deepEqual(ok("0", "size_l"), { value: null, error: "range" }, "litres must be above 0");
  assert.deepEqual(ok("1000", "size_l"), { value: 1000, error: null }, "a 1,000 L tank");
  assert.deepEqual(ok("1001", "size_l"), { value: null, error: "range" });
  assert.deepEqual(ok("4.5", "items_per_pack"), { value: null, error: "whole" }, "pieces per box are whole");
  assert.deepEqual(ok("0", "items_per_pack"), { value: null, error: "range" });
  assert.deepEqual(ok("12", "items_per_pack"), { value: 12, error: null });
  assert.deepEqual(ok("-1", "pack_netto_kg"), { value: null, error: "range" });
  assert.deepEqual(ok("-0,01", "pack_cost_usd"), { value: null, error: "range" });
  assert.deepEqual(ok("100", "target_pct"), { value: null, error: "range" }, "a 100 % margin can never be reached");
  assert.deepEqual(ok("0", "target_pct"), { value: 0, error: null }, "0 % = break-even");
  assert.deepEqual(ok("-3", "target_pct"), { value: null, error: "range" });
});

test("the rates' limits are the server's (COST_MODEL_FIELDS / COST_ITEM_MAX), so the field refuses what a save would refuse", () => {
  assert.deepEqual(costFieldLimits("rate"), { min: COST_MODEL_FIELDS.rate[0], max: COST_MODEL_FIELDS.rate[1] });
  assert.equal(checkNumberInput("99", costFieldLimits("rate")).error, "range");
  assert.equal(checkNumberInput("366", costFieldLimits("rate")).error, null);
  assert.equal(checkNumberInput("1001", costFieldLimits("rate")).error, "range");
  assert.equal(checkNumberInput("120", costFieldLimits("customs")).error, "range", "a percentage stays in 0..50 for duty");
  assert.equal(checkNumberInput("-1", costFieldLimits("ptax")).error, "range");
  assert.equal(checkNumberInput("9", costFieldLimits("tRealRoyal")).error, "range");
  assert.equal(checkNumberInput("0,45", costFieldLimits("tRealRoyal")).value, 0.45);
  assert.equal(checkNumberInput("101", costItemLimits("pct")).error, "range");
  assert.equal(checkNumberInput("-2", costItemLimits("liter")).error, "range");
  assert.equal(checkNumberInput("5000", costItemLimits("pack")).error, null);
  assert.equal(costFieldLimits("nope"), null);
});
