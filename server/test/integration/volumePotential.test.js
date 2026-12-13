// Customer volume potential (customers/volumePotential.js), phase 1: save and read, the total = the customer's monthly need (one number,
// the funnel's), the history, a save sent twice from the offline queue, the input checks, who may read / save / change the catalogue.
// 2026-12-13 (owner): the simplified sheet -- eight services, no brands / source / confidence / our share, the oil estimate; an old phone's
// payload accepted and mapped; migration 250's rewrite of saved data; oil types a rep adds (pending); a line switched off / deleted moves
// its litres to another line.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { normalizeServices, OLD_SERVICE_INTO, OLD_SERVICES_REMOVED, SERVICE_KEYS } from "../../src/shared/volumeRules.js";
import { clearSkuMappings, skuMappings } from "../../src/customers/volumeActuals.js";
import { ourProducts } from "../../src/reports/market/priceIndex.js";
import { DROP, followMerges } from "../../src/customers/volumePotentialLines.js";

let rep, rep2, director, accountant, mine, others, cookies = {}, lines;
test.before(async () => {
  await startTestServer();
  rep = await createUser("sales_manager");
  rep2 = await createUser("sales_manager");
  director = await createUser("sales_director");
  accountant = await createUser("accountant");
  for (const [k, u] of Object.entries({ rep, rep2, director, accountant })) cookies[k] = await loginAs(u.email);
  mine = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  others = await createCustomer({ created_by: rep2.id, assigned_manager_id: rep2.id });
  lines = (await apiRequest("/api/volume-potential/lines", { cookie: cookies.rep })).data.lines;
});
test.after(async () => {
  await cleanupAll();
  await stopTestServer();
});

const url = (c) => `/api/volume-potential/customers/${c.id}`;
const save = (who, c, body) => apiRequest(url(c), { method: "PUT", cookie: cookies[who], body });
const line = (code) => lines.find((l) => l.code === code);

test("the catalogue is seeded (litres, grease in kg, Castrol hints) and the option lists come with it", async () => {
  const r = await apiRequest("/api/volume-potential/lines", { cookie: cookies.rep });
  assert.equal(r.status, 200);
  assert.ok(line("pcmo_5w30") && line("hdeo_15w40") && line("ev_thermal") && line("coolant"));
  assert.ok(line("pcmo_5w20") && line("pcmo_0w40") && line("hdeo_10w30"), "the three lines added 2026-11-20 (migration 220)");
  assert.equal(line("grease").unit, "kg");
  assert.equal(line("atf").castrol_hint, "Transmax");
  // the owner's eight services in this order, no hybrids, no brands (an empty list stays for the old sheet)
  assert.deepEqual(r.data.services.map((s) => s.key), ["engine_oil", "gear_oil", "ev_service", "battery", "filter_service", "engine_repair", "gearbox_repair", "chassis_repair"]);
  assert.ok(!r.data.vehicles.includes("hybrids"));
  assert.deepEqual(r.data.brands, []);
  assert.equal(r.data.can_edit_lines, false);
  assert.equal(r.data.can_add_lines, true);
});

test("a rep saves their own customer's potential; the total is the monthly need; every save is in the history", async () => {
  const body = {
    cars_per_month: 120,
    bays: 3,
    vehicle_mix: ["passenger", "asian"],
    services: { engine_oil: { does: true }, gear_oil: { does: true }, battery: { does: false } },
    lines: [
      { line_id: line("pcmo_5w30").id, amount: 200 },
      { line_id: line("atf").id, amount: 30 },
      { line_id: line("grease").id, amount: 0 }, // nothing = not stored
    ],
    all_lines: true,
    total_l: 250,
  };
  const r = await save("rep", mine, body);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.total_l, 250);
  assert.equal(r.data.total_is_estimate, false, "typed");
  assert.equal(r.data.lines.length, 2);
  assert.equal(r.data.lines.find((l) => l.line_id === line("atf").id).name_en, "ATF", "each line comes with its name");
  assert.deepEqual(r.data.profile.services, { engine_oil: { does: true }, gear_oil: { does: true } }, "only the services done are kept");
  assert.deepEqual(r.data.profile.vehicle_mix, ["passenger", "asian"]);
  const c = (await pool.query("SELECT expected_volume_l::float8 AS l, expected_volume_by FROM customers WHERE id = $1", [mine.id])).rows[0];
  assert.deepEqual([c.l, c.expected_volume_by], [250, rep.id], "one number: the funnel's monthly need");
  // the card's badge date comes with the customer
  assert.ok((await apiRequest(`/api/customers/${mine.id}`, { cookie: cookies.rep })).data.volume_potential_at);

  // change it: lines replaced, history keeps before / after
  const r2 = await save("rep", mine, { ...body, lines: [{ line_id: line("pcmo_5w30").id, amount: 180 }], total_l: 220 });
  assert.equal(r2.data.lines.length, 1);
  const hist = (await apiRequest(`${url(mine)}/history`, { cookie: cookies.rep })).data;
  assert.equal(hist.length, 2);
  assert.equal(hist[0].before.total_l, 250);
  assert.equal(hist[0].after.total_l, 220);
  assert.equal(hist[1].before, null, "the first save has no before");
});

