// The shop's shelf page (owner, 2026-12-13; server/src/field/shelfPage.js, routes/shelf.js) and the photo type of a check-in photo.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, apiFormRequest, loginAs, trackCheckin, testBaseUrl } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

let rep;
let repCookie;
let otherRep;
let otherCookie;
let director;
let directorCookie;
let customer;
let product;

function tinyPngBlob() {
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  return new Blob([bytes], { type: "image/png" });
}

// a photo download as the phone does it: the status only (200 = it opens)
const photoStatus = async (id, cookie) => (await fetch(`${testBaseUrl()}/api/checkins/photos/${id}`, { headers: { Cookie: cookie } })).status;
async function checkin(cookie, fields, photos = 0, shop = customer) {
  const form = new FormData();
  form.set("customer_id", String(shop.id));
  form.set("lat", String(shop.lat));
  form.set("lng", String(shop.lng));
  form.set("outcomes", JSON.stringify(["assortment_check"]));
  form.set("client_ref", `shelf-${Date.now()}-${Math.random()}`);
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  for (let i = 0; i < photos; i++) form.append("photos", tinyPngBlob(), `p${i}.png`);
  const res = await apiFormRequest("/api/checkins", { cookie, form });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  trackCheckin(res.data.id);
  return res.data;
}

test.before(async () => {
  await startTestServer();
  rep = await createUser("sales_manager", { name: "Shelf Rep Anna" });
  repCookie = await loginAs(rep.email);
  otherRep = await createUser("sales_manager", { name: "Shelf Rep Boris" });
  otherCookie = await loginAs(otherRep.email);
  director = await createUser("sales_director");
  directorCookie = await loginAs(director.email);
  customer = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, lat: 40.18, lng: 44.51 });
  product = await createProduct({ name: `Shelf Test Oil 5W-30 ${Date.now()}`, unit: "4L" });
  await pool.query("UPDATE products SET brand = 'Castrol', image_path = 'shelf-test-front.jpg' WHERE id = $1", [product.id]);
});
test.after(async () => {
  await cleanupAll();
  await stopTestServer();
});

test("a check-in photo keeps the type the phone sent; an older phone that sends none still saves (type NULL = other)", async () => {
  const shop = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, lat: 40.18, lng: 44.51 });
  const typed = await checkin(repCookie, { photo_types: JSON.stringify(["shelf", "storefront", "bogus"]) }, 3, shop);
  const { rows } = await pool.query("SELECT photo_type FROM checkin_photos WHERE checkin_id = $1 ORDER BY id", [typed.id]);
  assert.deepEqual(rows.map((r) => r.photo_type), ["shelf", "storefront", null]);

  const old = await checkin(repCookie, {}, 1, shop);
  assert.equal(old.photo_count, 1);
  const { rows: oldRows } = await pool.query("SELECT photo_type FROM checkin_photos WHERE checkin_id = $1", [old.id]);
  assert.deepEqual(oldRows.map((r) => r.photo_type), [null]);
});

