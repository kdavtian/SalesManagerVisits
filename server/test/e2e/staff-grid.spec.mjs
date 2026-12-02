import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// The team timesheet grid (owner, 2026-12-02: "like the old Excel Tabel"). At 390 px in Armenian the accountant opens Payroll -> Grid, marks
// one day in the day sheet, selects three days and makes them Vacation, confirms a row's not-checked days as they are, and sees the totals change; a boss's
// own row is read-only and says why; at 1440 the whole month fits, a drag selects a block; the print page fits A4 landscape.
// SHOTS_DIR=<dir> saves timesheet-grid-390.png, timesheet-grid-select-390.png, timesheet-grid-320.png, timesheet-grid-desktop.png,
// timesheet-grid-print.png.
test.describe.configure({ mode: "serial" });
const SHOTS = process.env.SHOTS_DIR;
const MONTH = "2026-10"; // a past month: Sundays 4, 11, 18, 25; 27 working days
const people = {};
const users = {};

test.beforeAll(async () => {
  await pool.query("DELETE FROM staff_audit WHERE staff_id IN (SELECT id FROM staff_members WHERE position LIKE 'E2E GR %')");
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'E2E GR %'");
});
test.afterAll(async () => {
  await pool.query("DELETE FROM staff_audit WHERE staff_id IN (SELECT id FROM staff_members WHERE position LIKE 'E2E GR %')");
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'E2E GR %'");
});

const hy = (page) => page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
const row = (page, id) => page.locator(`.ts-grid tbody tr[data-id="${id}"]`);
const cell = (page, id, day) => row(page, id).locator(`td.ts-c[data-c="${day - 1}"]`);
const totals = (page, id) => row(page, id).locator("td.ts-t");
const pageOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const dbMark = async (id, day) => (await pool.query("SELECT status FROM staff_days WHERE staff_id = $1 AND day = $2", [id, `${MONTH}-${String(day).padStart(2, "0")}`])).rows[0]?.status ?? null;

// Fresh people for each test (the fixtures remove their users after every test): a director with two reps, and an accountant.
async function seed(fixtures) {
  await pool.query("DELETE FROM staff_audit WHERE staff_id IN (SELECT id FROM staff_members WHERE position LIKE 'E2E GR %')");
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'E2E GR %'");
  users.acc = await fixtures.createUser("accountant", { name: "E2E ԳՐ Հաշվապահ" });
  users.director = await fixtures.createUser("sales_director");
  const ins = async (name, position, extra = {}) =>
    (await pool.query(
      `INSERT INTO staff_members (name, position, kind, fixed_salary_amd, start_date, user_id, reports_to) VALUES ($1, $2, $3, 270000, '2025-01-01', $4, $5) RETURNING id`,
      [name, position, extra.kind ?? "rep", extra.user_id ?? null, extra.reports_to ?? null]
    )).rows[0].id;
  people.boss = await ins("E2E Գրիգոր Ղեկավար", "E2E GR Director", { kind: "director", user_id: users.director.id });
  people.a = await ins("E2E Աննա Առաքելյան", "E2E GR SM1", { reports_to: people.boss });
  people.b = await ins("E2E Բաբկեն Բաղդասարյան", "E2E GR SM2", { reports_to: people.boss });
}

