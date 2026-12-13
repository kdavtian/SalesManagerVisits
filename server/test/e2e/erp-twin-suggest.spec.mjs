import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-11 (order 26120302): once a corrected order matches its Excel order (same products and quantities, other prices), its
// sheet says so and links it, marking it Recorded, in one tap.
test("a delivered order whose Excel twin has the same products offers 'Link and mark Recorded'", async ({ page, fixtures }) => {
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const acc = await fixtures.createUser("accountant");
  const rep = await fixtures.createUser("sales_manager");
  const erp = `ETW${Date.now().toString(36)}`;
  const product = await fixtures.createProduct({ name: "Antifreeze Coolant Red", unit: "1L", unit_price_amd: 2000, brand: "Royal" });
  await pool.query("UPDATE products SET erp_product_id = $2 WHERE id = $1", [product.id, `${erp}-P`]);
  const customer = await fixtures.createCustomer({ name: "Twin Garage", created_by: rep.id, assigned_manager_id: rep.id });
  await pool.query("UPDATE customers SET erp_customer_id = $2 WHERE id = $1", [customer.id, erp]);
  const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "delivered", total_amd: 6000, product, quantity: 3, payment_method: "invoice" });
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, CURRENT_DATE, $3, 3, 7500)", [erp, `${erp}-X`, `${erp}-P`]);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, acc.email);
    await page.goto(`/#/orders?open=${order.id}`);
    const card = page.locator(".erp-twin-card");
    await expect(card).toBeVisible({ timeout: 15000 });
    await expect(card).toContainText(`${erp}-X`);
    await expect(card.locator(".erp-match-facts")).toHaveText("Ապրանքներ՝ 1-ից 1-ը նույնն է · քանակները նույնն են · գումարը տարբեր է 20%-ով");
    await page.screenshot({ path: "test-results/erp-twin-card-390.png" });
    page.once("dialog", (d) => d.accept());
    await card.locator("[data-erp-twin]").click();
    await expect.poll(async () => (await pool.query("SELECT status, erp_matched_order_id FROM orders WHERE id = $1", [order.id])).rows[0]).toEqual({ status: "recorded", erp_matched_order_id: `${erp}-X` });
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [erp]);
  }
});

// Owner, 2026-12-13: the Excel order with the same products but other quantities (12 % off) said nothing. With no sure twin it is now a
// grey "close" card with the facts in staff words, which fits a 320 px phone in Armenian, and "Compare all" opens the list with the facts.
test("a close match (same products, quantities 12 % off) is a grey card with the facts at 320 px in Armenian", async ({ page, fixtures }) => {
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const acc = await fixtures.createUser("accountant");
  const rep = await fixtures.createUser("sales_manager");
  const erp = `ECM${Date.now().toString(36)}`;
  const product = await fixtures.createProduct({ name: "Castrol Magnatec 5W-40 4L", unit: "4L", unit_price_amd: 12000, brand: "Castrol" });
  await pool.query("UPDATE products SET erp_product_id = $2 WHERE id = $1", [product.id, `${erp}-P`]);
  const customer = await fixtures.createCustomer({ name: "Close Garage", created_by: rep.id, assigned_manager_id: rep.id });
  await pool.query("UPDATE customers SET erp_customer_id = $2 WHERE id = $1", [customer.id, erp]);
  const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "delivered", total_amd: 339700, product, quantity: 28, payment_method: "invoice" });
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, CURRENT_DATE, $3, 25, 338200)", [erp, `${erp}-C`, `${erp}-P`]);
  try {
    await page.setViewportSize({ width: 320, height: 720 });
    await loginViaUi(page, acc.email);
    await page.goto(`/#/orders?open=${order.id}`);
    const card = page.locator(".erp-twin-card");
    await expect(card).toBeVisible({ timeout: 15000 });
    await expect(card).toHaveClass(/erp-close-card/);
    await expect(card).toContainText(`Մոտ է Excel-ի ${erp}-C պատվերին`);
    await expect(card.locator(".erp-match-facts")).toHaveText("Ապրանքներ՝ 1-ից 1-ը նույնն է · քանակները տարբեր են 12%-ով · գումարը տարբեր է 0.4%-ով");
    await expect(card.locator("[data-erp-twin]")).not.toHaveClass(/btn-primary/);
    const overflow = await card.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/erp-close-card-320-hy.png" });
    await card.locator("[data-erp-compare]").click();
    const row = page.locator(".erp-link-row", { hasText: `${erp}-C` });
    await expect(row).toContainText("մոտ է");
    await expect(row.locator(".erp-match-facts")).toContainText("քանակները տարբեր են 12%-ով");
    await page.waitForTimeout(800); // the sheet slides in
    await page.screenshot({ path: "test-results/erp-close-list-320-hy.png" });
    page.once("dialog", (d) => d.accept());
    await row.click();
    await expect.poll(async () => (await pool.query("SELECT status, erp_matched_order_id FROM orders WHERE id = $1", [order.id])).rows[0]).toEqual({ status: "recorded", erp_matched_order_id: `${erp}-C` });
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [erp]);
  }
});

// Owner, 2026-12-13 (26111403 suggested, 26111301 the same products with 12 % other quantities): the green card names the close one too,
// and a tap opens the list to compare.
test("the green twin card adds 'Also similar: X · quantities differ 12%' at 320 px in Armenian", async ({ page, fixtures }) => {
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const acc = await fixtures.createUser("accountant");
  const rep = await fixtures.createUser("sales_manager");
  const erp = `EAS${Date.now().toString(36)}`;
  const product = await fixtures.createProduct({ name: "Castrol Edge 5W-30 4L", unit: "4L", unit_price_amd: 12000, brand: "Castrol" });
  await pool.query("UPDATE products SET erp_product_id = $2 WHERE id = $1", [product.id, `${erp}-P`]);
  const customer = await fixtures.createCustomer({ name: "Similar Garage", created_by: rep.id, assigned_manager_id: rep.id });
  await pool.query("UPDATE customers SET erp_customer_id = $2 WHERE id = $1", [customer.id, erp]);
  const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "delivered", total_amd: 339700, product, quantity: 28, payment_method: "invoice" });
  await pool.query(
    "INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, CURRENT_DATE + 1, $4, 28, 341000), ($1, $3, CURRENT_DATE, $4, 25, 338200)",
    [erp, `${erp}-X`, `${erp}-C`, `${erp}-P`]
  );
  try {
    await page.setViewportSize({ width: 320, height: 720 });
    await loginViaUi(page, acc.email);
    await page.goto(`/#/orders?open=${order.id}`);
    const card = page.locator(".erp-twin-card");
    await expect(card).toBeVisible({ timeout: 15000 });
    await expect(card).not.toHaveClass(/erp-close-card/);
    await expect(card).toContainText(`${erp}-X`);
    const similar = card.locator(".erp-also-similar");
    await expect(similar).toHaveText(`Նման է նաև՝ ${erp}-C · քանակները տարբեր են 12%-ով`);
    expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    expect((await similar.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/erp-also-similar-320-hy.png" });
    await similar.click();
    await expect(page.locator(".erp-link-row", { hasText: `${erp}-C` })).toContainText("մոտ է");
    await expect(page.locator(".erp-link-row").first()).toContainText(`${erp}-X`);
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [erp]);
  }
});
