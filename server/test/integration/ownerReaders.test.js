// Plan step D1c2 (docs/data-simplification-plan.md Phase D; owner decisions 2026-12-24): the readers that ACT for a customer's rep read
// the one owner rule (customers/owner.js repOfCustomerSql / repOfCustomer). Switch off (default): the assigned rep A, exactly as before.
// Switch on: the person holding the customer's channel (rep B), never A. A customer with no channel has no rep then, and each reader does
// what it always did for a customer without a rep. It switches app_settings.channel_owner_live (every request reads it) and runs the
// whole-database jobs (debt / reorder tasks, chasers, the data scorecard): an isolated file (test/isolated-tests.txt). Made-up names only.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, createProduct, apiRequest, loginAs, giveChannel, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";
import { repOfCustomerSql, repOfCustomer, setOwnerLiveForTests } from "../../src/customers/owner.js";
import { createDebtCollectionTasks, createReorderFollowupTasks, autoTaskDiagnostics } from "../../src/money/debtCollectionTasks.js";
import { dataChase } from "../../src/team/vaghinak/chasers.js";
import { computeFunnel } from "../../src/team/vaghinak/funnel.js";
import { getVaghinakSettings } from "../../src/team/vaghinak/settings.js";
import { markWishesBackInStock } from "../../src/orders/productWishes.js";
import { contactFor } from "../../src/orders/appOrders.js";
import { placeNewCustomer } from "../../src/field/autoRoutePlan.js";
import { createGapTasks } from "../../src/reports/market/gaps.js";
import { dataScorecard } from "../../src/reports/opsReports.js";
import { createDocument, remindOverdueDocuments } from "../../src/orders/partnerDocuments.js";

const stamp = `${Date.now()}${process.pid}`.slice(-8);
const CA = `ITOR A${stamp}`; // held by rep A
const CB = `ITOR B${stamp}`; // held by rep B
const today = yerevanToday();
const day = (n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const erp = (k) => `ITOR-${stamp}-${k}`;

const users = {};
const cookies = {};
const cust = {};
let product;
const setLive = (on) => setOwnerLiveForTests(on);

test.before(async () => {
  await startTestServer();
  users.admin = await createUser("admin", { name: `ITOR admin ${stamp}` });
  users.director = await createUser("sales_director", { name: `ITOR director ${stamp}` });
  users.repA = await createUser("sales_manager", { name: `ITOR repA ${stamp}` });
  users.repB = await createUser("sales_manager", { name: `ITOR repB ${stamp}` });
  await pool.query("UPDATE users SET phone = $2 WHERE id = $1", [users.repA.id, "+37491000001"]);
  await pool.query("UPDATE users SET phone = $2 WHERE id = $1", [users.repB.id, "+37491000002"]);
  users.partnerX = await createUser("sales_manager", { name: `KAD OS - ITOR X ${stamp}` });
  users.partnerN = await createUser("sales_manager", { name: `KAD OS - ITOR N ${stamp}` });
  for (const k of ["admin", "partnerX", "partnerN"]) cookies[k] = await loginAs(users[k].email);
  await giveChannel(users.repA.id, CA);
  await giveChannel(users.repB.id, CB);
  // every customer is ASSIGNED to rep A; "x" is in rep B's channel, "none" in no channel at all
  const make = async (k, channel, extra = {}) => {
    cust[k] = await createCustomer({ name: `ITOR ${k} ${stamp}`, sales_channel: channel, created_by: users.admin.id, assigned_manager_id: users.repA.id, ...extra });
  };
  await make("x", CB, { erp_customer_id: erp("x") });
  await make("none", "", { erp_customer_id: erp("none") });
  await make("r", CB, { erp_customer_id: erp("r") }); // a regular buyer who stopped ordering (reorder task)
  await make("moved", CA); // in rep A's channel until yesterday, rep B's from today
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [cust.moved.id, CB]);
  // its history: rep A's channel until yesterday, rep B's from today (a brand-new customer's first channel would cover its whole past)
  await pool.query("DELETE FROM customer_channel_history WHERE customer_id = $1", [cust.moved.id]);
  await pool.query(
    "INSERT INTO customer_channel_history (customer_id, channel_code, from_date, to_date, reason) VALUES ($1, $2, '2000-01-01', $4::date, 'opening'), ($1, $3, $5::date, NULL, 'edited')",
    [cust.moved.id, CA, CB, day(-1), day(0)]
  );
  await pool.query("UPDATE customers SET customer_tier = 'bronze', region = 'Kotayk', subregion = 'Hrazdan' WHERE id = ANY($1)", [[cust.x.id, cust.none.id]]);
  // overdue Excel debt for x and none (60 days since the last payment, term 45)
  await pool.query(
    "INSERT INTO erp_customer_data (erp_customer_id, customer_name, debt_amd, days_since_payment, synced_at) VALUES ($1, 'x', 500000, 60, now()), ($2, 'x', 400000, 60, now())",
    [erp("x"), erp("none")]
  );
  // r ordered every 10 days, the last time 60 days ago
  for (const n of [60, 70, 80, 90, 100]) {
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, $3::date, 'P1', 1, 10000)", [
      erp("r"), `ITOR-${stamp}-${n}`, day(-n),
    ]);
  }
  product = await createProduct({ unit: "4L", name: `ITOR Oil ${stamp}` });
  await pool.query("UPDATE products SET bronze_price_amd = 10000, silver_price_amd = 10000, unit_price_amd = 10000, landing_cost_amd = 4500, net_cost_amd = NULL, stock_qty = 100 WHERE id = $1", [product.id]);
  await pool.query("INSERT INTO partner_links (user_id, customer_id) VALUES ($1, $2), ($3, $4)", [users.partnerX.id, cust.x.id, users.partnerN.id, cust.none.id]);
  await pool.query("INSERT INTO app_settings (id, app_orders) VALUES (1, '{}'::jsonb) ON CONFLICT (id) DO UPDATE SET app_orders = '{}'::jsonb");
});