test("390 px: the accountant marks a day, a selection, a row's not-checked days; the totals follow", async ({ page, fixtures }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await hy(page);
  await seed(fixtures);
  await loginViaUi(page, users.acc.email);
  await page.goto(`/#/staff?month=${MONTH}&view=grid`);
  await expect(page.locator(".ts-grid")).toBeVisible({ timeout: 15000 });
  await expect(page.locator(".st-payview [data-payview=grid]")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".ts-grid thead th.ts-dh")).toHaveCount(31);
  await expect(page.locator(".ts-grid thead th.ts-dh").first()).toContainText("Հի"); // 1 October 2026: Thursday, written out
  // the grid scrolls inside its own box, never the page
  expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
  expect(await page.locator("#ts-wrap").evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  // Sundays are shaded, past unmarked days are "not checked" (grey dashed)
  await expect(cell(page, people.a, 4)).toHaveClass(/ts-off/);
  await expect(cell(page, people.a, 2)).toHaveClass(/st-day-unchecked/);
  await expect(totals(page, people.a).nth(2)).toHaveText("27"); // 27 working days, all past and nobody checked them
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/timesheet-grid-390.png` });

  // one day: the same day sheet as the person calendar
  await cell(page, people.a, 1).click();
  await expect(page.locator(".sheet .st-kind")).toHaveCount(7);
  await expect(page.locator(".sheet .st-day-person")).toContainText("E2E Աննա Առաքելյան");
  await page.locator('.sheet [data-status="unpaid"]').click();
  await expect(cell(page, people.a, 1)).toHaveClass(/st-day-bad/);
  await expect(totals(page, people.a).first()).toHaveText("26", { timeout: 8000 }); // paid days 27 -> 26
  await expect(totals(page, people.a).nth(2)).toHaveText("26");
  await expect(totals(page, people.a).nth(1)).toHaveText("1"); // unpaid
  expect(await dbMark(people.a, 1)).toBe("unpaid");

  // Select: three days of the row, Vacation for all (the Sunday in the middle is skipped)
  await page.locator("#ts-select").click();
  for (const d of [5, 6, 11]) await cell(page, people.a, d).click();
  await expect(page.locator("#ts-bar")).toContainText("Ընտրված է 3 օր");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/timesheet-grid-select-390.png` });
  await page.locator('#ts-bar [data-bar="mark"]').click();
  await page.locator('.sheet [data-kind="vacation"]').click();
  await expect(page.locator(".ts-confirm-n")).toContainText("Կփոխվի 2 օր");
  await expect(page.locator(".sheet")).toContainText("1-ը բաց կթողնվի");
  await page.locator("#ts-send").click();
  await expect(page.locator(".app-toast")).toContainText("Նշվեց 2 օր, բաց թողնվեց՝ 1");
  await expect(cell(page, people.a, 5)).toHaveClass(/st-day-vacation/);
  await expect(cell(page, people.a, 6)).toHaveClass(/st-day-vacation/);
  expect([await dbMark(people.a, 5), await dbMark(people.a, 6), await dbMark(people.a, 11)]).toEqual(["vacation", "vacation", null]);
  await expect(totals(page, people.a).nth(2)).toHaveText("24");

  // a column: tap the day number in Select mode, then the same kind for everyone (only rows she marks)
  await page.locator(".ts-grid thead th.ts-dh[data-col='7']").click(); // the 8th
  await expect(page.locator("#ts-bar")).toContainText("Ընտրված է");
  await page.locator('#ts-bar [data-bar="clear"]').click(); // clear the selection
  await page.locator('#ts-bar [data-bar="clear"]').click(); // and leave Select mode
  await expect(page.locator("#ts-bar")).toBeHidden();

  // a row's not-checked days confirmed as they are (all paid by the rule here: worked), after a short confirmation with the count
  await expect(page.locator("#ts-confirm-all")).toHaveText("Հաստատել չստուգվածները");
  await row(page, people.a).locator("[data-confirm-row]").click();
  await expect(page.locator(".ts-confirm-n")).toContainText("Կհաստատվի 24 օր այնպես, ինչպես հիմա է (24՝ աշխատած, 0՝ չվճարվող)");
  await page.locator("#ts-send").click();
  await expect(totals(page, people.a).nth(2)).toHaveText("");
  await expect(cell(page, people.a, 2)).toHaveClass(/st-day-ok/);
  expect(Number((await pool.query("SELECT count(*) FROM staff_days WHERE staff_id = $1 AND status = 'completed'", [people.a])).rows[0].count)).toBe(24);
  // each changed day is in the log
  expect(Number((await pool.query("SELECT count(*) FROM staff_audit WHERE staff_id = $1 AND action = 'day_marked'", [people.a])).rows[0].count)).toBe(27);
  expect(await pageOverflow(page)).toBeLessThanOrEqual(0);

  if (SHOTS) {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.waitForTimeout(300);
    expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `${SHOTS}/timesheet-grid-320.png` });
  }
});

