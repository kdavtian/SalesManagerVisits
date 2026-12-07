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
    await pool.query("INSERT INTO sales_channels (code, name) VALUES ($1, $1)", [channel]);
    await pool.query("UPDATE staff_members SET commission_basis = 'collected', commission_pct = 2, start_date = $2 WHERE id = $1", [repId, `${month}-14`]);
    await pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, '2000-01-01')", [repId, channel]);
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
    // the form (docs/staff-roadmap.md, step B): the person's directions with their dates, picked from the list, never typed
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#/staff");
    await page.locator('[data-tab="people"]').click();
    await page.locator("[data-edit]", { hasText: "E2E Rep Aram" }).click();
    const form = page.locator("#st-form");
    await expect(form).toBeVisible();
    const item = form.locator(".st-ch-item");
    await expect(item).toHaveCount(1);
    await expect(item).toContainText(channel);
    // the boss takes the same direction from the 20th: asked first, then moved -- the rep's row ends on the 19th
    await page.locator("#st-cancel").click();
    await page.locator(`[data-edit="${bossId}"]`).click();
    await form.locator('[name="commission_basis"]').selectOption("collected");
    await expect(form.locator("#st-ch-list")).toContainText("Ուղղություններ չկան");
    await form.locator("#st-ch-code").selectOption(channel);
    await form.locator("#st-ch-from").fill(`${month}-20`);
    await form.locator("#st-ch-give").click();
    await expect(form.locator("#st-ch-taken")).toContainText("E2E Rep Aram");
    expect((await pool.query("SELECT 1 FROM staff_assignments WHERE staff_id = $1", [bossId])).rowCount).toBe(0);
    if (process.env.STAFF_A_SHOTS) await form.locator("#st-ch-row").screenshot({ path: `${process.env.STAFF_A_SHOTS}/channels-taken-hy.png` });
    await form.locator('[data-ch-mode="move"]').click();
    await expect(item).toHaveCount(1);
    await expect(form.locator("#st-ch-taken")).toBeHidden();
    const { rows: now } = await pool.query("SELECT staff_id, from_date::text AS f, to_date::text AS t FROM staff_assignments WHERE channel_code = $1 ORDER BY from_date", [channel]);
    expect(now).toEqual([{ staff_id: repId, f: "2000-01-01", t: `${month}-19` }, { staff_id: bossId, f: `${month}-20`, t: null }]);
    // the last day is asked in place; removing needs a second tap
    await item.locator("[data-ch-end]").click();
    await item.locator(".st-ch-to").fill(`${month}-25`);
    await item.locator("[data-ch-end-ok]").click();
    await expect(item).toContainText("25");
    await expect(item.locator("[data-ch-end]")).toHaveCount(0);
    if (process.env.STAFF_A_SHOTS) await page.screenshot({ path: `${process.env.STAFF_A_SHOTS}/channels-form-hy-390.png` });
    await item.locator("[data-ch-del]").click();
    await expect(item).toHaveCount(1);
    await item.locator("[data-ch-del]").click();
    await expect(item).toHaveCount(0);
    // one client: typed, found, tapped -- the row names the client; a second tap on x removes it
    const client = await fixtures.createCustomer({ name: `E2E Given ${stamp}`, created_by: admin.id });
    await pool.query("UPDATE customers SET erp_customer_id = $2 WHERE id = $1", [client.id, `e2e-${stamp}`]);
    // the client's direction is the rep's on that day: giving the client takes it out of the rep's pay, so it is asked first, by name
    await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [client.id, channel]);
    await pool.query("UPDATE staff_members SET commission_basis = 'collected', commission_pct = 1 WHERE id = $1", [repId]);
    await form.locator("#st-ch-from").fill(`${month}-10`);
    await form.locator("#st-cl-q").fill(`E2E Given ${stamp}`);
    await form.locator(".st-cl-hit", { hasText: `E2E Given ${stamp}` }).click();
    await expect(form.locator("#st-ch-taken")).toContainText("E2E Rep Aram");
    await expect(form.locator('[data-ch-mode="share"]')).toHaveCount(0);
    await expect(item).toHaveCount(0);
    if (process.env.STAFF_A_SHOTS) await form.locator("#st-ch-row").screenshot({ path: `${process.env.STAFF_A_SHOTS}/client-through-hy.png` });
    await form.locator('[data-ch-mode="move"]').click();
    await expect(form.locator("#st-ch-taken")).toBeHidden();
    await expect(item).toHaveCount(1);
    await expect(item).toContainText(`E2E Given ${stamp}`);
    await expect(item).toContainText("հաճախորդ");
    expect((await pool.query("SELECT 1 FROM staff_assignments WHERE staff_id = $1 AND erp_customer_id = $2", [bossId, `e2e-${stamp}`])).rowCount).toBe(1);
    if (process.env.STAFF_A_SHOTS) await form.locator("#st-ch-row").screenshot({ path: `${process.env.STAFF_A_SHOTS}/client-given-hy.png` });
    await item.locator("[data-ch-del]").click();
    await item.locator("[data-ch-del]").click();
    await expect(item).toHaveCount(0);
    // a % with no direction cannot be saved; "all" is the explicit other choice, and it hides the list
    await form.locator('button[type="submit"]').click();
    await expect(form.locator("#st-form-error")).toContainText("Ավելացրեք ուղղությունները");
    await form.locator('[name="commission_all_channels"]').check();
    await expect(form.locator("#st-ch-row")).toBeHidden();
    await form.locator('button[type="submit"]').click();
    await expect(form).toBeHidden();
    expect((await pool.query("SELECT commission_all_channels AS a FROM staff_members WHERE id = $1", [bossId])).rows[0].a).toBe(true);
    // the rep's page names the direction and its last day
    await page.goto(`/#/staff/${repId}`);
    await expect(page.locator(".st-card").first()).toContainText(channel);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      if (process.env.STAFF_A_SHOTS) await page.screenshot({ path: `${process.env.STAFF_A_SHOTS}/channels-page-hy-${width}.png`, fullPage: true });
    }
  } finally {
    await pool.query("DELETE FROM cash_entries WHERE account_id = $1", [desk.id]);
    await pool.query("DELETE FROM cash_accounts WHERE id = $1", [desk.id]);
    await pool.query("DELETE FROM staff_assignments WHERE channel_code = $1", [channel]);
    await pool.query("DELETE FROM sales_channels WHERE code = $1", [channel]);
  }
});

