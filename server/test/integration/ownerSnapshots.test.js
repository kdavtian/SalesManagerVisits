// Plan step D1c3 (docs/data-simplification-plan.md Phase D; owner decisions 2026-12-28):
//   "Rep on that day": a payment or a delivery is credited to the rep holding the customer's channel ON the payment / delivery day while
//   owner by channel is on, and keeps him when the channel moves later; anti-fraud reads the rep of the day. Switch off: the assigned rep,
//   exactly as before.
//   "Starts tomorrow": a channel given to another rep without a day starts TOMORROW; the rep who has it keeps today (check-ins, plan).
// It switches app_settings.channel_owner_live, which every request reads: an isolated file (test/isolated-tests.txt). Made-up names only.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, apiFormRequest, loginAs, giveChannel, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";
import { ownerOn, setOwnerLiveForTests } from "../../src/customers/owner.js";
import { repOnDay, snapshotDay } from "../../src/customers/ownerSnapshot.js";
import { mayReachCustomerRow } from "../../src/customers/customerAccess.js";
import { plannedForUsers } from "../../src/field/plannedCustomers.js";
import { recordByHand, changeCustomer } from "../../src/money/payments2/bankPayments.js";
import { recordCustomerDispute, cashWindowSql, cashGapRows } from "../../src/money/antiFraud.js";
import { dayAfter } from "../../src/team/channelArrangeRules.js";

const stamp = `${Date.now()}${process.pid}`.slice(-8);
const today = yerevanToday();
const day = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const CH = `ITSNAP H${stamp}`; // held by rep A, given to rep B during the tests
const CM = `ITSNAP M${stamp}`; // moved earlier: rep A until 3 days ago, rep B since
const CP = `ITSNAP P${stamp}`; // rep P's, who is paused later (and the channel closed)
const CG = `ITSNAP G${stamp}`; // rep C until 10 days ago, rep D since (the anti-fraud window)
const CU = `ITSNAP U${stamp}`; // nobody holds it: a give without a day starts today
const users = {};
const cookies = {};
const cust = {};
const staff = {};
let product;
let bankId;
const call = (who, p, method = "GET", body) => apiRequest(p, { method, cookie: cookies[who], body });
const setLive = (on) => setOwnerLiveForTests(on);
const asUser = (k) => ({ id: users[k].id, role: users[k].role });

