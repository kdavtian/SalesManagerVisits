// Team performance (owner, 2026-12-05): a direction Excel has numbers for that is not a channel of the plan is in no card, so the
// "Total (all channels)" was silently under Excel (SM CAS, 70,000). The dashboard now lists such directions.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const RUN = Date.now();
const IN_PLAN = `SM InPlan ${RUN}`;
const OUTSIDE = `SM Outside ${RUN}`;
const ZERO = `SM Zero ${RUN}`;
const MONTH = "2032-05-01";
let admin, adminCookie, repCookie, channelId, planId;

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  adminCookie = await loginAs(admin.email);
  repCookie = await loginAs((await createUser("sales_manager")).email);
  channelId = (await pool.query("INSERT INTO sales_channels (code, name) VALUES ($1, $1) RETURNING id", [IN_PLAN])).rows[0].id;
  planId = (await pool.query("INSERT INTO perf_plans (month, version, status, created_by) VALUES ($1, 950, 'approved', $2) RETURNING id", [MONTH, admin.id])).rows[0].id;
  await pool.query("INSERT INTO perf_plan_targets (plan_id, channel_id, sales_target_amd) VALUES ($1, $2, 8000000)", [planId, channelId]);
  await pool.query(
    `INSERT INTO sales_performance (rep_name, month, sales_amd, collected_amd) VALUES
       ($1, $4, 3054600, 2700100), ($2, $4, 0, 70000), ($3, $4, 0, 0), ($2, '2032-04-01', 5, 5)`,
    [IN_PLAN, OUTSIDE, ZERO, MONTH]
  );
});
test.after(async () => {
  await pool.query("DELETE FROM perf_plans WHERE id = $1", [planId]);
  await pool.query("DELETE FROM sales_performance WHERE rep_name = ANY($1)", [[IN_PLAN, OUTSIDE, ZERO]]);
  await pool.query("DELETE FROM sales_channels WHERE id = $1", [channelId]);
  await cleanupAll();
  await stopTestServer();
});

test("the dashboard lists a direction with numbers this month that is not in the plan; plan channels, empty rows and other months are not listed", async () => {
  const res = await apiRequest(`/api/team-performance/plans/${planId}/dashboard`, { cookie: adminCookie });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual(res.data.channels.map((c) => c.channel_code), [IN_PLAN]);
  const mine = res.data.outside_plan.filter((r) => r.rep_name.endsWith(String(RUN)));
  assert.deepEqual(mine, [{ rep_name: OUTSIDE, sales_amd: 0, collected_amd: 70000 }]);
  assert.ok(!res.data.outside_plan.some((r) => r.rep_name === "Sales Director"), "the shared block is a sum, not a direction");
});

test("the shared Sales Director block is never listed, whatever it holds", async () => {
  const { rows: [had] } = await pool.query("SELECT 1 FROM sales_performance WHERE rep_name = 'Sales Director' AND month = $1", [MONTH]);
  if (!had) await pool.query("INSERT INTO sales_performance (rep_name, month, sales_amd, collected_amd) VALUES ('Sales Director', $1, 9, 9)", [MONTH]);
  try {
    const res = await apiRequest(`/api/team-performance/plans/${planId}/dashboard`, { cookie: adminCookie });
    assert.ok(!res.data.outside_plan.some((r) => r.rep_name === "Sales Director"));
  } finally {
    if (!had) await pool.query("DELETE FROM sales_performance WHERE rep_name = 'Sales Director' AND month = $1", [MONTH]);
  }
});

test("a sales manager still cannot read the cross-channel dashboard", async () => {
  assert.equal((await apiRequest(`/api/team-performance/plans/${planId}/dashboard`, { cookie: repCookie })).status, 403);
});
