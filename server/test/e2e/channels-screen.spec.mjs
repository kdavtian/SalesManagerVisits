// Plan step D1b (1.690.0): the "Channels & reps" screen. A sales director (Armenian, 320 px) sees each channel's rep and customers, opens
// a channel and gives it to a rep from today; an accountant (English, 390 px, dark) sees the "No rep" card and the Move customers list.
// Made-up channels, people and customers. SHOTS_DIR=<dir> also saves screenshots (d1b-*.png).
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

const shots = process.env.SHOTS_DIR;
const shot = async (page, name) => {
  if (!shots) return;
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  await page.screenshot({ path: `${shots}/d1b-${name}.png` });
};
const noSidewaysScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

const tag = `E2ED1B${Date.now().toString(36).toUpperCase()}`;
const A = `${tag} North`;
const B = `${tag} South`;
let staffIds = [];

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  await pool.query("INSERT INTO sales_channels (code, name, display_order, active) VALUES ($1, $1, 1, true), ($2, 'South Shops', 2, true)", [A, B]);
  const { rows } = await pool.query(
    "INSERT INTO staff_members (name, position, kind, start_date) VALUES ($1, 'Sales rep', 'rep', '2025-01-01'), ($2, 'Sales rep', 'rep', '2025-01-01') RETURNING id",
    [`${tag} Aram Test`, `${tag} Lilit Test`]
  );
  staffIds = rows.map((r) => r.id);
  await pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, '2025-03-01')", [staffIds[0], A]);
});
test.afterAll(async () => {
  await pool.query("DELETE FROM staff_assignments WHERE staff_id = ANY($1)", [staffIds]);
  await pool.query("DELETE FROM staff_audit WHERE staff_id = ANY($1)", [staffIds]).catch(() => {});
  await pool.query("DELETE FROM staff_members WHERE id = ANY($1)", [staffIds]);
  await pool.query("DELETE FROM sales_channel_changes WHERE old_code LIKE $1 OR new_code LIKE $1", [`${tag}%`]);
  await pool.query("DELETE FROM customer_channel_log WHERE customer_id IN (SELECT id FROM customers WHERE name LIKE $1)", [`${tag}%`]);
  await pool.query("DELETE FROM customer_channel_history WHERE customer_id IN (SELECT id FROM customers WHERE name LIKE $1)", [`${tag}%`]);
  await pool.query("DELETE FROM customers WHERE name LIKE $1", [`${tag}%`]);
  await pool.query("DELETE FROM sales_channels WHERE code LIKE $1", [`${tag}%`]);
});