async function packedOrder(customerId, total = 1000) {
  const { rows } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, discount_pct, discount_amd, approval_status, order_code, payment_method)
     VALUES ($1, $2, 'packed_stock_out', $3, 0, 0, 'not_required', $4, 'cash') RETURNING id`,
    [customerId, users.admin.id, total, `ITSNAP-${Date.now()}-${Math.random().toString(36).slice(2)}`]
  );
  trackOrder(rows[0].id);
  await pool.query(
    "INSERT INTO order_items (order_id, product_id, product_name, brand, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, $3, NULL, $4, 1, $4)",
    [rows[0].id, product.id, product.name, total]
  );
  return rows[0].id;
}
function deliver(orderId, amount) {
  const form = new FormData();
  form.append("signature", new Blob([Buffer.from("iVBORw0KGgo=", "base64")], { type: "image/png" }), "sig.png");
  form.append("amount_collected_amd", String(amount));
  form.append("payment_method", "cash");
  return apiFormRequest(`/api/delivery/orders/${orderId}/confirm`, { cookie: cookies.driver, form });
}
// an older proof of delivery (delivered on `on`, no payment yet): the accountant's "Create payment record" makes it
async function oldProof(customerId, on, amount = 3000) {
  const orderId = await packedOrder(customerId, amount);
  await pool.query("UPDATE orders SET status = 'delivered' WHERE id = $1", [orderId]);
  const { rows } = await pool.query(
    `INSERT INTO pod_records (order_id, driver_id, driver_name_snapshot, signature_path, order_amount_amd, amount_collected_amd, payment_method, delivered_at)
     VALUES ($1, $2, 'ITSNAP driver', 'signatures/x.png', $3, $3, 'cash', ($4::date + time '12:00') AT TIME ZONE 'Asia/Yerevan') RETURNING id`,
    [orderId, users.driver.id, amount, on]
  );
  return rows[0].id;
}
const repOfPayment = async (id) => (await pool.query("SELECT sales_manager_id FROM payments WHERE id = $1", [id])).rows[0].sales_manager_id;
const byHand = async (k, onDay, amount) => {
  const out = await recordByHand(pool, asUser("accountant"), { customer_id: cust[k].id, amount, day: onDay, account_id: bankId, separate: true });
  assert.ok(out.payment, JSON.stringify(out));
  return out.payment;
};
// the anti-fraud cash-gap window (antiFraud.js cashWindowSql): the rep each cash delivery of this customer counts for
const cashWindowReps = async (live, customerId) =>
  (await pool.query(`WITH win AS (${cashWindowSql(live)}) SELECT rep_id FROM win WHERE customer_id = $1`, [customerId])).rows.map((r) => r.rep_id);
const disputeRep = async (k) => {
  await pool.query("DELETE FROM fraud_alerts WHERE customer_id = $1 AND kind = 'customer_dispute'", [cust[k].id]);
  const out = await recordCustomerDispute({ customerId: cust[k].id, note: "ITSNAP" });
  return (await pool.query("SELECT rep_id FROM fraud_alerts WHERE id = $1", [out.id])).rows[0].rep_id;
};

test.before(async () => {
  await startTestServer();
  for (const role of ["admin", "accountant"]) {
    users[role] = await createUser(role, { name: `ITSNAP ${role} ${stamp}` });
    cookies[role] = await loginAs(users[role].email);
  }
  users.driver = await createUser("delivery_manager", { name: `ITSNAP driver ${stamp}` });
  cookies.driver = await loginAs(users.driver.email);
  for (const k of ["repA", "repB", "repOld", "repP", "repC", "repD", "repE"]) {
    users[k] = await createUser("sales_manager", { name: `ITSNAP ${k} ${stamp}` });
    cookies[k] = await loginAs(users[k].email);
  }
  ({ staffId: staff.repA } = await giveChannel(users.repA.id, CH));
  ({ staffId: staff.repB } = await giveChannel(users.repB.id, CM, day(-2)));
  await giveChannel(users.repA.id, CM, "2000-01-01", day(-3));
  // the assigned rep (the old field) is a third rep everywhere: off and on credit different people
  cust.h = await createCustomer({ name: `ITSNAP h ${stamp}`, sales_channel: CH, created_by: users.admin.id, assigned_manager_id: users.repOld.id });
  cust.m = await createCustomer({ name: `ITSNAP m ${stamp}`, sales_channel: CM, created_by: users.admin.id, assigned_manager_id: users.repOld.id });
  cust.none = await createCustomer({ name: `ITSNAP none ${stamp}`, sales_channel: "", created_by: users.admin.id, assigned_manager_id: users.repOld.id });
  cust.orphan = await createCustomer({ name: `ITSNAP orphan ${stamp}`, sales_channel: "", created_by: users.admin.id });
  await pool.query("UPDATE customers SET assigned_manager_id = NULL WHERE id = $1", [cust.orphan.id]);
  cust.orphan.assigned_manager_id = null;
  ({ staffId: staff.repP } = await giveChannel(users.repP.id, CP, day(-20)));
  cust.p = await createCustomer({ name: `ITSNAP p ${stamp}`, sales_channel: CP, created_by: users.admin.id, assigned_manager_id: users.repOld.id });
  ({ staffId: staff.repC } = await giveChannel(users.repC.id, CG, "2000-01-01", day(-10)));
  ({ staffId: staff.repD } = await giveChannel(users.repD.id, CG, day(-9)));
  cust.g = await createCustomer({ name: `ITSNAP g ${stamp}`, sales_channel: CG, created_by: users.admin.id, assigned_manager_id: users.repE.id });
  product = await createProduct();
  bankId = (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'bank') RETURNING id", [`ITSNAP Bank ${stamp}`])).rows[0].id;
  await setLive(false);
});

test.after(async () => {
  try {
    await setLive(false).catch(() => {});
    const ids = Object.values(cust).map((c) => c.id);
    const pays = (await pool.query("SELECT id FROM payments WHERE customer_id = ANY($1)", [ids])).rows.map((r) => r.id);
    await pool.query("DELETE FROM fraud_alerts WHERE customer_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM customer_payments WHERE customer_id = ANY($1) OR legacy_payment_id = ANY($2)", [ids, pays]);
    await pool.query("DELETE FROM cash_entries WHERE account_id = $1", [bankId]);
    await pool.query("DELETE FROM cash_accounts WHERE id = $1 OR auto_for_user_id = ANY($2)", [bankId, Object.values(users).map((u) => u.id)]);
    await pool.query("UPDATE pod_records SET payment_id = NULL WHERE payment_id = ANY($1)", [pays]);
    await pool.query("DELETE FROM payment_status_history WHERE payment_id = ANY($1)", [pays]);
    await pool.query("DELETE FROM payments WHERE id = ANY($1)", [pays]);
    await pool.query("DELETE FROM customer_files WHERE customer_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM signed_acts WHERE customer_id = ANY($1)", [ids]).catch(() => {});
    await pool.query("DELETE FROM pod_records WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ANY($1))", [ids]);
    await pool.query("DELETE FROM order_status_history WHERE order_id IN (SELECT id FROM orders WHERE customer_id = ANY($1))", [ids]);
    await pool.query("DELETE FROM visit_plans WHERE user_id = ANY($1)", [[users.repA.id, users.repB.id]]);
    await pool.query("DELETE FROM sales_channel_changes WHERE created_by = $1", [users.admin.id]);
    await pool.query("DELETE FROM staff_change_log WHERE staff_id = ANY($1)", [Object.values(staff)]).catch(() => {});
    await pool.query("DELETE FROM staff_assignments WHERE channel_code = ANY($1)", [[CH, CM, CP, CG, CU]]);
    await pool.query("DELETE FROM sales_channels WHERE code = $1", [CU]);
    await cleanupAll();
  } finally {
    await stopTestServer();
  }
});

test("snapshotDay: a day stays, a timestamp is its Yerevan day", () => {
  assert.equal(snapshotDay("2026-12-20"), "2026-12-20");
  assert.equal(snapshotDay(new Date("2026-12-20T21:30:00Z")), "2026-12-21", "01:30 in Yerevan is the next day");
  assert.equal(dayAfter("2026-12-31"), "2027-01-01");
});

test("switch off: every snapshot is the assigned rep, as before D1c", async () => {
  await setLive(false);
  assert.equal(await repOnDay(pool, cust.h, today), users.repOld.id);
  assert.equal((await byHand("h", today, 1111)).sales_manager_id, users.repOld.id, "bank payment typed by hand");
  assert.equal((await byHand("none", today, 1112)).sales_manager_id, users.repOld.id, "no channel: still the assigned rep");
  // a delivery today: the driver's cash is credited to the assigned rep
  const orderId = await packedOrder(cust.h.id, 2000);
  const res = await deliver(orderId, 2000);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(await repOfPayment(res.data.payment_id), users.repOld.id);
  // an older proof, made a payment by the accountant
  const pod = await oldProof(cust.m.id, day(-5));
  const made = await call("accountant", `/api/delivery/pod-records/${pod}/create-payment`, "POST");
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.equal(await repOfPayment(made.data.payment_id), users.repOld.id);
  // anti-fraud: a customer's complaint (the cash-gap window off: the anti-fraud test below)
  assert.equal(await disputeRep("m"), users.repOld.id);
  assert.equal(await disputeRep("none"), users.repOld.id);
});

test("switch on: a payment or a delivery on day D credits the holder on D", async () => {
  await setLive(true);
  // today: rep A holds H; rep B holds M since 2 days ago, rep A had it before
  assert.equal((await byHand("h", today, 2221)).sales_manager_id, users.repA.id);
  assert.equal((await byHand("m", today, 2222)).sales_manager_id, users.repB.id);
  assert.equal((await byHand("m", day(-5), 2223)).sales_manager_id, users.repA.id, "a payment dated 5 days ago: the holder then");
  const orderId = await packedOrder(cust.h.id, 2500);
  const res = await deliver(orderId, 2500);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(await repOfPayment(res.data.payment_id), users.repA.id, "delivered today: today's holder");
  const pod = await oldProof(cust.m.id, day(-6));
  const made = await call("accountant", `/api/delivery/pod-records/${pod}/create-payment`, "POST");
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.equal(await repOfPayment(made.data.payment_id), users.repA.id, "delivered 6 days ago: the holder on the delivery day, not today's");
  // a bank payment moved to another customer: that customer's rep on the PAYMENT day
  const p = await byHand("h", day(-5), 2224);
  const moved = await changeCustomer(pool, asUser("accountant"), p.id, { customer_id: cust.m.id, reason: "ITSNAP wrong shop" });
  assert.equal(moved.payment?.sales_manager_id, users.repA.id, JSON.stringify(moved));
});

test("switch on: a customer with no channel keeps its assigned rep, and with none either, nobody (as today)", async () => {
  await setLive(true);
  assert.equal(await repOnDay(pool, cust.none, today), users.repOld.id, "no channel: the assigned rep, as today");
  assert.equal((await byHand("none", today, 3331)).sales_manager_id, users.repOld.id);
  assert.equal(await disputeRep("none"), users.repOld.id);
  // no channel and no assigned rep: nobody
  assert.equal(await repOnDay(pool, cust.orphan, today), null);
  assert.equal((await byHand("orphan", today, 3332)).sales_manager_id, null, "the payment names no rep");
  const orderId = await packedOrder(cust.orphan.id, 3000);
  const res = await deliver(orderId, 3000);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(await repOfPayment(res.data.payment_id), users.driver.id, "no rep: the driver who collected it, as before");
  assert.equal(await disputeRep("orphan"), null);
});

test("switch on: a past day keeps its rep after he was paused and the channel closed (dated periods only)", async () => {
  await setLive(true);
  // rep P held channel CP on day -5 and since; now his login is paused, his Staff record inactive and the channel closed
  await pool.query("UPDATE users SET status = 'paused' WHERE id = $1", [users.repP.id]);
  await pool.query("UPDATE staff_members SET active = false WHERE id = $1", [staff.repP]);
  await pool.query("UPDATE sales_channels SET active = false WHERE code = $1", [CP]);
  assert.equal(await ownerOn(pool, cust.p.id, day(-5)), null, "visibility's rule: nobody now");
  assert.equal((await byHand("p", day(-5), 7771)).sales_manager_id, users.repP.id, "the payment of day -5 credits rep P");
  // not employed that day (left before it): the assigned rep instead
  await pool.query("UPDATE staff_members SET end_date = $2 WHERE id = $1", [staff.repP, day(-6)]);
  assert.equal((await byHand("p", day(-5), 7772)).sales_manager_id, users.repOld.id, "his employment ended before: the assigned rep");
});

test("switch on: anti-fraud cash gap, channel moved mid-window from rep C to rep D: each counts his own deliveries and payments", async () => {
  // G: rep C until 10 days ago, rep D since; a 100,000 cash delivery each, rep D recorded 100,000 (rep C nothing)
  for (const [n, k] of [[-15, "g1"], [-5, "g2"]]) {
    const orderId = await packedOrder(cust.g.id, 100000);
    await pool.query("UPDATE orders SET status = 'delivered', payment_term_days = 0 WHERE id = $1", [orderId]);
    await pool.query(
      `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by, changed_at)
       VALUES ($1, 'packed_stock_out', 'delivered', $4, $2, ($3::date + time '12:00') AT TIME ZONE 'Asia/Yerevan')`,
      [orderId, users.driver.id, day(n), `ITSNAP ${k}`]
    );
  }
  await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
     VALUES ($1, 'ITSNAP g', 100000, ($2::date + time '12:00') AT TIME ZONE 'Asia/Yerevan', $3, 'ITSNAP repD', 'approved', $3, $3)`,
    [cust.g.id, day(-5), users.repD.id]
  );
  const of = (rows, id) => rows.filter((r) => r.rep_id === id).map((r) => [Number(r.expected), Number(r.recorded)]);
  await setLive(true);
  const on = await cashGapRows(pool, 0);
  assert.deepEqual(of(on, users.repC.id), [[100000, 0]], "rep C: his delivery, nothing recorded");
  assert.deepEqual(of(on, users.repD.id), [[100000, 100000]], "rep D: his delivery and his payment");
  await setLive(false);
  const off = await cashGapRows(pool, 0);
  assert.deepEqual(of(off, users.repE.id), [[200000, 100000]], "off: the assigned rep has both, as today");
  assert.deepEqual(of(off, users.repC.id), []);
});

