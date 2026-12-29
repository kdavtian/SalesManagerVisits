// A new payment's sales manager, by the customer (money/routes/payments.js GET /manager-of/:customerId).
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

test.before(startTestServer);
test.after(async () => {
  await cleanupAll();
  await stopTestServer();
});

test("the customer's sales manager for a new payment: its rep, else its direction's; only who may enter for others asks (owner, 2026-12-30)", async () => {
  const [admin, rep, holder, gone] = [await createUser("admin"), await createUser("sales_manager"), await createUser("sales_manager"), await createUser("sales_manager")];
  const cookie = await loginAs(admin.email);
  const code = `PM ${Date.now()}`;
  await pool.query("INSERT INTO sales_channels (code, name) VALUES ($1, $1)", [code]);
  const { rows: [staff] } = await pool.query("INSERT INTO staff_members (name, position, kind, user_id, start_date) VALUES ($1, $1, 'rep', $2, '2026-01-01') RETURNING id", [code, holder.id]);
  await pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, '2026-01-01')", [staff.id, code]);
  const own = await createCustomer({ created_by: admin.id, assigned_manager_id: rep.id });
  const byChannel = await createCustomer({ created_by: admin.id, sales_channel: code });
  const left = await createCustomer({ created_by: admin.id, assigned_manager_id: gone.id });
  await pool.query("UPDATE customers SET assigned_manager_id = NULL WHERE id = $1", [byChannel.id]);
  await pool.query("UPDATE users SET status = 'offboarded' WHERE id = $1", [gone.id]);
  const of = async (id, c = cookie) => apiRequest(`/api/payments/manager-of/${id}`, { cookie: c });
  try {
    assert.deepEqual((await of(own.id)).data, { id: rep.id });
    assert.deepEqual((await of(byChannel.id)).data, { id: holder.id });
    assert.deepEqual((await of(left.id)).data, { id: null }, "a login that is not active is not offered");
    assert.equal((await of("x")).status, 400);
    assert.equal((await of(own.id, await loginAs(rep.email))).status, 403);
  } finally {
    await pool.query("DELETE FROM staff_members WHERE id = $1", [staff.id]);
    await pool.query("DELETE FROM customers WHERE id = $1", [byChannel.id]);
    await pool.query("DELETE FROM sales_channels WHERE code = $1", [code]);
  }
});
