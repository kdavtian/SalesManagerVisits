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
    await page.screenshot({ path: "test-results/erp-twin-card-390.png" });
    page.once("dialog", (d) => d.accept());
    await card.locator("[data-erp-twin]").click();
    await expect.poll(async () => (await pool.query("SELECT status, erp_matched_order_id FROM orders WHERE id = $1", [order.id])).rows[0]).toEqual({ status: "recorded", erp_matched_order_id: `${erp}-X` });
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [erp]);
  }
});
