import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-10-20 (screenshot of the order sheet): the customer's tier (Silver, Gold ...) is shown as a chip, because it decides which
// price list the order is priced from. Owner, 2026-12-07 (#744): the payment method and term are no longer chips; the "Payment due" line
// under the products spells them out, so the tier chip follows the status chip.
test.describe("Order sheet: customer tier chip", () => {
  for (const tier of ["silver", "gold", "bronze"]) {
    test(`a ${tier} customer's order shows the ${tier} chip after the status; the payment term is on the Payment due line`, async ({ page, fixtures }) => {
      const admin = await fixtures.createUser("admin");
      const rep = await fixtures.createUser("sales_manager");
      const product = await fixtures.createProduct({ unit_price_amd: 30000 });
      // a name of this run only: an order of an earlier run left in the same database must not be the row opened
      const name = `Tier Chip ${tier} ${Date.now() % 1000000}`;
      const customer = await fixtures.createCustomer({ name, created_by: admin.id, assigned_manager_id: rep.id });
      await pool.query("UPDATE customers SET customer_tier = $1 WHERE id = $2", [tier, customer.id]);
      const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "submitted", total_amd: 60000, product, quantity: 2, payment_method: "invoice" });
      await pool.query("UPDATE orders SET payment_term_days = 45 WHERE id = $1", [order.id]);

      await page.setViewportSize({ width: 440, height: 900 });
      await loginViaUi(page, admin.email);
      await page.goto("/#/orders");
      await page.locator("#orders-list > .list-row", { hasText: name }).first().click({ timeout: 15000 });
      const chips = page.locator(".order-detail-head p .badge");
      await expect(chips.first()).toBeVisible({ timeout: 15000 });
      const texts = (await chips.allTextContents()).map((s) => s.trim());
      // the status chip, then the tier; no payment chips any more
      const label = tier.charAt(0).toUpperCase() + tier.slice(1);
      const statusIndex = texts.findIndex((s) => /^Submitted$/i.test(s));
      expect(statusIndex).toBeGreaterThanOrEqual(0);
      expect(texts[statusIndex + 1]).toContain(label);
      expect(texts.filter((s) => /45|Invoice/i.test(s))).toEqual([]);
      await expect(page.locator(`.order-detail-head .tier-badge.tier-${tier}`)).toHaveCount(1);
      // the payment method and the 45-day term are on the Payment due line
      await expect(page.locator(".order-terms-line")).toContainText(/Invoice/i);
      await expect(page.locator(".order-terms-line")).toContainText("45");
    });
  }
});
