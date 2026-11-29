import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Improvement plan 1.8 (owner, 2026-11-29: "log only"): on a person's Staff page the month shows approved / paid bonus-challenge claims
// (read-only; a claim typed again by hand is flagged and not counted twice), removing an item asks for a reason, and admin / CEO open a
// "History" sheet with every pay change. The accountant still edits pay but has no History button.
test.describe.configure({ mode: "serial" });
const SHOTS = process.env.STAFF_SHOTS;
const month = (() => {
  const d = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Yerevan" }));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
})();

let templateId, roundId;
test.beforeAll(async () => {
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'E2EH %'");
});
test.afterAll(async () => {
  if (roundId) await pool.query("DELETE FROM bonus_reward_claims WHERE round_id = $1", [roundId]);
  if (roundId) await pool.query("DELETE FROM bonus_challenge_rounds WHERE id = $1", [roundId]);
  if (templateId) await pool.query("DELETE FROM bonus_challenge_templates WHERE id = $1", [templateId]);
  await pool.query("DELETE FROM staff_audit WHERE staff_name LIKE 'E2EH %'");
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'E2EH %'");
});

async function openPerson(page, staffId, lang) {
  await page.evaluate((l) => localStorage.setItem("fieldvisits_lang", l), lang);
  await page.goto("/#/dashboard");
  await page.goto(`/#/staff/${staffId}?month=${month}`);
  await expect(page.locator(".st-cal")).toBeVisible({ timeout: 15000 });
}

test("bonus claims in the month, remove with a reason, the History sheet (admin); no History for the accountant", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const accountant = await fixtures.createUser("accountant");
  const rep = await fixtures.createUser("sales_manager");
  const { rows: [s] } = await pool.query(
    "INSERT INTO staff_members (name, position, kind, fixed_salary_amd, user_id) VALUES ('E2EH Rep Gor', 'E2EH SM', 'rep', 200000, $1) RETURNING id",
    [rep.id]
  );
  const { rows: [t] } = await pool.query(
    `INSERT INTO bonus_challenge_templates (title, type, audience_mode, audience_roles, recurrence, validation_grace_days)
     VALUES ('Castrol Magnatec ամսվա մարտահրավեր', 'single_metric', 'selected_roles', ARRAY['sales_manager'], 'once', 1) RETURNING id`
  );
  templateId = t.id;
  const { rows: [r] } = await pool.query(
    `INSERT INTO bonus_challenge_rounds (template_id, start_at, end_at, validation_deadline_at, snapshot_rules, status) VALUES ($1, now() - interval '9 days', now() - interval '3 days', now() - interval '1 day', '{}', 'ended') RETURNING id`,
    [templateId]
  );
  roundId = r.id;
  await pool.query("INSERT INTO bonus_reward_claims (round_id, user_id, amount_amd, status, approved_by, approved_at) VALUES ($1, $2, 15000, 'approved', $3, now())", [roundId, rep.id, admin.id]);

  await loginViaUi(page, admin.email);
  // the same bonus also typed by hand, plus a premium to remove
  await pool.query("INSERT INTO staff_pay_items (staff_id, month, kind, amount_amd, note) VALUES ($1, $2, 'bonus', 15000, 'մարտահրավեր'), ($1, $2, 'premium', 30000, 'Q3')", [s.id, `${month}-01`]);
  // a salary change through the app's own API module (sends the CSRF header like the screen does)
  await page.evaluate(async (id) => {
    const { api } = await import("/js/api.js");
    await api.updateStaffPerson(id, { fixed_salary_amd: 220000, reason: "Բարձրացում" });
  }, s.id);

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await openPerson(page, s.id, "hy");
    const claim = page.locator(".st-claim");
    await expect(claim).toHaveCount(1);
    await expect(claim).toHaveClass(/st-claim-dup/);
    await expect(claim.locator(".st-claim-flag")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.locator("#st-items").screenshot({ path: `${SHOTS}/items-claims-hy-${width}.png` });
  }

  // "Not a duplicate" (owner, 2026-11-29): the admin says the claim is a separate bonus; it then counts, and can be undone
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await openPerson(page, s.id, "hy");
    await page.locator(".st-claim [data-notdup]").click();
    await expect(page.locator("#st-notdup-form")).toBeVisible();
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/not-duplicate-sheet-hy-${width}.png` });
    await page.locator("#st-notdup-cancel").click();
  }
  await page.locator(".st-claim [data-notdup]").click();
  await page.locator('#st-notdup-form [name="reason"]').fill("Երկու տարբեր բոնուս");
  await page.locator('#st-notdup-form button[type="submit"]').click();
  await expect(page.locator(".st-claim")).not.toHaveClass(/st-claim-dup/);
  await expect(page.locator(".st-claim [data-dupagain]")).toBeVisible();
  if (SHOTS) await page.locator("#st-items").screenshot({ path: `${SHOTS}/items-not-duplicate-hy-320.png` });
  const { rows: [nd] } = await pool.query("SELECT payroll_not_duplicate FROM bonus_reward_claims WHERE round_id = $1", [roundId]);
  expect(nd.payroll_not_duplicate).toBe(true);
  await page.locator(".st-claim [data-dupagain]").click();
  await expect(page.locator(".st-claim")).toHaveClass(/st-claim-dup/);

  // remove the premium: a sheet asks first, with a reason
  await page.setViewportSize({ width: 390, height: 844 });
  const premiumRow = page.locator("#st-items .st-line", { hasText: "30,000" });
  await premiumRow.locator("[data-del]").click();
  await expect(page.locator("#st-del-form")).toBeVisible();
  await page.waitForTimeout(500);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/delete-sheet-hy-390.png` });
  await page.locator('#st-del-form [name="reason"]').fill("Երկու անգամ էր մուտքագրված");
  await page.locator('#st-del-form button[type="submit"]').click();
  await expect(page.locator("#st-items .st-line", { hasText: "30,000" })).toHaveCount(0);
  const { rows: [gone] } = await pool.query("SELECT deleted_at IS NOT NULL AS gone, delete_reason FROM staff_pay_items WHERE staff_id = $1 AND kind = 'premium'", [s.id]);
  expect(gone).toEqual({ gone: true, delete_reason: "Երկու անգամ էր մուտքագրված" });

  // History
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await openPerson(page, s.id, "hy");
    await page.locator("#st-history").click();
    const hist = page.locator(".st-hist");
    await expect(hist).toBeVisible();
    await expect(hist.locator('[data-action="item_deleted"]')).toContainText("Երկու անգամ էր մուտքագրված");
    await expect(hist.locator('[data-action="pay_settings_changed"]')).toContainText("220,000");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await page.waitForTimeout(500); // the sheet's slide-in
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/history-hy-${width}.png` });
    await page.locator("#st-hist-close").click();
  }

  // the accountant: still edits pay, no History
  await page.context().clearCookies();
  await page.evaluate(() => localStorage.clear());
  await loginViaUi(page, accountant.email);
  await openPerson(page, s.id, "en");
  await expect(page.locator("#st-add-item")).toBeVisible();
  await expect(page.locator("#st-history")).toHaveCount(0);
  await expect(page.locator(".st-claim [data-notdup]")).toHaveCount(0);
});
