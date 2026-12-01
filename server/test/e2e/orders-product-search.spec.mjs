import { test, expect, loginViaUi } from "./fixtures.mjs";

// Orders search by product (owner 2026-12-01): typing a product name in the Orders search finds the orders that have it -- every
// order, not only the loaded page -- and shows the matching line with its quantity under the order.
test("phone Orders: a product name finds the order and shows the matching line", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const admin = await fixtures.createUser("admin");
  const stamp = `${Date.now() % 100000}${Math.floor(Math.random() * 1000)}`;
  const customer = await fixtures.createCustomer({ name: `Prs${stamp} Garage`, created_by: admin.id });
  const edge = await fixtures.createProduct({ name: `Pz${stamp} EDGE 5W-30 4L`, unit_price_amd: 9000 });
  const filter = await fixtures.createProduct({ name: `Pz${stamp} Magnatec 10W-40 1L`, unit_price_amd: 3000 });
  const withEdge = await fixtures.createOrder({ customer_id: customer.id, user_id: admin.id, status: "submitted", product: edge, quantity: 6 });
  const withMagnatec = await fixtures.createOrder({ customer_id: customer.id, user_id: admin.id, status: "submitted", product: filter, quantity: 2 });

  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await loginViaUi(page, admin.email);
  await page.goto("/#/orders");
  const search = page.locator("#order-search");
  await expect(search).toHaveAttribute("placeholder", /ապրանք/);

  await search.fill(`Pz${stamp} edge`);
  const rows = page.locator("#orders-list > .list-row");
  await expect(rows).toHaveCount(1, { timeout: 15000 });
  const row = page.locator(`#orders-list > .list-row[data-order-id="${withEdge.id}"]`);
  await expect(row.locator(".order-match-products")).toHaveText(`Pz${stamp} EDGE 5W-30 4L × 6`);
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/orders-product-search-390.png` });

  // the customer's name finds both orders, with no product line under them
  await search.fill(`Prs${stamp} garage`);
  await expect(rows).toHaveCount(2, { timeout: 15000 });
  await expect(page.locator(`#orders-list > .list-row[data-order-id="${withMagnatec.id}"] .order-match-products`)).toHaveCount(0);

  // 320 px: the matching line stays on one line inside the row
  await page.setViewportSize({ width: 320, height: 700 });
  await search.fill(`Pz${stamp} magnatec`);
  await expect(rows).toHaveCount(1, { timeout: 15000 });
  const line = page.locator(`#orders-list > .list-row[data-order-id="${withMagnatec.id}"] .order-match-products`);
  await expect(line).toHaveText(`Pz${stamp} Magnatec 10W-40 1L × 2`);
  const box = await line.boundingBox();
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/orders-product-search-320.png` });
});
