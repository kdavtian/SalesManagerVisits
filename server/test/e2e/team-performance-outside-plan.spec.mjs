import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-05: "SM CAS" collected 70,000 in Excel but is not a channel of the plan, so the Team performance total was 70,000 under
// Excel with no word about it. The total card now names such directions.
const SHOTS = process.env.PERF_SHOTS;
const RUN = Date.now();
const IN_PLAN = `SM E2E ${RUN}`;
const OUTSIDE = `SM CAS ${RUN}`;
// the month the screen asks for: the browser runs on Yerevan time (the nightly run starts at 00:15 there, still the day before in UTC)
const MONTH = `${new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Yerevan", year: "numeric", month: "2-digit" }).format(new Date())}-01`;
let planId, channelId;

// the plan goes before the test's own clean-up removes the admin who made it
async function removeAll() {
  if (planId) await pool.query("DELETE FROM perf_plans WHERE id = $1", [planId]);
  await pool.query("DELETE FROM sales_performance WHERE rep_name = ANY($1)", [[IN_PLAN, OUTSIDE]]);
  if (channelId) await pool.query("DELETE FROM sales_channels WHERE id = $1", [channelId]);
}

test("the total card names a direction Excel has numbers for that is not in the plan", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  // one live plan a month (unique index): a database that already has this month's plan keeps it
  const { rowCount: live } = await pool.query("SELECT 1 FROM perf_plans WHERE month = $1 AND status IN ('draft', 'pending_approval', 'approved', 'rejected')", [MONTH]);
  test.skip(live > 0, "this month already has a live plan in this database");
  try {
  channelId = (await pool.query("INSERT INTO sales_channels (code, name) VALUES ($1, $1) RETURNING id", [IN_PLAN])).rows[0].id;
  const { rows: [v] } = await pool.query("SELECT COALESCE(MAX(version), 0) + 1 AS v FROM perf_plans WHERE month = $1", [MONTH]);
  planId = (await pool.query("INSERT INTO perf_plans (month, version, status, created_by) VALUES ($1, $2, 'approved', $3) RETURNING id", [MONTH, v.v, admin.id])).rows[0].id;
  await pool.query("INSERT INTO perf_plan_targets (plan_id, channel_id, sales_target_amd) VALUES ($1, $2, 8000000)", [planId, channelId]);
  await pool.query("INSERT INTO sales_performance (rep_name, month, sales_amd, collected_amd) VALUES ($1, $3, 3054600, 2700100), ($2, $3, 0, 70000)", [IN_PLAN, OUTSIDE, MONTH]);
  await loginViaUi(page, admin.email);
  if (SHOTS) await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  for (const width of SHOTS ? [320, 390] : [390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/#/team-performance");
    if (SHOTS) await page.reload(); // the language is read at load
    const note = page.locator(".perf-aggregate-card #perf-outside-plan");
    await expect(note).toBeVisible({ timeout: 15000 });
    await expect(note.locator(".perf-outside-row")).toHaveCount(1);
    await expect(note.locator(".perf-outside-row")).toContainText(OUTSIDE);
    await expect(note.locator(".perf-outside-row")).toContainText("70,000");
    const card = page.locator(".perf-aggregate-card");
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/perf-outside-${width}.png` });
  }
  } finally {
    await removeAll();
  }
});
