// Plan D1c4 (reach), money/lateMoney.js: money a rep collected while the customer was his, sent by the phone after the hand-over. It is taken
// (pending, in his name, the approver told whose customer it is) only when he was the customer's rep on that day (owner, 2026-12-30); otherwise it is refused and the office is told once, however often the phone retries --
// and when the same item comes again after the office recorded the money by hand, it is never written twice. With "owner by channel" off (his = the assigned rep,
// dated since migration 284) and on (his = the channel he held that day). It switches a company-wide setting: an isolated file
// (test/isolated-tests.txt). Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, apiFormRequest, loginAs, giveChannel, trackCheckin, trackHandoff, trackOrder, trackPayment } from "./helpers.js";
import { pool, inTransaction } from "../../src/db/pool.js";
import { setOwnerLiveForTests } from "../../src/customers/owner.js";
import { setCustomerChannel } from "../../src/customers/channelHistory.js";
import { LATE_DAYS, NOTICES_A_DAY, takeOfficePayment } from "../../src/money/lateMoney.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";
import { addDays } from "../../src/utils/periodWindows.js";

const stamp = `${Date.now()}${process.pid}`.slice(-8);
const CA = `ITLATE A${stamp}`;
const CB = `ITLATE B${stamp}`;
const today = yerevanToday();
const ago = (n) => addDays(today, -n);
const users = {};
const cookies = {};
let product;
let n = 0;
const ref = () => `itlate-${stamp}-${(n += 1)}`;
const call = (who, path, method = "GET", body) => apiRequest(path, { method, cookie: cookies[who], body });

test.before(async () => {
  await startTestServer();
  for (const [key, role] of Object.entries({ repA: "sales_manager", repB: "sales_manager", director: "sales_director", accountant: "accountant", ceo: "ceo" })) {
    users[key] = await createUser(role, { name: `ITLATE ${key}` });
    cookies[key] = await loginAs(users[key].email);
  }
  await giveChannel(users.repA.id, CA);
  await giveChannel(users.repB.id, CB);
  product = await createProduct({ name: `ITLATE oil ${stamp}` });
});
test.after(async () => {
  await setOwnerLiveForTests(false);
  await cleanupAll();
  await stopTestServer();
});

// every test starts with the day's notices unused (NOTICES_A_DAY); an audit line cannot be changed otherwise
test.beforeEach(async () => {
  const c = await pool.connect();
  try {
    await c.query("SET session_replication_role = replica");
    await c.query("UPDATE audit_log SET at = at - interval '1 day' WHERE action = 'money_refused'");
  } finally {
    await c.query("RESET session_replication_role").catch(() => {});
    c.release();
  }
});

