import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-02: the accountant records the timesheet. At 390 px in Armenian: she opens a person's October, marks Sick / Vacation /
// Half day / work on a Sunday (and the other kinds), every kind gets its own colour (computed, so a stylesheet-order bug that painted every
// day white cannot come back), a note stays when the kind changes, and the payroll list counts the days nobody checked.
// Review fixes (2026-12-02): a Sunday is stored as the explicit "extra", an emptied note is cleared on purpose, every mark is in admin's History,
// the accountant marks her own days too, and the pay form chooses from which month a new salary applies.
// SHOTS_DIR=<dir> saves timesheet-calendar-390.png, timesheet-day-sheet-390.png, timesheet-payroll-390.png, timesheet-calendar-320.png,
// timesheet-history-390.png, timesheet-own-days-390.png, timesheet-salary-form-390.png.
test.use({ viewport: { width: 390, height: 844 } });
test.describe.configure({ mode: "serial" });
const SHOTS = process.env.SHOTS_DIR;
const MONTH = "2026-10"; // a past month: Sundays 4, 11, 18, 25; 27 working days

test.beforeAll(async () => {
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'E2E TS %'");
});
test.afterAll(async () => {
  await pool.query("DELETE FROM staff_audit WHERE staff_id IN (SELECT id FROM staff_members WHERE position LIKE 'E2E TS %')");
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'E2E TS %'");
});