test("390 px: a boss's own row is read-only and says why; his people's rows are his to mark", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await hy(page);
  await seed(fixtures);
  await loginViaUi(page, users.director.email);
  await page.goto(`/#/staff?month=${MONTH}&view=grid`);
  await expect(page.locator(".ts-grid")).toBeVisible({ timeout: 15000 });
  await expect(page.locator(".ts-grid tbody tr")).toHaveCount(3);
  await expect(row(page, people.boss)).toHaveClass(/ts-ro/);
  await expect(page.locator("#ts-print-btn")).toHaveCount(0); // no file of the company's pay for a boss
  await cell(page, people.boss, 2).click();
  await expect(page.locator(".sheet .st-mark-block")).toContainText("Ձեր օրերը չեք կարող նշել");
  await expect(page.locator(".sheet .st-kind")).toHaveCount(0);
  await page.locator("#st-day-close").click();
  await cell(page, people.b, 2).click();
  await expect(page.locator(".sheet .st-kind")).toHaveCount(7);
});

test("1440: the whole month fits, a drag selects a block, the print page fits A4 landscape", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await hy(page);
  await seed(fixtures);
  await page.addInitScript(() => (window.print = () => (window.__printed = (window.__printed ?? 0) + 1)));
  await loginViaUi(page, users.acc.email);
  await page.goto(`/#/staff?month=${MONTH}&view=grid`);
  await expect(page.locator(".ts-grid")).toBeVisible({ timeout: 15000 });
  expect(await page.locator("#ts-wrap").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  // drag from the 12th to the 14th across both reps' rows (a 2 x 3 block)
  const from = await cell(page, people.a, 12).boundingBox();
  const to = await cell(page, people.b, 14).boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator("#ts-bar")).toContainText("Ընտրված է 6 օր");
  await page.locator('#ts-bar [data-bar="mark"]').click();
  await page.locator('.sheet [data-kind="sick"]').click();
  await expect(page.locator(".ts-confirm-n")).toContainText("Կփոխվի 6 օր");
  await page.locator("#ts-send").click();
  await expect(cell(page, people.b, 13)).toHaveClass(/st-day-sick/);
  expect(Number((await pool.query("SELECT count(*) FROM staff_days WHERE staff_id = ANY($1) AND status = 'sick'", [[people.a, people.b]])).rows[0].count)).toBe(6);
  // Shift-click extends from the last day clicked: the 19th then Shift + the 21st of rep B
  await cell(page, people.b, 19).click();
  await page.locator("#st-day-close").click();
  await cell(page, people.b, 21).click({ modifiers: ["Shift"] });
  await expect(page.locator("#ts-bar")).toContainText("Ընտրված է 3 օր");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/timesheet-grid-desktop.png` });
  await page.locator('#ts-bar [data-bar="clear"]').click();

  // print: the month's page only, inside A4 landscape (297 mm - 2 x 8 mm margins = 281 mm = 1062 CSS px)
  await page.locator("#ts-print-btn").click();
  expect(await page.evaluate(() => window.__printed)).toBe(1);
  await page.setViewportSize({ width: 1062, height: 750 });
  await page.emulateMedia({ media: "print" });
  const box = page.locator("body > #ts-print");
  await expect(box).toBeVisible();
  await expect(box.locator("h1")).toContainText("Տաբել · Հոկտեմբեր 2026");
  await expect(box.locator(".ts-legend")).toBeVisible();
  await expect(box.locator("button")).toHaveCount(0);
  expect(await box.evaluate((el) => el.scrollWidth)).toBeLessThanOrEqual(1062);
  expect(await box.locator("table").evaluate((el) => el.getBoundingClientRect().width)).toBeLessThanOrEqual(1062);
  expect(await page.locator("#app").evaluate((el) => getComputedStyle(el).display)).toBe("none");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/timesheet-grid-print.png`, fullPage: true });
  await page.emulateMedia({ media: "screen" });
});
