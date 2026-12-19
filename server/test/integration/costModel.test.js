// The company cost model (docs/data-simplification-plan.md step B1; server/src/products/costModelStore.js, migration 253): ONE stored set
// of rates behind every landing cost, net cost and margin. Checked here: the built-in values, the merge, the strict validation, the
// history, the cache, the older settings fields (both directions), that NO number changes when the model is seeded from the older
// settings, the recalculation of stored landing costs, two saves at once, and who may read and change it (every role).
// Global state (the one cost model of the company, every product's landing cost): listed in isolated-tests.txt. All figures are made up.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { ROLES, canEditCostModel, seesProductCosts } from "../../src/shared/roles.js";
import { getCostModel, getCostModelInfo, invalidateCostModelCache, setCostModel, validateCostModelPatch, CostModelError } from "../../src/products/costModelStore.js";
import { applyLandingCosts, getLandingSettings } from "../../src/products/landingCalc.js";
import { orderCostCheck, decideDiscountApproval, netCostAtPrice } from "../../src/orders/discountPolicy.js";
import { specialPricesToReview } from "../../src/customers/specialPrices.js";
import {
  COST_MODEL_FIELDS, COST_RATES_DEFAULT, DEFAULT_COST_ITEMS, LANDING_RATE_KEYS, applyTrial, costModelPatch, defaultCostModel, landingCost, litersOfUnit, netCost,
  normalizeCostModel, pruneTrial, trialAfterEdit,
} from "../../../client/public/js/costModel.js";

const MIGRATION = new URL("../../migrations/253_cost_model.sql", import.meta.url);
const URL_ = "/api/settings/cost-model";
const cookies = {};
const users = {};
let saved;
let logFloor = 0; // the newest history row that was there before this file: only rows after it are this file's to count and delete
const ownLog = () => pool.query("SELECT id, key, old_value, new_value, source, version, note, changed_by FROM cost_model_log WHERE id > $1 ORDER BY id", [logFloor]).then((r) => r.rows);
const deleteOwnLog = () => pool.query("DELETE FROM cost_model_log WHERE id > $1", [logFloor]);

