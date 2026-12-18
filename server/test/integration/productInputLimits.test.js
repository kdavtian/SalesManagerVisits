// Plan step B4 review: the product edit and the new-product form take the purchase figures within the shared limits (costModel.js
// INPUT_LIMITS) and never store NaN, 0 or a value below the minimum ("", " ", "0,5", "1 234" are refused, as before B4). Only the fields
// sent are checked: an old stored value outside today's limits does not block an edit of another field. Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createProduct, loginAs, apiRequest, trackProduct } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

let cookie;
test.before(async () => {
  await startTestServer();
  const admin = await createUser("admin");
  cookie = await loginAs(admin.email);
});
test.after(async () => {
  await cleanupAll();
  await stopTestServer();
});

const LIMITED = ["size_l", "pack_cost_usd", "items_per_pack", "pack_netto_kg"];
const stored = async (id) => (await pool.query(`SELECT ${LIMITED.join(", ")} FROM products WHERE id = $1`, [id])).rows[0];
const noNaN = (row) => LIMITED.every((k) => row[k] === null || (Number.isFinite(Number(row[k])) && String(row[k]) !== "NaN"));

test("the edit refuses empty, comma and spaced texts and values out of the limits; nothing stored as NaN or 0", async () => {
  const p = await createProduct({ unit: "4L" });
  const patch = (body) => apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie, body });
  for (const body of [
    { size_l: "0,5" },
    { items_per_pack: "" },
    { pack_cost_usd: "1 234" },
    { items_per_pack: " " },
    { size_l: 0 },
    { size_l: 1001 },
    { items_per_pack: 4.5 },
    { items_per_pack: 0 },
    { pack_netto_kg: -1 },
    { pack_cost_usd: "abc" },
  ]) {
    const res = await patch(body);
    assert.equal(res.status, 400, `refused: ${JSON.stringify(body)}`);
  }
  const row = await stored(p.id);
  assert.ok(noNaN(row), JSON.stringify(row));
  assert.deepEqual(LIMITED.map((k) => row[k]), [null, null, null, null], "nothing was written");

  // good values, as numbers and as plain number texts, are stored as numbers
  assert.equal((await patch({ size_l: 4, items_per_pack: "6", pack_netto_kg: "21.5", pack_cost_usd: 30.25 })).status, 200);
  const ok = await stored(p.id);
  assert.deepEqual(LIMITED.map((k) => Number(ok[k])), [4, 30.25, 6, 21.5]);
  // null clears a figure
  assert.equal((await patch({ pack_cost_usd: null })).status, 200);
  assert.equal((await stored(p.id)).pack_cost_usd, null);
});

test("an old stored value outside the limits does not block editing another field", async () => {
  const p = await createProduct({ unit: "IBC" });
  await pool.query("UPDATE products SET size_l = 1200, items_per_pack = 20000 WHERE id = $1", [p.id]);
  const res = await apiRequest(`/api/products/${p.id}`, { method: "PATCH", cookie, body: { pack_netto_kg: 12 } });
  assert.equal(res.status, 200);
  assert.equal(Number((await stored(p.id)).pack_netto_kg), 12);
});

test("a new product: every limited figure is checked with the edit's 400; 0 and empty mean not known", async () => {
  const create = (extra) => apiRequest("/api/products", { method: "POST", cookie, body: { name: `B4 limits ${Date.now()} ${Math.random()}`, unit_price_amd: 1000, allow_duplicate: true, ...extra } });
  for (const extra of [{ items_per_pack: 4.5 }, { items_per_pack: 20000 }, { pack_cost_usd: 2000000 }, { pack_netto_kg: 20000 }, { size_l: 1001 }, { size_l: "0,5" }, { pack_cost_usd: "1 234" }]) {
    const res = await create(extra);
    assert.equal(res.status, 400, `refused: ${JSON.stringify(extra)}`);
    assert.match(res.data.error, /must be (a whole number|a number|a non-negative number)/);
  }
  const res = await create({ size_l: 4, items_per_pack: 6, pack_netto_kg: 21.5, pack_cost_usd: 0, unit: "4L" });
  assert.ok([200, 201].includes(res.status), JSON.stringify(res.data));
  trackProduct(res.data.id);
  const row = await stored(res.data.id);
  assert.ok(noNaN(row));
  assert.deepEqual([Number(row.size_l), row.pack_cost_usd, Number(row.items_per_pack), Number(row.pack_netto_kg)], [4, null, 6, 21.5]);
  const empty = await create({ items_per_pack: "", pack_netto_kg: null });
  assert.ok([200, 201].includes(empty.status));
  trackProduct(empty.data.id);
  const e = await stored(empty.data.id);
  assert.deepEqual([e.items_per_pack, e.pack_netto_kg], [null, null]);
});