test("the total estimated from the cars is kept as an estimate until a person types it", async () => {
  const c = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  // 4 cars a day (104 a month), passenger cars only: 5 L a car -> 520 L a month, sent as the estimate
  const r = await save("rep", c, { cars_per_month: 104, vehicle_mix: ["passenger"], total_l: 520, total_estimated: true, all_lines: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.total_l, 520);
  assert.equal(r.data.total_is_estimate, true);
  assert.equal((await pool.query("SELECT expected_volume_l::float8 AS l FROM customers WHERE id = $1", [c.id])).rows[0].l, 520, "the funnel gets the number");
  // changed elsewhere (the funnel, a check-in): no longer the estimate
  await pool.query("UPDATE customers SET expected_volume_l = 600 WHERE id = $1", [c.id]);
  assert.equal((await apiRequest(url(c), { cookie: cookies.rep })).data.total_is_estimate, false);
  // typed on the sheet
  const typed = await save("rep", c, { cars_per_month: 104, total_l: 480, all_lines: true });
  assert.equal(typed.data.total_is_estimate, false);
  assert.equal(typed.data.profile.oil_estimate_l, null);
});

test("an old phone's save is accepted: removed fields ignored, old services mapped, hybrids dropped, nothing old stored", async () => {
  const c = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  const old = {
    cars_per_month: 80,
    bays: 2,
    vehicle_mix: ["passenger", "hybrids", "evs"],
    brands: ["mobil", "castrol", "other"],
    brands_other: "Some oil",
    services: {
      engine_oil: { does: true, buys: true },
      atf_flush: { does: true, buys: false, machine: true },
      cvt: { does: true, buys: true },
      ev_thermal: { does: true, buys: null },
      tyres: { does: true },
      diagnostics: { does: false },
      gear_manual: { does: false, buys: null },
    },
    lines: [{ line_id: line("pcmo_5w30").id, amount: 120, our_share_pct: 40 }],
    total_l: 150,
    source: "customer_stated",
    confidence: "med",
    client_ref: `vp-oldphone-${Date.now()}`,
  };
  const r = await save("rep", c, old);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.profile.services, { engine_oil: { does: true }, gear_oil: { does: true }, ev_service: { does: true } });
  assert.deepEqual(r.data.profile.vehicle_mix, ["passenger", "evs"]);
  assert.equal(r.data.lines[0].amount, 120);
  assert.equal(r.data.lines[0].our_share_pct, undefined, "no share in the answer");
  for (const k of ["brands", "brands_other", "source", "confidence", "brands_from_visits"]) assert.equal(k in (r.data.profile ?? {}) || k in r.data, false, k);
  const { rows: [p] } = await pool.query("SELECT brands, brands_other, source, confidence, services FROM volume_potential_profiles WHERE customer_id = $1", [c.id]);
  assert.deepEqual([p.brands, p.brands_other, p.source, p.confidence], [[], null, null, null]);
  const { rows: [a] } = await pool.query("SELECT our_share_pct FROM volume_potential_amounts WHERE customer_id = $1", [c.id]);
  assert.equal(a.our_share_pct, null);
  // an old sheet's values the server once refused are ignored now (the phone must not get stuck on a 400)
  assert.equal((await save("rep", c, { ...old, source: "guess", confidence: "very", brands: ["nope"], lines: [{ line_id: line("atf").id, amount: 3, our_share_pct: 150 }], client_ref: undefined })).status, 200);
});

test("migration 250's rewrite: seeded old rows come out mapped, the removed data deleted (and the phone uses the same mapping)", async () => {
  const c = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  const oldServices = Object.fromEntries([...Object.keys(OLD_SERVICE_INTO), "engine_oil", ...OLD_SERVICES_REMOVED].map((k) => [k, { does: true, buys: true, machine: null }]));
  oldServices.cvt = { does: false, buys: null }; // "does not do": deleted (gear_oil still comes from the others)
  await pool.query(
    `INSERT INTO volume_potential_profiles (customer_id, cars_per_month, bays, vehicle_mix, brands, brands_other, services, source, confidence)
     VALUES ($1, 50, 2, '{passenger,hybrids,asian}', '{castrol,mobil}', 'Other oil', $2::jsonb, 'invoice', 'high')`,
    [c.id, JSON.stringify(oldServices)]
  );
  await pool.query("INSERT INTO volume_potential_amounts (customer_id, line_id, amount_month, our_share_pct) VALUES ($1, $2, 80, 35)", [c.id, line("atf").id]);
  const snap = { profile: { cars_per_month: 50, brands: ["castrol"], brands_other: "x", source: "invoice", confidence: "high", services: {} }, lines: [{ line_id: line("atf").id, amount: 80, our_share_pct: 35 }], total_l: 90 };
  const { rows: [h] } = await pool.query("INSERT INTO volume_potential_history (customer_id, changed_by, before, after) VALUES ($1, $2, NULL, $3::jsonb) RETURNING id", [c.id, rep.id, JSON.stringify(snap)]);
  // a second customer with only "does not do" answers and removed services
  const c2 = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  await pool.query(`INSERT INTO volume_potential_profiles (customer_id, services) VALUES ($1, '{"tyres":{"does":true},"engine_oil":{"does":false}}'::jsonb)`, [c2.id]);

  await pool.query("SELECT volume_potential_simplify_2026_12()");

  const { rows: [p] } = await pool.query("SELECT vehicle_mix, brands, brands_other, services, source, confidence FROM volume_potential_profiles WHERE customer_id = $1", [c.id]);
  assert.deepEqual(p.services, { engine_oil: { does: true }, gear_oil: { does: true }, ev_service: { does: true } });
  assert.deepEqual(p.services, normalizeServices(oldServices).services, "the SQL rewrite and the phone's mapping agree");
  assert.deepEqual(p.vehicle_mix, ["passenger", "asian"]);
  assert.deepEqual([p.brands, p.brands_other, p.source, p.confidence], [[], null, null, null]);
  assert.deepEqual((await pool.query("SELECT services FROM volume_potential_profiles WHERE customer_id = $1", [c2.id])).rows[0].services, {});
  assert.equal((await pool.query("SELECT our_share_pct FROM volume_potential_amounts WHERE customer_id = $1", [c.id])).rows[0].our_share_pct, null);
  const { rows: [hh] } = await pool.query("SELECT before, after FROM volume_potential_history WHERE id = $1", [h.id]);
  assert.equal(hh.before, null);
  assert.deepEqual(hh.after, { profile: { cars_per_month: 50, services: {} }, lines: [{ line_id: line("atf").id, amount: 80 }], total_l: 90 });
  // run again: nothing changes (it can be re-run safely)
  await pool.query("SELECT volume_potential_simplify_2026_12()");
  assert.deepEqual((await pool.query("SELECT services FROM volume_potential_profiles WHERE customer_id = $1", [c.id])).rows[0].services, p.services);
  // every new key maps to itself
  assert.deepEqual(Object.keys(normalizeServices(Object.fromEntries(SERVICE_KEYS.map((k) => [k, { does: true }]))).services), SERVICE_KEYS);
});

