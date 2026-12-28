// December's cash desks (docs/money-plan.md M3, money/deskRepair.js): shown first, then moved once; only the app's old rows. Runs alone.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackPayment } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const stamp = Date.now().toString(36).slice(-6);
const users = {};
const cookies = {};
let box;
let office;
let oil;
test.before(async () => {
  await startTestServer();
  for (const [key, role] of [["admin", "admin"], ["accountant", "accountant"], ["director", "sales_director"], ["rep", "sales_manager"]]) {
    users[key] = await createUser(role);
    cookies[key] = await loginAs(users[key].email);
  }
  const account = async (name) => (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`${name} ${stamp}`])).rows[0].id;
  box = await account("Direction box");
  office = await account("Office");
  await pool.query("INSERT INTO cash_desk_holders (account_id, user_id) VALUES ($1, $2)", [office, users.accountant.id]);
  oil = (await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order' LIMIT 1")).rows[0].id;
});
test.after(async () => {
  await cleanupAll();
  await stopTestServer();
});
const api = (who, method, url, body) => apiRequest(url, { method, cookie: cookies[who], ...(body ? { body } : {}) });

// a payment with its row, as the app made it before migration 278: on the direction's box
async function oldRow(amount, day, { holder = users.accountant, how = "app", byHand = false, origin = "app", createdAt = "2026-12-20" } = {}) {
  const c = await createCustomer({ created_by: users.rep.id });
  const { rows: [p] } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
     VALUES ($1, $2, $3, $4::date + interval '10 hours', $5, $6, 'approved', $5, $7) RETURNING id`,
    [c.id, c.name, amount, day, users.rep.id, users.rep.name, holder.id]
  );
  trackPayment(p.id);
  const { rows: [e] } = await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, origin, customer_id, created_at) VALUES ($1, $2, 'AMD', $2, $3, $4, $5, $6, $7) RETURNING id",
    [day, amount, oil, box, origin, c.id, createdAt]
  );
  await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how, by_hand) VALUES ($1, $2, $3, $4, $5)", [p.id, e.id, amount, how, byHand]);
  return { payment: p.id, entry: e.id };
}
const deskOf = async (entry) => (await pool.query("SELECT account_id FROM cash_entries WHERE id = $1", [entry])).rows[0].account_id;
const accounts = async () => (await pool.query("SELECT count(*)::int AS n FROM cash_accounts")).rows[0].n;

test("the preview says what would move and saves nothing; the button moves it once, each row logged; everything else stays", async () => {
  await pool.query("UPDATE schema_migrations SET applied_at = '2026-12-28' WHERE filename = '278_payment_recording.sql'");
  const a = await oldRow(50000, "2026-12-15");
  const b = await oldRow(20000, "2026-12-16", { holder: users.director }); // the director has no desk yet
  const stay = [
    await oldRow(1000, "2026-11-30"), // before December
    await oldRow(2000, "2026-12-17", { how: "confirmed", origin: "manual" }), // typed by a person
    await oldRow(3000, "2026-12-17", { byHand: true }), // recorded by hand
    await oldRow(4000, "2026-12-18", { createdAt: "2026-12-28T12:00:00Z" }), // made by the new rule
  ];
  await pool.query("INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, info, origin) SELECT '2026-12-19', -7000, 'AMD', -7000, id, $1, 'to the office', 'manual' FROM cash_categories WHERE lower(name) = 'transfer'", [box]);

  const before = await accounts();
  const r = (await api("admin", "GET", "/api/payments2/desk-repair")).data;
  assert.equal(await accounts(), before, "a preview makes no desk");
  assert.deepEqual(r.rows.map((x) => x.id), [a.entry, b.entry]);
  assert.deepEqual([r.count, r.amount], [2, 70000]);
  const desk = (name) => r.desks.find((d) => d.name.startsWith(name));
  assert.equal(desk("Direction box").after, desk("Direction box").before - 70000);
  assert.deepEqual([desk("Office").before, desk("Office").after], [0, 50000]);
  assert.equal(r.desks.reduce((s, d) => s + d.after - d.before, 0), 0, "the total stays");
  assert.deepEqual(r.typed.map((x) => [x.amount, x.info]), [[-7000, "to the office"]]);
  assert.equal(await deskOf(a.entry), box);

  // another desk for the accountant while the sheet was open: not what was shown, so nothing is saved -- no desk made on the way either
  const { rows: [other] } = await pool.query("INSERT INTO cash_accounts (name, kind, sort_order) VALUES ($1, 'cash', 1) RETURNING id", [`Other ${stamp}`]);
  await pool.query("INSERT INTO cash_desk_holders (account_id, user_id) VALUES ($1, $2)", [other.id, users.accountant.id]);
  const now = await accounts();
  assert.equal((await api("admin", "POST", "/api/payments2/desk-repair", { seen: r.seen })).data.code, "changed");
  assert.equal(await deskOf(a.entry), box);
  assert.equal(await accounts(), now);
  await pool.query("DELETE FROM cash_accounts WHERE id = $1", [other.id]);
  const both = await Promise.all([1, 2].map(() => api("admin", "POST", "/api/payments2/desk-repair", { seen: r.seen })));
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409], "two taps: once");
  assert.equal(await deskOf(a.entry), office);
  const { rows: [director] } = await pool.query("SELECT account_id FROM cash_desk_holders WHERE user_id = $1", [users.director.id]);
  assert.equal(await deskOf(b.entry), director.account_id);
  for (const s of stay) assert.equal(await deskOf(s.entry), box);
  const { rows: log } = await pool.query("SELECT user_id, note FROM cash_entry_log WHERE entry_id = $1", [a.entry]);
  assert.equal(log[0].user_id, users.admin.id);
  assert.match(log[0].note, /December repair/);
  assert.equal((await api("admin", "GET", "/api/payments2/desk-repair")).data.count, 0);
  // the accountant gets another desk later: December is done, nothing is offered again
  const { rows: [later] } = await pool.query("INSERT INTO cash_accounts (name, kind, sort_order) VALUES ($1, 'cash', 1) RETURNING id", [`Later ${stamp}`]);
  await pool.query("INSERT INTO cash_desk_holders (account_id, user_id) VALUES ($1, $2)", [later.id, users.accountant.id]);
  assert.equal((await api("admin", "GET", "/api/payments2/desk-repair")).data.count, 0);
  await pool.query("DELETE FROM cash_accounts WHERE id = $1", [later.id]);
  await pool.query("DELETE FROM cash_entry_log WHERE note LIKE '%(December repair)'"); // for the tests below
  await pool.query("UPDATE payment_cash_links SET by_hand = true");
});

test("what it warns about: moves of cash typed or from the Excel, never the bank; one typed after the preview stops it; the books keep their booking", async () => {
  const p = await oldRow(6000, "2026-12-21");
  const erp = `DR${stamp}`;
  await pool.query("UPDATE cash_entries SET erp_customer_id = $2 WHERE id = $1", [p.entry, erp]);
  const { rows: [pay] } = await pool.query("SELECT * FROM payments WHERE id = $1", [p.payment]);
  const { rows: [copy] } = await pool.query(
    `INSERT INTO customer_payments (customer_id, customer_name_snapshot, amount_amd, method, paid_at, pay_day, sales_manager_id, created_by, collected_by, legacy_payment_id, source, books_state, cash_state)
     VALUES ($1, $2, 6000, 'cash', $3, '2026-12-21', $4, $4, $4, $5, 'bridge', 'matched', 'received') RETURNING id`,
    [pay.customer_id, pay.customer_name_snapshot, pay.payment_date, users.rep.id, p.payment]);
  await pool.query("INSERT INTO payment_book_links (payment_id, entry_key, entry_date, entry_amount_amd, amount_amd, how) VALUES ($1, $2, '2026-12-21', 6000, 6000, 'auto')", [copy.id, `${erp}|2026-12-21|6000|${box}|1`]);
  const move = (category, origin, info) => pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, info, origin) SELECT '2026-12-22', -500, 'AMD', -500, id, $1, $2, $3 FROM cash_categories WHERE lower(name) = $4", [box, info, origin, category]);
  await move("to bank", "manual", "bank");
  await move("balance", "excel", "from the Excel");
  await pool.query("INSERT INTO cash_entries (entry_date, amount, currency, fx_rate, amount_amd, account_id, origin) VALUES ('2026-12-22', 1000, 'USD', 390, 390000, $1, 'manual')", [box]);
  const r = (await api("admin", "GET", "/api/payments2/desk-repair")).data;
  assert.deepEqual(r.in_excel.map((x) => x.info), ["from the Excel"]);
  assert.ok(!r.typed.some((x) => x.info === "bank"));
  const { rows: [amd] } = await pool.query("SELECT SUM(amount)::float8 AS s FROM cash_entries WHERE account_id = $1 AND currency = 'AMD'", [box]);
  assert.equal(r.desks.find((d) => d.name.startsWith("Direction box")).before, amd.s, "dram only");
  await move("transfer", "manual", "typed after");
  assert.equal((await api("admin", "POST", "/api/payments2/desk-repair", { seen: r.seen })).data.code, "changed");
  const again = (await api("admin", "GET", "/api/payments2/desk-repair")).data;
  assert.equal(again.typed[0].info, "typed after", "the newest first");
  assert.equal((await api("admin", "POST", "/api/payments2/desk-repair", { seen: again.seen })).data.moved, 1);
  assert.equal((await pool.query("SELECT entry_key FROM payment_book_links WHERE payment_id = $1", [copy.id])).rows[0].entry_key, `${erp}|2026-12-21|6000|${office}|1`);
  await pool.query("DELETE FROM payment_book_links WHERE payment_id = $1", [copy.id]);
  await pool.query("DELETE FROM customer_payment_events WHERE payment_id = $1", [copy.id]);
  await pool.query("DELETE FROM customer_payments WHERE id = $1", [copy.id]);
  await pool.query("DELETE FROM cash_entry_log WHERE note LIKE '%(December repair)'");
  await pool.query("UPDATE payment_cash_links SET by_hand = true");
});

test("a row a hand-over has moved since is left alone; only who manages desks may do it", async () => {
  const p = await oldRow(9000, "2026-12-20");
  const { rows: [m] } = await pool.query("INSERT INTO cash_desk_moves (from_account, to_account, amount_amd, out_entry_id, in_entry_id) VALUES ($1, $2, 9000, $3, (SELECT max(id) FROM cash_entries WHERE id <> $3)) RETURNING id", [box, office, p.entry]);
  await pool.query("INSERT INTO cash_desk_move_items (move_id, payment_id, amount_amd) VALUES ($1, $2, 9000)", [m.id, p.payment]);
  assert.equal((await api("admin", "GET", "/api/payments2/desk-repair")).data.count, 0);
  for (const who of ["accountant", "rep", "director"]) {
    assert.equal((await api(who, "GET", "/api/payments2/desk-repair")).status, 403);
    assert.equal((await api(who, "POST", "/api/payments2/desk-repair", { seen: "" })).status, 403);
  }
  await pool.query("DELETE FROM cash_desk_moves WHERE id = $1", [m.id]);
});