test("GET /api/shelf/:id: the latest shelf check (products with the catalogue photo, brands, competitors), earlier checks, shelf photos", async () => {
  // an earlier check by the other rep (back when the shop was his), then the rep's own newer one
  await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [customer.id, otherRep.id]);
  const older = await checkin(otherCookie, { brand_status: JSON.stringify({ castrol: ["unavailable"], competitors: ["mobil"] }), photo_types: JSON.stringify(["shelf"]) }, 1);
  await pool.query("UPDATE checkins SET timestamp = now() - interval '20 days' WHERE id = $1", [older.id]);
  await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [customer.id, rep.id]);
  const latest = await checkin(
    repCookie,
    {
      brand_status: JSON.stringify({ castrol: ["available"], lotos: ["unavailable"], competitors: ["motul"], competitor_packs: { motul: ["bottle", "drum"], shell: ["none"] } }),
      available_products: JSON.stringify([`CASTROL — ${product.name.toUpperCase()}`, "Unknown Brand — Mystery Oil", ` ${product.name.toLowerCase()} `, `Mobil — ${product.name}`]),
      photo_types: JSON.stringify(["shelf", "other"]),
    },
    2
  );

  const res = await apiRequest(`/api/shelf/${customer.id}`, { cookie: repCookie });
  assert.equal(res.status, 200);
  const page = res.data;
  assert.equal(page.customer.id, customer.id);
  assert.equal(page.check.id, latest.id);
  assert.equal(page.check.user_name, rep.name);
  assert.deepEqual(page.check.groups.castrol, ["available"]);
  assert.deepEqual(page.check.groups.lotos, ["unavailable"]);
  const motul = page.check.competitors.find((c) => c.key === "motul");
  assert.deepEqual(motul.packs, ["bottle", "drum"]);
  assert.deepEqual(page.check.competitors.find((c) => c.key === "shell").packs, ["none"]);
  // our product found in the catalogue whatever the case: its id, size and photo key; an unknown one keeps its text, no photo
  assert.equal(page.check.products.length, 4);
  assert.equal(page.check.products[0].product_id, product.id);
  assert.equal(page.check.products[0].unit, "4L");
  assert.equal(page.check.products[0].image_v, "shelf-test-front.jpg");
  assert.equal(page.check.products[1].product_id, null);
  assert.equal(page.check.products[1].name, "Mystery Oil");
  assert.equal(page.check.products[1].label, "Unknown Brand — Mystery Oil"); // the tile shows the brand too
  // a label without a brand matches the name alone; the same name under another brand is not our product
  assert.equal(page.check.products[2].product_id, product.id);
  assert.equal(page.check.products[3].product_id, null);
  // shelf data belongs to the shop (owner, 2026-12-13): the rep given the shop sees the previous rep's shelf check too, named
  assert.deepEqual(page.history.map((h) => [h.id, h.user_name]), [[latest.id, rep.name], [older.id, otherRep.name]]);
  // shelf photos only (not "other"), the previous rep's included, and every one listed also opens for him
  assert.deepEqual(page.photos.map((p) => p.checkin_id), [latest.id, older.id]);
  for (const p of page.photos) assert.equal((await photoStatus(p.id, repCookie)), 200, `shelf photo ${p.id}`);
  // ... and the earlier check opens by id
  const mineEarlier = await apiRequest(`/api/shelf/${customer.id}?checkin=${older.id}`, { cookie: repCookie });
  assert.equal(mineEarlier.status, 200);
  assert.equal(mineEarlier.data.check.user_name, otherRep.name);
  // the previous rep's other (not shelf) photos stay his: the new rep cannot open them
  const { rows: [otherPhoto] } = await pool.query("INSERT INTO checkin_photos (checkin_id, photo_path, photo_type) SELECT $1, photo_path, 'other' FROM checkin_photos WHERE checkin_id = $1 LIMIT 1 RETURNING id", [older.id]);
  try {
    assert.equal(await photoStatus(otherPhoto.id, repCookie), 403);
    // and the previous rep, no longer given the shop, cannot open the new rep's shelf photo (he took none of them)
    assert.equal(await photoStatus(page.photos[0].id, otherCookie), 403);
  } finally {
    await pool.query("DELETE FROM checkin_photos WHERE id = $1", [otherPhoto.id]);
  }

  // a director sees every check and every shelf photo, named
  const dir = await apiRequest(`/api/shelf/${customer.id}`, { cookie: directorCookie });
  assert.equal(dir.status, 200);
  assert.deepEqual(dir.data.history.map((h) => [h.id, h.user_name]), [[latest.id, rep.name], [older.id, otherRep.name]]);
  assert.deepEqual(dir.data.photos.map((p) => p.checkin_id), [latest.id, older.id]);

  // an earlier check opens on its own
  const earlier = await apiRequest(`/api/shelf/${customer.id}?checkin=${older.id}`, { cookie: directorCookie });
  assert.equal(earlier.status, 200);
  assert.equal(earlier.data.check.id, older.id);
  assert.deepEqual(earlier.data.check.groups.castrol, ["unavailable"]);
  assert.deepEqual(earlier.data.check.competitors, [{ key: "mobil", packs: [] }]);
});

test("GET /api/shelf/:id: a rep newly given a shop sees its whole shelf history and shelf photos, named", async () => {
  const third = await createUser("sales_manager");
  const thirdCookie = await loginAs(third.email);
  await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [customer.id, third.id]);
  try {
    const res = await apiRequest(`/api/shelf/${customer.id}`, { cookie: thirdCookie });
    assert.equal(res.status, 200);
    assert.ok(res.data.history.length >= 2);
    assert.ok(res.data.check.id != null && res.data.check.user_name);
    assert.ok(res.data.photos.length >= 2);
    for (const p of res.data.photos) assert.equal((await photoStatus(p.id, thirdCookie)), 200);
    for (const h of res.data.history) assert.equal((await apiRequest(`/api/shelf/${customer.id}?checkin=${h.id}`, { cookie: thirdCookie })).status, 200);
    // the card's Files sheet lists the same shelf photos, and no one else's other photo
    const files = await apiRequest(`/api/customers/${customer.id}/photos`, { cookie: thirdCookie });
    assert.equal(files.status, 200);
    const listed = new Set((files.data.photos ?? files.data).map((p) => p.id));
    for (const p of res.data.photos) assert.ok(listed.has(p.id), `shelf photo ${p.id} in Files`);
    const { rows: others } = await pool.query("SELECT cp.id FROM checkin_photos cp JOIN checkins ch ON ch.id = cp.checkin_id WHERE ch.customer_id = $1 AND cp.photo_type IS DISTINCT FROM 'shelf'", [customer.id]);
    assert.ok(others.length > 0);
    for (const { id } of others) assert.ok(!listed.has(id), `other photo ${id} not in Files`);
  } finally {
    await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [customer.id, rep.id]);
  }
});

test("GET /api/shelf/:id: another rep's customer answers 404 (not revealed), a check of another customer too, no login 401", async () => {
  const denied = await apiRequest(`/api/shelf/${customer.id}`, { cookie: otherCookie });
  assert.equal(denied.status, 404);
  const other = await createCustomer({ created_by: otherRep.id, assigned_manager_id: otherRep.id });
  const { rows } = await pool.query("SELECT id FROM checkins WHERE customer_id = $1 LIMIT 1", [customer.id]);
  const wrongCheck = await apiRequest(`/api/shelf/${other.id}?checkin=${rows[0].id}`, { cookie: otherCookie });
  assert.equal(wrongCheck.status, 404);
  const anon = await apiRequest(`/api/shelf/${customer.id}`);
  assert.equal(anon.status, 401);
});

test("GET /api/shelf/:id: a shop with no shelf check yet answers an empty page", async () => {
  const fresh = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  const res = await apiRequest(`/api/shelf/${fresh.id}`, { cookie: repCookie });
  assert.equal(res.status, 200);
  assert.equal(res.data.check, null);
  assert.deepEqual(res.data.history, []);
  assert.deepEqual(res.data.photos, []);
});