test("the same save sent twice from the offline queue is saved once", async () => {
  const body = { cars_per_month: 50, total_l: 90, client_ref: `vp-${Date.now()}` };
  assert.equal((await save("rep", mine, body)).status, 200);
  const again = await save("rep", mine, body);
  assert.equal(again.status, 200);
  assert.equal(again.data.duplicate, true);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM volume_potential_history WHERE client_ref = $1", [body.client_ref])).rows[0].n, 1);
});

test("bad values are refused; leaving the total out keeps the monthly need", async () => {
  for (const bad of [{ cars_per_month: -1 }, { bays: 1.5 }, { vehicle_mix: ["boats"] }, { services: { flying: { does: true } } }, { services: ["engine_oil"] }, { lines: [{ line_id: 999999, amount: 5 }] }, { lines: [{ line_id: line("atf").id, amount: -3 }] }, { total_l: -5 }]) {
    assert.equal((await save("rep", mine, bad)).status, 400, JSON.stringify(bad));
  }
  const before = (await pool.query("SELECT expected_volume_l::float8 AS l FROM customers WHERE id = $1", [mine.id])).rows[0].l;
  assert.equal((await save("rep", mine, { cars_per_month: 10 })).status, 200);
  assert.equal((await pool.query("SELECT expected_volume_l::float8 AS l FROM customers WHERE id = $1", [mine.id])).rows[0].l, before);
});

test("who may read and save: own rep and management yes, another rep and the accountant no", async () => {
  assert.equal((await apiRequest(url(others), { cookie: cookies.rep })).status, 403);
  assert.equal((await save("rep", others, { bays: 1 })).status, 403);
  assert.equal((await apiRequest(url(mine), { cookie: cookies.accountant })).status, 403);
  assert.equal((await apiRequest(url(others), { cookie: cookies.director })).status, 200);
  assert.equal((await save("director", others, { bays: 2 })).status, 200);
  assert.equal((await apiRequest("/api/volume-potential/customers/999999999", { cookie: cookies.director })).status, 404);
});

test("the catalogue: management changes and adds lines, a rep cannot; a switched-off line is hidden from the sheet", async () => {
  const atf = line("atf");
  assert.equal((await apiRequest(`/api/volume-potential/lines/${atf.id}`, { method: "PUT", cookie: cookies.rep, body: { ...atf } })).status, 403);
  const added = await apiRequest("/api/volume-potential/lines", { method: "POST", cookie: cookies.director, body: { name_en: "Test line", name_hy: "Փորձ", unit: "L", group_key: "other", sort_order: 999, active: false } });
  assert.equal(added.status, 201);
  try {
    assert.ok(!(await apiRequest("/api/volume-potential/lines", { cookie: cookies.rep })).data.lines.some((l) => l.id === added.data.id), "switched off: not on the sheet");
    assert.ok((await apiRequest("/api/volume-potential/lines?all=1", { cookie: cookies.director })).data.lines.some((l) => l.id === added.data.id));
    const changed = await apiRequest(`/api/volume-potential/lines/${added.data.id}`, { method: "PUT", cookie: cookies.director, body: { ...added.data, castrol_hint: "Transmax", active: true } });
    assert.equal(changed.data.castrol_hint, "Transmax");
  } finally {
    await pool.query("DELETE FROM volume_potential_lines WHERE id = $1", [added.data.id]);
  }
});

