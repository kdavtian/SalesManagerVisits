import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-10-23: the Staff module -- payroll of a month, a person's day calendar (the boss marks days), premiums, the structure tree.
// Real staff rows may exist, so the test only creates and removes rows with the E2E position prefix.
test.use({ viewport: { width: 440, height: 956 } });
test.describe.configure({ mode: "serial" });
const SHOTS = process.env.STAFF_SHOTS;
const month = (() => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
})();

let bossId, repId;
test.beforeAll(async () => {
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'E2E %'");
});
test.afterAll(async () => {
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'E2E %'");
});

test("admin: payroll list, structure tree, mark a day, add a premium; the rep sees only their own pay", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const dir = await fixtures.createUser("sales_director");
  const rep = await fixtures.createUser("sales_manager");
  const { rows: [boss] } = await pool.query(
    "INSERT INTO staff_members (name, position, kind, fixed_salary_amd, user_id) VALUES ('E2E Director Anna', 'E2E Sales Director', 'director', 300000, $1) RETURNING id", [dir.id]);
  const { rows: [r] } = await pool.query(
    `INSERT INTO staff_members (name, position, kind, reports_to, fixed_salary_amd, visit_based, user_id)
     VALUES ('E2E Rep Aram', 'E2E SM YVN', 'rep', $1, 200000, true, $2) RETURNING id`, [boss.id, rep.id]);
  bossId = boss.id;
  repId = r.id;

  await page.setViewportSize({ width: 440, height: 956 });
  await loginViaUi(page, admin.email);
  await page.goto("/#/staff");
  await expect(page.locator(".st-row", { hasText: "E2E Rep Aram" })).toBeVisible({ timeout: 15000 });
  await expect(page.locator(".st-row", { hasText: "E2E Director Anna" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/payroll.png` });

  // structure: the rep hangs under the director
  await page.locator('[data-tab="tree"]').click();
  const tree = page.locator(".st-tree");
  await expect(tree.locator("li", { hasText: "E2E Director Anna" }).locator("ul .st-node", { hasText: "E2E Rep Aram" })).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/tree.png` });

  if (SHOTS) {
    await page.locator('[data-tab="people"]').click();
    await page.locator("[data-edit]", { hasText: "E2E Rep Aram" }).click();
    await expect(page.locator("#st-form")).toBeVisible();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${SHOTS}/edit.png` });
    await page.locator("#st-cancel").click();
    await page.locator('[data-tab="rules"]').click();
    await expect(page.locator("#st-min-visit")).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/rules.png` });
    await page.locator('[data-tab="pay"]').click();
  }
  // the rep's month
  await page.locator('[data-tab="pay"]').click();
  await page.locator(".st-row", { hasText: "E2E Rep Aram" }).click();
  await expect(page.locator("h1", { hasText: "E2E Rep Aram" })).toBeVisible();
  await expect(page.locator(".st-cal")).toBeVisible();
  // mark the first working day as completed
  const firstWorking = page.locator(".st-day:not(.st-day-none):not(.st-day-blank)").first();
  const dayAttr = await firstWorking.getAttribute("data-day");
  await firstWorking.click();
  await page.locator('[data-status="completed"]').click();
  await expect(page.locator(`.st-day[data-day="${dayAttr}"]`)).toHaveClass(/st-day-ok/);
  if (SHOTS) {
    await page.locator(".st-day[data-state='unpaid']").first().click();
    await expect(page.locator("#st-day-close")).toBeVisible();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${SHOTS}/day-sheet.png` });
    await page.locator("#st-day-close").click();
  }

  // a premium
  await page.locator("#st-add-item").click();
  await page.locator('#st-item-form [name="kind"]').selectOption("premium");
  await page.locator('#st-item-form [name="amount"]').fill("25000");
  await page.locator('#st-item-form button[type="submit"]').click();
  await expect(page.locator("#st-items")).toContainText("25,000");
  if (SHOTS) {
    await page.screenshot({ path: `${SHOTS}/person.png`, fullPage: true });
    await page.evaluate(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await page.goto("/#/dashboard");
    await page.goto(`/#/staff/${repId}`);
    await expect(page.locator(".st-cal")).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/person-hy.png`, fullPage: true });
    await page.locator(".st-day[data-state='unpaid']").first().click();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${SHOTS}/day-sheet-hy.png` });
    await page.locator("#st-day-close").click();
    await page.locator("#st-back").click();
    await expect(page.locator(".st-row").first()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/payroll-hy.png` });
    await page.locator('[data-tab="people"]').click();
    await page.locator("[data-edit]", { hasText: "E2E Rep Aram" }).click();
    await page.waitForTimeout(500);
    await page.locator("#st-form").evaluate((el) => el.closest(".sheet").scrollTo(0, 99999));
    await page.screenshot({ path: `${SHOTS}/edit-hy-bottom.png` });
    await page.locator("#st-cancel").click();
    await page.evaluate(() => localStorage.setItem("fieldvisits_lang", "en"));
    await page.goto("/#/dashboard");
    await page.goto("/#/staff");
  }
  const { rows: [item] } = await pool.query("SELECT amount_amd::float8 AS a FROM staff_pay_items WHERE staff_id = $1", [repId]);
  expect(item.a).toBe(25000);
  const { rows: [mark] } = await pool.query("SELECT status FROM staff_days WHERE staff_id = $1 AND day = $2", [repId, dayAttr]);
  expect(mark.status).toBe("completed");

  // the rep: only their own, and cannot mark days
  await page.context().clearCookies();
  await page.evaluate(() => localStorage.clear());
  await loginViaUi(page, rep.email);
  await page.goto("/#/staff");
  await expect(page.locator(".st-row")).toHaveCount(1, { timeout: 15000 });
  await expect(page.locator(".st-row")).toContainText("E2E Rep Aram");
  await page.locator(".st-row").click();
  await expect(page.locator(".st-cal")).toBeVisible();
  await page.locator(".st-day[data-state='paid'], .st-day[data-state='unpaid'], .st-day[data-state='future']").first().click();
  await expect(page.locator('[data-status="completed"]')).toHaveCount(0);
  void month;
  void bossId;
});

// Owner, 2026-12-05: "add how each staff member's salary was calculated ... whenever it shows already some paid amount, it need to show the
// details: the dates and the payment amount and payment type (cash or card)".
test("a person's month: the day-pay formula, and the Paid number opens into its payments (day, cash or bank, amount)", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const stamp = Date.now();
  const { rows: [cat] } = await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'salary' LIMIT 1");
  test.skip(!cat, "no Salary category in this database");
  const { rows: [desk] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`E2E Desk ${stamp}`]);
  const { rows: [bank] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'bank') RETURNING id", [`E2E Bank ${stamp}`]);
  try {
    for (const [day, amount, acc] of [["05", 60000, desk.id], ["18", 90000, bank.id]]) {
      await pool.query(
        "INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, account_id, info, origin) VALUES ($1, $2, $2, $3, $4, 'E2E SM YVN', 'manual')",
        [`${month}-${day}`, -amount, cat.id, acc]
      );
    }
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await loginViaUi(page, admin.email);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/#/dashboard");
      await page.goto(`/#/staff/${repId}`);
      await expect(page.locator(".st-cal")).toBeVisible({ timeout: 15000 });
      await expect(page.locator(".st-card").first()).toContainText("200,000 ÷");
      const open = page.locator('[data-more="st-pay-lines"]');
      await expect(open).toContainText("2");
      await expect(page.locator("#st-pay-lines")).toBeHidden();
      await open.click();
      const lines = page.locator("#st-pay-lines .st-line");
      await expect(lines).toHaveCount(2);
      await expect(lines.nth(0)).toContainText(/^5 \S+ · Կանխիկ/);
      await expect(lines.nth(0)).toContainText("60,000");
      await expect(lines.nth(1)).toContainText(/^18 \S+ · Բանկ/);
      await expect(lines.nth(1)).toContainText("90,000");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      if (process.env.STAFF_PAY_SHOTS) await page.screenshot({ path: `${process.env.STAFF_PAY_SHOTS}/pay-lines-hy-${width}.png`, fullPage: true });
      await open.click();
      await expect(page.locator("#st-pay-lines")).toBeHidden();
    }
  } finally {
    await pool.query("DELETE FROM cash_entries WHERE account_id = ANY($1)", [[desk.id, bank.id]]);
    await pool.query("DELETE FROM cash_accounts WHERE id = ANY($1)", [[desk.id, bank.id]]);
  }
});