test("sales director, Armenian, 320 px: the cards, a channel's sheet, give it to a rep from today", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 320, height: 760 });
  const sd = await fixtures.createUser("sales_director");
  for (const n of ["Ani", "Gor", "Mane"]) await fixtures.createCustomer({ created_by: sd.id, name: `${tag} ${n} Store`, sales_channel: A });
  // one that came into A three days ago (its card older than that)
  const late = await fixtures.createCustomer({ created_by: sd.id, name: `${tag} Zara Late`, sales_channel: B });
  await pool.query("UPDATE customers SET created_at = now() - interval '30 days' WHERE id = $1", [late.id]);
  await pool.query("UPDATE customer_channel_history SET created_at = now() - interval '30 days' WHERE customer_id = $1", [late.id]);
  await pool.query("SELECT customer_channel_set($1, $2, ((now() AT TIME ZONE 'Asia/Yerevan')::date - 3), 'test', NULL)", [late.id, A]);
  await pool.query("UPDATE customers SET sales_channel = $2 WHERE id = $1", [late.id, A]);
  await loginViaUi(page, sd.email);
  await page.goto("/#/channels");
  const card = page.locator(".chr-card", { hasText: A });
  await expect(card).toBeVisible({ timeout: 15000 });
  await expect(card).toContainText(`${tag} Aram Test`);
  await expect(card).toContainText("4");
  await expect(page.locator(".chr-card", { hasText: "South Shops" }).locator(".chr-norep")).toBeVisible();
  expect(await noSidewaysScroll(page)).toBe(true);
  await shot(page, "list-hy-320");

  await card.click();
  await expect(page.locator(".chr-sheet [data-act=give]")).toBeVisible();
  await shot(page, "sheet-hy-320");
  await page.locator(".chr-sheet [data-act=give]").click();
  await page.locator(".chr-sheet select[name=staff]").selectOption(String(staffIds[1]));
  await expect(page.locator(".chr-sheet .chr-preview")).toContainText(`${tag} Aram Test`);
  await shot(page, "give-hy-320");
  // a day before today: the reason field shows, and without a reason the refusal is written under the button
  const past = await page.evaluate(() => {
    const d = new Date(Date.now() - 5 * 86400000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  });
  await page.locator(".chr-sheet input[name=from]").fill(past);
  await page.locator(".chr-sheet input[name=from]").dispatchEvent("change");
  await expect(page.locator(".chr-sheet .chr-reason")).toBeVisible();
  await page.locator(".chr-sheet [data-go]").click();
  await expect(page.locator(".chr-sheet .form-error")).toBeVisible();
  await shot(page, "give-past-hy-320");
  // back to today: no reason needed
  await page.locator(".chr-sheet input[name=from]").fill(await page.evaluate(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }));
  await page.locator(".chr-sheet input[name=from]").dispatchEvent("change");
  await expect(page.locator(".chr-sheet .chr-reason")).toBeHidden();
  await page.locator(".chr-sheet [data-go]").click();
  await expect(page.locator(".chr-sheet")).toHaveCount(0);
  await expect.poll(async () => (await pool.query("SELECT count(*)::int AS n FROM staff_assignments WHERE staff_id = $1 AND channel_code = $2 AND to_date IS NULL", [staffIds[1], A])).rows[0].n).toBe(1);
  await expect(page.locator(".chr-card", { hasText: A })).toContainText(`${tag} Lilit Test`);

  // Move customers: a ticked customer that came into A after the chosen day gets the note (it moves from the day it came)
  await page.locator(".chr-card", { hasText: A }).click();
  await page.locator(".chr-sheet [data-act=move]").click();
  const zara = page.locator(".chr-sheet .chr-cust", { hasText: `${tag} Zara Late` });
  await expect(zara).toBeVisible();
  await zara.locator("input").check();
  await expect(page.locator(".chr-sheet .chr-since-note")).toBeHidden();
  await page.locator(".chr-sheet input[name=from]").fill(past);
  await page.locator(".chr-sheet input[name=from]").dispatchEvent("change");
  await expect(page.locator(".chr-sheet .chr-since-note")).toBeVisible();
  await shot(page, "move-since-hy-320");
});

test("accountant, English, 390 px, dark: No rep in words, Move customers list, today or tomorrow", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => {
    localStorage.setItem("fieldvisits_lang", "en");
    localStorage.setItem("fieldvisits_theme", "dark");
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const acc = await fixtures.createUser("accountant");
  await fixtures.createCustomer({ created_by: acc.id, name: `${tag} Hayk Garage`, sales_channel: B });
  await loginViaUi(page, acc.email);
  await page.goto("/#/channels");
  const south = page.locator(".chr-card", { hasText: "South Shops" });
  await expect(south).toBeVisible({ timeout: 15000 });
  await expect(south.locator(".chr-norep")).toHaveText("No rep");
  expect(await noSidewaysScroll(page)).toBe(true);
  await shot(page, "list-en-390-dark");
  await south.click();
  await page.locator(".chr-sheet [data-act=move]").click();
  await expect(page.locator(".chr-sheet .chr-cust", { hasText: `${tag} Hayk Garage` })).toBeVisible();
  // the accountant cannot go back; since D1c4 tomorrow can be chosen too (it was today only), so the day is no longer fixed
  const dayField = page.locator(".chr-sheet input[name=from]");
  await expect(dayField).toHaveAttribute("min", await dayField.inputValue());
  expect(await dayField.getAttribute("max") > await dayField.getAttribute("min")).toBe(true);
  await page.locator(".chr-sheet .chr-cust input").first().check();
  await expect(page.locator(".chr-sheet [data-go]")).toHaveText("Move customers: 1");
  await shot(page, "move-en-390-dark");
});
