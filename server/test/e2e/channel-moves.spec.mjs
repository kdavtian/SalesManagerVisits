// Plan step D1c4 "moves": a move or merge of customers whose channel somebody holds starts tomorrow. The form offers it, the screen and
// the customer's card show what waits, and it can be cancelled. Both languages at 320 and 390 px. Made-up names only.
// SHOTS_DIR=<dir> also saves screenshots (moves-*.png).
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

const shots = process.env.SHOTS_DIR;
const shot = async (page, name) => {
  if (!shots) return;
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  await page.screenshot({ path: `${shots}/moves-${name}.png` });
};
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const yerevan = (n) => new Date(Date.now() + 4 * 3600000 + n * 86400000).toISOString().slice(0, 10);
// to a hundredth of a pixel: a box measured under a sheet's transform reads 43.99997
const tall = async (locator) => expect(Math.round((await locator.boundingBox()).height * 100) / 100).toBeGreaterThanOrEqual(44);

for (const [lang, width] of [["hy", 320], ["hy", 390], ["en", 320], ["en", 390]]) {
  test(`${lang} ${width} px: move from tomorrow, see it, cancel it; the card's choice; merge; the task's line`, async ({ page, fixtures }) => {
    test.setTimeout(90_000);
    const tag = `E2EMV${Date.now().toString(36).toUpperCase()}`;
    const [A, B] = [`${tag} North`, `${tag} South`];
    await pool.query("INSERT INTO sales_channels (code, name, display_order, active) VALUES ($1, $1, 1, true), ($2, $2, 2, true)", [A, B]);
    const acc = await fixtures.createUser("sales_director");
    const { rows: staff } = await pool.query("INSERT INTO staff_members (name, position, kind, start_date) VALUES ($1, 'Sales rep', 'rep', '2025-01-01') RETURNING id", [`${tag} Aram Test`]);
    await pool.query("INSERT INTO staff_assignments (staff_id, channel_code, from_date) VALUES ($1, $2, '2025-03-01')", [staff[0].id, A]);
    const made = [];
    for (const n of ["Ani", "Gor", "Mane"]) made.push(await fixtures.createCustomer({ created_by: acc.id, name: `${tag} ${n} Store`, sales_channel: A }));
    await pool.query("UPDATE customers SET created_at = now() - interval '30 days' WHERE id = ANY($1)", [made.map((c) => c.id)]);
    await pool.query("UPDATE customer_channel_history SET created_at = now() - interval '30 days' WHERE customer_id = ANY($1)", [made.map((c) => c.id)]);
    try {
      await page.addInitScript((l) => localStorage.setItem("fieldvisits_lang", l), lang);
      await page.setViewportSize({ width, height: 800 });
      await loginViaUi(page, acc.email);
      const id = `${lang}-${width}`;
      const card = page.locator(".chr-card", { hasText: A });
      const from = page.locator(".chr-sheet input[name=from]");
      const go = page.locator(".chr-sheet [data-go]");

      // move two of the three: the form starts on tomorrow
      await page.goto("/#/channels");
      await card.click({ timeout: 15000 });
      await page.locator(".chr-sheet [data-act=move]").click();
      await page.locator(".chr-sheet .chr-cust", { hasText: "Ani" }).locator("input").check();
      await page.locator(".chr-sheet .chr-cust", { hasText: "Gor" }).locator("input").check();
      await page.locator(".chr-sheet select[name=to]").selectOption({ label: B });
      await expect(from).toHaveValue(yerevan(1));
      await go.click();
      await go.scrollIntoViewIfNeeded();
      expect(await fits(page)).toBe(true);
      await shot(page, `move-${id}`);
      await go.click();
      await expect(page.locator(".chr-sheet")).toHaveCount(0);
      const planned = page.locator(".chr-plan", { hasText: tag });
      await expect(planned).toBeVisible();
      await tall(planned.locator("button"));
      expect(await fits(page)).toBe(true);
      await shot(page, `planned-${id}`);
      expect((await pool.query("SELECT sales_channel FROM customers WHERE id = $1", [made[0].id])).rows[0].sales_channel).toBe(A);

      // merge: the form
      await card.click();
      await page.locator(".chr-sheet [data-act=merge]").click();
      await page.locator(".chr-sheet select[name=into]").selectOption({ label: B });
      await expect(from).toHaveValue(yerevan(1));
      await shot(page, `merge-${id}`);
      await page.keyboard.press("Escape");

      // the customer's card: the line and its cancel
      await page.goto(`/#/customers/${made[0].id}`);
      const line = page.locator("#cd-channel-move");
      await expect(line).toContainText(B, { timeout: 15000 });
      await tall(line.locator("button"));
      expect(await fits(page)).toBe(true);
      await line.scrollIntoViewIfNeeded();
      await shot(page, `card-${id}`);
      await line.locator("button").click();
      await line.locator("button").click();
      await expect(line).toHaveCount(0);

      // the account settings: "Tomorrow / Today" shows with another channel only
      await page.locator("#account-settings-btn").click();
      const start = page.locator("[data-channel-start]");
      await expect(start).toBeHidden();
      await page.locator("#account-settings-form select[name=sales_channel]").selectOption(B);
      await expect(start).toBeVisible();
      for (const r of await start.locator("label").all()) await tall(r);
      await start.scrollIntoViewIfNeeded();
      expect(await fits(page)).toBe(true);
      await shot(page, `settings-${id}`);
      await page.locator("#account-settings-form button[type=submit]").click();
      await expect(line).toContainText(B);

      // a task that was handed on says so
      const { rows: task } = await pool.query("INSERT INTO tasks (title, creator_id, assignee_id, customer_id, due_date, auto_kind) VALUES ('Test task', $1, $1, $2, CURRENT_DATE, 'reorder_followup') RETURNING id", [acc.id, made[2].id]);
      await pool.query("INSERT INTO task_handovers (task_id, from_name, to_name, why) VALUES ($1, 'Aram Test', 'Lilit Test', 'rep_changed')", [task[0].id]);
      await page.goto(`/#/tasks?open=${task[0].id}`);
      await expect(page.locator("#task-handed-over")).toContainText("Aram Test", { timeout: 15000 });
      await shot(page, `task-${id}`);

      // cancel the rest on the screen
      await page.goto("/#/channels");
      // only this test's own plans are counted: another spec can have some waiting in the same database
      const mine = page.locator(".chr-plan", { hasText: tag });
      await expect(mine).toHaveCount(2, { timeout: 15000 }); // Gor's from the screen, Ani's from her card
      await mine.first().locator("button").click();
      await mine.first().locator("button").click();
      await expect(mine).toHaveCount(1);
    } finally {
      await pool.query("DELETE FROM channel_moves WHERE from_code LIKE $1", [`${tag}%`]);
      await pool.query("DELETE FROM tasks WHERE customer_id = ANY($1)", [made.map((c) => c.id)]);
      await pool.query("DELETE FROM staff_members WHERE id = $1", [staff[0].id]);
      await pool.query("DELETE FROM customers WHERE id = ANY($1)", [made.map((c) => c.id)]);
      await pool.query("DELETE FROM sales_channels WHERE code LIKE $1", [`${tag}%`]);
    }
  });
}

