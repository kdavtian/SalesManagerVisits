// The audit library (owner, 2026-12-28): what nothing wrote down before is written down, the histories stand next to it, nobody changes a line.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { auditLines, AUDIT_SOURCES } from "../../src/system/auditLibrary.js";
import { changesOf, rulesFor } from "../../src/system/auditTrail.js";

const users = {};
const cookies = {};
test.before(async () => {
  await startTestServer();
  for (const role of ["admin", "ceo", "accountant", "sales_manager"]) {
    users[role] = await createUser(role);
    cookies[role] = await loginAs(users[role].email);
  }
});
test.after(async () => {
  await cleanupAll();
  await stopTestServer();
});
const api = (who, method, url, body) => apiRequest(url, { method, cookie: cookies[who], ...(body ? { body } : {}) });
// lines written after the answer: wait a moment for them
async function lines(filter, atLeast = 1) {
  let rows = [];
  for (let i = 0; i < 40; i++) {
    ({ rows } = await auditLines(filter));
    if (rows.length >= atLeast) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  return rows;
}

test("every history is readable, together and one by one", async () => {
  assert.ok(AUDIT_SOURCES.length > 20);
  for (const area of [null, "money", "orders", "customers", "products", "team", "security", "settings", "files", "other"]) {
    const page = await auditLines({ area, automatic: true, q: "a", from: "2026-01-01", to: "2030-01-01", userId: null });
    assert.ok(Array.isArray(page.rows), area);
  }
});

test("a sign-in and a wrong password are lines; the password itself never", async () => {
  await apiRequest("/api/auth/login", { method: "POST", body: { email: users.sales_manager.email, password: "wrong-Secret-1" } });
  const rows = await lines({ area: "security", userId: users.sales_manager.id }, 2);
  assert.deepEqual(rows.slice(0, 2).map((r) => r.action), ["login_failed", "login"]);
  assert.ok(!JSON.stringify(rows).includes("wrong-Secret-1"));
});

test("a cash expense: made, changed and deleted, each with what it was", async () => {
  const e = (await api("sales_manager", "POST", "/api/cash-expenses", { amount_amd: 5000, purpose: "fuel" })).data;
  await api("sales_manager", "PATCH", `/api/cash-expenses/${e.id}`, { amount_amd: 9000 });
  assert.equal((await api("sales_manager", "DELETE", `/api/cash-expenses/${e.id}`)).status, 204);
  const rows = (await lines({ area: "money", userId: users.sales_manager.id }, 3)).filter((r) => r.entity === "cash_expense");
  assert.deepEqual(rows.map((r) => [r.action, r.before?.amount_amd ?? null, r.after?.amount_amd ?? null]), [["delete", 9000, null], ["update", 5000, 9000], ["create", null, 5000]]);
});

test("people and settings: who changed what from what to what; a refused change is no line", async () => {
  const id = users.sales_manager.id;
  await api("admin", "PATCH", `/api/users/${id}/role`, { role: "warehouse_manager" });
  await api("admin", "PATCH", `/api/users/${id}/role`, { role: "nobody" });
  await api("admin", "PATCH", `/api/users/${id}/password`, { password: "another-Secret-2" });
  const mine = await lines({ userId: users.admin.id, q: String(id) }, 2);
  const role = mine.find((r) => r.action === "update");
  assert.deepEqual([role.before.role, role.after.role], ["sales_manager", "warehouse_manager"]);
  assert.equal(mine.filter((r) => r.action === "update").length, 1);
  assert.ok(mine.some((r) => r.action === "password" && r.area === "security"));
  assert.ok(!JSON.stringify(mine).includes("another-Secret-2"));

  const was = (await pool.query("SELECT checkin_radius_meters AS m FROM app_settings WHERE id = 1")).rows[0].m;
  await api("admin", "PATCH", "/api/settings", { checkin_radius_meters: was + 7 });
  const set = (await lines({ area: "settings", userId: users.admin.id }))[0];
  assert.deepEqual([set.before.checkin_radius_meters, set.after.checkin_radius_meters], [was, was + 7]);
  await api("admin", "PATCH", "/api/settings", { checkin_radius_meters: was });
});

test("a download and a deletion are lines; the audit's own download too", async () => {
  const xlsx = await api("ceo", "GET", "/api/audit/xlsx?area=money");
  assert.equal(xlsx.status, 200);
  assert.ok((await lines({ userId: users.ceo.id, area: "security" }, 2)).some((r) => r.action === "export" && r.entity === "audit"));
  assert.equal(rulesFor("DELETE", "/api/customers/12").write({ user: users.admin, body: { reason: "twice" } }).entityId, "12");
  assert.equal(rulesFor("DELETE", "/api/me/avatar"), null);
  assert.equal(rulesFor("DELETE", "/api/payments/5"), null, "it keeps its own history");
  assert.equal(rulesFor("GET", "/api/customers"), null);
  assert.deepEqual(changesOf({ pin: "a", x: 1 }, { pin: "b", x: 1 }, { hidden: new Set(["pin"]) }), { before: { pin: "•••" }, after: { pin: "••••" } });
});

test("the database refuses to change, delete or empty the log", async () => {
  await assert.rejects(pool.query("UPDATE audit_log SET label = 'x'"), /never changed/);
  await assert.rejects(pool.query("DELETE FROM audit_log"), /never changed/);
  await assert.rejects(pool.query("TRUNCATE audit_log"), /never changed/);
});

test("pages follow each other without a gap or a repeat, also through many lines of one moment", async () => {
  const c = await createCustomer({ created_by: users.admin.id });
  await pool.query("INSERT INTO customer_credit_limit_log (customer_id, old_limit, new_limit, changed_by, changed_at) SELECT $1, g, g + 1, $2, '2026-05-05 10:00' FROM generate_series(1, 70) g", [c.id, users.admin.id]);
  await pool.query("INSERT INTO customer_level_audit (customer_id, old_tier, new_tier, reason, changed_by, changed_at) VALUES ($1, NULL, 'gold', 'x', $2, '2026-05-05 10:00')", [c.id, users.admin.id]);
  const seen = [];
  let cursor = null;
  do {
    const page = await auditLines({ area: "customers", userId: users.admin.id, from: "2026-05-05", to: "2026-05-05", cursor, limit: 20 });
    seen.push(...page.rows.map((r) => `${r.source}${r.id}`));
    cursor = page.next;
  } while (cursor);
  assert.equal(seen.length, 71);
  assert.equal(new Set(seen).size, 71);
});

test("admin and the CEO only", async () => {
  assert.equal((await api("admin", "GET", "/api/audit")).status, 200);
  assert.equal((await api("ceo", "GET", "/api/audit/people")).status, 200);
  assert.equal((await api("accountant", "GET", "/api/audit")).status, 403);
  assert.equal((await api("admin", "GET", "/api/audit?cursor=nonsense")).status, 400);
});