/** Rep A's customer for years that went to rep B `daysAgo` days ago. */
async function movedShop(live, daysAgo) {
  const c = await createCustomer({ created_by: users.director.id, assigned_manager_id: users.repA.id, sales_channel: CA, name: `ITLATE shop ${stamp} ${(n += 1)}` });
  await pool.query("UPDATE customer_channel_history SET from_date = '2020-01-01' WHERE customer_id = $1", [c.id]);
  if (live) await inTransaction((db) => setCustomerChannel(db, { customerId: c.id, channelCode: CB, fromDate: ago(daysAgo), actor: users.director }));
  else {
    await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [c.id, users.repB.id]);
    await pool.query("UPDATE customer_manager_changes SET changed_at = ($2::date + time '12:00') AT TIME ZONE 'Asia/Yerevan' WHERE customer_id = $1", [c.id, ago(daysAgo)]);
  }
  return c;
}
async function pay(who, customerId, day, extra = {}) {
  const r = await call(who, "/api/payments", "POST", { customer_id: customerId, amount_amd: 5000 + (n += 1), payment_date: day, confirm_duplicate: true, client_ref: ref(), ...extra });
  if (r.status === 201) trackPayment(r.data.id);
  return r;
}
async function visit(who, customerId, { captured = null, amount = null, clientRef = ref(), delivered = null, brands = null } = {}) {
  const form = new FormData();
  form.set("customer_id", String(customerId));
  form.set("lat", "40.18");
  form.set("lng", "44.51");
  form.set("client_ref", clientRef);
  const outcomes = [];
  if (amount !== null) {
    outcomes.push("payment_collected");
    form.set("amount_collected_amd", String(amount));
  }
  if (delivered) {
    outcomes.push("customer_unavailable");
    form.set("delivered_order_ids", JSON.stringify(delivered));
  }
  if (brands) {
    outcomes.push("assortment_check");
    form.set("brand_status", JSON.stringify(brands));
  }
  if (!outcomes.length) outcomes.push("follow_up_required");
  form.set("outcomes", JSON.stringify(outcomes));
  if (captured) form.set("captured_at", captured);
  const r = await apiFormRequest("/api/checkins", { form, cookie: cookies[who] });
  if (r.status === 201) {
    trackCheckin(r.data.id);
    (await pool.query("SELECT id FROM payments WHERE client_ref = $1", [`checkin-${r.data.id}`])).rows.forEach((p) => trackPayment(p.id));
  }
  return r;
}
const told = async (customer) =>
  (await pool.query("SELECT user_id, body, url FROM notifications WHERE type = 'money_refused' AND body LIKE '%' || $1 || '%' AND user_id = ANY($2) ORDER BY id", [customer.name, Object.values(users).map((u) => u.id)])).rows;
const paymentsOf = async (customer) => (await pool.query("SELECT id, created_by, amount_amd::float8 AS amount, late, customer_confirmation FROM payments WHERE customer_id = $1 ORDER BY id", [customer.id])).rows;
const giveBack = (live, c) =>
  live ? pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [c.id, CA]) : pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [c.id, users.repA.id]);
const settled = async (customer) => (await pool.query("SELECT after FROM audit_log WHERE action = 'money_settled' AND label = $1 ORDER BY id", [customer.name])).rows.map((r) => r.after);
const audited = async (customer) => (await pool.query("SELECT user_id, area, amount_amd::float8 AS amount, after FROM audit_log WHERE action = 'money_refused' AND label = $1 ORDER BY id", [customer.name])).rows;
const at = (day) => new Date(`${day}T10:00:00+04:00`).toISOString(); // 10:00 in Yerevan