test("switch on: anti-fraud reads the rep of the day", async () => {
  await setLive(true);
  // the older proof of M (delivered 5 and 6 days ago, inside the 3-30 day window): rep A then, rep B today
  const orderId = await packedOrder(cust.m.id, 4000);
  await pool.query("UPDATE orders SET status = 'delivered', payment_term_days = 0 WHERE id = $1", [orderId]); // a cash-term order
  await pool.query(
    `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by, changed_at)
     VALUES ($1, 'packed_stock_out', 'delivered', 'ITSNAP', $2, ($3::date + time '12:00') AT TIME ZONE 'Asia/Yerevan')`,
    [orderId, users.driver.id, day(-5)]
  );
  assert.deepEqual(await cashWindowReps(true, cust.m.id), [users.repA.id], "the delivery counts for the rep who held M on its day");
  assert.deepEqual(await cashWindowReps(false, cust.m.id), [users.repOld.id], "off: the assigned rep");
  assert.deepEqual(await cashWindowReps(true, cust.orphan.id), [], "nobody's customer counts for nobody");
  assert.equal(await disputeRep("m"), users.repB.id, "a complaint today: today's holder");
});

test("a give at 14:00 today: the old rep keeps today, the new rep starts tomorrow; old snapshots never move", async () => {
  await setLive(true);
  const { rows: [chRow] } = await pool.query("SELECT id FROM sales_channels WHERE code = $1", [CH]);
  const before = await byHand("h", today, 5551);
  assert.equal(before.sales_manager_id, users.repA.id);
  // rep A's plan today has H
  await pool.query("INSERT INTO visit_plans (user_id, plan_date, customer_ids, status, created_by) VALUES ($1, $2, $3, 'approved', $1)", [users.repA.id, today, [cust.h.id]]);
  // no day sent: tomorrow
  const give = await call("admin", `/api/channels/${chRow.id}/give`, "POST", { staff_id: staff.repB });
  assert.equal(give.status, 201, JSON.stringify(give.data));
  const { rows: periods } = await pool.query(
    "SELECT staff_id, from_date::text AS from_date, to_date::text AS to_date FROM staff_assignments WHERE channel_code = $1 ORDER BY from_date",
    [CH]
  );
  assert.deepEqual(periods.map((r) => [r.staff_id, r.from_date, r.to_date]), [[staff.repA, "2000-01-01", today], [staff.repB, day(1), null]]);
  assert.equal(await ownerOn(pool, cust.h.id, today), users.repA.id, "today is still rep A's");
  assert.equal(await ownerOn(pool, cust.h.id, day(1)), users.repB.id, "tomorrow rep B's");
  // rep A can still open and check in at H today; rep B cannot yet
  assert.equal((await call("repA", `/api/customers/${cust.h.id}`)).status, 200);
  assert.equal((await call("repB", `/api/customers/${cust.h.id}`)).status, 404);
  assert.equal(await mayReachCustomerRow(asUser("repA"), cust.h), true, "check-in guard: rep A");
  assert.equal(await mayReachCustomerRow(asUser("repB"), cust.h), false, "check-in guard: rep B");
  // H stays in rep A's planned customers today (the 75 % pay rule counts it)
  const planned = await plannedForUsers([users.repA.id], today);
  assert.deepEqual(planned.get(users.repA.id).ids, [cust.h.id]);
  // money of today still goes to rep A; the earlier payment keeps him for good
  assert.equal((await byHand("h", today, 5552)).sales_manager_id, users.repA.id);
  assert.equal(await repOnDay(pool, cust.h, day(1)), users.repB.id, "a payment dated tomorrow would be rep B's");
  assert.equal((await pool.query("SELECT sales_manager_id FROM customer_payments WHERE id = $1", [before.id])).rows[0].sales_manager_id, users.repA.id);
  // today chosen explicitly still works (the arranger's deliberate choice), and a day before today needs a reason
  const back = await call("admin", `/api/channels/${chRow.id}/give`, "POST", { staff_id: staff.repA, from: day(-1) });
  assert.equal(back.status, 400);
  assert.equal(back.data.code, "reason_required");
});

