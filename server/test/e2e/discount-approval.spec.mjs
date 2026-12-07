import { test, expect, loginViaUi, newIdentityPage } from "./fixtures.mjs";

test.describe("Discount approval", () => {
  test("a discounted order needs a director's approval before it can proceed", async ({ browser, fixtures }) => {
    const manager = await fixtures.createUser("sales_manager");
    const director = await fixtures.createUser("sales_director");
    const customer = await fixtures.createCustomer({
      created_by: manager.id,
      erp_customer_id: `E2E-${Date.now()}`,
    });
    const product = await fixtures.createProduct({ unit_price_amd: 10000 });

    // Two independent sessions -- the rep placing the order and the
    // director reviewing it are two different logged-in identities, which
    // a single browser context (one cookie jar) can't represent.
    const { context: repContext, page: repPage } = await newIdentityPage(browser);
    await loginViaUi(repPage, manager.email);
    await repPage.goto(`/#/orders/new/${customer.id}`);
    // One scrolling chip row (Frequent, brands): pick the brand to list its products.
    await repPage.locator(`[data-chip="${product.brand}"]`).click();
    await expect(repPage.locator("#order-product-list")).toContainText(product.name, { timeout: 10000 });
    await repPage.locator(`[data-product-id="${product.id}"]`).locator('[data-action="add"]').click();
    await repPage.locator("#order-cart-bar").click(); // "Your order" sheet holds the discount and Save
    await repPage.locator('#order-discount-type [data-type="pct"]').click(); // AMD is the default type
    await repPage.locator("#order-discount-input").fill("10");

    const [orderResponse] = await Promise.all([
      // the exact path: the "Your order" sheet also POSTs /api/orders/price-check, which used to be picked up first at random
      repPage.waitForResponse((res) => new URL(res.url()).pathname === "/api/orders" && res.request().method() === "POST"),
      repPage.locator("#save-order-btn").click(),
    ]);
    const order = await orderResponse.json();
    fixtures.trackRow("orders", order.id);
    expect(order.approval_status).toBe("pending");
    await repContext.close();

    const { context: directorContext, page: directorPage } = await newIdentityPage(browser);
    await loginViaUi(directorPage, director.email);
    await directorPage.goto("/#/orders");
    // Default filter is "submitted" (see orders.js) -- the pending-discount
    // order is exactly that, so it's already on-screen with no extra filter tap.
    await directorPage.locator(`[data-order-id="${order.id}"]`).click();
    await expect(directorPage.locator("#order-detail-actions")).toBeVisible();
    await Promise.all([
      directorPage.waitForResponse((res) => res.url().includes(`/orders/${order.id}/approve-discount`)),
      directorPage.locator('[data-action="approve-discount"]').click(),
    ]);

    // approve-discount only clears approval_status (order.status stays
    // "submitted" -- fulfillment confirmation is a separate action) -- the
    // sheet re-rendering with the discount button gone and the ordinary
    // confirm/reject-order actions in its place is what actually proves
    // the approval landed, not just that the click didn't error.
    await expect(directorPage.locator('[data-action="approve-discount"]')).toHaveCount(0);
    await expect(directorPage.locator('#order-detail-actions [data-status="confirmed"]')).toBeVisible({ timeout: 10000 });
    await directorContext.close();
  });
});