for (const live of [false, true]) {
  const suite = (name, fn) =>
    test(`owner by channel ${live ? "ON" : "OFF"}: ${name}`, async () => {
      await setOwnerLiveForTests(live);
      await fn();
    });

  suite("a payment of a day he was the rep is taken: pending, in his name, and the approver sees whose customer it is now", async () => {
    const c = await movedShop(live, 1);
    const r = await pay("repA", c.id, ago(2));
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.deepEqual([r.data.status, r.data.sales_manager_id, r.data.current_holder_id, r.data.late, r.data.late_rep_name], ["pending", users.repA.id, users.repA.id, true, null]);
    const mark = (p) => [p.late, p.late_rep_name];
    const marked = [true, users.repB.name];
    assert.deepEqual(mark((await call("accountant", `/api/payments/${r.data.id}`)).data), marked);
    const card = (await call("accountant", `/api/requests/payment/${r.data.id}`)).data;
    assert.deepEqual([...mark(card.details), yerevanToday(new Date(card.requested_at))], [...marked, today], "and the day it was entered: the payment's date is only what the rep typed");
    // where payments are approved in bulk: the list, and the hand-over's rows
    const listed = (await call("accountant", `/api/payments?customer_id=${c.id}`)).data.rows;
    assert.deepEqual(listed.map(mark), [marked]);
    assert.equal((await call("repA", "/api/cash-handoffs/available")).data.payments.find((p) => p.id === r.data.id).late, true);
    const handoff = await call("repA", "/api/cash-handoffs", "POST", { to_user_id: users.director.id, payment_ids: [r.data.id] });
    assert.equal(handoff.status, 201, JSON.stringify(handoff.data));
    trackHandoff(handoff.data.id);
    assert.deepEqual((await call("director", `/api/cash-handoffs/${handoff.data.id}`)).data.payments.map((p) => p.late), [true]);
    const { rows: pushes } = await pool.query("SELECT body FROM notifications WHERE type = 'payment_submitted' AND user_id = $1 AND url LIKE '%/' || $2::text", [users.accountant.id, r.data.id]);
    assert.match(pushes[0]?.body ?? "", new RegExp(`${users.repB.name}-ինն է.*Մուտքագրվել է ${today.split("-").reverse().join("-")}`));
    // the collector sees his payment and that it is marked, not whose the customer is
    const own = await call("repA", `/api/payments/${r.data.id}`);
    assert.deepEqual([own.status, ...mark(own.data)], [200, true, null]);
    assert.deepEqual((await call("repA", `/api/payments?customer_id=${c.id}`)).data.rows.map(mark), [[true, null]]);
    // an ordinary payment says nothing
    assert.equal((await call("accountant", `/api/payments/${(await pay("repB", c.id, today)).data.id}`)).data.late, false);
    assert.deepEqual([(await told(c)).length, (await audited(c)).length], [0, 0]);
  });

  suite("it opens nothing else: the card, the balance, orders and a visit now stay closed, and the slip prints no debt", async () => {
    const c = await movedShop(live, 1);
    const paid = await pay("repA", c.id, ago(2));
    assert.equal(paid.status, 201);
    for (const path of ["", "/debt-statement", "/credit-status", "/sign-statement", "/payments-received"]) assert.equal((await call("repA", `/api/customers/${c.id}${path}`)).status, 404, path);
    assert.equal((await call("repA", "/api/orders", "POST", { customer_id: c.id, items: [{ product_id: product.id, quantity: 1 }], payment_method: "cash" })).status, 403);
    assert.equal((await visit("repA", c.id)).status, 403, "a visit made now");
    const { createPaymentSlip } = await import("../../src/orders/signedActs.js");
    const asks = async (hideBalance) => {
      const sql = [];
      const db = { query: (text, params) => (sql.push(String(text)), pool.query(text, params)) };
      await createPaymentSlip({ paymentId: paid.data.id, customerId: c.id, amountAmd: 1000, signerId: users.repA.id, hideBalance, db });
      return sql.some((s) => /debt|erp_customer_data/i.test(s));
    };
    assert.equal(await asks(false), true, "an ordinary slip reads the balance");
    assert.equal(await asks(true), false, "a late one does not");
    await pool.query("DELETE FROM customer_files WHERE customer_id = $1", [c.id]);
  });

  suite("a day he was not the rep, or too long ago, is refused and the office is told once, however often the phone retries", async () => {
    const c = await movedShop(live, 3);
    const clientRef = ref();
    for (let i = 0; i < 3; i += 1) {
      const r = await pay("repA", c.id, ago(1), { amount_amd: 41000, client_ref: clientRef });
      assert.equal(r.status, 403);
      assert.equal(r.data.code, "customer_not_assigned");
    }
    const notices = await told(c);
    assert.deepEqual(notices.map((x) => x.user_id).sort(), [users.accountant.id, users.director.id].sort(), "the accountant and the sales director, once each");
    for (const part of [users.repA.name, c.name, "41,000", ago(1).split("-").reverse().join("-")]) assert.ok(notices[0].body.includes(part), `${part} in: ${notices[0].body}`);
    assert.equal(notices[0].url, `/#/customers/${c.id}`);
    assert.deepEqual(await audited(c), [{ user_id: users.repA.id, area: "money", amount: 41000, after: { customer_id: c.id, date: ago(1), source: "payment" } }]);
    // another piece of money is another notice
    assert.equal((await pay("repA", c.id, ago(1), { amount_amd: 42000 })).status, 403);
    assert.deepEqual([(await told(c)).length, (await audited(c)).length], [4, 2]);
    // his days, but longer ago than a phone keeps a save
    const old = await movedShop(live, LATE_DAYS + 5);
    assert.equal((await pay("repA", old.id, ago(LATE_DAYS + 6))).status, 403);
    const edge = await movedShop(live, 1);
    assert.equal((await pay("repA", edge.id, ago(LATE_DAYS))).status, 201, "the last day that counts");
    assert.equal((await pay("repA", edge.id, ago(LATE_DAYS + 1))).status, 403);
    // a customer that was never his, and a day still to come
    const never = await createCustomer({ created_by: users.director.id, assigned_manager_id: users.repB.id, sales_channel: CB });
    assert.equal((await pay("repA", never.id, ago(1))).status, 403);
    assert.equal((await pay("repA", edge.id, addDays(today, 1))).status, 403);
    // the office records it in his name
    const byOffice = await pay("accountant", c.id, ago(1), { sales_manager_id: users.repA.id });
    assert.deepEqual([byOffice.status, byOffice.data.sales_manager_id, byOffice.data.late], [201, users.repA.id, false]);
  });

  suite("nothing else is a ground: not his own delivered order there, not a debt task given to him (owner, 2026-12-30)", async () => {
    const c = await movedShop(live, 60);
    const { rows: [o] } = await pool.query("INSERT INTO orders (customer_id, user_id, status, total_amd, created_at) VALUES ($1, $2, 'delivered', 25000, $3) RETURNING id", [c.id, users.repA.id, at(ago(20))]);
    trackOrder(o.id);
    await pool.query("INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, task_kind) VALUES ('ITLATE task', $1, $2, $3, $4, 'collect_debt')", [users.director.id, users.repA.id, c.id, today]);
    assert.equal((await pay("repA", c.id, today)).status, 403);
    await pool.query("DELETE FROM tasks WHERE customer_id = $1", [c.id]);
  });

  suite("a queued visit of a day he was the rep is taken with its money; one from after the hand-over is refused, told only when it has money", async () => {
    const c = await movedShop(live, 1);
    const good = await visit("repA", c.id, { captured: at(ago(2)), amount: 31000 });
    assert.equal(good.status, 201, JSON.stringify(good.data));
    const { rows: [p] } = await pool.query("SELECT status, sales_manager_id, late, late_rep_name FROM payments WHERE client_ref = $1", [`checkin-${good.data.id}`]);
    assert.deepEqual(p, { status: "pending", sales_manager_id: users.repA.id, late: true, late_rep_name: users.repB.name });
    assert.equal((await visit("repA", c.id, { captured: at(ago(3)) })).status, 201, "without money too: he was there");
    assert.deepEqual(await told(c), []);

    const late = await movedShop(live, 3);
    assert.equal((await visit("repA", late.id, { captured: at(ago(1)) })).status, 403);
    assert.deepEqual(await told(late), [], "no money, nobody is disturbed");
    const clientRef = ref();
    for (let i = 0; i < 2; i += 1) assert.equal((await visit("repA", late.id, { captured: at(ago(1)), amount: 32000, clientRef })).status, 403);
    assert.equal((await told(late)).length, 2);
    assert.deepEqual((await audited(late)).map((x) => [x.amount, x.after.source, x.after.date]), [[32000, "checkin", ago(1)]]);
  });

  suite("a late visit delivers only orders that were there then, not the new rep's later ones", async () => {
    const c = await movedShop(live, 1);
    const place = async (who, created) => {
      const { rows: [o] } = await pool.query("INSERT INTO orders (customer_id, user_id, status, total_amd, created_at) VALUES ($1, $2, 'packed_stock_out', 1000, $3) RETURNING id", [c.id, users[who].id, created]);
      return trackOrder(o.id);
    };
    const [then, later] = [await place("repA", at(ago(4))), await place("repB", new Date())];
    const r = await visit("repA", c.id, { captured: at(ago(2)), delivered: [then, later] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const { rows } = await pool.query("SELECT id, status FROM orders WHERE id = ANY($1) ORDER BY id", [[then, later]]);
    assert.deepEqual(rows.map((o) => o.status), ["delivered", "packed_stock_out"]);
  });
}

// ---- money is never written twice (review 2 of D1c4): the office is told, records it by hand, and the phone sends the item again ------------
for (const live of [false, true]) {
  const suite = (name, fn) =>
    test(`never twice, owner by channel ${live ? "ON" : "OFF"}: ${name}`, async () => {
      await setOwnerLiveForTests(live);
      await fn();
    });

  suite("the customer comes back to the rep after the office recorded the payment: the retry answers with that payment", async () => {
    const c = await movedShop(live, 3);
    const clientRef = ref();
    const send = (extra = {}) => pay("repA", c.id, ago(1), { amount_amd: 51000, client_ref: clientRef, ...extra });
    assert.equal((await send()).status, 403);
    // recorded by hand, with another date than the rep's
    const office = await pay("accountant", c.id, today, { amount_amd: 51000, sales_manager_id: users.repA.id });
    assert.equal(office.status, 201);
    await giveBack(live, c);
    for (let i = 0; i < 2; i += 1) {
      const again = await send(); // confirm_duplicate is true, as the phone's queue sends it
      assert.deepEqual([again.status, again.data.id, again.data.office_recorded], [201, office.data.id, true], "2xx: every phone clears its item");
    }
    assert.deepEqual((await paymentsOf(c)).map((p) => p.id), [office.data.id], "one payment");
    assert.deepEqual(await settled(c), [{ customer_id: c.id, payment_id: office.data.id, source: "office" }]);
    const heard = (await told(c)).filter((x) => x.user_id === users.repA.id);
    assert.equal(heard.length, 1, "the rep is told once why his item is gone");
    assert.match(heard[0].body, new RegExp(users.accountant.name));
    assert.ok(heard[0].body.includes(today.split("-").reverse().join("-")), "and the day of the office's payment");
    // the next money of the same amount is another payment
    assert.equal((await pay("repA", c.id, today, { amount_amd: 51000 })).data.office_recorded, undefined);
    assert.equal((await paymentsOf(c)).length, 2);
  });

  suite("the office deletes or rejects the payment it recorded: it is no answer any more, the money is not lost", async () => {
    for (const gone of ["DELETE FROM payments WHERE id = $1", "UPDATE payments SET status = 'rejected' WHERE id = $1"]) {
      const c = await movedShop(live, 3);
      const clientRef = ref();
      const captured = new Date(Date.now() - 60000).toISOString();
      const send = () => visit("repA", c.id, { amount: 71000, clientRef, captured });
      assert.equal((await send()).status, 403);
      const office = await pay("accountant", c.id, today, { amount_amd: 71000, sales_manager_id: users.repA.id });
      assert.equal((await send()).data.money_recorded, true);
      await pool.query(gone, [office.data.id]);
      const still = await send();
      assert.deepEqual([still.status, still.data.money_recorded], [403, undefined], "the phone must not say it may be discarded");
      await giveBack(live, c);
      assert.equal((await send()).status, 201);
      const kept = (await pool.query("SELECT id, amount_amd::float8 AS amount FROM payments WHERE customer_id = $1 AND status <> 'rejected'", [c.id])).rows;
      assert.deepEqual(kept.map((p) => p.amount), [71000], "the visit is saved with its money");
      assert.notEqual(kept[0].id, office.data.id);
      trackPayment(kept[0].id);
      assert.equal((await settled(c)).at(-1).source, "phone");
    }
  });

  suite("cash a driver took at a delivery is other money, not the answer", async () => {
    const c = await movedShop(live, 3);
    const clientRef = ref();
    const send = () => pay("repA", c.id, ago(1), { amount_amd: 72000, client_ref: clientRef });
    assert.equal((await send()).status, 403);
    await giveBack(live, c);
    const driver = await pay("accountant", c.id, today, { amount_amd: 72000, sales_manager_id: users.repA.id, client_ref: `pod-9${stamp}${(n += 1)}` });
    assert.equal(driver.status, 201);
    const mine = await send();
    assert.deepEqual([mine.status, mine.data.office_recorded], [201, undefined]);
    assert.notEqual(mine.data.id, driver.data.id);
    assert.equal((await paymentsOf(c)).length, 2);
  });

  suite("the item clears also while he still may not record; one office payment answers one item only", async () => {
    const c = await movedShop(live, 3);
    const [one, two] = [ref(), ref()];
    const send = (client_ref) => pay("repA", c.id, ago(1), { amount_amd: 52000, client_ref });
    assert.deepEqual([(await send(one)).status, (await send(two)).status], [403, 403]);
    const office = await pay("accountant", c.id, ago(1), { amount_amd: 52000, sales_manager_id: users.repA.id });
    assert.deepEqual([(await send(one)).data.id, (await send(two)).status], [office.data.id, 403]);
    // what does not answer it: another amount, another rep's, a rejected one, one from before the refusal
    const d = await movedShop(live, 3);
    await pay("accountant", d.id, ago(1), { amount_amd: 53000, sales_manager_id: users.repA.id });
    const third = ref();
    const sendD = () => pay("repA", d.id, ago(1), { amount_amd: 53000, client_ref: third });
    assert.equal((await sendD()).status, 403);
    await pay("accountant", d.id, ago(1), { amount_amd: 53500, sales_manager_id: users.repA.id });
    await pay("accountant", d.id, ago(1), { amount_amd: 53000, sales_manager_id: users.repB.id });
    const rejected = await pay("accountant", d.id, ago(1), { amount_amd: 53000, sales_manager_id: users.repA.id });
    await pool.query("UPDATE payments SET status = 'rejected' WHERE id = $1", [rejected.data.id]);
    assert.equal((await sendD()).status, 403);
  });

  suite("nobody recorded it: the retry is taken and the people who were told hear that it is settled", async () => {
    const c = await movedShop(live, 3);
    const clientRef = ref();
    const send = () => pay("repA", c.id, ago(1), { amount_amd: 54000, client_ref: clientRef });
    assert.equal((await send()).status, 403);
    await giveBack(live, c);
    const r = await send();
    assert.deepEqual([r.status, r.data.office_recorded], [201, undefined]);
    assert.equal((await send()).data.id, r.data.id);
    const later = (await told(c)).slice(2);
    assert.deepEqual(later.map((x) => [x.user_id, x.url]).sort(), [users.accountant.id, users.director.id].map((id) => [id, `/#/payments/${r.data.id}`]).sort());
    assert.deepEqual(await settled(c), [{ customer_id: c.id, payment_id: r.data.id, source: "phone" }]);
  });

  suite("a visit with money: the same, live or queued, and the visit itself is kept", async () => {
    const c = await movedShop(live, 3);
    const clientRef = ref();
    assert.equal((await visit("repA", c.id, { amount: 55000, clientRef })).status, 403, "live");
    const office = await pay("accountant", c.id, today, { amount_amd: 55000, sales_manager_id: users.repA.id });
    // sent again while the customer is still not his: the visit is refused, the money is said to be recorded
    const still = await visit("repA", c.id, { amount: 55000, clientRef, captured: new Date(Date.now() - 60000).toISOString() });
    assert.deepEqual([still.status, still.data.code, still.data.money_recorded], [403, "customer_not_assigned", true]);
    await giveBack(live, c);
    const again = await visit("repA", c.id, { amount: 55000, clientRef, captured: new Date(Date.now() - 60000).toISOString() });
    assert.equal(again.status, 201, JSON.stringify(again.data));
    assert.deepEqual((await paymentsOf(c)).map((p) => p.id), [office.data.id], "one payment");
    assert.equal((await told(c)).length, 3, "two told of the refusal, the rep of what became of it");
  });
}

test("two refused items of one amount sent again at the same moment: the office's one payment answers only one of them", async () => {
  await setOwnerLiveForTests(false);
  const c = await movedShop(false, 3);
  const amount = 91000 + (n += 1);
  const items = [ref(), ref()].map((clientRef) => ({ user: { ...users.repA, name: "ITLATE repA" }, customer: c, amount, day: today, clientRef }));
  for (const it of items) assert.equal((await pay("repA", c.id, today, { amount_amd: amount, client_ref: it.clientRef })).status, 403);
  const office = await pay("accountant", c.id, today, { amount_amd: amount, sales_manager_id: users.repA.id });
  assert.equal(office.status, 201);
  const [one, two] = [await pool.connect(), await pool.connect()];
  try {
    await one.query("BEGIN");
    await two.query("BEGIN");
    assert.equal((await takeOfficePayment(one, items[0])).paymentId, office.data.id);
    // the second item asks before the first is committed: it waits for it, and then finds the payment taken
    const second = takeOfficePayment(two, items[1]);
    await new Promise((done) => setTimeout(done, 300));
    await one.query("COMMIT");
    assert.equal(await second, null);
    await two.query("COMMIT");
  } finally {
    for (const db of [one, two]) {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
});

test("the hand-over day: a live visit with money, and one sent seconds after Save, are taken like the queued one", async () => {
  await setOwnerLiveForTests(false);
  const c = await movedShop(false, 0); // went to rep B today
  const live = await visit("repA", c.id, { amount: 61000 });
  assert.equal(live.status, 201, JSON.stringify(live.data));
  assert.equal((await visit("repA", c.id, { amount: 62000, captured: new Date(Date.now() - 3000).toISOString() })).status, 201, "3 s after Save");
  assert.equal((await visit("repA", c.id, { amount: 63000, captured: new Date(Date.now() - 60000).toISOString() })).status, 201, "a minute after");
  assert.deepEqual((await paymentsOf(c)).map((p) => [p.amount, p.late]), [61000, 62000, 63000].map((a) => [a, true]));
  assert.deepEqual(await told(c), [], "nothing was refused, so the office was never asked to record anything");
  // a time nobody can believe is no day at all
  assert.equal((await visit("repA", c.id, { amount: 64000, captured: "2020-01-01T00:00:00Z" })).status, 403);
});

test("the hand-over day: his late visit delivers what was ordered before the customer moved, and closes only his own product check", async () => {
  await setOwnerLiveForTests(false);
  const c = await movedShop(false, 0);
  await pool.query("UPDATE customer_manager_changes SET changed_at = now() - interval '2 minutes' WHERE customer_id = $1", [c.id]);
  const place = async (who, minutes) => trackOrder((await pool.query("INSERT INTO orders (customer_id, user_id, status, total_amd, created_at) VALUES ($1, $2, 'packed_stock_out', 1000, now() - make_interval(mins => $3)) RETURNING id", [c.id, users[who].id, minutes])).rows[0].id);
  const [before, after] = [await place("repA", 3), await place("repB", 1)];
  const check = async (who) => (await pool.query("INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, task_kind) VALUES ('ITLATE check', $1, $2, $3, $4, 'check_products') RETURNING id", [users.director.id, users[who].id, c.id, today])).rows[0].id;
  const [mine, theirs] = [await check("repA"), await check("repB")];
  try {
    const r = await visit("repA", c.id, { delivered: [before, after], brands: { castrol: ["available"] } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.deepEqual((await pool.query("SELECT status FROM orders WHERE id = ANY($1) ORDER BY id", [[before, after]])).rows.map((o) => o.status), ["delivered", "packed_stock_out"]);
    const status = async (id) => (await pool.query("SELECT status FROM tasks WHERE id = $1", [id])).rows[0].status;
    for (let i = 0; i < 40 && (await status(mine)) === "open"; i += 1) await new Promise((ok) => setTimeout(ok, 50));
    assert.deepEqual([await status(mine), await status(theirs)], ["done", "open"]);
  } finally {
    await pool.query("DELETE FROM tasks WHERE customer_id = $1", [c.id]);
  }
});

test("the audit line and the notices are saved together or not at all; a refusal nobody could be told of is a server error, so the phone tries again", async () => {
  await setOwnerLiveForTests(false);
  const c = await movedShop(false, 3);
  const clientRef = ref();
  await pool.query("CREATE OR REPLACE FUNCTION itlate_no_notice() RETURNS trigger AS $$ BEGIN IF NEW.type = 'money_refused' THEN RAISE EXCEPTION 'made-up failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql");
  await pool.query("CREATE TRIGGER itlate_no_notice BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION itlate_no_notice()");
  try {
    assert.equal((await pay("repA", c.id, ago(1), { client_ref: clientRef })).status, 500);
    assert.deepEqual(await audited(c), [], "no line without its notices");
  } finally {
    await pool.query("DROP TRIGGER itlate_no_notice ON notifications");
    await pool.query("DROP FUNCTION itlate_no_notice()");
  }
  assert.equal((await pay("repA", c.id, ago(1), { client_ref: clientRef })).status, 403);
  assert.deepEqual([(await audited(c)).length, (await told(c)).length], [1, 2]);
});

test("one rep cannot flood the office: after a day's cap one last notice, the audit lines go on; the wording when the customer has no rep", async () => {
  await setOwnerLiveForTests(false);
  const rep = await createUser("sales_manager", { name: "ITLATE flood" });
  users.flood = rep;
  cookies.flood = await loginAs(rep.email);
  const c = await createCustomer({ created_by: users.director.id, name: `ITLATE nobody ${stamp}` });
  await pool.query("UPDATE customers SET assigned_manager_id = NULL WHERE id = $1", [c.id]);
  for (let i = 0; i < NOTICES_A_DAY + 4; i += 1) assert.equal((await pay("flood", c.id, today)).status, 403);
  const { rows } = await pool.query("SELECT title, body FROM notifications WHERE type = 'money_refused' AND user_id = $1 AND body LIKE '%ITLATE flood%' ORDER BY id", [users.accountant.id]);
  assert.equal(rows.length, NOTICES_A_DAY + 1);
  assert.match(rows[0].body, /մենեջեր չունի/);
  assert.doesNotMatch(rows[0].title, /այլ մենեջեր/);
  assert.match(rows.at(-1).title, /շատ են/);
  assert.equal((await audited(c)).length, NOTICES_A_DAY + 4);
});

test("the day of the hand-over belongs to both; a rep between two others keeps his own days only", async () => {
  const c = await createCustomer({ created_by: users.director.id, assigned_manager_id: users.repA.id });
  const was = async (who, day) => (await pool.query("SELECT customer_manager_until($1, $2, $3::date) IS NOT NULL AS was", [c.id, users[who].id, day])).rows[0].was;
  assert.equal(await was("repA", ago(100)), true, "no change known: always his");
  for (const [who, days] of [["repB", 6], ["repA", 2]]) {
    await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [c.id, users[who].id]);
    await pool.query("UPDATE customer_manager_changes SET changed_at = ($2::date + time '12:00') AT TIME ZONE 'Asia/Yerevan' WHERE id = (SELECT max(id) FROM customer_manager_changes WHERE customer_id = $1)", [c.id, ago(days)]);
  }
  await pool.query("UPDATE customers SET name = name || ' x', assigned_manager_id = $2 WHERE id = $1", [c.id, users.repA.id]); // no change of the rep: no line
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM customer_manager_changes WHERE customer_id = $1", [c.id])).rows[0].n, 2);
  const days = [7, 6, 5, 3, 2, 1];
  assert.deepEqual(await Promise.all(days.map((d) => was("repA", ago(d)))), [true, true, false, false, true, true]);
  assert.deepEqual(await Promise.all(days.map((d) => was("repB", ago(d)))), [false, true, true, true, true, false]);
});
