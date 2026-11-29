// Improvement plan 1.9 (owner, 2026-11-29): a switched-off kind silences only the PUSH -- the in-app inbox always gets it; cash hand-over,
// fraud, approval-request and task-assigned notifications cannot be switched off at all (the server ignores an "off" for them).
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { notifyUser } from "../../src/shared/notifications.js";
import { syncNotification } from "../../src/erp/syncNotifier.js";
import { isNotificationEnabled, MANDATORY_NOTIFICATION_TYPES, NOTIFICATION_TYPES } from "../../src/shared/notificationPreferences.js";

let rep, admin, cookies = {};
test.before(async () => {
  await startTestServer();
  rep = await createUser("sales_manager");
  admin = await createUser("admin");
  cookies.rep = await loginAs(rep.email);
  cookies.admin = await loginAs(admin.email);
});
test.after(async () => {
  await pool.query("DELETE FROM notification_settings WHERE scope_type = 'user' AND scope_value = ANY($1)", [[String(rep.id), String(admin.id)]]);
  await pool.query("DELETE FROM notification_settings WHERE scope_type = 'role' AND scope_value = 'sales_manager' AND notification_type = ANY($1)", [["debt_digest", ...MANDATORY_NOTIFICATION_TYPES]]);
  await cleanupAll();
  await stopTestServer();
});

const inbox = async (userId, type) => (await pool.query("SELECT title FROM notifications WHERE user_id = $1 AND type = $2", [userId, type])).rows;

test("the mandatory kinds are the cash, fraud, approval and task alerts, and all are real kinds", () => {
  assert.deepEqual([...MANDATORY_NOTIFICATION_TYPES].sort(), ["approval_request", "cash_handoff_submitted", "fraud_alert", "task_assigned"]);
  for (const t of MANDATORY_NOTIFICATION_TYPES) assert.ok(NOTIFICATION_TYPES.includes(t), t);
});

test("a kind the person switched off still lands in the inbox; only its push is off", async () => {
  assert.equal((await apiRequest("/api/notification-settings/mine", { method: "PUT", cookie: cookies.rep, body: { notification_type: "order_status_changed", enabled: false } })).status, 204);
  assert.equal(await isNotificationEnabled(rep.id, "order_status_changed"), false, "no push");
  await notifyUser(rep.id, "order_status_changed", { title: "ITest switched off", body: "b" });
  assert.deepEqual(await inbox(rep.id, "order_status_changed"), [{ title: "ITest switched off" }], "but the inbox has it");
});

test("a mandatory kind cannot be switched off: a stored or sent 'off' is ignored, by the person or the admin's role default", async () => {
  // an old phone (or a row from before 1.9) says off
  await pool.query(
    `INSERT INTO notification_settings (scope_type, scope_value, notification_type, enabled) VALUES ('user', $1, 'fraud_alert', false)
     ON CONFLICT (scope_type, scope_value, notification_type) DO UPDATE SET enabled = false`,
    [String(rep.id)]
  );
  assert.equal(await isNotificationEnabled(rep.id, "fraud_alert"), true, "the push still goes");
  await notifyUser(rep.id, "fraud_alert", { title: "ITest hand over your cash", body: "b" });
  assert.equal((await inbox(rep.id, "fraud_alert")).length, 1);

  // the person's "off" is accepted (an old phone gets no error) but nothing changes
  assert.equal((await apiRequest("/api/notification-settings/mine", { method: "PUT", cookie: cookies.rep, body: { notification_type: "task_assigned", enabled: false } })).status, 204);
  const { rowCount } = await pool.query("SELECT 1 FROM notification_settings WHERE scope_type = 'user' AND scope_value = $1 AND notification_type = 'task_assigned'", [String(rep.id)]);
  assert.equal(rowCount, 0, "nothing stored");
  const mine = (await apiRequest("/api/notification-settings/mine", { cookie: cookies.rep })).data;
  for (const t of MANDATORY_NOTIFICATION_TYPES) {
    const p = mine.find((x) => x.notification_type === t);
    assert.deepEqual([p.enabled, p.mandatory], [true, true], t);
  }
  assert.equal(mine.find((x) => x.notification_type === "order_status_changed").mandatory, false);

  // the admin's per-role default: ignored for a mandatory kind, kept for an ordinary one
  assert.equal((await apiRequest("/api/notification-settings", { method: "PUT", cookie: cookies.admin, body: { role: "sales_manager", notification_type: "approval_request", enabled: false } })).status, 204);
  assert.equal((await apiRequest("/api/notification-settings", { method: "PUT", cookie: cookies.admin, body: { role: "sales_manager", notification_type: "debt_digest", enabled: false } })).status, 204);
  const matrix = (await apiRequest("/api/notification-settings", { cookie: cookies.admin })).data;
  const cell = (type) => matrix.find((m) => m.role === "sales_manager" && m.notification_type === type);
  assert.deepEqual([cell("approval_request").enabled, cell("approval_request").mandatory], [true, true]);
  assert.equal(cell("debt_digest").enabled, false);
  assert.equal(await isNotificationEnabled(rep.id, "approval_request"), true);
});

test("a sync batch: the inbox row holds every notice, the push only the kinds still on (Codex review)", () => {
  const reports = { type: "sync_reports_ready", text: "New reports", url: "/#/reports" };
  const task = { type: "task_assigned", text: "Call 3 debtors", url: "/#/tasks", title: "New task" };
  const both = syncNotification([reports, task], new Set(["task_assigned"]));
  assert.equal(both.type, "task_assigned", "filed under a kind whose push is on");
  assert.equal(both.content.body, "New reports · Call 3 debtors", "the inbox keeps both");
  assert.deepEqual(both.content.push, { title: "New task", body: "Call 3 debtors", url: "/#/tasks" }, "the push carries only the task, and opens Tasks");
  const none = syncNotification([reports], new Set());
  assert.equal(none.content.push, null, "everything switched off: inbox only, no push");
  assert.equal(none.type, "sync_reports_ready");
  const all = syncNotification([reports, task], new Set(["sync_reports_ready", "task_assigned"]));
  assert.equal(all.content.push.body, all.content.body);
});