test("review fixes: a switched-off line keeps its amount; a blank total keeps the need; an older offline save never overwrites a newer need", async () => {
  const c = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  const dct = line("dct");
  await save("rep", c, { lines: [{ line_id: dct.id, amount: 12 }, { line_id: line("atf").id, amount: 5 }], total_l: 80 });
  await pool.query("UPDATE volume_potential_lines SET active = false WHERE id = $1", [dct.id]);
  try {
    // the sheet no longer shows DCT: a save without it keeps it, the active lines are replaced
    const r = await save("rep", c, { lines: [{ line_id: line("atf").id, amount: 7 }], total_l: null });
    assert.deepEqual(r.data.lines.map((l) => [l.line_id, l.amount]).sort((a, b) => a[0] - b[0]), [[line("atf").id, 7], [dct.id, 12]].sort((a, b) => a[0] - b[0]));
    assert.equal(r.data.total_l, 80, "a blank total leaves the monthly need");
  } finally {
    await pool.query("UPDATE volume_potential_lines SET active = true WHERE id = $1", [dct.id]);
  }
  // the director sets 200 now; a rep's save pressed 10 minutes ago arrives later: the need stays 200
  await save("director", c, { total_l: 200 });
  await save("rep", c, { total_l: 90, captured_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(), client_ref: `vp-old-${Date.now()}` });
  assert.equal((await pool.query("SELECT expected_volume_l::float8 AS l FROM customers WHERE id = $1", [c.id])).rows[0].l, 200);
  // ... and the older save leaves the newer profile and lines too (Codex review): the history marks it superseded
  await save("director", c, { cars_per_month: 300, lines: [{ line_id: line("atf").id, amount: 40 }], total_l: 200 });
  const old = await save("rep", c, { cars_per_month: 5, lines: [{ line_id: line("atf").id, amount: 1 }], captured_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(), client_ref: `vp-old2-${Date.now()}` });
  assert.equal(old.status, 200);
  assert.equal(old.data.superseded, true);
  assert.equal(old.data.profile.cars_per_month, 300);
  assert.equal(old.data.lines.find((l) => l.line_id === line("atf").id).amount, 40);
  const top = (await apiRequest(`/api/volume-potential/customers/${c.id}/history`, { cookie: cookies.rep })).data[0];
  assert.equal(top.after.superseded, true);
  // two offline saves synced in order: the second (made later on the phone) is applied, whatever time the first reached the server
  const t0 = Date.now();
  await save("rep", c, { cars_per_month: 11, captured_at: new Date(t0 + 60 * 1000).toISOString(), client_ref: `vp-a-${t0}` });
  const b = await save("rep", c, { cars_per_month: 22, captured_at: new Date(t0 + 2 * 60 * 1000).toISOString(), client_ref: `vp-b-${t0}` });
  assert.equal(b.data.superseded, undefined);
  assert.equal(b.data.profile.cars_per_month, 22);
  // a huge order number is clamped, not a server error
  const added = await apiRequest("/api/volume-potential/lines", { method: "POST", cookie: cookies.director, body: { name_en: "Big", name_hy: "Մեծ", sort_order: 1e12, active: false } });
  assert.equal(added.status, 201);
  await pool.query("DELETE FROM volume_potential_lines WHERE id = $1", [added.data.id]);
});