test.after(async () => {
  await setLive(false).catch(() => {});
  const ids = Object.values(cust).map((c) => c.id);
  await pool.query("DELETE FROM tasks WHERE customer_id = ANY($1) OR assignee_id = ANY($2)", [ids, [users.repA.id, users.repB.id, users.director.id]]);
  await pool.query("DELETE FROM product_wishes WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM partner_documents WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM visit_plan_rules WHERE user_id = ANY($1)", [[users.repA.id, users.repB.id]]);
  await pool.query("DELETE FROM partner_links WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM orders WHERE customer_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id LIKE $1", [`ITOR-${stamp}-%`]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id LIKE $1", [`ITOR-${stamp}-%`]);
  await cleanupAll();
  await stopTestServer();
});

// both switch states for one check: fn(live) runs with the switch off, then on
async function bothWays(fn) {
  await setLive(false);
  await fn(false);
  await setLive(true);
  try {
    await fn(true);
  } finally {
    await setLive(false);
  }
}
const A = () => users.repA.id;
const B = () => users.repB.id;

// ---- the helper -----------------------------------------------------------------------------------------------------------------------
test("the helper: off = the assigned rep; on = the channel holder of the day (another day: that day's channel); no channel = nobody", async () => {
  const repOf = async (id, d) => {
    const params = [id];
    const rep = await repOfCustomerSql("c", params, d ? { day: d } : {});
    return (await pool.query(`SELECT ${rep.idExpr} AS rep FROM customers c ${rep.join} WHERE c.id = $1`, params)).rows[0].rep;
  };
  await bothWays(async (live) => {
    for (const id of [cust.x.id, cust.none.id, cust.moved.id]) {
      assert.equal(await repOfCustomer(pool, id), live ? (id === cust.none.id ? null : B()) : A(), `repOfCustomer ${id}`);
      assert.equal(await repOf(id), await repOfCustomer(pool, id), "the SQL and the JS helper agree");
    }
    // a past day: the customer's channel on that day (moved: rep A's channel until yesterday)
    assert.equal(await repOf(cust.moved.id, day(-1)), A(), "yesterday: rep A's channel (off: assigned A)");
    assert.equal(await repOfCustomer(pool, cust.moved.id, day(-1)), A());
    assert.equal(await repOf(cust.moved.id, day(0)), live ? B() : A());
  });
});

// ---- debt and reorder tasks (money/debtCollectionTasks.js) -----------------------------------------------------------------------------
const autoTasks = async (customerId, kind) =>
  (await pool.query("SELECT assignee_id FROM tasks WHERE customer_id = $1 AND auto_kind = $2 AND status = 'open'", [customerId, kind])).rows.map((r) => r.assignee_id);

test("debt tasks: off -> rep A; on -> the channel holder B, never A; no channel -> no task (no_rep), as for a customer without a rep", async () => {
  await bothWays(async (live) => {
    await pool.query("DELETE FROM tasks WHERE customer_id = ANY($1)", [[cust.x.id, cust.none.id]]);
    const diag = await autoTaskDiagnostics();
    assert.equal(diag.no_rep, live ? 1 : 0, "diagnostics count the same rep as the creator");
    await createDebtCollectionTasks(new Date(), { notify: false });
    assert.deepEqual(await autoTasks(cust.x.id, "debt_collection"), [live ? B() : A()]);
    assert.deepEqual(await autoTasks(cust.none.id, "debt_collection"), live ? [] : [A()]);
  });
});

test("reorder tasks: off -> rep A; on -> the channel holder B", async () => {
  await bothWays(async (live) => {
    await pool.query("DELETE FROM tasks WHERE customer_id = $1", [cust.r.id]);
    await createReorderFollowupTasks(new Date(), { notify: false });
    assert.deepEqual(await autoTasks(cust.r.id, "reorder_followup"), [live ? B() : A()]);
  });
});

// ---- Vaghinak: chasers and the funnel (team/vaghinak) ----------------------------------------------------------------------------------
test("data chaser: off -> rep A gets the missing-data task; on -> B does, and the customer with no channel goes to the sales director only", async () => {
  const settings = { ...(await getVaghinakSettings(pool)), mode: "live" };
  await bothWays(async (live) => {
    await pool.query("DELETE FROM tasks WHERE auto_kind = 'data_missing'");
    await pool.query("DELETE FROM vaghinak_messages WHERE user_id = ANY($1)", [[A(), B(), users.director.id]]);
    await dataChase({ db: pool, day: today, settings, pick: () => 0 });
    const mine = async (u) => (await pool.query("SELECT customer_id FROM tasks WHERE auto_kind = 'data_missing' AND assignee_id = $1 AND customer_id IS NOT NULL ORDER BY customer_id", [u])).rows.map((r) => r.customer_id);
    const a = await mine(A());
    const b = await mine(B());
    if (live) {
      assert.ok(b.includes(cust.x.id) && !a.includes(cust.x.id), "x: the channel holder");
      assert.ok(!a.includes(cust.none.id) && !b.includes(cust.none.id), "no channel: no rep's task");
    } else {
      assert.ok(a.includes(cust.x.id) && a.includes(cust.none.id), "off: the assigned rep");
      assert.equal(b.length, 0);
    }
    // nobody's customers -> the sales director (no channel counts as nobody's both ways)
    const dir = (await pool.query("SELECT 1 FROM tasks WHERE auto_kind = 'data_missing' AND assignee_id = $1", [users.director.id])).rowCount;
    assert.equal(dir, 1, "the sales director is asked to give the customer a rep or a channel");
  });
});

test("funnel: each customer's rep is the assigned one (off) or the channel holder (on); no channel -> none", async () => {
  await bothWays(async (live) => {
    const { customers } = await computeFunnel({ db: pool });
    const of = (id) => customers.find((c) => c.id === id);
    assert.equal(of(cust.x.id).rep_id, live ? B() : A());
    assert.equal(of(cust.x.id).rep_name, live ? users.repB.name : users.repA.name);
    assert.equal(of(cust.none.id).rep_id, live ? null : A());
  });
});

// ---- notifications --------------------------------------------------------------------------------------------------------------------
const notesOf = async (userId, type, like) =>
  (await pool.query("SELECT body FROM notifications WHERE user_id = $1 AND type = $2 AND body LIKE $3", [userId, type, `%${like}%`])).rowCount;
async function waitFor(check, ms = 4000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}
const partnerOrder = (who) =>
  apiRequest("/api/partner/orders", { method: "POST", cookie: cookies[who], body: { items: [{ product_id: product.id, quantity: 1 }], payment_method: "invoice", payment_term_days: 45 } });

test("KAD OS order and cancel: the customer's rep is told -- A (off), B and not A (on); no channel -> only the office roles", async () => {
  await bothWays(async (live) => {
    await pool.query("DELETE FROM notifications WHERE user_id = ANY($1)", [[A(), B()]]);
    for (const [who, c] of [["partnerX", cust.x], ["partnerN", cust.none]]) {
      const r = await partnerOrder(who);
      assert.equal(r.status, 201, JSON.stringify(r.data));
      trackOrder(r.data.id);
      const cancel = await apiRequest(`/api/partner/orders/${r.data.id}/cancel`, { method: "POST", cookie: cookies[who], body: { reason: "ITOR" } });
      assert.equal(cancel.status, 200, JSON.stringify(cancel.data));
      const told = live && c === cust.none ? null : live ? B() : A();
      const other = told === A() ? B() : A();
      if (told) {
        assert.ok(await waitFor(async () => (await notesOf(told, "order_placed", c.name)) === 1), `order told to ${told === A() ? "A" : "B"}`);
        assert.ok(await waitFor(async () => (await notesOf(told, "order_status_changed", c.name)) === 1), "cancel told");
      }
      await new Promise((res) => setTimeout(res, 200)); // the order notification is sent after the answer
      assert.equal(await notesOf(other, "order_placed", c.name), 0);
      assert.equal(await notesOf(other, "order_status_changed", c.name), 0);
      if (!told) assert.equal(await notesOf(A(), "order_placed", c.name) + (await notesOf(B(), "order_placed", c.name)), 0);
    }
  });
});

test("wish back in stock: the customer's rep is told -- A (off), B (on); no channel -> nobody (the KAD OS customer sees it in its app)", async () => {
  await bothWays(async (live) => {
    await pool.query("DELETE FROM notifications WHERE user_id = ANY($1)", [[A(), B()]]);
    await pool.query("DELETE FROM product_wishes WHERE customer_id = ANY($1)", [[cust.x.id, cust.none.id]]);
    await pool.query("INSERT INTO product_wishes (customer_id, product_id, source, created_by) VALUES ($1, $3, 'kados', $4), ($2, $3, 'kados', $5)", [
      cust.x.id, cust.none.id, product.id, users.partnerX.id, users.partnerN.id,
    ]);
    await markWishesBackInStock(pool);
    await new Promise((res) => setTimeout(res, 100)); // notifyUser is not awaited there
    assert.equal(await notesOf(A(), "wish_back_in_stock", cust.x.name), live ? 0 : 1);
    assert.equal(await notesOf(B(), "wish_back_in_stock", cust.x.name), live ? 1 : 0);
    assert.equal(await notesOf(A(), "wish_back_in_stock", cust.none.name), live ? 0 : 1);
    assert.equal(await notesOf(B(), "wish_back_in_stock", cust.none.name), 0);
  });
});

test("overdue KAD OS document: the task goes to A (off), B and not A (on); no channel -> no task, the document answerers are told", async () => {
  for (const c of [cust.x, cust.none]) {
    const doc = await createDocument({ customerId: c.id, kind: "deal", title: "ITOR deal", content: { text: "ITOR" }, dueDays: 0, createdBy: users.admin.id });
    await pool.query("UPDATE partner_documents SET due_at = now() - interval '2 hours' WHERE id = $1", [doc.id]);
  }
  const docTasks = async (id) => (await pool.query("SELECT assignee_id FROM tasks WHERE auto_kind = 'document_unsigned' AND customer_id = $1 AND status = 'open'", [id])).rows.map((r) => r.assignee_id);
  await bothWays(async (live) => {
    await pool.query("DELETE FROM tasks WHERE auto_kind = 'document_unsigned'");
    await pool.query("DELETE FROM notifications WHERE user_id = ANY($1)", [[A(), B(), users.admin.id]]);
    await pool.query("UPDATE partner_documents SET last_reminded_at = NULL WHERE customer_id = ANY($1)", [[cust.x.id, cust.none.id]]);
    const r = await remindOverdueDocuments(new Date());
    assert.equal(r.reminded, 2);
    assert.deepEqual(await docTasks(cust.x.id), [live ? B() : A()]);
    assert.deepEqual(await docTasks(cust.none.id), live ? [] : [A()]);
    const told = (await pool.query("SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'partner_document_overdue' AND title LIKE $2", [users.admin.id, `%${cust.none.name}%`])).rowCount;
    assert.equal(told, live ? 1 : 0, "no rep: the admin (a document answerer) is told instead");
  });
});

// ---- the KAD OS contact (orders/appOrders.js) -----------------------------------------------------------------------------------------
test("KAD OS contact: the customer sees rep A (off), the channel holder B (on); no channel -> the office phone", async () => {
  const office = (await contactFor(-1)).phone; // no such customer: the office
  await bothWays(async (live) => {
    const x = (await apiRequest("/api/partner/me", { cookie: cookies.partnerX })).data.contact;
    assert.equal(x.name, live ? users.repB.name : users.repA.name);
    assert.equal(x.phone, live ? "+37491000002" : "+37491000001");
    const n = await contactFor(cust.none.id);
    assert.deepEqual(n, live ? { name: null, phone: office } : { name: users.repA.name, phone: "+37491000001" });
  });
  // a channel held by someone who is not a sales person (review of D1c2): on, the customer gets the office, never that person's phone
  await pool.query("UPDATE users SET role = 'accountant' WHERE id = $1", [users.repB.id]);
  try {
    await bothWays(async (live) => {
      const x = await contactFor(cust.x.id);
      assert.deepEqual(x, live ? { name: null, phone: office } : { name: users.repA.name, phone: "+37491000001" });
    });
  } finally {
    await pool.query("UPDATE users SET role = 'sales_manager' WHERE id = $1", [users.repB.id]);
  }
});

// ---- a new customer's route plan (field/autoRoutePlan.js) ---------------------------------------------------------------------------
test("auto route plan: a new customer goes to A's plan (off), B's (on); no channel -> skipped no_rep", async () => {
  for (const u of [A(), B()]) {
    await pool.query("INSERT INTO visit_plan_rules (user_id, day_of_week, areas, customer_ids, created_by, active) VALUES ($1, 2, $2, '{}', $1, true)", [
      u, JSON.stringify([{ region: "Kotayk" }]),
    ]);
  }
  await bothWays(async (live) => {
    const x = await placeNewCustomer(cust.x.id, users.admin.id);
    assert.equal(x.status, "in_area", JSON.stringify(x));
    assert.equal(x.rep_id, live ? B() : A());
    const n = await placeNewCustomer(cust.none.id, users.admin.id);
    assert.deepEqual(live ? n : n.rep_id, live ? { status: "skipped", reason: "no_rep" } : A());
  });
});

// ---- market gap tasks (reports/market/gaps.js) -------------------------------------------------------------------------------------
test("market gap tasks: to A (off), B (on); no channel -> counted as no_rep, no task", async () => {
  const admin = { id: users.admin.id, role: "admin" };
  await bothWays(async (live) => {
    await pool.query("DELETE FROM tasks WHERE customer_id = ANY($1) AND title LIKE 'Առաջարկիր%'", [[cust.x.id, cust.none.id]]);
    await pool.query("DELETE FROM tasks WHERE customer_id = ANY($1) AND auto_kind IS NULL AND creator_id = $2", [[cust.x.id, cust.none.id], users.admin.id]);
    const r = await createGapTasks({ customerIds: [cust.x.id, cust.none.id], user: admin });
    assert.equal(r.created, live ? 1 : 2, JSON.stringify(r));
    assert.equal(r.no_rep, live ? 1 : 0);
    const of = async (id) => (await pool.query("SELECT assignee_id FROM tasks WHERE customer_id = $1 AND creator_id = $2 AND auto_kind IS NULL AND status = 'open'", [id, users.admin.id])).rows.map((t) => t.assignee_id);
    assert.deepEqual(await of(cust.x.id), [live ? B() : A()]);
    assert.deepEqual(await of(cust.none.id), live ? [] : [A()]);
  });
});

// ---- the "no owner" checks -----------------------------------------------------------------------------------------------------------
test("no-owner checks: Data quality and the data scorecard flag the customer without a rep -- by the rule once it is on", async () => {
  await bothWays(async (live) => {
    const dq = await apiRequest("/api/data-quality", { cookie: cookies.admin });
    assert.equal(dq.status, 200);
    const flagged = (id) => dq.data.flagged_customers.find((c) => c.id === id);
    assert.equal(Boolean(flagged(cust.none.id)?.flags.includes("no_owner")), live, "none: no owner once on (off: assigned to A)");
    assert.equal(Boolean(flagged(cust.x.id)?.flags.includes("no_owner")), false, "x has a rep both ways");
    assert.equal(dq.data.counts.no_owner, live ? 1 : 0);
    const card = await dataScorecard(pool);
    const noOwner = card.checks.find((c) => c.key === "customers_no_owner");
    assert.equal(noOwner.count, live ? 1 : 0);
    if (live) assert.deepEqual(noOwner.samples, [cust.none.name]);
  });
});