test("accountant marks every day kind, sees each colour and the kept note; payroll counts the unchecked days", async ({ page, fixtures }) => {
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const acc = await fixtures.createUser("accountant", { name: "E2E Հաշվապահ" });
  const repUser = await fixtures.createUser("sales_manager");
  const { rows: [p] } = await pool.query(
    `INSERT INTO staff_members (name, position, kind, fixed_salary_amd, paid_dayoffs_per_month, start_date, user_id)
     VALUES ('E2E Արամ Գրիգորյան', 'E2E TS SM', 'rep', 270000, 1, '2025-01-01', $1) RETURNING id`,
    [repUser.id]
  );

  await loginViaUi(page, acc.email);
  await page.goto(`/#/staff/${p.id}?month=${MONTH}`);
  await expect(page.locator(".st-cal")).toBeVisible({ timeout: 15000 });
  const day = (d) => page.locator(`.st-day[data-day="${MONTH}-${d}"]`);

  // before anything is marked, a past working day is "not checked"
  await expect(day("09")).toHaveClass(/st-day-unchecked/);

  const mark = async (d, status, note) => {
    await day(d).click();
    await expect(page.locator("#st-day-close")).toBeVisible();
    if (note !== undefined) await page.locator("#st-day-note").fill(note);
    await page.locator(`.sheet [data-status="${status}"]`).click();
    await expect(page.locator("#st-day-close")).toHaveCount(0);
  };
  // the day sheet's title is a readable date, not "2026-10-01"
  await day("01").click();
  await expect(page.locator(".sheet h2")).toContainText("Հկտ");
  await expect(page.locator(".sheet h2")).not.toContainText("2026-10-01");
  await expect(page.locator(".sheet .st-kind")).toHaveCount(7);
  await page.locator("#st-day-close").click();

  await mark("01", "sick", "Գրիպ");
  await expect(day("01")).toHaveClass(/st-day-sick/);
  await mark("02", "vacation");
  await mark("03", "half_day");
  // a Sunday offers only "worked" and pays one extra day
  await day("04").click();
  await expect(page.locator(".sheet .st-kind")).toHaveCount(1);
  await page.locator('.sheet [data-status="extra"]').click();
  await expect(day("04")).toHaveClass(/st-day-extra/);
  expect((await pool.query("SELECT status FROM staff_days WHERE staff_id = $1 AND day = $2", [p.id, `${MONTH}-04`])).rows[0].status).toBe("extra");
  await mark("05", "dayoff");
  await mark("06", "dayoff"); // over the allowance of 1
  await mark("07", "birthday_off");
  await mark("08", "unpaid");
  await mark("10", "completed");
  await expect(day("02")).toHaveClass(/st-day-vacation/);
  await expect(day("03")).toHaveClass(/st-day-half/);
  await expect(day("05")).toHaveClass(/st-day-off-paid/);
  await expect(day("06")).toHaveClass(/st-day-off-unpaid/);
  await expect(day("08")).toHaveClass(/st-day-bad/);
  await expect(day("10")).toHaveClass(/st-day-ok/);

  // the note stays when the kind changes, and the sheet says who marked
  await mark("01", "unpaid");
  await day("01").click();
  await expect(page.locator("#st-day-note")).toHaveValue("Գրիպ");
  await expect(page.locator(".st-day-who")).toContainText("E2E Հաշվապահ");
  await page.locator('.sheet [data-status="sick"]').click();
  await expect(day("01")).toHaveClass(/st-day-sick/);
  await day("01").click();
  await expect(page.locator("#st-day-note")).toHaveValue("Գրիպ");
  await page.locator("#st-day-close").click();
  // emptying the field clears the note (sent as clear_note: an empty note alone keeps it, for older phones)
  await mark("10", "completed", "Ստուգված");
  await mark("10", "completed", "");
  expect((await pool.query("SELECT note FROM staff_days WHERE staff_id = $1 AND day = $2", [p.id, `${MONTH}-10`])).rows[0].note).toBe(null);

  // every kind has its own colour (computed: the stylesheet order is part of what is tested)
  const bg = async (d) => day(d).evaluate((el) => getComputedStyle(el).backgroundColor);
  const colours = {
    sick: await bg("01"), vacation: await bg("02"), half: await bg("03"), extra: await bg("04"), dayoff_paid: await bg("05"),
    dayoff_unpaid: await bg("06"), unpaid: await bg("08"), worked: await bg("10"), unchecked: await bg("09"),
  };
  const white = await page.locator(".st-card").first().evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(new Set(Object.values(colours)).size, JSON.stringify(colours)).toBe(Object.keys(colours).length);
  for (const [k, c] of Object.entries(colours)) expect(c, `${k} is not the plain card colour`).not.toBe(white);
  expect(await bg("07")).toBe(colours.dayoff_paid); // the birthday gift is a paid day off
  // the unchecked count on the person's card: 27 working days, 8 of them marked (the Sunday is not a working day)
  await expect(page.locator(".st-card .st-row-unchecked")).toContainText("19");
  await expect(page.locator(".st-legend")).toContainText("Չստուգված");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  const showCalendar = () => page.locator("h2.section-title").first().evaluate((el) => el.scrollIntoView({ block: "start" }));
  if (SHOTS) await showCalendar(), await page.waitForTimeout(300), await page.screenshot({ path: `${SHOTS}/timesheet-calendar-390.png` });

  // the day sheet with every kind (an unchecked day)
  await day("09").click();
  await expect(page.locator(".sheet .st-kind")).toHaveCount(7);
  if (SHOTS) await page.waitForTimeout(400), await page.screenshot({ path: `${SHOTS}/timesheet-day-sheet-390.png` });
  await page.locator("#st-day-close").click();

  if (SHOTS) {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await showCalendar();
    await page.screenshot({ path: `${SHOTS}/timesheet-calendar-320.png` });
    await page.setViewportSize({ width: 390, height: 844 });
  }

  // the payroll list: the person's not-checked days
  await page.goto(`/#/staff?month=${MONTH}`);
  const row = page.locator(".st-row", { hasText: "E2E Արամ Գրիգորյան" });
  await expect(row).toBeVisible({ timeout: 15000 });
  await expect(row.locator(".st-row-unchecked")).toContainText("19 չստուգված օր");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/timesheet-payroll-390.png` });
});

test("admin sees every day mark in the person's History", async ({ page, fixtures }) => {
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const admin = await fixtures.createUser("admin");
  const { rows: [p] } = await pool.query("SELECT id FROM staff_members WHERE position = 'E2E TS SM'");
  await loginViaUi(page, admin.email);
  await page.goto(`/#/staff/${p.id}?month=${MONTH}`);
  await expect(page.locator(".st-cal")).toBeVisible({ timeout: 15000 });
  await page.locator("#st-history").click();
  const marks = page.locator('.st-hist-item[data-action="day_marked"]');
  await expect(marks.first()).toBeVisible({ timeout: 15000 });
  expect(await marks.count()).toBeGreaterThanOrEqual(12);
  await expect(marks.first()).toContainText("Օրվա նշումը փոխվել է");
  await expect(page.locator(".st-hist-item", { hasText: "Գրիպ" }).first()).toBeVisible();
  if (SHOTS) await page.waitForTimeout(400), await page.screenshot({ path: `${SHOTS}/timesheet-history-390.png` });
});