test("a rep who made the customer sees the director's plan without a Cancel button, his own with one", async ({ page, fixtures }) => {
  const tag = `E2EMR${Date.now().toString(36).toUpperCase()}`;
  const [director, rep] = [await fixtures.createUser("sales_director"), await fixtures.createUser("sales_manager")];
  const c = await fixtures.createCustomer({ created_by: rep.id, name: `${tag} Shop`, sales_channel: `${tag} A` });
  await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [c.id, rep.id]);
  const { rows } = await pool.query(
    "INSERT INTO channel_moves (kind, source, from_code, to_code, from_date, created_by) VALUES ('move', 'customer_card', $1, $2, $3, $4) RETURNING id",
    [`${tag} A`, `${tag} B`, yerevan(1), director.id]
  );
  await pool.query("INSERT INTO channel_move_customers (move_id, customer_id) VALUES ($1, $2)", [rows[0].id, c.id]);
  try {
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await page.setViewportSize({ width: 320, height: 800 });
    await loginViaUi(page, rep.email);
    await page.goto(`/#/customers/${c.id}`);
    const line = page.locator("#cd-channel-move");
    await expect(line).toBeVisible({ timeout: 15000 });
    await expect(line.locator("button")).toHaveCount(0);
    await shot(page, "card-rep-hy-320");
    await pool.query("UPDATE channel_moves SET created_by = $2 WHERE id = $1", [rows[0].id, rep.id]);
    await page.reload();
    await expect(line.locator("button")).toBeVisible({ timeout: 15000 });
    // applied meanwhile: the refusal is said in Armenian
    await pool.query("UPDATE channel_moves SET state = 'done' WHERE id = $1", [rows[0].id]);
    await line.locator("button").click();
    await line.locator("button").click();
    await expect(page.getByText("այլևս չի սպասում")).toBeVisible();
  } finally {
    await pool.query("DELETE FROM channel_moves WHERE id = $1", [rows[0].id]);
  }
});