// The state of a database that never had a cost model: what migration 253 finds on deploy.
async function resetModel({ rate = 366, landingRates = {} } = {}) {
  await pool.query("INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  await pool.query("UPDATE app_settings SET cost_model = '{}'::jsonb, cost_model_version = 0, landing_usd_rate = $1, landing_cost_rates = $2::jsonb, landing_calc_enabled = true WHERE id = 1", [rate, JSON.stringify(landingRates)]);
  await deleteOwnLog();
  // plan step B5: a hand edit of a measured overhead item freezes it; every test starts with no item frozen
  await pool.query("UPDATE cost_overhead_rules SET frozen = false, frozen_reason = NULL, frozen_by = NULL, frozen_at = NULL");
  invalidateCostModelCache();
}
const storedRow = async () => (await pool.query("SELECT cost_model, cost_model_version, landing_usd_rate, landing_cost_rates FROM app_settings WHERE id = 1")).rows[0];
const put = (role, patch, version) => apiRequest(URL_, { method: "PUT", cookie: cookies[role], body: version === undefined ? { patch } : { patch, version } });
const get = (role) => apiRequest(URL_, { cookie: cookies[role] });

async function packProduct({ brand, unit, pack, prices = {}, landingWorkbook = null, netWorkbook = 1 }) {
  const p = await createProduct({ unit, unit_price_amd: prices.bronze ?? 10000 });
  await pool.query(
    `UPDATE products SET brand = $2, pack_cost_usd = $3, items_per_pack = $4, pack_netto_kg = $5, size_l = $6, bronze_price_amd = $7, silver_price_amd = $8,
            landing_workbook_amd = $9, net_cost_amd = $10 WHERE id = $1`,
    [p.id, brand, pack.packCostUsd, pack.items, pack.packKg, pack.size, prices.bronze ?? null, prices.silver ?? null, landingWorkbook, netWorkbook]
  );
  return p.id;
}
const productRow = async (id) => (await pool.query("SELECT id, brand, unit, landing_cost_amd::float8 AS landing_cost_amd, net_cost_amd::float8 AS net_cost_amd, landing_source, silver_price_amd::float8 AS silver_price_amd FROM products WHERE id = $1", [id])).rows[0];

test.before(async () => {
  await startTestServer();
  await pool.query("INSERT INTO app_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
  logFloor = Number((await pool.query("SELECT COALESCE(MAX(id), 0) AS id FROM cost_model_log")).rows[0].id);
  saved = (await pool.query("SELECT cost_model, cost_model_version, landing_usd_rate, landing_cost_rates, landing_calc_enabled FROM app_settings WHERE id = 1")).rows[0];
  for (const role of ROLES) {
    users[role] = await createUser(role, { name: `Cost ${role}` });
    cookies[role] = await loginAs(users[role].email);
  }
});
test.after(async () => {
  await pool.query("UPDATE app_settings SET cost_model = $1::jsonb, cost_model_version = $2, landing_usd_rate = $3, landing_cost_rates = $4::jsonb, landing_calc_enabled = $5 WHERE id = 1", [
    JSON.stringify(saved.cost_model), saved.cost_model_version, saved.landing_usd_rate, JSON.stringify(saved.landing_cost_rates), saved.landing_calc_enabled,
  ]);
  await deleteOwnLog();
  await pool.query("UPDATE cost_overhead_rules SET frozen = false, frozen_reason = NULL, frozen_by = NULL, frozen_at = NULL");
  invalidateCostModelCache();
  await cleanupAll();
  await stopTestServer();
});

test("nothing stored: the model is exactly the built-in one (the phone's own definition), with who may edit and no last change", async () => {
  await resetModel();
  const res = await get("accountant");
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.model, JSON.parse(JSON.stringify(defaultCostModel())));
  assert.deepEqual(res.data.defaults, res.data.model);
  assert.equal(res.data.can_edit, true);
  assert.equal(res.data.version, 0);
  assert.equal(res.data.changed_at, null);
  assert.equal(res.data.changed_by_name, null);
  // ONE definition of the built-in values: the server's model is the phone file's, key for key
  const model = await getCostModel();
  for (const key of Object.keys(COST_RATES_DEFAULT)) assert.equal(model[key], COST_RATES_DEFAULT[key], key);
  assert.deepEqual(model.items.map((i) => ({ ...i })), DEFAULT_COST_ITEMS.map((i) => ({ ...i })));
  assert.ok(Object.isFrozen(model), "the shared copy cannot be changed by a caller");
  // a reader who may not edit is told so
  assert.equal((await get("sales_director")).data.can_edit, false);
});

test("a save changes only what was sent, is stored as the difference from the built-in values, and is logged value by value", async () => {
  await resetModel();
  const res = await put("accountant", { customs: 7.5, commRep: 3, vatMode: "workbook", items: [{ id: "office", kind: "pct", value: 5, on: true }, { id: "fuel", kind: "liter", value: 34.26, on: false }, { id: "rent1", label: "Warehouse rent", kind: "pack", value: 120 }] }, 0);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.version, 1);
  assert.equal(res.data.model.customs, 7.5);
  assert.equal(res.data.model.commRep, 3);
  assert.equal(res.data.model.vatMode, "workbook");
  assert.equal(res.data.model.eco, COST_RATES_DEFAULT.eco, "a rate that was not sent keeps its value");
  assert.equal(res.data.model.tLegalCastrol, COST_RATES_DEFAULT.tLegalCastrol, "an untouched rate keeps its exact built-in value");
  assert.equal(res.data.model.items.length, 10, "the nine built-in items and the company's own");
  assert.equal(res.data.model.items.find((i) => i.id === "office").value, 5);
  assert.equal(res.data.model.items.find((i) => i.id === "fuel").on, false);
  assert.equal(res.data.model.items.find((i) => i.id === "payroll").value, 8.22, "a built-in item the list left out keeps its value");
  assert.deepEqual(res.data.model.items.find((i) => i.id === "rent1"), { id: "rent1", label: "Warehouse rent", kind: "pack", value: 120, on: true, custom: true });
  assert.equal(res.data.changed_by_name, "Cost accountant");
  assert.ok(res.data.changed_at);
  assert.equal(res.data.recalculated, true, "customs moves the landing cost");
  assert.deepEqual(res.data.changes.map((c) => c.key).sort(), ["commRep", "customs", "items.fuel", "items.office", "items.rent1", "vatMode"]);

  const row = await storedRow();
  assert.deepEqual(Object.keys(row.cost_model).sort(), ["commRep", "customs", "items", "vatMode"], "only what differs from the built-in values is stored");

  const history = await apiRequest(`${URL_}/history`, { cookie: cookies.admin });
  assert.equal(history.status, 200);
  // six changed values, and (plan step B5) office -- measured from the cash ledger -- frozen because its value was typed by hand
  assert.equal(history.data.history.length, 7);
  assert.deepEqual(res.data.frozen, ["office"]);
  const byKey = new Map(history.data.history.map((h) => [h.key, h]));
  assert.equal(byKey.get("customs").old_value, 5);
  assert.equal(byKey.get("customs").new_value, 7.5);
  assert.equal(byKey.get("customs").changed_by_name, "Cost accountant");
  assert.equal(byKey.get("customs").source, "cost_model");
  assert.equal(byKey.get("vatMode").old_value, "payer");
  assert.equal(byKey.get("vatMode").new_value, "workbook");
  assert.equal(byKey.get("items.office").old_value.value, 4.61);
  assert.equal(byKey.get("items.office").new_value.value, 5);
  assert.equal(byKey.get("items.rent1").old_value, null);
  assert.equal(byKey.get("items.rent1").new_value.label, "Warehouse rent");
  assert.equal(byKey.get("freeze.office").old_value, false);
  assert.equal(byKey.get("freeze.office").new_value, true);
  assert.equal(byKey.get("freeze.office").source, "hand_edit");

  // the same values again: nothing changes, nothing is logged, the version stays
  const same = await put("ceo", { customs: 7.5, commRep: 3 }, 1);
  assert.equal(same.status, 200);
  assert.equal(same.data.version, 1);
  assert.deepEqual(same.data.changes, []);
  assert.equal(same.data.changed_by_name, "Cost accountant");

  // a value put back to the built-in one is no longer stored; null does the same ("Reset to default")
  const back = await put("admin", { customs: 5, commRep: null, vatMode: null, items: null }, 1);
  assert.equal(back.status, 200);
  assert.deepEqual(back.data.model, JSON.parse(JSON.stringify(defaultCostModel())));
  assert.deepEqual((await storedRow()).cost_model, {});
  assert.equal(back.data.changed_by_name, "Cost admin");
  // six more values; office was frozen by the first edit already, so no second freeze row
  assert.equal((await apiRequest(`${URL_}/history`, { cookie: cookies.ceo })).data.history.length, 13);
  assert.deepEqual(back.data.frozen, []);
});

