// Improvement plan 1.4 (owner, 2026-11-29): a visit the app accepted under the GPS-error forgiveness (up to 100 m) is saved as "at the
// customer" (within_range = true) -- bonus points, fuel km, "End visit", the dashboard and the rep's result screen read that flag. The raw
// distance stays saved. The pin-move re-measure follows the same rule; the Pin review keeps judging by the raw distance.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiFormRequest, apiRequest, loginAs, trackCheckin } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const PIN = { lat: 40.18, lng: 44.51 };
const NORTH_150M = PIN.lat + 150 / 111195; // about 150 m north of the pin
let rep, repCookie, adminCookie, customer, oldRadius, oldEnabled;

async function checkin(cookie, { lat, accuracy }) {
  const form = new FormData();
  form.set("customer_id", String(customer.id));
  form.set("lat", String(lat));
  form.set("lng", String(PIN.lng));
  form.set("outcomes", JSON.stringify(["other"]));
  form.set("note", "test visit");
  if (accuracy !== undefined) form.set("accuracy_m", String(accuracy));
  const res = await apiFormRequest("/api/checkins", { form, cookie });
  if (res.status === 201) trackCheckin(res.data.id);
  return res;
}

test.before(async () => {
  await startTestServer();
  rep = await createUser("sales_manager");
  repCookie = await loginAs(rep.email);
  const admin = await createUser("admin");
  adminCookie = await loginAs(admin.email);
  customer = await createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, ...PIN });
  ({ rows: [{ checkin_radius_meters: oldRadius, checkin_allowance_enabled: oldEnabled }] } = await pool.query("SELECT checkin_radius_meters, checkin_allowance_enabled FROM app_settings WHERE id = 1"));
  await pool.query("UPDATE app_settings SET checkin_radius_meters = 100, checkin_allowance_enabled = true WHERE id = 1");
});
test.after(async () => {
  await pool.query("UPDATE app_settings SET checkin_radius_meters = $1, checkin_allowance_enabled = $2 WHERE id = 1", [oldRadius, oldEnabled]);
  await cleanupAll();
  await stopTestServer();
});

test("150 m away with 80 m GPS error: accepted AND saved as at the customer; the raw distance is kept", async () => {
  const r = await checkin(repCookie, { lat: NORTH_150M, accuracy: 80 });
  assert.equal(r.status, 201);
  assert.equal(r.data.within_range, true, "the result screen shows the green tick, not the '!' warning");
  assert.ok(Math.abs(r.data.distance_meters - 150) < 2, `raw distance kept for audit (${r.data.distance_meters})`);
  const open = await apiRequest(`/api/checkins/open?customer_id=${customer.id}`, { cookie: repCookie });
  assert.equal(open.data?.id, r.data.id, "'End visit' is offered for it");
});

test("150 m away with 20 m GPS error: the rep is refused, as before", async () => {
  const r = await checkin(repCookie, { lat: NORTH_150M, accuracy: 20 });
  assert.equal(r.status, 422);
  assert.equal(r.data.code, "checkin_too_far");
});

test("management checking in from far away is still saved as not at the customer", async () => {
  const r = await checkin(adminCookie, { lat: PIN.lat + 500 / 111195, accuracy: 20 });
  assert.equal(r.status, 201);
  assert.equal(r.data.within_range, false);
});

test("moving the pin re-measures with the same forgiveness; the raw distance follows the pin", async () => {
  const { rows: [row] } = await pool.query(
    "INSERT INTO checkins (customer_id, user_id, lat, lng, distance_meters, within_range, accuracy_m) VALUES ($1, $2, $3, $4, 0, true, 60) RETURNING id",
    [customer.id, rep.id, PIN.lat, PIN.lng]
  );
  trackCheckin(row.id);
  // the pin moves 140 m: 140 - 60 forgiven = 80 m <= 100 -> still at the customer
  await pool.query("UPDATE customers SET lat = $2 WHERE id = $1", [customer.id, PIN.lat + 140 / 111195]);
  let { rows: [after] } = await pool.query("SELECT distance_meters, within_range FROM checkins WHERE id = $1", [row.id]);
  assert.ok(Math.abs(after.distance_meters - 140) < 2);
  assert.equal(after.within_range, true);
  // 200 m: 200 - 60 = 140 m > 100 -> away
  await pool.query("UPDATE customers SET lat = $2 WHERE id = $1", [customer.id, PIN.lat + 200 / 111195]);
  ({ rows: [after] } = await pool.query("SELECT distance_meters, within_range FROM checkins WHERE id = $1", [row.id]));
  assert.equal(after.within_range, false);
  await pool.query("UPDATE customers SET lat = $2 WHERE id = $1", [customer.id, PIN.lat]);
});

test("Pin review still counts accepted-but-far visits (raw distance over the allowance) as evidence the pin is wrong", async () => {
  const spot = PIN.lat + 150 / 111195;
  await pool.query("UPDATE customers SET pin_set_at = now() - interval '1 day' WHERE id = $1", [customer.id]); // the pin moves above reset the evidence clock
  for (const minutesAgo of [60, 30]) {
    const { rows: [row] } = await pool.query(
      `INSERT INTO checkins (customer_id, user_id, lat, lng, distance_meters, within_range, accuracy_m, timestamp)
       VALUES ($1, $2, $3, $4, 150, true, 60, now() - ($5 || ' minutes')::interval) RETURNING id`,
      [customer.id, rep.id, spot, PIN.lng, minutesAgo]
    );
    trackCheckin(row.id);
  }
  const { buildPinReview } = await import("../../src/customers/pinReview.js");
  const list = await buildPinReview(customer.id);
  assert.equal(list.length, 1, "flagged although both visits are within_range now");
});