test("a rep adds a new oil type on the sheet: usable at once by them, waiting for management, then everyone's", async () => {
  const name = `Test oil ${Date.now()}`;
  const r = await apiRequest("/api/volume-potential/lines/request", { method: "POST", cookie: cookies.rep, body: { name } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const id = r.data.line.id;
  try {
    assert.equal(r.data.line.status, "pending");
    const of = async (who) => (await apiRequest("/api/volume-potential/lines", { cookie: cookies[who] })).data.lines.find((l) => l.id === id);
    assert.ok(await of("rep"), "the rep who added it picks it at once");
    assert.equal(await of("rep2"), undefined, "another rep does not see it yet");
    // the same name in other letters / spacing: the same line, nothing new asked
    const again = await apiRequest("/api/volume-potential/lines/request", { method: "POST", cookie: cookies.rep, body: { name: `  ${name.toUpperCase()} ` } });
    assert.deepEqual([again.status, again.data.created, again.data.line.id], [200, false, id]);
    // the rep saves litres on it
    const s = await save("rep", mine, { lines: [{ line_id: id, amount: 25 }], all_lines: true });
    assert.equal(s.status, 200, JSON.stringify(s.data));
    assert.equal(s.data.lines.find((l) => l.line_id === id).status, "pending");
    // an old phone of another person (management) saving this customer without that line keeps it (the old sheet did not show it)
    await save("director", mine, { lines: [{ line_id: line("atf").id, amount: 5 }] });
    assert.ok((await pool.query("SELECT 1 FROM volume_potential_amounts WHERE customer_id = $1 AND line_id = $2", [mine.id, id])).rowCount);
    // management sees it waiting in Settings with its customers, approves it; then every rep picks it
    const all = (await apiRequest("/api/volume-potential/lines?all=1", { cookie: cookies.director })).data.lines;
    assert.equal(all[0].status, "pending", "the waiting ones first");
    assert.equal(all.find((l) => l.id === id).customers, 1);
    assert.equal((await apiRequest(`/api/volume-potential/lines/${id}/approve`, { method: "POST", cookie: cookies.rep })).status, 403);
    assert.equal((await apiRequest(`/api/volume-potential/lines/${id}/approve`, { method: "POST", cookie: cookies.director })).status, 200);
    assert.equal((await of("rep2")).status, "approved");
    assert.equal((await apiRequest(`/api/volume-potential/lines/${id}/approve`, { method: "POST", cookie: cookies.director })).status, 409, "already decided");
    // added by management: approved at once; the accountant may not add one
    const d = await apiRequest("/api/volume-potential/lines/request", { method: "POST", cookie: cookies.director, body: { name: `${name} D` } });
    assert.equal(d.data.line.status, "approved");
    await pool.query("DELETE FROM volume_potential_lines WHERE id = $1", [d.data.line.id]);
    assert.equal((await apiRequest("/api/volume-potential/lines/request", { method: "POST", cookie: cookies.accountant, body: { name: "Nope" } })).status, 403);
    assert.equal((await apiRequest("/api/volume-potential/lines/request", { method: "POST", cookie: cookies.rep, body: { name: " x " } })).status, 400);
  } finally {
    await pool.query("DELETE FROM volume_potential_lines WHERE id = $1", [id]);
  }
});

test("Settings: a line with customers' litres is switched off / deleted only by moving them to another line (summed), in one transaction", async () => {
  const mk = async (n, unit = "L") =>
    (await apiRequest("/api/volume-potential/lines", { method: "POST", cookie: cookies.director, body: { name_en: `Merge ${n} ${Date.now()}`, name_hy: `Միաձուլում ${n}`, unit, sort_order: 999 } })).data;
  const a = await mk("A");
  const b = await mk("B");
  const c = await mk("C");
  const kg = await mk("KG", "kg");
  const c1 = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  const c2 = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  const amounts = async (lineId) =>
    Object.fromEntries((await pool.query("SELECT customer_id, amount_month::float8 AS l FROM volume_potential_amounts WHERE line_id = $1", [lineId])).rows.map((r) => [r.customer_id, r.l]));
  try {
    await save("rep", c1, { lines: [{ line_id: a.id, amount: 30 }, { line_id: b.id, amount: 20 }], all_lines: true });
    await save("rep", c2, { lines: [{ line_id: a.id, amount: 10 }], all_lines: true });
    // a product management placed on A, sold to c1 (its sales count on a line; the price index compares it on a line)
    const skuKey = `test-sku-${a.id}`;
    await pool.query("INSERT INTO volume_potential_sku_map (sku_key, line_id, litres_per_unit) VALUES ($1, $2, 4)", [skuKey, a.id]);
    const { rows: [prod] } = await pool.query("INSERT INTO products (name, unit_price_amd, erp_product_id, brand) VALUES ('Merge test oil 4L', 1000, $1, 'TestBrand') RETURNING id", [skuKey]);
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, brand, product_name, size_l, qty) VALUES ('test-merge', $1, CURRENT_DATE, $1, 'TestBrand', 'Merge test oil', '4', 1)", [skuKey]);
    const salesLine = async () => {
      clearSkuMappings();
      return (await skuMappings()).find((m) => m.sku_key === skuKey)?.line_id;
    };
    const indexLine = async () => (await ourProducts(pool, { productId: prod.id }))[0]?.line_code;
    assert.deepEqual([await salesLine(), await indexLine()], [a.id, a.code]);
    const retire = (id, body, who = "director") => apiRequest(`/api/volume-potential/lines/${id}/retire`, { method: "POST", cookie: cookies[who], body });

    // the switch-off of the edit form is refused while customers have litres on it; so is a delete without a target
    const off = await apiRequest(`/api/volume-potential/lines/${a.id}`, { method: "PUT", cookie: cookies.director, body: { ...a, active: false } });
    assert.deepEqual([off.status, off.data.needs_merge, off.data.customers], [409, true, 2]);
    assert.equal((await retire(a.id, { remove: true })).status, 409);
    assert.equal((await retire(a.id, { remove: true, into: kg.id })).status, 400, "not into a line of another unit");
    assert.equal((await retire(a.id, { remove: true, into: a.id })).status, 400, "not into itself");
    assert.equal((await retire(a.id, { remove: true, into: b.id }, "rep")).status, 403);
    assert.deepEqual(await amounts(a.id), { [c1.id]: 30, [c2.id]: 10 }, "a refused move changed nothing");

    // delete A into B: c1 had both -> 50, c2 -> 10; A's products follow; A is gone from every list
    const r = await retire(a.id, { remove: true, into: b.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([r.data.moved, r.data.summed], [2, 1]);
    assert.deepEqual(await amounts(b.id), { [c1.id]: 50, [c2.id]: 10 });
    assert.deepEqual(await amounts(a.id), {});
    // the product's own placement stays on A: its sales follow the merge to B, the price index keeps it with A's competitor prices
    // (the prices are recorded on A's code) -- not split by the merge
    assert.equal((await pool.query("SELECT line_id FROM volume_potential_sku_map WHERE sku_key = $1", [skuKey])).rows[0].line_id, a.id);
    assert.equal(await salesLine(), b.id, "A's sales count on B");
    assert.equal(await indexLine(), a.code, "the price index keeps the product on A, where its competitor prices are");
    assert.ok(!(await apiRequest("/api/volume-potential/lines?all=1", { cookie: cookies.director })).data.lines.some((l) => l.id === a.id));
    // an old phone still naming A: its litres land on B (added to B's when both are sent)
    const old = await save("rep", c2, { lines: [{ line_id: a.id, amount: 4 }, { line_id: b.id, amount: 6 }] });
    assert.equal(old.status, 200, JSON.stringify(old.data));
    assert.deepEqual(old.data.lines.filter((l) => [a.id, b.id].includes(l.line_id)).map((l) => [l.line_id, l.amount]), [[b.id, 10]]);

    // switch B off into C (kept in Settings, switched off), its litres move
    assert.equal((await retire(b.id, { remove: false, into: c.id })).status, 200);
    assert.deepEqual(await amounts(c.id), { [c1.id]: 50, [c2.id]: 10 });
    const bRow = (await apiRequest("/api/volume-potential/lines?all=1", { cookie: cookies.director })).data.lines.find((l) => l.id === b.id);
    assert.equal(bRow.active, false);
    assert.equal(bRow.customers, 0);
    assert.equal(await salesLine(), c.id, "a chain of merges is followed to its end");
    // a line nobody has litres on: deleted at once
    assert.equal((await retire(kg.id, { remove: true })).status, 200);
  } finally {
    await pool.query("DELETE FROM volume_potential_sku_map WHERE sku_key = $1", [`test-sku-${a.id}`]);
    await pool.query("DELETE FROM erp_order_lines WHERE order_id = $1", [`test-sku-${a.id}`]);
    await pool.query("DELETE FROM products WHERE erp_product_id = $1", [`test-sku-${a.id}`]);
    clearSkuMappings();
    await pool.query("UPDATE volume_potential_lines SET merged_into = NULL WHERE id = ANY($1)", [[a.id, b.id, c.id, kg.id]]);
    await pool.query("DELETE FROM volume_potential_lines WHERE id = ANY($1)", [[a.id, b.id, c.id, kg.id]]);
  }
});

test("review: a save naming a line deleted with nothing to move to drops that row and saves the rest (queued, open sheet, old phone)", async () => {
  const r = await apiRequest("/api/volume-potential/lines/request", { method: "POST", cookie: cookies.rep, body: { name: `Turned down ${Date.now()}` } });
  const id = r.data.line.id;
  const c = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  try {
    // the rep picked the new type on a sheet (or queued offline) but has not saved yet; management turns it down meanwhile
    assert.equal((await apiRequest(`/api/volume-potential/lines/${id}/retire`, { method: "POST", cookie: cookies.director, body: { remove: true } })).status, 200);
    const s = await save("rep", c, { lines: [{ line_id: id, amount: 5 }, { line_id: line("atf").id, amount: 7 }], all_lines: true, total_l: 40 });
    assert.equal(s.status, 200, JSON.stringify(s.data));
    assert.deepEqual(s.data.lines.map((l) => [l.line_id, l.amount]), [[line("atf").id, 7]]);
    assert.equal(s.data.total_l, 40);
    // the old sheet's save (not every line) too
    assert.equal((await save("rep", c, { lines: [{ line_id: id, amount: 5 }] })).status, 200);
    // a line that never existed is still refused
    assert.equal((await save("rep", c, { lines: [{ line_id: 99999999, amount: 5 }] })).status, 400);
  } finally {
    await pool.query("DELETE FROM volume_potential_lines WHERE id = $1", [id]);
  }
});

test("review: a line switched off into another redirects later saves; switched on again it stops; no self-merge or cycle", async () => {
  const mk = async (n) =>
    (await apiRequest("/api/volume-potential/lines", { method: "POST", cookie: cookies.director, body: { name_en: `Switch ${n} ${Date.now()}`, name_hy: `Անջատում ${n}`, sort_order: 999 } })).data;
  const a = await mk("A");
  const b = await mk("B");
  const c = await mk("C");
  const cu = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  const amounts = async () =>
    Object.fromEntries((await pool.query("SELECT line_id, amount_month::float8 AS l FROM volume_potential_amounts WHERE customer_id = $1", [cu.id])).rows.map((r) => [r.line_id, r.l]));
  const retire = (id, body) => apiRequest(`/api/volume-potential/lines/${id}/retire`, { method: "POST", cookie: cookies.director, body });
  try {
    await save("rep", cu, { lines: [{ line_id: a.id, amount: 10 }, { line_id: b.id, amount: 5 }], all_lines: true });
    assert.equal((await retire(a.id, { remove: false, into: b.id })).status, 200);
    assert.deepEqual(await amounts(), { [b.id]: 15 });
    // a sheet opened before the switch-off (or a queued save) sends A and B as they were: litres stay summed on B, A is not written back
    const s = await save("rep", cu, { lines: [{ line_id: a.id, amount: 10 }, { line_id: b.id, amount: 5 }], all_lines: true });
    assert.equal(s.status, 200, JSON.stringify(s.data));
    assert.deepEqual(await amounts(), { [b.id]: 15 });
    // an old phone's save naming only A (not every line): lands on B
    await save("rep", cu, { lines: [{ line_id: a.id, amount: 12 }] });
    assert.deepEqual(await amounts(), { [b.id]: 12 });
    // no self-merge; not into a line that is merged into the one being retired
    assert.equal((await retire(b.id, { remove: false, into: b.id })).status, 400);
    await pool.query("UPDATE volume_potential_lines SET merged_into = $1 WHERE id = $2", [b.id, c.id]); // C (in use) pointing at B
    assert.equal((await retire(b.id, { remove: false, into: c.id })).status, 400, "B -> C -> B would be a cycle");
    // switched on again: A is its own line again, saves stay on it
    const on = await apiRequest(`/api/volume-potential/lines/${a.id}`, { method: "PUT", cookie: cookies.director, body: { ...a, active: true } });
    assert.equal(on.status, 200, JSON.stringify(on.data));
    assert.equal(on.data.merged_into, null);
    await save("rep", cu, { lines: [{ line_id: a.id, amount: 3 }, { line_id: b.id, amount: 12 }], all_lines: true });
    assert.deepEqual(await amounts(), { [a.id]: 3, [b.id]: 12 });
    // merging into a line clears whatever that line still pointed at: C pointed at B; A into C makes C a live end
    assert.equal((await retire(a.id, { remove: false, into: c.id })).status, 200);
    assert.equal((await pool.query("SELECT merged_into FROM volume_potential_lines WHERE id = $1", [c.id])).rows[0].merged_into, null);
    await save("rep", cu, { lines: [{ line_id: a.id, amount: 2 }, { line_id: b.id, amount: 12 }], all_lines: true });
    assert.deepEqual(await amounts(), { [b.id]: 12, [c.id]: 2 });
  } finally {
    await pool.query("DELETE FROM volume_potential_amounts WHERE customer_id = $1", [cu.id]);
    await pool.query("UPDATE volume_potential_lines SET merged_into = NULL WHERE id = ANY($1)", [[a.id, b.id, c.id]]);
    await pool.query("DELETE FROM volume_potential_lines WHERE id = ANY($1)", [[a.id, b.id, c.id]]);
  }
});

test("review: a new oil type is a duplicate only of a line the rep can pick, not another rep's waiting one or a switched-off one", async () => {
  const name = `Dup check ${Date.now()}`;
  const other = (await apiRequest("/api/volume-potential/lines/request", { method: "POST", cookie: cookies.rep2, body: { name } })).data.line;
  const off = (await apiRequest("/api/volume-potential/lines", { method: "POST", cookie: cookies.director, body: { name_en: `${name} off`, name_hy: `${name} off`, active: false } })).data;
  const made = [other.id, off.id];
  try {
    const r = await apiRequest("/api/volume-potential/lines/request", { method: "POST", cookie: cookies.rep, body: { name } });
    assert.equal(r.data.created, true, "rep2's waiting line is not this rep's to pick");
    made.push(r.data.line.id);
    assert.notEqual(r.data.line.id, other.id);
    const r2 = await apiRequest("/api/volume-potential/lines/request", { method: "POST", cookie: cookies.rep, body: { name: `${name} off` } });
    assert.equal(r2.data.created, true, "a switched-off line is not offered");
    made.push(r2.data.line.id);
    // the rep's own waiting one is found again
    const r3 = await apiRequest("/api/volume-potential/lines/request", { method: "POST", cookie: cookies.rep, body: { name } });
    assert.deepEqual([r3.data.created, r3.data.line.id], [false, r.data.line.id]);
  } finally {
    await pool.query("DELETE FROM volume_potential_lines WHERE id = ANY($1)", [made]);
  }
});

test("review: following merges ends on a live line; deleted with nothing to follow, a dead end or a cycle drops", () => {
  const m = followMerges([
    { id: 1, deleted_at: null, merged_into: null },
    { id: 2, deleted_at: "x", merged_into: 1 }, // deleted into 1
    { id: 3, deleted_at: null, merged_into: 2 }, // switched off into 2 (since deleted into 1)
    { id: 4, deleted_at: "x", merged_into: null }, // turned down
    { id: 5, deleted_at: null, merged_into: 6 }, // a cycle
    { id: 6, deleted_at: null, merged_into: 5 },
    { id: 7, deleted_at: null, merged_into: 4 }, // into a dead end
  ]);
  assert.deepEqual([...m.entries()], [[1, 1], [2, 1], [3, 1], [4, DROP], [5, DROP], [6, DROP], [7, DROP]]);
});

test("Codex: a product placed by hand on a line deleted with nothing to move to counts nowhere; the automatic rules never re-place it", async () => {
  const x = (await apiRequest("/api/volume-potential/lines", { method: "POST", cookie: cookies.director, body: { name_en: `Custom 5W-30 ${Date.now()}`, name_hy: "Հատուկ 5W-30", unit: "L", sort_order: 999 } })).data;
  const skuKey = `test-sku-del-${x.id}`;
  // a 5W-30 car oil: the automatic rules would put it on the standard 5W-30 line
  await pool.query("INSERT INTO volume_potential_sku_map (sku_key, line_id, litres_per_unit) VALUES ($1, $2, 4)", [skuKey, x.id]);
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, brand, product_name, size_l, qty) VALUES ('test-del', $1, CURRENT_DATE, $1, 'Castrol', 'Castrol Edge 5W-30 4L', '4', 1)", [skuKey]);
  const placed = async () => {
    clearSkuMappings();
    return (await skuMappings()).find((m) => m.sku_key === skuKey);
  };
  try {
    assert.deepEqual([(await placed()).line_id, (await placed()).status], [x.id, "manual"]);
    assert.equal((await apiRequest(`/api/volume-potential/lines/${x.id}/retire`, { method: "POST", cookie: cookies.director, body: { remove: true } })).status, 200);
    const m = await placed();
    assert.deepEqual([m.line_id, m.status, m.reason], [null, "unmapped", "line_deleted"]);
  } finally {
    await pool.query("DELETE FROM volume_potential_sku_map WHERE sku_key = $1", [skuKey]);
    await pool.query("DELETE FROM erp_order_lines WHERE order_id = $1", [skuKey]);
    await pool.query("DELETE FROM volume_potential_lines WHERE id = $1", [x.id]);
  }
});

test("Codex: a product whose line was merged shows the merged line's potential on its Market card (prices stay on its own line)", async () => {
  const { productMarket } = await import("../../src/reports/market/productMarket.js");
  const mk = async (n) => (await apiRequest("/api/volume-potential/lines", { method: "POST", cookie: cookies.director, body: { name_en: `Card ${n} ${Date.now()}`, name_hy: `Քարտ ${n}`, unit: "L", sort_order: 999 } })).data;
  const a = await mk("A");
  const b = await mk("B");
  const c = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  const skuKey = `test-card-${a.id}`;
  await pool.query("INSERT INTO volume_potential_sku_map (sku_key, line_id, litres_per_unit) VALUES ($1, $2, 4)", [skuKey, a.id]);
  const { rows: [prod] } = await pool.query("INSERT INTO products (name, unit_price_amd, erp_product_id, brand) VALUES ('Card test oil 4L', 1000, $1, 'TestBrand') RETURNING id", [skuKey]);
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, brand, product_name, size_l, qty) VALUES ('test-card', $1, CURRENT_DATE, $1, 'TestBrand', 'Card test oil', '4', 1)", [skuKey]);
  try {
    await save("rep", c, { lines: [{ line_id: a.id, amount: 30 }], all_lines: true });
    clearSkuMappings();
    const before = (await productMarket(prod.id)).line;
    assert.deepEqual([before.code, before.potential_litres], [a.code, 30]);
    assert.equal((await apiRequest(`/api/volume-potential/lines/${a.id}/retire`, { method: "POST", cookie: cookies.director, body: { remove: true, into: b.id } })).status, 200);
    clearSkuMappings();
    const after = (await productMarket(prod.id)).line;
    assert.deepEqual([after.code, after.potential_litres, after.potential_customers], [a.code, 30, 1]);
  } finally {
    await pool.query("DELETE FROM volume_potential_sku_map WHERE sku_key = $1", [skuKey]);
    await pool.query("DELETE FROM erp_order_lines WHERE order_id = $1", [skuKey]);
    await pool.query("DELETE FROM products WHERE id = $1", [prod.id]);
    await pool.query("DELETE FROM volume_potential_amounts WHERE customer_id = $1", [c.id]);
    await pool.query("DELETE FROM volume_potential_lines WHERE id = ANY($1)", [[a.id, b.id]]);
  }
});

test("six vehicle types (owner, 2026-12-14): an old 'agri / construction' is read and saved as tractors + construction", async () => {
  const c = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  // a record saved before the split: shown with both new types
  await pool.query("INSERT INTO volume_potential_profiles (customer_id, cars_per_month, vehicle_mix) VALUES ($1, 26, '{passenger,agri_construction,asian}')", [c.id]);
  const read = await apiRequest(url(c), { cookie: cookies.rep });
  assert.equal(read.status, 200, JSON.stringify(read.data));
  // ... plus the old key at the end, so a phone still on the old version shows its one tile ticked and does not drop it on save
  assert.deepEqual(read.data.profile.vehicle_mix, ["passenger", "tractors", "construction", "asian", "agri_construction"]);
  // an old phone still sending it: stored as the two new types
  const r = await save("rep", c, { cars_per_month: 26, vehicle_mix: ["agri_construction", "trucks"], all_lines: true });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.profile.vehicle_mix, ["trucks", "tractors", "construction", "agri_construction"]);
  const { rows: [p] } = await pool.query("SELECT vehicle_mix FROM volume_potential_profiles WHERE customer_id = $1", [c.id]);
  assert.deepEqual(p.vehicle_mix, ["trucks", "tractors", "construction"]);
  // the new keys themselves are accepted; an unknown one still refused
  // a new phone's tractor only: stored as it is; an old phone sees it as its one tile and saves it back unchanged in meaning
  const tr = await save("rep", c, { vehicle_mix: ["tractors", "motorcycles"], all_lines: true });
  assert.equal(tr.status, 200, JSON.stringify(tr.data));
  assert.deepEqual(tr.data.profile.vehicle_mix, ["motorcycles", "tractors", "agri_construction"]);
  assert.deepEqual((await pool.query("SELECT vehicle_mix FROM volume_potential_profiles WHERE customer_id = $1", [c.id])).rows[0].vehicle_mix, ["motorcycles", "tractors"]);
  // ... and an old phone saving that record (it sees one tile, sends ["agri_construction", "motorcycles"]) keeps it tractor-only (Codex, #784)
  const old = await save("rep", c, { bays: 3, vehicle_mix: ["motorcycles", "agri_construction"], all_lines: true });
  assert.equal(old.status, 200, JSON.stringify(old.data));
  assert.deepEqual((await pool.query("SELECT vehicle_mix FROM volume_potential_profiles WHERE customer_id = $1", [c.id])).rows[0].vehicle_mix, ["motorcycles", "tractors"]);
  // an old phone that unticks it: both go
  await save("rep", c, { vehicle_mix: ["motorcycles"], all_lines: true });
  assert.deepEqual((await pool.query("SELECT vehicle_mix FROM volume_potential_profiles WHERE customer_id = $1", [c.id])).rows[0].vehicle_mix, ["motorcycles"]);
  assert.equal((await save("rep", c, { vehicle_mix: ["tractors", "construction", "motorcycles"], all_lines: true })).status, 200);
  assert.equal((await save("rep", c, { vehicle_mix: ["boats"], all_lines: true })).status, 400);
});
