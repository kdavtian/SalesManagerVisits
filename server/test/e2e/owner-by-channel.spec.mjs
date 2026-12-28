// Plan step D1c1 (1.691.0): "Owner by channel" on the Channels & reps screen. The CEO (Armenian, 320 px) opens the preview -- how many
// customers would change rep, grouped by rep with loses / gains; Switch on is disabled with the reason until D1c2-D1c4 ship (review
// 2026-12-24: the server answers 409 owner_live_not_ready); an admin (English, 390 px, dark) sees the same card. Switching itself is
// covered by test/integration/ownerByChannel.test.js. Made-up channels, people and customers.
// SHOTS_DIR=<dir> also saves screenshots (d1c1-*.png).
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

const shots = process.env.SHOTS_DIR;
const shot = async (page, name) => {
  if (!shots) return;
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  await page.screenshot({ path: `${shots}/d1c1-${name}.png`, fullPage: true });
};
const noSidewaysScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

const tag = `E2ED1C${Date.now().toString(36).toUpperCase()}`;
const A = `${tag} North`;
const B = `${tag} South`;
let staffIds = [];
let reps = [];

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  await pool.query("UPDATE app_settings SET channel_owner_live = false");
  await pool.query("INSERT INTO sales_channels (code, name, display_order, active) VALUES ($1, $1, 1, true), ($2, $2, 2, true)", [A, B]);
  const { rows: u } = await pool.query(
    "INSERT INTO users (name, email, password_hash, role) VALUES ($1, $2, 'x', 'sales_manager'), ($3, $4, 'x', 'sales_manager') RETURNING id",
    [`${tag} Aram Test`, `${tag.toLowerCase()}-a@example.test`, `${tag} Lilit Test`, `${tag.toLowerCase()}-b@example.test`]
  );
  reps = u.map((r) => r.id);
  const { rows } = await pool.query(
    "INSERT INTO staff_members (user_id, name, position, kind, start_date) VALUES ($1, $2, 'Sales rep', 'rep', '2025-01-01'), ($3, $4, 'Sales rep', 'rep', '2025-01-01') RETURNING id",
    [reps[0], `${tag} Aram Test`, reps[1], `${tag} Lilit Test`]
  );
  staffIds = rows.map((r) => r.id);
  await pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, '2025-03-01'), ($3, $4, '2025-03-01')", [staffIds[0], A, staffIds[1], B]);
  // assigned (the old field) to the other rep: by channel they change hands; one in no channel: nobody's
  const add = (name, channel, rep) =>
    pool.query("INSERT INTO customers (name, sales_channel, lat, lng, assigned_manager_id, created_by) VALUES ($1, $2, 40.18, 44.51, $3, $3)", [name, channel, rep]);
  for (const n of ["Ani Store", "Gor Store", "Mane Store"]) await add(`${tag} ${n}`, A, reps[1]);
  await add(`${tag} Hayk Garage`, B, reps[0]);
  await add(`${tag} Zara Kiosk`, null, reps[0]);
});
test.afterAll(async () => {
  await pool.query("UPDATE app_settings SET channel_owner_live = false");
  await pool.query("DELETE FROM sales_channel_changes WHERE kind IN ('owner_live_on', 'owner_live_off') AND created_at > now() - interval '1 hour'");
  await pool.query("DELETE FROM staff_assignments WHERE staff_id = ANY($1)", [staffIds]);
  await pool.query("DELETE FROM staff_members WHERE id = ANY($1)", [staffIds]);
  await pool.query("DELETE FROM customer_channel_log WHERE customer_id IN (SELECT id FROM customers WHERE name LIKE $1)", [`${tag}%`]);
  await pool.query("DELETE FROM customer_channel_history WHERE customer_id IN (SELECT id FROM customers WHERE name LIKE $1)", [`${tag}%`]);
  await pool.query("DELETE FROM customers WHERE name LIKE $1", [`${tag}%`]);
  await pool.query("DELETE FROM sales_channels WHERE code LIKE $1", [`${tag}%`]);
  await pool.query("DELETE FROM users WHERE id = ANY($1)", [reps]);
});

test("CEO, Armenian, 320 px: the preview card, grouped by rep; Switch on waits for the next steps (disabled, says why)", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 320, height: 760 });
  const ceo = await fixtures.createUser("ceo");
  await loginViaUi(page, ceo.email);
  await page.goto("/#/channels");
  const card = page.locator(".chr-owner");
  await expect(card).toBeVisible({ timeout: 15000 });
  await expect(card.locator("summary .chr-pill")).toHaveText("Անջատված");
  await card.locator(":scope > summary").click();
  // a rep's group: its summary names him (other groups name him only in their customer rows)
  const aram = card.locator(".chr-sort-group > summary", { hasText: `${tag} Aram Test` }).locator("..");
  await expect(aram.locator("summary")).toContainText("կկորցնի 2 · կստանա 3");
  await aram.locator("summary").click();
  await expect(aram).toContainText(`${tag} Zara Kiosk`);
  // switching on is not possible before D1c2-D1c4 (the server answers 409 owner_live_not_ready): the button is disabled and says why
  const sw = card.locator("[data-owner-switch]");
  await expect(sw).toBeDisabled();
  await expect(card.locator("[data-owner-wait]")).toHaveText(/հաջորդ քայլերից հետո/);
  await sw.click({ force: true });
  await expect(sw).not.toContainText("Սեղմեք կրկին");
  expect((await pool.query("SELECT channel_owner_live FROM app_settings")).rows[0].channel_owner_live).toBe(false);
  expect(await noSidewaysScroll(page)).toBe(true);
  await shot(page, "preview-hy-320");
});

test("admin, English, 390 px, dark: the same card, loses / gains and the reasons in words", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => {
    localStorage.setItem("fieldvisits_lang", "en");
    localStorage.setItem("fieldvisits_theme", "dark");
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const admin = await fixtures.createUser("admin");
  await loginViaUi(page, admin.email);
  await page.goto("/#/channels");
  const card = page.locator(".chr-owner");
  await expect(card).toBeVisible({ timeout: 15000 });
  await expect(card.locator(":scope > summary")).toContainText("customers would change rep");
  await card.locator(":scope > summary").click();
  const lilit = card.locator(".chr-sort-group > summary", { hasText: `${tag} Lilit Test` }).locator("..");
  await expect(lilit.locator("summary")).toContainText("loses 3 · gains 1");
  await lilit.locator("summary").click();
  await expect(lilit).toContainText("other rep");
  await expect(card.locator("[data-owner-switch]")).toHaveText("Switch on");
  await expect(card.locator("[data-owner-switch]")).toBeDisabled();
  await expect(card.locator("[data-owner-wait]")).toHaveText(
    "Can be switched on after the next steps (tasks, notifications, payments) are moved to the channel rule."
  );
  expect(await noSidewaysScroll(page)).toBe(true);
  await shot(page, "preview-en-390-dark");
});
