// "Available only" on the New order screen (client/public/js/productBrowse.js isAvailable) reads the FREE stock the server sends
// (available_qty: Excel stock - held by orders + returns and purchases received in the app, orders/appStock.js), not the Excel stock alone.
// Owner, 2026-12-24: a product with 0 in Excel and 10 received in Warehouse > Incoming could not be sold until "Available only" was unticked.
import test from "node:test";
import assert from "node:assert/strict";
// productBrowse.js pulls util.js -> i18n.js, which reads the browser's storage when loaded
const store = new Map();
globalThis.localStorage ??= { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
const { isAvailable } = await import("../../client/public/js/productBrowse.js");

test("available = free stock > 0: received in the app counts, held by orders does not", () => {
  assert.equal(isAvailable({ stock_qty: 0, available_qty: 10 }), true, "0 in Excel, 10 received in the app: can be sold");
  assert.equal(isAvailable({ stock_qty: 5, available_qty: 0 }), false, "5 in Excel, all 5 held by orders: nothing free");
  assert.equal(isAvailable({ stock_qty: 5, available_qty: -2 }), false, "over-held");
  assert.equal(isAvailable({ stock_qty: 3, available_qty: 3 }), true);
});

test("no free figure (an older answer) falls back to the Excel stock; unknown stock is not tracked = available", () => {
  assert.equal(isAvailable({ stock_qty: 4 }), true);
  assert.equal(isAvailable({ stock_qty: 0 }), false);
  assert.equal(isAvailable({ stock_qty: null, available_qty: null }), true);
  assert.equal(isAvailable({}), true);
});