// Owner, 2026-12-06 (docs/staff-roadmap.md, step A): "when user record start date of sales rep 14/12/26, it still calculates % from cash
// collected, even though it should start from only 14/12/26"; and an empty list of directions is no longer "the whole company".
test("the % counts from the start date only, and says so; a % cannot be saved without directions or \"all\"", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const stamp = Date.now();
  const channel = `E2E CH ${stamp}`;
  const { rows: [cat] } = await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order' LIMIT 1");
  test.skip(!cat, "no Oil order category in this database");
  const { rows: [desk] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`E2E Desk ${stamp}`]);
  try {
    for (const [day, amount] of [["05", 400000], ["20", 1000000]]) {
      await pool.query(
        "INSERT INTO cash_entries (entry_date, amount, amount_amd, category_id, account_id, sales_rep, info, origin) VALUES ($1, $2, $2, $3, $4, $5, 'E2E window', 'manual')",
        [`${month}-${day}`, amount, cat.id, desk.id, channel]
      );
    }
    await pool.query(
      "UPDATE staff_members SET commission_basis = 'collected', commission_pct = 2, commission_channels = $2, start_date = $3 WHERE id = $1",
      [repId, [channel], `${month}-14`]
    );
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await loginViaUi(page, admin.email);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/#/dashboard");
      await page.goto(`/#/staff/${repId}`);
      await expect(page.locator(".st-cal")).toBeVisible({ timeout: 15000 });
      const card = page.locator(".st-card").first();
      await expect(card).toContainText("1,000,000"); // the money of the 20th only
      await expect(card).toContainText("20,000"); // 2 % of it
      await expect(card).not.toContainText("1,400,000");
      await expect(card).toContainText("Հաշվվում է միայն 14 ");
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      if (process.env.STAFF_A_SHOTS) await page.screenshot({ path: `${process.env.STAFF_A_SHOTS}/window-hy-${width}.png`, fullPage: true });
    }
    // the form: with a %, either directions or "all"; an empty list is refused next to the button, in the person's language
    await page.goto("/#/staff");
    await page.locator('[data-tab="people"]').click();
    await page.locator("[data-edit]", { hasText: "E2E Rep Aram" }).click();
    const form = page.locator("#st-form");
    await expect(form).toBeVisible();
    await expect(form.locator('[name="commission_channels"]')).toBeVisible();
    await form.locator('[name="commission_channels"]').fill("");
    await form.locator('button[type="submit"]').click();
    await expect(form).toContainText("Ընտրեք ուղղությունները");
    if (process.env.STAFF_A_SHOTS) await page.screenshot({ path: `${process.env.STAFF_A_SHOTS}/form-refused-hy.png` });
    await form.locator('[name="commission_all_channels"]').check();
    await expect(form.locator('[name="commission_channels"]')).toBeHidden();
    await form.locator('button[type="submit"]').click();
    await expect(form).toBeHidden();
    const { rows: [saved] } = await pool.query("SELECT commission_all_channels AS a, commission_channels AS c FROM staff_members WHERE id = $1", [repId]);
    expect(saved).toEqual({ a: true, c: null });
    // without a percentage the directions are not asked at all
    await page.locator("[data-edit]", { hasText: "E2E Rep Aram" }).click();
    await form.locator('[name="commission_basis"]').selectOption("none");
    await expect(form.locator('[name="commission_all_channels"]')).toBeHidden();
    await page.locator("#st-cancel").click();
  } finally {
    await pool.query("DELETE FROM cash_entries WHERE account_id = $1", [desk.id]);
    await pool.query("DELETE FROM cash_accounts WHERE id = $1", [desk.id]);
  }
});