test("strict validation: unknown keys, values outside their range, things that are not numbers; nothing is saved", async () => {
  await resetModel();
  const bad = [
    { nonsense: 1 },
    { rate: 99.99 }, { rate: 1000.01 }, { rate: "abc" }, { rate: true }, { rate: "" }, { rate: [370] }, { rate: {} },
    { vatMode: "other" }, { vatMode: 1 },
    { vatShare: 1.01 }, { ptax: -1 }, { ptax: 101 }, { commDirector: 50.5 }, { commRep: -0.1 }, { vatTax: 101 },
    { items: "x" }, { items: [1] }, { items: [{ kind: "pct", value: 1 }] },
    { items: [{ id: "x1", label: "A", kind: "nope", value: 1 }] }, { items: [{ id: "x1", kind: "pct", value: 1 }] },
    { items: [{ id: "x1", label: "A", kind: "pct", value: 101 }] }, { items: [{ id: "x1", label: "A", kind: "pct", value: -1 }] },
    { items: [{ id: "x1", label: "A", kind: "pct", value: "abc" }] }, { items: [{ id: "x1", label: "A".repeat(61), kind: "pct", value: 1 }] },
    { items: [{ id: "x1", label: "A", kind: "pct", value: 1 }, { id: "x1", label: "B", kind: "pct", value: 1 }] },
    { items: [{ id: "office", kind: "pack", value: 5 }] }, { items: [{ id: "x1", label: "A", kind: "pct", value: 1, on: "yes" }] },
    { items: [{ id: "x1", label: "A", kind: "pct", value: 1, secret: 1 }] }, { items: [{ id: "bad id!", label: "A", kind: "pct", value: 1 }] },
    { items: Array.from({ length: 41 }, (_, i) => ({ id: `x${i}`, label: "A", kind: "pct", value: 0.1 })) },
  ];
  // every rate: just below its minimum, just above its maximum, not a number, infinite
  for (const [key, [min, max]] of Object.entries(COST_MODEL_FIELDS)) bad.push({ [key]: min - 0.01 }, { [key]: max + 0.01 }, { [key]: "NaN" }, { [key]: "Infinity" });
  for (const patch of bad) {
    const res = await put("admin", patch);
    assert.equal(res.status, 400, JSON.stringify(patch));
    assert.ok(res.data.error, JSON.stringify(patch));
  }
  // not an object at all, and a wrong version
  for (const body of [{}, { patch: null }, { patch: [1] }, { patch: "x" }, { patch: { customs: 6 }, version: "1" }, { patch: { customs: 6 }, version: 1.5 }]) {
    assert.equal((await apiRequest(URL_, { method: "PUT", cookie: cookies.admin, body })).status, 400, JSON.stringify(body));
  }
  // a name every object already has is not a value of the model (sent as raw JSON: __proto__ must arrive as a real key)
  const raw = async (body, path = URL_, method = "PUT") => {
    const csrf = /(?:^|; )csrf_token=([^;]+)/.exec(cookies.admin)?.[1];
    return fetch(`${await startTestServer()}${path}`, { method, headers: { "Content-Type": "application/json", Cookie: cookies.admin, "X-CSRF-Token": csrf }, body });
  };
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf", "prototype"]) {
    const res = await raw(`{"patch":{"${name}":5}}`);
    assert.equal(res.status, 400, `patch key ${name}`);
    assert.ok((await res.json()).error, name);
    const item = await raw(`{"patch":{"items":[{"id":"${name}","label":"A","kind":"pct","value":1}]}}`);
    assert.equal(item.status, 400, `item id ${name}`);
    const old = await raw(`{"landing_rates":{"${name}":5}}`, "/api/settings", "PATCH");
    assert.equal(old.status, 400, `older field ${name}`);
    assert.throws(() => validateCostModelPatch(JSON.parse(`{"${name}":5}`)), CostModelError, name);
  }
  assert.equal({}.polluted, undefined);
  // one bad value refuses the whole change
  assert.equal((await put("admin", { customs: 6, eco: 500 })).status, 400);
  const row = await storedRow();
  assert.deepEqual(row.cost_model, {});
  assert.equal(row.cost_model_version, 0);
  assert.equal((await ownLog()).length, 0);
  // the limits themselves are allowed, and a number written as text is a number
  const edge = await put("admin", { rate: "100", vatShare: 1, customs: 0, items: [{ id: "x1", label: "A", kind: "pct", value: 100 }] });
  assert.equal(edge.status, 200, JSON.stringify(edge.data));
  assert.equal(edge.data.model.rate, 100);
  assert.equal(edge.data.model.customs, 0);
  // the pure check answers the same way without a database
  assert.throws(() => validateCostModelPatch({ nonsense: 1 }), CostModelError);
  assert.deepEqual({ ...validateCostModelPatch({ rate: 370.126, customs: 5.1234567 }) }, { rate: 370.13, customs: 5.123457 });
});

test("the cache: a read answers from memory, a save drops it at once, a read inside a transaction always asks the database", async () => {
  await resetModel();
  assert.equal((await getCostModel()).commRep, 2);
  // changed behind the store's back (no code does this): the cached copy still answers until it is dropped
  await pool.query("UPDATE app_settings SET cost_model = '{\"commRep\": 9}'::jsonb WHERE id = 1");
  assert.equal((await getCostModel()).commRep, 2, "served from the cache");
  const client = await pool.connect();
  try {
    assert.equal((await getCostModel(client)).commRep, 9, "a transaction reads the database");
  } finally {
    client.release();
  }
  invalidateCostModelCache();
  assert.equal((await getCostModel()).commRep, 9);
  // a save through the one writer is seen by the very next read
  await setCostModel({ commRep: 4 });
  assert.equal((await getCostModel()).commRep, 4);
  await setCostModel({ commRep: 2.5 });
  assert.equal((await getCostModel()).commRep, 2.5);
});

test("the cache is never refilled with an old model: a read that started before a save keeps its answer to itself", async () => {
  await resetModel();
  await setCostModel({ commRep: 3 });
  // a slow read: its SELECT has answered (commRep 3) but the answer is still on its way when the save commits
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let answered;
  const selectDone = new Promise((resolve) => (answered = resolve));
  const slowRead = getCostModel(pool, {
    async query(sql) {
      const result = await pool.query(sql);
      answered();
      await held;
      return result;
    },
  });
  await selectDone;
  await setCostModel({ commRep: 4 }); // commits and drops the cache while the slow read is still out
  release();
  assert.equal((await slowRead).commRep, 3, "the slow read answers what it read");
  assert.equal((await getCostModel()).commRep, 4, "but the next read gets the saved model, not the slow read's old one");
  assert.equal((await getCostModel()).commRep, 4);
});

