import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-11 (customer 10399): an order placed in the app on the 10th was missing from the card ("last order 20 Nov", "sales this
// month 0", not in "All orders") until the accountant typed it into the Excel; and its history showed "Sent" twice, the second row being
// the discount approval.
test("an app order not in the Excel yet shows on the card's tiles and in its orders sheet; a discount approval is its own row", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const c = await fixtures.createCustomer({ created_by: admin.id, assigned_manager_id: admin.id, name: "E2E Card App Orders", sales_channel: "SM YVN" });
  const order = await fixtures.createOrder({ customer_id: c.id, user_id: admin.id, status: "packed_stock_out", total_amd: 480000 });
  await pool.query(
    `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by, changed_at) VALUES
       ($1, NULL, 'submitted', 'Created', $2, now() - interval '3 minutes'),
       ($1, 'submitted', 'submitted', 'Discount approved by the person who set it', $2, now() - interval '2 minutes'),
       ($1, 'submitted', 'confirmed', 'Confirmed', $2, now() - interval '1 minute'),
       ($1, 'confirmed', 'packed_stock_out', 'Packed', $2, now())`,
    [order.id, admin.id]
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto(`/#/customers/${c.id}`);

  const sales = page.locator('[data-stat="sales"]');
  await expect(sales).toContainText("480,000", { timeout: 15000 });
  await expect(sales.locator(".detail-stat-sublabel")).toContainText("480,000");
  await expect(page.locator('[data-stat="last-order"] .detail-stat-sublabel')).toBeVisible();
  // not in the Excel at all: no debt figure, never a false "0" (review of #773)
  await expect(page.locator('[data-stat="debt"] .detail-stat-value')).toHaveText("—");

  // the orders sheet lists it on top
  await sales.click();
  const row = page.locator(`.sheet [data-app-order="${order.id}"]`);
  await expect(row).toBeVisible({ timeout: 15000 });
  await expect(row).toContainText("480,000");
  await row.click();

  // its history: "Sent" once, the discount approval titled by itself
  const steps = page.locator(".order-timeline-step strong");
  await expect(steps).toHaveCount(4, { timeout: 15000 });
  const titles = await steps.allTextContents();
  expect(titles.filter((s) => s === titles[0]).length).toBe(1);
  expect(titles[1]).toMatch(/approved by the person who set it/i);
});