test("a channel nobody holds today, given without a day: from TODAY (else today would belong to nobody)", async () => {
  const { rows: [u] } = await pool.query("INSERT INTO sales_channels (code, name, active, display_order) VALUES ($1, $1, true, 9503) RETURNING id", [CU]);
  // held until yesterday by rep A: nobody today
  await pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date, to_date) VALUES ($1, $2, '2000-01-01', $3)", [staff.repA, CU, day(-1)]);
  const give = await call("admin", `/api/channels/${u.id}/give`, "POST", { staff_id: staff.repB });
  assert.equal(give.status, 201, JSON.stringify(give.data));
  const { rows } = await pool.query("SELECT from_date::text AS d FROM staff_assignments WHERE channel_code = $1 AND staff_id = $2", [CU, staff.repB]);
  assert.deepEqual(rows.map((r) => r.d), [today]);
  // the Staff screen's list says which channels are held today (its "from tomorrow" default and hint)
  const list = (await call("admin", "/api/sales-channels?held=1")).data;
  assert.equal(list.find((c) => c.code === CU)?.held_today, true, "now held by rep B");
  assert.equal(list.find((c) => c.code === CP)?.held_today, true);
  assert.equal("held_today" in ((await call("admin", "/api/sales-channels")).data[0] ?? {}), false, "only when asked");
});

test("switch off again: visibility and new payments follow the assigned rep, whoever holds the channel", async () => {
  await setLive(false);
  // off, visibility is the assigned rep: neither A nor B, whoever holds H
  assert.equal(await mayReachCustomerRow(asUser("repA"), cust.h), false);
  assert.equal(await mayReachCustomerRow(asUser("repOld"), cust.h), true);
  assert.equal((await byHand("h", today, 6661)).sales_manager_id, users.repOld.id);
});