// What the calculator on a phone does (costCalculator.js createCostSession), step by step against the real API: a trial is the set of
// values the person changed, laid over the company values as they are NOW, and a save sends only those that still differ.
test("a save after 'somebody else changed it' (409) carries only the person's own change: the other person's value stays", async () => {
  await resetModel();
  // B opens the calculator: company values at version 0; B tries another USD rate
  const first = await get("ceo");
  let company = first.data.model;
  let version = first.data.version;
  let trial = trialAfterEdit(company, {}, { ...company, rate: 370 });
  assert.deepEqual(trial, { rate: 370 });
  // meanwhile A saves customs 5 -> 7
  assert.equal((await put("accountant", { customs: 7 }, 0)).status, 200);
  // B saves: refused, nothing of B's is stored
  const refused = await put("ceo", costModelPatch(company, applyTrial(company, trial)), version);
  assert.equal(refused.status, 409);
  assert.equal((await getCostModelInfo()).model.rate, 366);
  // B's calculator reads the company values again and lays the trial over them: A's customs shows, B's rate is still tried
  const again = await get("ceo");
  company = again.data.model;
  version = again.data.version;
  trial = pruneTrial(company, trial);
  const shown = applyTrial(company, trial);
  assert.equal(shown.customs, 7);
  assert.equal(shown.rate, 370);
  const patch = costModelPatch(company, shown);
  assert.deepEqual(patch, { rate: 370 }, "only B's own change is sent");
  const savedNow = await put("ceo", patch, version);
  assert.equal(savedNow.status, 200);
  assert.equal(savedNow.data.model.customs, 7, "A's change was not undone");
  assert.equal(savedNow.data.model.rate, 370);
  assert.deepEqual((await ownLog()).map((l) => l.key), ["customs", "rate"]);
});

test("the older settings fields write the SAME model (and its history), and read their values from it", async () => {
  await resetModel();
  const patchOld = (body) => apiRequest("/api/settings", { method: "PATCH", cookie: cookies.admin, body });
  // old -> new
  assert.equal((await patchOld({ landing_usd_rate: 381.5 })).status, 200);
  assert.equal((await patchOld({ landing_rates: { customs: 8, tRealRoyal: 0.45 } })).status, 200);
  const model = (await get("ceo")).data.model;
  assert.equal(model.rate, 381.5);
  assert.equal(model.customs, 8);
  assert.equal(model.tRealRoyal, 0.45);
  const history = (await apiRequest(`${URL_}/history`, { cookie: cookies.admin })).data.history;
  assert.deepEqual(history.map((h) => `${h.key}:${h.source}`).sort(), ["customs:settings", "rate:settings", "tRealRoyal:settings"]);
  assert.ok(history.every((h) => h.changed_by_name === "Cost admin"));
  // the older field takes only landing rates and keeps its own refusals
  for (const landing_rates of [{ commRep: 3 }, { customs: 500 }, { nonsense: 1 }, [1]]) assert.equal((await patchOld({ landing_rates })).status, 400, JSON.stringify(landing_rates));
  assert.equal((await patchOld({ landing_usd_rate: 5 })).status, 400);

  // new -> old
  assert.equal((await put("accountant", { rate: 372.25, customs: 6, excise: 700, tRealRoyal: null })).status, 200);
  const old = (await apiRequest("/api/settings", { cookie: cookies.sales_manager })).data;
  assert.equal(old.landing_usd_rate, 372.25);
  assert.equal(old.landing_rates.customs, 6);
  assert.equal(old.landing_rates.excise, 700);
  assert.equal(old.landing_rates.tRealRoyal, COST_RATES_DEFAULT.tRealRoyal);
  assert.equal(old.landing_rate_defaults.customs, 5);
  // null in the older field still means "back to the built-in value"
  assert.equal((await patchOld({ landing_rates: { customs: null, excise: "" } })).status, 200);
  assert.equal((await getCostModel()).customs, 5);
  assert.equal((await getCostModel()).excise, COST_RATES_DEFAULT.excise);
  // every server reader of the landing settings gets the model's numbers
  const landing = await getLandingSettings();
  assert.equal(landing.rate, 372.25);
  assert.equal(landing.rates.customs, 5);
  // the two older keys are only written (for a rollback to the previous release): they carry the same numbers, nothing reads them
  const row = await storedRow();
  assert.equal(Number(row.landing_usd_rate), 372.25);
  assert.deepEqual(row.landing_cost_rates, {});
  // ... proven: changed behind the store's back, they move nothing
  await pool.query("UPDATE app_settings SET landing_usd_rate = 999, landing_cost_rates = '{\"customs\": 40}'::jsonb WHERE id = 1");
  invalidateCostModelCache();
  assert.equal((await getCostModel()).rate, 372.25);
  assert.equal((await getLandingSettings()).rates.customs, 5);
  assert.equal((await apiRequest("/api/settings", { cookie: cookies.admin })).data.landing_usd_rate, 372.25);
});

// ---- NO NUMBER MAY CHANGE ON DEPLOY ----------------------------------------------------------------------------------------------------
// The code before this step, frozen here as the reference: landing cost = the built-in rates + landing_cost_rates + landing_usd_rate
// (landingCalc.js getLandingSettings / calculatedLandingAmd); net cost and the discount check = the built-in rates only (discountPolicy.js
// called netCost with no rates at all).
const oldLandingAmd = (pack, usdRate, overrides) => Math.round(landingCost(pack, { ...COST_RATES_DEFAULT, ...overrides, rate: usdRate }).amd * 100) / 100;
const oldNetCostAtPrice = (product, price, channel = null) => {
  const flat = Number(product.net_cost_amd) || 0;
  const landing = Number(product.landing_cost_amd) || 0;
  const liters = litersOfUnit(product.unit);
  if (!(landing > 0) || !(liters > 0) || !(Number(price) > 0)) return flat;
  return netCost({ landing, price: Number(price), liters }, undefined, { channel }).net;
};