// Roadmap point 5 (owner, 2026-12-07: "1 yes"): one place says whose a channel is. A card on People leads to the one-time check; "Admin is
// right" gives the channel in Staff; finishing makes Admin follow Staff, and the admin "Sales channel" is then shown read-only.
test("whose channel: the check lists what differs, Admin can be right once, then Staff decides and Admin shows it read-only", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const stamp = Date.now();
  const channel = `E2E OWN ${stamp}`;
  // the earlier tests' logins are gone with their test: the rep gets one again
  const repUser = (await fixtures.createUser("sales_manager")).id;
  await pool.query("UPDATE staff_members SET user_id = $2, active = true, start_date = NULL, end_date = NULL WHERE id = $1", [repId, repUser]); // working today
  await pool.query("UPDATE app_settings SET staff_channels_lead = false WHERE id = 1");
  try {
    await pool.query("INSERT INTO sales_channels (code, name, manager_user_id, display_order) VALUES ($1, $1, $2, 9500)", [channel, repUser]);
    await pool.query("UPDATE users SET name = 'E2E Rep Aram' WHERE id = $1", [repUser]);
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await loginViaUi(page, admin.email);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/#/dashboard");
      await page.goto("/#/staff");
      await page.locator('[data-tab="people"]').click();
      await expect(page.locator("#st-chk-open")).toBeVisible({ timeout: 15000 });
      if (process.env.STAFF_A_SHOTS) await page.screenshot({ path: `${process.env.STAFF_A_SHOTS}/owner-card-hy-${width}.png` });
      await page.locator("#st-chk-open").click();
      const row = page.locator(".st-chk-row", { hasText: channel });
      await expect(row).toContainText("E2E Rep Aram");
      await expect(row).toContainText("ոչ ոք"); // Staff: nobody has it yet
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      if (process.env.STAFF_A_SHOTS) await page.locator(".sheet").screenshot({ path: `${process.env.STAFF_A_SHOTS}/owner-check-hy-${width}.png` });
      await page.locator("#st-chk-close").click();
    }
    await page.locator("#st-chk-open").click();
    const row = page.locator(".st-chk-row", { hasText: channel });
    await row.locator("[data-admin-right]").click();
    await expect(row).toContainText("Տրված է Աշխատակազմում");
    expect((await pool.query("SELECT 1 FROM staff_assignments WHERE staff_id = $1 AND channel_code = $2", [repId, channel])).rowCount).toBe(1);
    await page.locator("#st-chk-finish").click();
    await page.locator("#st-chk-finish").click();
    await expect(page.locator("#st-chk-open")).toHaveCount(0);
    expect((await pool.query("SELECT staff_channels_lead FROM app_settings WHERE id = 1")).rows[0].staff_channels_lead).toBe(true);
    expect((await pool.query("SELECT manager_user_id FROM sales_channels WHERE code = $1", [channel])).rows[0].manager_user_id).toBe(repUser);
    // Admin: the rep's "Sales channel" is shown, not picked
    await page.goto("/#/settings?section=a-team");
    await page.locator("#row-team-management").click();
    await page.locator("#user-list .list-row", { hasText: "E2E Rep Aram" }).first().click({ timeout: 15000 });
    const sheet = page.locator("#edit-user-form");
    await expect(sheet.locator(".owner-readonly")).toContainText("Աշխատակազմում");
    await expect(sheet.locator('select[name="position"]')).toHaveCount(0);
    if (process.env.STAFF_A_SHOTS) await page.locator(".sheet").first().screenshot({ path: `${process.env.STAFF_A_SHOTS}/owner-admin-readonly-hy-390.png` });
  } finally {
    await pool.query("UPDATE app_settings SET staff_channels_lead = false, staff_channels_lead_at = NULL, staff_channels_lead_by = NULL WHERE id = 1");
    await pool.query("DELETE FROM staff_assignments WHERE channel_code = $1", [channel]);
    await pool.query("DELETE FROM sales_channels WHERE code = $1", [channel]);
  }
});