test("the accountant marks her own days too (owner 2026-12-02)", async ({ page, fixtures }) => {
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const acc = await fixtures.createUser("accountant");
  const { rows: [p] } = await pool.query(
    "INSERT INTO staff_members (name, position, kind, fixed_salary_amd, start_date, user_id) VALUES ('E2E Հաշվապահ Անձ', 'E2E TS ACC', 'office', 250000, '2025-01-01', $1) RETURNING id",
    [acc.id]
  );
  await loginViaUi(page, acc.email);
  await page.goto(`/#/staff/${p.id}?month=${MONTH}`);
  await expect(page.locator(".st-cal")).toBeVisible({ timeout: 15000 });
  await page.locator(`.st-day[data-day="${MONTH}-09"]`).click();
  await expect(page.locator(".st-mark-block")).toHaveCount(0);
  await expect(page.locator(".sheet [data-status]").first()).toBeVisible();
  if (SHOTS) await page.waitForTimeout(400), await page.screenshot({ path: `${SHOTS}/timesheet-own-days-390.png` });
});

// Since #753 (owner 2026-12-09) a pay change starts on a day (the Pay rule card's date), not on a "this month / last month" choice; the
// card itself is covered by staff-pay-rule.spec.mjs. Here: the accountant dates a new salary to the 1st of last month, with no warning.
test("the pay form applies a new salary from last month when chosen", async ({ page, fixtures }) => {
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const acc = await fixtures.createUser("accountant");
  // a name of this run only, removed at the end: a person left by an earlier run must not be the row opened
  const name = `E2E Վարձ Փոխվող ${Date.now() % 1000000}`;
  const { rows: [p] } = await pool.query(
    "INSERT INTO staff_members (name, position, kind, fixed_salary_amd, start_date) VALUES ($1, 'E2E TS PAY', 'office', 250000, '2025-01-01') RETURNING id",
    [name]
  );
  await pool.query("INSERT INTO staff_pay_rules (staff_id, from_date, fixed_salary_amd) VALUES ($1, '2025-01-01', 250000)", [p.id]);
  const now = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Yerevan" }));
  const last = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const lastMonth = `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, "0")}`;
  try {
    await loginViaUi(page, acc.email);
    await page.goto("/#/staff");
    await page.locator('[data-tab="people"]').click();
    await page.locator(`[data-edit="${p.id}"]`).click();
    await expect(page.locator("#st-form")).toBeVisible();
    const card = page.locator(".st-rule-card");
    await card.locator('[name="fixed_salary_amd"]').fill("280,000");
    await card.locator('[name="from_date"]').fill(`${lastMonth}-01`);
    // last month is allowed without the red "before last month" warning, and it is not a later start either
    await expect(page.locator("#st-rule-past")).toBeHidden();
    await expect(page.locator("#st-rule-later")).toBeHidden();
    if (SHOTS) await card.scrollIntoViewIfNeeded(), await page.waitForTimeout(300), await page.screenshot({ path: `${SHOTS}/timesheet-salary-form-390.png` });
    await page.locator('#st-form button[type="submit"]').click();
    await expect(page.locator("#st-form")).toHaveCount(0);
    const rules = (await pool.query("SELECT from_date::text AS d, fixed_salary_amd::float8 AS s FROM staff_pay_rules WHERE staff_id = $1 ORDER BY from_date", [p.id])).rows;
    expect(rules).toEqual([{ d: "2025-01-01", s: 250000 }, { d: `${lastMonth}-01`, s: 280000 }]);
    // the old monthly history is still written (the rollback path of #753)
    const { rows } = await pool.query("SELECT effective_month::text AS m, fixed_salary_amd::float8 AS s FROM staff_salary_history WHERE staff_id = $1 ORDER BY effective_month", [p.id]);
    expect(rows.at(-1)).toEqual({ m: `${lastMonth}-01`, s: 280000 });
  } finally {
    await pool.query("DELETE FROM staff_members WHERE id = $1", [p.id]);
  }
});

test("someone who may not mark sees why instead of an empty sheet", async ({ page, fixtures }) => {
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const repUser = await fixtures.createUser("sales_manager");
  const { rows: [p] } = await pool.query(
    "INSERT INTO staff_members (name, position, kind, fixed_salary_amd, start_date, user_id) VALUES ('E2E Ռեպ', 'E2E TS SM2', 'rep', 200000, '2025-01-01', $1) RETURNING id",
    [repUser.id]
  );
  await loginViaUi(page, repUser.email);
  await page.goto(`/#/staff/${p.id}?month=${MONTH}`);
  await expect(page.locator(".st-cal")).toBeVisible({ timeout: 15000 });
  await page.locator(`.st-day[data-day="${MONTH}-09"]`).click();
  await expect(page.locator(".st-mark-block")).toBeVisible();
  await expect(page.locator(".sheet [data-status]")).toHaveCount(0);
});