test("no number changes on deploy: landing cost, net cost and the discount verdict before = after the model is seeded (migration 253)", async () => {
  // what App configuration held before the deploy (made-up numbers): another USD rate and four rates changed by the owner
  const usdRate = 371.25;
  const overrides = { tRealCastrol: 0.31, customs: 7, excise: 700, handling: 0.02 };
  await resetModel({ rate: usdRate, landingRates: overrides });
  // the deploy: migration 253 runs (again here; it changes nothing but an unset model)
  await pool.query(fs.readFileSync(MIGRATION, "utf8"));
  invalidateCostModelCache();
  const seeded = await storedRow();
  assert.deepEqual(seeded.cost_model, { ...overrides, rate: usdRate });
  assert.equal(seeded.cost_model_version, 0);
  // a second run changes nothing (and never overwrites a model somebody changed)
  await pool.query(fs.readFileSync(MIGRATION, "utf8"));
  assert.deepEqual((await storedRow()).cost_model, { ...overrides, rate: usdRate });

  const packs = [
    { brand: "Castrol", unit: "4L", pack: { size: 4, items: 4, packKg: 13.5, packCostUsd: 88 }, prices: { bronze: 34000, silver: 30500 } },
    { brand: "Castrol", unit: "1L", pack: { size: 1, items: 12, packKg: 10.1, packCostUsd: 75 }, prices: { bronze: 9500, silver: 8700 } },
    { brand: "Royal", unit: "5L", pack: { size: 5, items: 4, packKg: 17.6, packCostUsd: 52 }, prices: { bronze: 14500, silver: 13200 } },
    { brand: "Orlen", unit: "20L", pack: { size: 20, items: 1, packKg: 17.4, packCostUsd: 47 }, prices: { bronze: 52000, silver: 47000 } },
    { brand: "Mixed", unit: "208L", pack: { size: 208, items: 1, packKg: 180, packCostUsd: 520 }, prices: { bronze: 560000, silver: 520000 } },
  ];
  const ids = [];
  for (const p of packs) ids.push(await packProduct(p));
  await applyLandingCosts(pool, null, { productIds: ids });

  const customers = {};
  const rep = users.sales_manager.id;
  for (const channel of ["SM YVN", "CVO", "KF"]) customers[channel] = (await createCustomer({ created_by: rep, sales_channel: channel })).id;
  const products = await apiRequest("/api/products", { cookie: cookies.admin });
  assert.equal(products.status, 200);

  let compared = 0;
  for (let i = 0; i < packs.length; i += 1) {
    const { brand, unit, pack, prices } = packs[i];
    const row = await productRow(ids[i]);
    // 1. landing cost: stored value = the old formula with the old settings
    assert.equal(row.landing_source, "calculated");
    assert.equal(row.landing_cost_amd, oldLandingAmd({ brand, ...pack }, usdRate, overrides), `landing ${brand} ${unit}`);
    // 2. the net cost every screen shows (per pack at the silver price) = the old code's
    const shown = products.data.find((p) => p.id === ids[i]);
    assert.equal(shown.net_cost_amd, Math.round(oldNetCostAtPrice(row, prices.silver)), `net cost shown ${brand} ${unit}`);
    assert.equal(Number(shown.landing_cost_amd), row.landing_cost_amd);
    // 3. the discount check, per sales channel and at several prices (list, a small and a deep discount, below landing cost)
    for (const [channel, customerId] of [[null, null], ...Object.entries(customers)]) {
      for (const factor of [1, 0.97, 0.85, 0.7, 0.4]) {
        const price = Math.round(prices.silver * factor);
        const lines = [{ product_id: ids[i], unit_price_amd: prices.silver, quantity: 3 }];
        const subtotal = prices.silver * 3;
        const check = await orderCostCheck(pool, lines, subtotal, price * 3, { customerId });
        // (the old orderCostCheck: the line's price after the order's discount, then the old net cost at that price)
        const linePrice = prices.silver * ((price * 3) / subtotal);
        const oldNet = oldNetCostAtPrice(row, linePrice, channel);
        assert.ok(Math.abs(check.netCostTotal - oldNet * 3) < 1e-6, `net cost ${brand} ${unit} ${channel} x${factor}`);
        const oldBelowCost = linePrice < oldNet - 0.5;
        const oldBelowLanding = linePrice > 0 && linePrice < row.landing_cost_amd - 0.5;
        assert.equal(check.belowCost, oldBelowCost, `below net cost ${brand} ${unit} ${channel} x${factor}`);
        assert.equal(check.belowLanding, oldBelowLanding, `below landing ${brand} ${unit} ${channel} x${factor}`);
        for (const autoPct of [0, 3]) {
          const verdict = (belowCost, belowLanding) => decideDiscountApproval({ discountPct: (1 - factor) * 100, discountAmd: 0, subtotal, belowCost, belowLanding, autoPct });
          assert.equal(verdict(check.belowCost, check.belowLanding), verdict(oldBelowCost, oldBelowLanding), `verdict ${brand} ${unit} ${channel} x${factor} auto ${autoPct}`);
        }
        compared += 1;
      }
    }
  }
  assert.equal(compared, 5 * 4 * 5);
  // One case worked out by hand, independent of the app's formulas (so a change of a formula itself is caught, not only a change of
  // the stored rates). Castrol 4 L, 4 bottles of 3.375 kg in a 88 USD pack, USD rate 371.25, customs 7 %, excise 700, freight 0.31:
  //   per bottle USD: price 22 + declared freight 3.375 x 2007/9280 = 0.729930 + paid freight 1.04625 + ecology 2 % = 0.454599
  //   + customs 7 % = 1.591095 + excise 3.375 x 700 / 371.25 = 6.363636 + import VAT 20 % of (22 + 0.729930 + 1.591095 + 6.363636)
  //   = 6.136932 + clearance 4 x 0.02 = 0.08  ->  38.402425 USD x 371.25 = 14,256.90 AMD
  assert.equal((await productRow(ids[0])).landing_cost_amd, 14256.9);
  //   net cost at 30,500 (no channel = 4 % commission, VAT payer): landing 14,256.90 + commission 1,220 + overhead 17.49 % of the price
  //   = 5,334.45 + 49.9 AMD x 4 L = 199.60 + VAT to the state 30,500 / 6 - 16 % of landing = 2,802.23 + profit tax 18 % of
  //   (25,416.67 - 11,975.80 - 1,220 - 5,534.05) = 1,203.63  ->  25,016.81
  assert.equal(products.data.find((p) => p.id === ids[0]).net_cost_amd, 25017);
  assert.ok(Math.abs(netCostAtPrice(await productRow(ids[0]), 30500, null, await getCostModel()) - 25016.807053) < 1e-5);
  // the verdicts were not all alike (the comparison would catch a change in either direction)
  const edge = await productRow(ids[0]);
  assert.equal((await orderCostCheck(pool, [{ product_id: ids[0], unit_price_amd: packs[0].prices.silver, quantity: 1 }], packs[0].prices.silver, packs[0].prices.silver)).belowCost, false);
  assert.equal((await orderCostCheck(pool, [{ product_id: ids[0], unit_price_amd: packs[0].prices.silver, quantity: 1 }], packs[0].prices.silver, edge.landing_cost_amd + 500)).belowCost, true);

  // 4. the older settings answer shows the numbers it showed before
  const old = (await apiRequest("/api/settings", { cookie: cookies.admin })).data;
  assert.equal(old.landing_usd_rate, usdRate);
  for (const [key, value] of Object.entries(overrides)) assert.equal(old.landing_rates[key], value, key);
  assert.equal(old.landing_rates.eco, COST_RATES_DEFAULT.eco);
});

