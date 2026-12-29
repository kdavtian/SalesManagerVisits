// People's names in the app's language: the server's rule (team/peopleNames.js) and the app's one place that words them (client js/peopleNames.js).
import test from "node:test";
import assert from "node:assert/strict";
import { armenianName } from "../src/team/peopleNames.js";
import { pool } from "../src/db/pool.js";

test.after(() => pool.end());

globalThis.window ??= { addEventListener() {}, matchMedia: () => ({ matches: false }) };
let lang = "hy";
globalThis.localStorage = { getItem: (k) => (k === "fieldvisits_lang" ? lang : null), setItem() {}, removeItem() {} };
globalThis.document ??= { querySelector: () => null, documentElement: { dataset: {} }, addEventListener() {} };

test("the Armenian name is as long as the login's; a common first name is known without one; the rest stays", () => {
  assert.equal(armenianName("Artak", "Արտակ Պետրոսյան"), "Արտակ");
  assert.equal(armenianName("Artak Petrosyan", "Արտակ Պետրոսյան"), "Արտակ Պետրոսյան");
  assert.equal(armenianName("Davit", null), "Դավիթ");
  assert.equal(armenianName("K", ""), null);
  assert.equal(armenianName("Davit Q", null), null);
  assert.equal(armenianName("Արտակ", "Արտակ"), null);
});

test("an answer's people are worded in Armenian, its customers, products and channels never; a form's answer stays as stored; English too", async () => {
  const { state } = await import("../../client/public/js/state.js");
  const { localizePeople, personName } = await import("../../client/public/js/peopleNames.js");
  state.user = { people_hy: { Artak: "Արտակ" } };
  const answer = () => ({
    rows: [{ user_name: "Artak", sales_manager_name_snapshot: " Artak ", customer_name: "Artak", customer_name_snapshot: "Artak", product_name: "Artak", note: "Artak",
      cash_place: { place: "with_rep", name: "Artak", to: "Artak" } }],
    people: [{ id: 2, name: "Artak", amd: 5, incoming: [{ name: "Artak" }] }],
    shops: [{ id: 1, name: "Artak", erp_customer_id: "10001" }, { name: "Artak", code: "SM X" }, { id: 3, name: "Artak", holders: [] }],
  });
  const out = localizePeople("/payments?x=1", answer());
  assert.deepEqual(out.rows[0], { ...answer().rows[0], user_name: "Արտակ", sales_manager_name_snapshot: "Արտակ", cash_place: { place: "with_rep", name: "Արտակ", to: "Արտակ" } });
  assert.deepEqual(out.people, [{ id: 2, name: "Արտակ", amd: 5, incoming: [{ name: "Արտակ" }] }]);
  assert.deepEqual(out.shops, answer().shops);
  const sums = [{ place: "with_rep", name: "Artak", to: null, count: 120, amd: 5 }, { place: "office", name: null, to: null, count: 1, amd: 1 }];
  assert.equal(localizePeople("/payments?sort=holder", { totals: sums }).totals[0].name, "Արտակ", "the totals of a group are found by the name on its payments");
  for (const path of ["/users", "/users/7", "/staff/people", "/me"]) assert.deepEqual(localizePeople(path, answer()), answer(), path);
  assert.equal(localizePeople("/users/plannable", [{ name: "Artak" }])[0].name, "Արտակ");
  assert.equal(localizePeople("/cash-desks", { desks: [{ id: 1, name: "Artak" }] }).desks[0].name, "Artak", "a cash desk called like a person: a form saves its name back");
  assert.equal(localizePeople("/customers", [{ name: "Artak", assigned_manager_name: "Artak" }])[0].name, "Artak");
  assert.equal(personName("Artak"), "Արտակ");
  assert.equal(personName("K"), "K");
  lang = "en";
  assert.deepEqual(localizePeople("/payments", answer()), answer());
});
