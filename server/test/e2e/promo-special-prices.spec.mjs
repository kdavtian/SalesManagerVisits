import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Plan 1.1 / 1.2 (owner, 2026-11-29): a promo price is charged on orders and tagged "Promo" on the order screens; a Gold special price shows
// its history, and management gets a "To check" list (below net cost / above the list price). SHOTS_DIR=<dir> also saves screenshots.
const SHOTS = process.env.SHOTS_DIR || null;
const WIDTHS = SHOTS ? [390, 320] : [390];

async function shot(page, name) {
  if (!SHOTS) return;
  await page.waitForTimeout(600); // let a sheet finish sliding in
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

test.describe("Promo prices on orders, special price history", () => {
  for (const width of WIDTHS) {
    test(`new order and order card tag the promo price (${width} px, hy)`, async ({ page, fixtures }) => {
      const admin = await fixtures.createUser("admin");
      const customer = await fixtures.createCustomer({ name: `Promo shop ${width}`, created_by: admin.id });
      await pool.query("UPDATE customers SET customer_tier = 'bronze' WHERE id = $1", [customer.id]);
      const product = await fixtures.createProduct({ name: `Promo Edge 5W-30 4L ${width}`, unit: "4L", unit_price_amd: 20000, brand: "Castrol" });
      await pool.query("UPDATE products SET bronze_price_amd = 20000, silver_price_amd = 18000, stock_qty = 50 WHERE id = $1", [product.id]);
      await pool.query("INSERT INTO product_promos (product_id, promo_price_amd, starts_on, ends_on) VALUES ($1, 15000, '2020-01-01', '2099-12-31')", [product.id]);
      const order = await fixtures.createOrder({ customer_id: customer.id, user_id: admin.id, status: "submitted", total_amd: 30000, product: { ...product, unit_price_amd: 15000 }, quantity: 2, payment_method: "invoice" });
      await pool.query("UPDATE order_items SET regular_price_amd = 20000 WHERE order_id = $1", [order.id]);

      await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
      await page.setViewportSize({ width, height: 800 });
      await loginViaUi(page, admin.email);

      // New order: the product row shows the promo price with the tag
      await page.goto(`/#/orders/new/${customer.id}`);
      await page.locator("#product-search").fill(`Promo Edge 5W-30 4L ${width}`);
      const row = page.locator(`.order-product-row[data-product-id="${product.id}"]`);
      await expect(row).toBeVisible({ timeout: 15000 });
      await expect(row.locator(".promo-tag")).toHaveText("Ակցիա");
      await expect(row.locator(".oc-price")).toContainText("15");
      await shot(page, `promo-new-order-${width}`);

      // Order card: the regular price struck through, the promo price and the tag
      await page.goto(`/#/orders?open=${order.id}`);
      const line = page.locator(".order-line-row", { hasText: `Promo Edge 5W-30 4L ${width}` });
      await expect(line.locator(".promo-tag")).toBeVisible({ timeout: 15000 });
      await expect(line.locator(".order-line-meta s")).toContainText("20");
      await shot(page, `promo-order-card-${width}`);
    });

    test(`special pricelist: history of a price and the "To check" list (${width} px, hy)`, async ({ page, fixtures }) => {
      const admin = await fixtures.createUser("admin");
      const customer = await fixtures.createCustomer({ name: `Gold garage ${width}`, created_by: admin.id });
      await pool.query("UPDATE customers SET customer_tier = 'gold' WHERE id = $1", [customer.id]);
      const cheap = await fixtures.createProduct({ name: `Magnatec 10W-40 4L ${width}`, unit: "4L", unit_price_amd: 20000, brand: "Castrol" });
      const dear = await fixtures.createProduct({ name: `GTX 15W-40 4L ${width}`, unit: "4L", unit_price_amd: 20000, brand: "Castrol" });
      for (const p of [cheap, dear]) await pool.query("UPDATE products SET bronze_price_amd = 20000, silver_price_amd = 18000, landing_cost_amd = 12000, net_cost_amd = 14000 WHERE id = $1", [p.id]);
      await pool.query("INSERT INTO customer_product_prices (customer_id, product_id, price_amd, set_by) VALUES ($1, $2, 12500, $3), ($1, $4, 19500, $3)", [customer.id, cheap.id, admin.id, dear.id]);
      await pool.query(
        `INSERT INTO customer_product_price_history (customer_id, product_id, old_price_amd, new_price_amd, net_cost_amd, landing_cost_amd, list_price_amd, source, changed_by, changed_at)
         VALUES ($1, $2, NULL, 16000, 15500, 12000, 18000, 'pricelist', $3, now() - interval '3 days'),
                ($1, $2, 16000, 12500, 14200, 12000, 18000, 'order', $3, now() - interval '1 day')`,
        [customer.id, cheap.id, admin.id]
      );

      await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
      await page.setViewportSize({ width, height: 800 });
      await loginViaUi(page, admin.email);
      await page.goto(`/#/customers/${customer.id}/special-prices`);

      // "To check": both prices are flagged (12,500 below net cost; 19,500 above the 18,000 Silver list)
      const reviewChip = page.locator('[data-chip="__review__"]');
      await expect(reviewChip).toContainText("2", { timeout: 15000 });
      await reviewChip.click();
      await expect(page.locator(`.sp-row[data-product-id="${cheap.id}"] .sp-flag`)).toHaveText("զուտ ինքնարժեքից ցածր");
      await expect(page.locator(`.sp-row[data-product-id="${dear.id}"] .sp-flag`)).toHaveText("գնացուցակից բարձր");
      await shot(page, `sp-review-chip-${width}`);

      // History of one price: newest first, who and the costs
      await page.locator(`.sp-row[data-product-id="${cheap.id}"] [data-history]`).click();
      const items = page.locator(".sp-history-item");
      await expect(items).toHaveCount(2, { timeout: 15000 });
      await expect(items.first()).toContainText("16,000 → 12,500");
      await expect(items.first()).toContainText(admin.name);
      await shot(page, `sp-history-${width}`);
      await page.locator(".info-popup [data-action='close']").click();

      // Every Gold customer's prices to check
      await page.locator("#sp-review-all").click();
      await expect(page.locator(".sp-review-customer", { hasText: `Gold garage ${width}` })).toBeVisible({ timeout: 15000 });
      await shot(page, `sp-review-all-${width}`);
    });
  }
});