// What the code before this step read from landing_cost_rates (landingCalc.js ratesFrom at the previous release), frozen here:
// the 14 landing rates only, Number(value) when finite, else the built-in value; a column that is not an object = built-in values.
const oldRatesFrom = (overrides) => Object.fromEntries(LANDING_RATE_KEYS.map((key) => [key, Number.isFinite(Number(overrides?.[key])) ? Number(overrides[key]) : COST_RATES_DEFAULT[key]]));

test("no number changes on deploy, whatever shape the old settings have: a list, null, null values, text, values of the wrong kind, stray keys", async () => {
  const pack = { brand: "Royal", size: 5, items: 4, packKg: 17.6, packCostUsd: 52 };
  const shapes = [
    [], null, {}, "text", 7,
    { customs: null }, { customs: null, excise: 700 }, { eco: "" }, { eco: "  " }, { customs: "7" }, { customs: " 7.5 " }, { handling: ".02" },
    { customs: "seven" }, { customs: true }, { eco: false }, { customs: { a: 1 } }, { customs: ["x"] },
    { customs: 7, commRep: 9, rate: 999, vatMode: "workbook", items: [], nonsense: 1, constructor: 5 },
    { tRealRoyal: 0.45, tLegalRoyal: 0.3, otherUsd: 0.25, vat: 20 },
  ];
  for (const shape of shapes) {
    const label = JSON.stringify(shape);
    await resetModel({ rate: 371.25, landingRates: shape });
    await pool.query(fs.readFileSync(MIGRATION, "utf8"));
    invalidateCostModelCache();
    const model = await getCostModel();
    const old = oldRatesFrom(shape);
    // the USD rate survives every shape, and each landing rate is the number the old code calculated with
    assert.equal(model.rate, 371.25, `rate ${label}`);
    for (const key of LANDING_RATE_KEYS) assert.equal(model[key], old[key], `${key} ${label}`);
    // nothing but landing rates came across: every other value is the built-in one, as before
    for (const key of Object.keys(COST_MODEL_FIELDS)) if (key !== "rate" && !LANDING_RATE_KEYS.includes(key)) assert.equal(model[key], COST_RATES_DEFAULT[key], `${key} ${label}`);
    assert.equal(model.vatMode, COST_RATES_DEFAULT.vatMode, label);
    assert.deepEqual(model.items, defaultCostModel().items, label);
    const stored = (await storedRow()).cost_model;
    assert.ok(stored && typeof stored === "object" && !Array.isArray(stored), `stored as an object ${label}`);
    assert.ok(Object.values(stored).every((v) => typeof v === "number"), `only numbers stored ${label}`);
    // ... so the landing cost is the old one to the last dram
    assert.equal(Math.round(landingCost(pack, model).amd * 100) / 100, oldLandingAmd(pack, 371.25, old), `landing ${label}`);
    // and the net cost too (the old code's net cost never read these settings), unless the VAT % itself was changed (the test below)
    const product = { landing_cost_amd: 9000, net_cost_amd: 1, unit: "5L" };
    assert.equal(netCostAtPrice(product, 14000, null, model), oldNetCostAtPrice(product, 14000), `net cost ${label}`);
    assert.equal((await ownLog()).length, 0, `nothing to report ${label}`);
  }
});

test("the one known exception, stated: an import VAT changed in the older settings now also counts as the VAT inside the selling price", async () => {
  // Before this step the server's net cost took the built-in 20 % whatever App configuration said about import VAT (while the phone's
  // calculator already used the changed one). One fact, one place: the model's VAT is used by both. With the legal 20 % nothing differs.
  await resetModel({ landingRates: { vat: 18 } });
  await pool.query(fs.readFileSync(MIGRATION, "utf8"));
  invalidateCostModelCache();
  const rates = await getCostModel();
  assert.equal(rates.vat, 18);
  const product = { landing_cost_amd: 14000, net_cost_amd: 1, unit: "4L" };
  assert.notEqual(Math.round(netCostAtPrice(product, 30000, null, rates)), Math.round(oldNetCostAtPrice(product, 30000)));
  // it is not silent: the migration says so while it runs (a NOTICE the migrate script prints) and leaves one row in the history
  let log = await ownLog();
  assert.equal(log.length, 1);
  assert.deepEqual({ key: log[0].key, old: log[0].old_value, new: log[0].new_value, source: log[0].source, by: log[0].changed_by }, { key: "vat", old: 20, new: 18, source: "migration_vat", by: null });
  assert.match(log[0].note, /^VAT 18% from the old landing settings now also applies to net cost/);
  const history = (await apiRequest(`${URL_}/history`, { cookie: cookies.accountant })).data.history;
  assert.equal(history[0].source, "migration_vat");
  assert.equal(history[0].note, log[0].note);
  // once only: a second run adds nothing
  await pool.query(fs.readFileSync(MIGRATION, "utf8"));
  assert.equal((await ownLog()).length, 1);
  // the NOTICE itself, as the migrate script would print it
  await pool.query("UPDATE app_settings SET cost_model = '{}'::jsonb, cost_model_version = 0, landing_cost_rates = '{\"vat\": \"12.5\"}'::jsonb WHERE id = 1");
  await deleteOwnLog();
  const client = await pool.connect();
  const notices = [];
  const onNotice = (n) => notices.push(n.message);
  client.on("notice", onNotice);
  try {
    await client.query(fs.readFileSync(MIGRATION, "utf8"));
  } finally {
    client.removeListener("notice", onNotice);
    client.release();
  }
  assert.equal(notices.filter((m) => /VAT 12\.5 from the old landing settings now also applies to net cost/.test(m)).length, 1, notices.join(" | "));
  log = await ownLog();
  assert.equal(log.length, 1);
  assert.equal(log[0].new_value, 12.5);
  // VAT 20 written out, or no VAT at all: nothing to say
  for (const landingRates of [{ vat: 20 }, { vat: "20.0" }, { customs: 9 }]) {
    await resetModel({ landingRates });
    await pool.query(fs.readFileSync(MIGRATION, "utf8"));
    assert.equal((await ownLog()).length, 0, JSON.stringify(landingRates));
  }
  // ... and with the VAT nobody changed, the same model gives the old number to the last dram
  await resetModel({ landingRates: { customs: 9 } });
  await pool.query(fs.readFileSync(MIGRATION, "utf8"));
  invalidateCostModelCache();
  assert.equal(netCostAtPrice(product, 30000, null, await getCostModel()), oldNetCostAtPrice(product, 30000));
});

