import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-30: "Artakի մոտ -- why half English?" In Armenian a person's name is Armenian on every screen, in English it is the login's.
test("people's names follow the app's language; the login's own form keeps the name as it is stored", async ({ page, fixtures }) => {
  const tag = `Q${Date.now() % 1000000}`;
  const rep = await fixtures.createUser("sales_manager", { name: `Artak${tag}` });
  await pool.query("UPDATE users SET name_hy = $2 WHERE id = $1", [rep.id, `Արտակ${tag} Պետրոսյան`]);
  const admin = await fixtures.createUser("admin");
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: "E2E Names Shop" });
  await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: `Artak${tag}`, current_holder_id: rep.id, amount_amd: 33000 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", window.name === "en" ? "en" : "hy"));
  await loginViaUi(page, admin.email);
  await page.goto("/#/payments");
  const list = page.locator("#payments-list");
  await expect(list).toContainText(`Արտակ${tag}ի մոտ`, { timeout: 15000 });
  await expect(page.locator("#app")).not.toContainText(`Artak${tag}`);
  // the form that saves the login gets the stored name
  const stored = await page.evaluate(async (id) => (await (await import("/js/api.js")).api.listUsers()).find((u) => u.id === id).name, rep.id);
  expect(stored).toBe(`Artak${tag}`);
  await page.evaluate(() => (window.name = "en"));
  await page.reload();
  await expect(list).toContainText(`With Artak${tag}`, { timeout: 15000 });
});

test("a long list in Armenian: a person's heading counts all his payments, not only the page that is loaded", async ({ page, fixtures }) => {
  const tag = `T${Date.now() % 1000000}`;
  const rep = await fixtures.createUser("sales_manager", { name: `Artak${tag}` });
  await pool.query("UPDATE users SET name_hy = $2 WHERE id = $1", [rep.id, `Արտակ${tag}`]);
  const admin = await fixtures.createUser("admin");
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: `Long ${tag}` });
  const { rows } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id)
     SELECT $1, $2, 1000, now() - (g || ' minutes')::interval, $3, $4, 'pending', $3, $3 FROM generate_series(1, 230) g RETURNING id`,
    [customer.id, customer.name, rep.id, rep.name]
  );
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await loginViaUi(page, admin.email);
    await page.goto(`/#/payments?holder=${rep.id}`);
    await expect(page.locator("#payments-load-more")).toBeVisible({ timeout: 15000 });
    await expect(page.locator(".list-group-heading", { hasText: `Արտակ${tag}ի մոտ` })).toContainText("230 · 230,000");
  } finally {
    await pool.query("DELETE FROM payments WHERE id = ANY($1)", [rows.map((r) => r.id)]);
  }
});
