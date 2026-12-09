import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Staff roadmap step C, points 9 + 11 (owner, 2026-12-09): one "Pay rule" card in the person sheet (salary, %, visit rule, days off) with
// the DAY it starts; a day before last month warns in red, a later day says it starts by itself; the person page lists the month's rules.
const today = new Date(Date.now() + 4 * 3600000).toISOString().slice(0, 10);
const month = today.slice(0, 7);
const shift = (m, d) => {
  const x = new Date(`${m}-01T00:00:00Z`);
  x.setUTCMonth(x.getUTCMonth() + d);
  return x.toISOString().slice(0, 7);
};

test("@smoke the Pay rule card: a change starts on the chosen day; the person page shows both rules of the month", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const { rows } = await pool.query(
    "INSERT INTO staff_members (name, position, kind, fixed_salary_amd, start_date) VALUES ('ZZ E2E Pay Rule', 'E2E PayRule', 'office', 260000, '2025-01-01') RETURNING id"
  );
  const id = rows[0].id;
  await pool.query("INSERT INTO staff_pay_rules (staff_id, from_date, fixed_salary_amd) VALUES ($1, '2025-01-01', 260000)", [id]);
  const shots = process.env.SHOTS;
  try {
    if (process.env.SHOTS_LANG) await page.addInitScript((l) => localStorage.setItem("fieldvisits_lang", l), process.env.SHOTS_LANG);
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, admin.email);
    await page.goto("/#/staff");
    await page.locator('[data-tab="people"]').click();
    await page.locator(`[data-edit="${id}"]`).click();
    const card = page.locator(".st-rule-card");
    await expect(card).toBeVisible();
    for (const n of ["fixed_salary_amd", "commission_basis", "commission_pct", "visit_based", "min_visit_pct", "paid_dayoffs_per_month", "from_date"]) {
      await expect(card.locator(`[name="${n}"]`)).toHaveCount(1);
    }
    const from = card.locator('[name="from_date"]');
    await expect(from).toHaveValue(`${month}-01`);
    await from.fill(`${shift(month, -3)}-10`);
    await expect(page.locator("#st-rule-past")).toBeVisible();
    await from.fill(`${shift(month, 2)}-05`);
    await expect(page.locator("#st-rule-past")).toBeHidden();
    await expect(page.locator("#st-rule-later")).toBeVisible();
    // the second day of the month: the month then has two rules
    const second = `${month}-02`;
    await from.fill(second);
    await expect(page.locator("#st-rule-later")).toBeHidden();
    await card.locator('[name="fixed_salary_amd"]').fill("390000");
    await card.locator('[name="paid_dayoffs_per_month"]').fill("2");
    if (shots) {
      await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(500); // the sheet's slide-in
      await page.screenshot({ path: `${shots}/pay-rule-card-390.png` });
      await page.setViewportSize({ width: 320, height: 700 });
      await card.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(500); // the sheet's slide-in
      await page.screenshot({ path: `${shots}/pay-rule-card-320.png` });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.locator('#st-form button[type="submit"]').click();
    await expect(card).toBeHidden();
    const saved = (await pool.query("SELECT from_date::text AS d, fixed_salary_amd::float8 AS s, paid_dayoffs_per_month AS o FROM staff_pay_rules WHERE staff_id = $1 ORDER BY from_date", [id])).rows;
    expect(saved).toEqual([{ d: "2025-01-01", s: 260000, o: 0 }, { d: second, s: 390000, o: 2 }]);
    // the person page: the two rules of the month and the history list
    await page.goto(`/#/staff/${id}?month=${month}`);
    const view = page.locator(".st-view");
    await expect(view.locator(".st-card")).toContainText("390,000");
    await page.locator('[data-more="st-rule-hist"]').click();
    await expect(page.locator("#st-rule-hist .st-line")).toHaveCount(2);
    if (shots) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: `${shots}/pay-rule-person-390.png`, fullPage: false });
    }
  } finally {
    await pool.query("DELETE FROM staff_members WHERE id = $1", [id]);
  }
});