test("a change recalculates what depends on it: stored landing costs at once; net cost, the discount check and the special-price review on the next read", async () => {
  await resetModel();
  const pack = { size: 4, items: 4, packKg: 13.5, packCostUsd: 88 };
  const id = await packProduct({ brand: "Castrol", unit: "4L", pack, prices: { bronze: 34000, silver: 30500 } });
  // a product the workbook prices and the app cannot calculate keeps the workbook's value whatever the rates are
  const wb = await createProduct({ unit: "1L" });
  await pool.query("UPDATE products SET landing_workbook_amd = 4100, landing_cost_amd = 4100, landing_source = 'workbook' WHERE id = $1", [wb.id]);
  await applyLandingCosts(pool, null, { productIds: [id, wb.id] });
  const before = await productRow(id);
  assert.equal(before.landing_cost_amd, oldLandingAmd({ brand: "Castrol", ...pack }, 366, {}));

  // a landing rate and the USD rate: every stored landing cost follows in the same save
  const res = await put("ceo", { rate: 380, customs: 9 });
  assert.equal(res.status, 200);
  assert.equal(res.data.recalculated, true);
  const after = await productRow(id);
  assert.equal(after.landing_cost_amd, oldLandingAmd({ brand: "Castrol", ...pack }, 380, { customs: 9 }));
  assert.ok(after.landing_cost_amd > before.landing_cost_amd);
  assert.equal((await productRow(wb.id)).landing_cost_amd, 4100);

  // a rate that only enters the net cost: no landing cost moves, the net cost shown and the discount check follow on the next read
  const shown = async () => (await apiRequest("/api/products", { cookie: cookies.accountant })).data.find((p) => p.id === id).net_cost_amd;
  const netBefore = await shown();
  const lines = [{ product_id: id, unit_price_amd: 30500, quantity: 1 }];
  const checkBefore = await orderCostCheck(pool, lines, 30500, 30500);
  const comm = await put("accountant", { commDirector: 6, commRep: 6 });
  assert.equal(comm.status, 200);
  assert.equal(comm.data.recalculated, false);
  assert.equal((await productRow(id)).landing_cost_amd, after.landing_cost_amd);
  const netAfter = await shown();
  const model = await getCostModel();
  assert.equal(netAfter, Math.round(netCost({ landing: after.landing_cost_amd, price: 30500, liters: 4 }, model).net));
  assert.ok(netAfter > netBefore, "a dearer commission raises the net cost shown");
  const checkAfter = await orderCostCheck(pool, lines, 30500, 30500);
  assert.ok(checkAfter.netCostTotal > checkBefore.netCostTotal);
  assert.ok(Math.abs(checkAfter.netCostTotal - netCost({ landing: after.landing_cost_amd, price: 30500, liters: 4 }, model).net) < 1e-6);

  // the verdict itself moves with the company's numbers: a price that was fine is below net cost once overhead is dearer
  const price = Math.ceil(checkAfter.netCostTotal) + 200;
  const fine = await orderCostCheck(pool, [{ product_id: id, unit_price_amd: price, quantity: 1 }], price, price);
  assert.equal(fine.belowCost, false);
  await setCostModel({ items: [{ id: "office", kind: "pct", value: 20 }] });
  const dear = await orderCostCheck(pool, [{ product_id: id, unit_price_amd: price, quantity: 1 }], price, price);
  assert.equal(dear.belowCost, true);

  // special prices: the review list uses the same model
  const gold = await createCustomer({ created_by: users.sales_manager.id, sales_channel: "SM YVN" });
  await pool.query("UPDATE customers SET customer_tier = 'gold' WHERE id = $1", [gold.id]);
  await pool.query("INSERT INTO customer_product_prices (customer_id, product_id, price_amd) VALUES ($1, $2, $3)", [gold.id, id, price]);
  try {
    const review = (await specialPricesToReview({ customerId: gold.id })).find((r) => r.product_id === id);
    assert.ok(review, "below net cost with the company's dearer overhead");
    assert.equal(review.net_cost_amd, Math.round(netCost({ landing: after.landing_cost_amd, price, liters: 4 }, await getCostModel(), { channel: "SM YVN" }).net));
    await setCostModel({ items: null, commDirector: null, commRep: null });
    assert.equal((await specialPricesToReview({ customerId: gold.id })).find((r) => r.product_id === id), undefined, "fine again at the built-in overhead");
  } finally {
    await pool.query("DELETE FROM customer_product_prices WHERE customer_id = $1", [gold.id]);
  }

  // the landing calculation switched off: a change of rates recalculates nothing by formula (the workbook's value stays)
  await pool.query("UPDATE products SET landing_workbook_amd = 15000 WHERE id = $1", [id]);
  await apiRequest("/api/settings", { method: "PATCH", cookie: cookies.admin, body: { landing_calc_enabled: false } });
  await put("admin", { customs: 12 });
  assert.equal((await productRow(id)).landing_cost_amd, 15000);
  await apiRequest("/api/settings", { method: "PATCH", cookie: cookies.admin, body: { landing_calc_enabled: true } });
});

