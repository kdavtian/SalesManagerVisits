import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-10: a product missing from the catalog is added right from New order -- the full product card opens with the searched
// name, the purchase price shows the landing cost, and on save the product is on sale and already in the order. A rep has no button.
test("New order: the sales director adds a new product from the search; it lands in the order", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const stamp = `${Date.now() % 100000}${Math.floor(Math.random() * 1000)}`;
  const director = await fixtures.createUser("sales_director");
  const shop = await fixtures.createCustomer({ name: `NewProdShop${stamp}`, created_by: director.id, assigned_manager_id: director.id });
  const name = `Brand New Oil ${stamp}`;

  await loginViaUi(page, director.email);
  await page.goto(`/#/orders/new/${shop.id}`);
  await page.locator("#product-search").fill(name);
  await page.locator("[data-product-new]").click({ timeout: 15000 });
  const sheet = page.locator(".product-add-sheet");
  await expect(sheet.locator('[name="name"]')).toHaveValue(name);
  await sheet.locator('[name="brand_pick"]').selectOption("__new"); // the brand chooser's "+ New brand"
  await sheet.locator('[name="brand"]').fill("Castrol");
  await sheet.locator('[name="size"]').fill("4");
  await sheet.locator('[name="items_per_pack"]').fill("4");
  await sheet.locator('[name="pack_cost_usd"]').fill("20");
  await expect(sheet.locator("#pa-landing")).not.toHaveText("—", { timeout: 10000 });
  await sheet.locator('[name="bronze"]').fill("20000");
  await sheet.locator('[name="silver"]').fill("19000");
  await page.screenshot({ path: `${process.env.GB_SHOTS ?? "/tmp"}/order-new-product-sheet.png` });
  await sheet.locator("#pa-save").click();
  await expect(sheet).toBeHidden({ timeout: 15000 });

  await expect(page.locator("#order-cart-bar")).toBeVisible();
  const { rows } = await pool.query("SELECT id, active, landing_cost_amd, landing_source, items_per_pack FROM products WHERE name = $1", [name]);
  expect(rows.length).toBe(1);
  expect(rows[0].active).toBe(true);
  expect(Number(rows[0].landing_cost_amd)).toBeGreaterThan(0);
  expect(rows[0].landing_source).toBe("estimated"); // no pack weight given: ~0.9 kg a litre
  expect(Number(rows[0].items_per_pack)).toBe(4);
  await pool.query("DELETE FROM products WHERE id = $1", [rows[0].id]);
});

test("New order: a sales manager does not get the New product button", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const stamp = `${Date.now() % 100000}${Math.floor(Math.random() * 1000)}`;
  const rep = await fixtures.createUser("sales_manager");
  const shop = await fixtures.createCustomer({ name: `NoNewProd${stamp}`, created_by: rep.id, assigned_manager_id: rep.id });
  await loginViaUi(page, rep.email);
  await page.goto(`/#/orders/new/${shop.id}`);
  await page.locator("#product-search").fill(`Nothing${stamp}`);
  await expect(page.locator("[data-wish-new]")).toBeVisible({ timeout: 15000 });
  await expect(page.locator("[data-product-new]")).toHaveCount(0);
});
