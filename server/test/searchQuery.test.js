// The one search rule of every search box (client/public/js/shared/searchQuery.js; owner, 2026-12-13: "If user types a 5-digit id
// (10001), search should bring exact ERP id matches only. No approximate matches for search by id. Everywhere."), and the customer
// matchers of the phone app built on it (util.js customerSearchKind, erpCustomerMatches).
import test from "node:test";
import assert from "node:assert/strict";
import { exactErpId, isExactErpId, sameErpId, sameAmount, searchKind, searchMatches } from "../../client/public/js/shared/searchQuery.js";
import { soundKey, prepareSearchText, matchKind } from "../../client/public/js/shared/searchKey.js";

test("exactly 5 digits (spaces around ignored) is an ERP ID; 4, 6+ digits, words and mixed text are not", () => {
  assert.equal(exactErpId("10001"), "10001");
  assert.equal(exactErpId("  10001 "), "10001");
  assert.equal(isExactErpId("10001"), true);
  for (const q of ["1000", "100012", "091007019", "10 001", "10001a", "a10001", "#10001", "", null, undefined, "Castrol 10001"]) {
    assert.equal(exactErpId(q), null, String(q));
    assert.equal(isExactErpId(q), false, String(q));
  }
});

test("sameErpId: the whole ID, trimmed, as a string or a number", () => {
  assert.equal(sameErpId("10001", "10001"), true);
  assert.equal(sameErpId(" 10001 ", "10001"), true);
  assert.equal(sameErpId(10001, "10001"), true);
  assert.equal(sameErpId("100012", "10001"), false);
  assert.equal(sameErpId("10002", "10001"), false);
  assert.equal(sameErpId(null, "10001"), false);
  assert.equal(sameErpId("", "10001"), false);
});

test("a 5-digit query finds only the row whose customer has exactly that ERP ID: no longer ID, phone, TIN, code or name hit", () => {
  const rows = [
    { name: "exact", erpId: "10001", text: "Castrol Point 10001" },
    { name: "longer id", erpId: "100012", text: "Garage 100012" },
    { name: "phone", erpId: null, text: "Shop +374 91 100010" },
    { name: "tin", erpId: "20002", text: "Auto 10001234" },
    { name: "name", erpId: null, text: "Service 10001" },
    { name: "order code", erpId: "30003", text: "order 10001567" },
    { name: "one digit off", erpId: "10002", text: "Tyres 10002" },
  ];
  assert.deepEqual(rows.filter((r) => searchMatches("10001", r)).map((r) => r.name), ["exact"]);
  assert.deepEqual(rows.filter((r) => searchMatches(" 10001 ", r)).map((r) => r.name), ["exact"]);
  assert.equal(searchKind("10001", rows[0]), 4, "the best kind there is");
  assert.deepEqual(rows.filter((r) => searchMatches("99999", r)), [], "an ID nobody has finds nothing");
});

test("any other query searches the text as before: 4 digits, 6+ digits (a phone), words in both scripts, one typo", () => {
  const rows = [
    { name: "exact", erpId: "10001", text: "Castrol Point 10001" },
    { name: "longer id", erpId: "100012", text: "Garage 100012" },
    { name: "phone", erpId: null, text: "Shop 091100010" },
  ];
  assert.deepEqual(rows.filter((r) => searchMatches("1000", r)).map((r) => r.name), ["exact", "longer id", "phone"]);
  assert.deepEqual(rows.filter((r) => searchMatches("100012", r)).map((r) => r.name), ["longer id"]);
  assert.deepEqual(rows.filter((r) => searchMatches("100010", r)).map((r) => r.name), ["phone"], "a phone from 6 digits");
  assert.equal(searchKind("կաստրոլ", rows[0]), 2, "the other script");
  assert.equal(searchKind("kastrl", rows[0]), 1, "one letter off");
  assert.equal(searchKind("", rows[0]), 3, "an empty query matches everything");
  const prepared = prepareSearchText("Castrol Point 10001");
  assert.equal(searchKind("castrol", { prepared }), 3, "a prepared text kept with the row");
  assert.equal(searchKind("10001", { prepared }), 0, "a row with no customer never matches an ERP ID");
});

test("a number is never approximate: doubled digits are not folded together", () => {
  assert.notEqual(soundKey("61540000"), soundKey("6154"));
  assert.equal(matchKind(prepareSearchText("Garage 615402"), "61540000"), 0);
  assert.equal(matchKind(prepareSearchText("TIN 61540000"), "61540000"), 3);
  assert.equal(soundKey("Anna"), soundKey("Ana"), "doubled letters still fold");
});

test("the phone app's customer matchers follow the rule (util.js customerSearchKind, erpCustomerMatches)", async () => {
  globalThis.localStorage ??= { getItem: () => null, setItem() {} }; // util.js -> i18n.js reads the chosen language at load
  const { customerSearchKind, erpCustomerMatches } = await import("../../client/public/js/util.js");
  const customers = [
    { name: "Exact", erp_customer_id: "10001", phone: "+37491000000" },
    { name: "Longer", erp_customer_id: "100012" },
    { name: "Phone", phone: "+37491100010" },
    { name: "Tin", tin: "10001234" },
    { name: "Shop 10001" },
  ];
  assert.deepEqual(customers.filter((c) => customerSearchKind(c, "10001") > 0).map((c) => c.name), ["Exact"]);
  assert.equal(customerSearchKind(customers[0], "10001"), 4);
  assert.deepEqual(customers.filter((c) => customerSearchKind(c, "1000") > 0).map((c) => c.name), ["Exact", "Longer", "Phone", "Tin", "Shop 10001"]);
  assert.deepEqual(customers.filter((c) => customerSearchKind(c, "100010") > 0).map((c) => c.name), ["Phone"], "a phone from 6 digits");
  const erp = [{ customer_name: "A", erp_customer_id: "10001" }, { customer_name: "B 10001", erp_customer_id: "100012" }];
  assert.deepEqual(erp.filter((r) => erpCustomerMatches(r, "10001")).map((r) => r.customer_name), ["A"]);
  assert.deepEqual(erp.filter((r) => erpCustomerMatches(r, "b")).map((r) => r.customer_name), ["B 10001"]);
});

test("money screens (exactAmount): a 5-digit query is the ERP ID OR the amount exactly -- not 150,000, not a note with the digits", () => {
  const rows = [
    { name: "50,000", erpId: "11111", amount: 50000, text: "Garage A 50000" },
    { name: "erp 50000", erpId: "50000", amount: 7000, text: "Garage B" },
    { name: "150,000", erpId: "22222", amount: 150000, text: "Garage C 150000" },
    { name: "note", erpId: "33333", amount: 3000, text: "Garage D ref 50000" },
    { name: "money out", erpId: null, amount: -50000, text: "Rent" },
  ];
  const money = (q) => rows.filter((r) => searchMatches(q, { ...r, exactAmount: true })).map((r) => r.name);
  assert.deepEqual(money("50000"), ["50,000", "erp 50000", "money out"]);
  assert.deepEqual(money(" 50000 "), ["50,000", "erp 50000", "money out"]);
  // without the option (every other screen) the amount is never matched
  assert.deepEqual(rows.filter((r) => searchMatches("50000", r)).map((r) => r.name), ["erp 50000"]);
  // 6 digits search the text as before
  assert.deepEqual(money("150000"), ["150,000"]);
  assert.equal(sameAmount("50000.00", "50000"), true);
  assert.equal(sameAmount(50000.5, "50000"), false);
  assert.equal(sameAmount(null, "50000"), false);
});