test("a failed save leaves everything as it was (model, history, landing costs)", async () => {
  await resetModel();
  const id = await packProduct({ brand: "Royal", unit: "5L", pack: { size: 5, items: 4, packKg: 17.6, packCostUsd: 52 }, prices: { silver: 13200 } });
  await applyLandingCosts(pool, null, { productIds: [id] });
  const before = await productRow(id);
  // the recalculation fails in the middle of the save: a product whose landing cost cannot be stored
  await pool.query("CREATE OR REPLACE FUNCTION itest_cost_model_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'itest landing write refused'; END $$ LANGUAGE plpgsql");
  await pool.query("CREATE TRIGGER itest_cost_model_fail BEFORE UPDATE OF landing_cost_amd ON products FOR EACH ROW EXECUTE FUNCTION itest_cost_model_fail()");
  try {
    await assert.rejects(() => setCostModel({ customs: 11 }), /itest landing write refused/);
  } finally {
    await pool.query("DROP TRIGGER itest_cost_model_fail ON products");
    await pool.query("DROP FUNCTION itest_cost_model_fail()");
  }
  invalidateCostModelCache();
  assert.equal((await getCostModel()).customs, 5);
  assert.equal((await storedRow()).cost_model_version, 0);
  assert.equal((await ownLog()).length, 0);
  assert.equal((await productRow(id)).landing_cost_amd, before.landing_cost_amd);
});

test("two saves at once: looking at the same version, one wins and the other is told (409); without a version both are applied in turn", async () => {
  await resetModel();
  const [a, b] = await Promise.all([put("accountant", { customs: 6 }, 0), put("ceo", { customs: 8 }, 0)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const lost = a.status === 409 ? a : b;
  const won = a.status === 200 ? a : b;
  assert.equal(lost.data.code, "cost_model_changed");
  assert.ok(lost.data.error);
  const info = await getCostModelInfo();
  assert.equal(info.version, 1);
  assert.equal(info.model.customs, won.data.model.customs, "the losing save changed nothing");
  assert.equal((await ownLog()).length, 1);
  // the one who lost reloads and saves over the version now in the database
  assert.equal((await put("ceo", { eco: 4 }, 1)).status, 200);
  assert.equal((await put("ceo", { eco: 5 }, 1)).status, 409, "an old version is refused however late it comes");

  // different values with no version (the older settings fields work this way): the row is locked, both are kept, each logged once
  const results = await Promise.all([put("admin", { eco: 3 }), put("accountant", { excise: 750 }), put("ceo", { commRep: 2.5 })]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  const end = await getCostModelInfo();
  assert.equal(end.version, 5);
  assert.equal(end.model.eco, 3);
  assert.equal(end.model.excise, 750);
  assert.equal(end.model.commRep, 2.5);
  assert.equal(end.model.customs, won.data.model.customs);
  const log = await ownLog();
  assert.equal(log.length, 5);
  assert.deepEqual(log.map((l) => l.version).sort(), [1, 2, 3, 4, 5]);
});

test("who may read and change the cost model: every role, with and without a login", async () => {
  await resetModel();
  for (const path of [URL_, `${URL_}/history`]) assert.equal((await apiRequest(path)).status, 401, path);
  assert.equal((await apiRequest(URL_, { method: "PUT", body: { patch: { customs: 6 } } })).status, 401);
  // the rule is the roles module's (one list for the server and the phone)
  assert.deepEqual(ROLES.filter(canEditCostModel), ["admin", "ceo", "accountant"]);
  assert.deepEqual(ROLES.filter(seesProductCosts), ["admin", "ceo", "operations_director", "sales_director", "accountant"]);
  for (const role of ROLES) {
    const read = await get(role);
    assert.equal(read.status, seesProductCosts(role) ? 200 : 403, `GET ${role}`);
    if (read.status === 200) assert.equal(read.data.can_edit, canEditCostModel(role), `can_edit ${role}`);
    else assert.equal(read.data.model, undefined, `no cost data for ${role}`);
    const history = await apiRequest(`${URL_}/history`, { cookie: cookies[role] });
    assert.equal(history.status, canEditCostModel(role) ? 200 : 403, `history ${role}`);
    const write = await put(role, { otherUsd: 0.5 });
    assert.equal(write.status, canEditCostModel(role) ? 200 : 403, `PUT ${role}`);
    // a refused role changed nothing
    assert.equal((await getCostModelInfo()).model.otherUsd, canEditCostModel(role) ? 0.5 : 0, `saved ${role}`);
    await setCostModel({ otherUsd: null });
  }
  // nobody who was refused left a trace: only the three editors are in the history
  const who = (await pool.query("SELECT DISTINCT u.role FROM cost_model_log l JOIN users u ON u.id = l.changed_by WHERE l.id > $1 ORDER BY 1", [logFloor])).rows.map((r) => r.role);
  assert.deepEqual(who, ["accountant", "admin", "ceo"]);
  // a change without the CSRF token of the session is refused like every other change
  const noCsrf = await fetch(`${(await startTestServer())}${URL_}`, { method: "PUT", headers: { "Content-Type": "application/json", Cookie: cookies.admin }, body: JSON.stringify({ patch: { customs: 6 } }) });
  assert.equal(noCsrf.status, 403);
  assert.equal((await getCostModel()).customs, 5);
  // the older fields stay admin only
  assert.equal((await apiRequest("/api/settings", { method: "PATCH", cookie: cookies.accountant, body: { landing_usd_rate: 400 } })).status, 403);
  assert.equal(normalizeCostModel((await storedRow()).cost_model).rate, 366);
});
