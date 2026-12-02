import path from "node:path";
import { test, expect, loginViaUi, newIdentityPage, pool } from "./fixtures.mjs";

// Owner, 2026-12-02: "After return the total amount is not changing. It should suggest change total amount or schedule new product supply to
// fill the order." A return asks what happens next: reduce the total (the order sheet shows total / returned / net) or send a replacement
// (approval makes a new order of the same goods; the order sheet links it). Armenian, phone width.
const SHOTS = process.env.SHOTS_DIR;
const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name) });
};

test.describe("Return outcome: reduce the total or send a replacement", () => {
  // 250,000 AMD: Transmax 9,000 x 10 + another product 16,000 x 10
  async function setup(fixtures, tag) {
    const admin = await fixtures.createUser("admin");
    const rep = await fixtures.createUser("sales_manager");
    const transmax = await fixtures.createProduct({ name: "Transmax LS LL 75w140", unit_price_amd: 9000 });
    const other = await fixtures.createProduct({ name: "Magnatec 5W-40", unit_price_amd: 16000 });
    const customer = await fixtures.createCustomer({ name: `Return Outcome ${tag}`, created_by: admin.id, assigned_manager_id: rep.id, erp_customer_id: `E2ERO${tag}${Date.now()}` });
    const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "delivered", total_amd: 250000, product: transmax, quantity: 10, order_code: String(10000000 + (Date.now() % 89999999)) });
    await pool.query(
      "INSERT INTO order_items (order_id, product_id, product_name, brand, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, $3, $4, 16000, 10, 160000)",
      [order.id, other.id, other.name, other.brand ?? null]
    );
    return { admin, rep, order, customer };
  }
  const armenian = (page) => page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));

  // the rep asks for 1 x Transmax back, with the chosen outcome
  async function requestReturn(page, rep, order, resolution, shotName) {
    await armenian(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, rep.email);
    await page.goto(`/#/orders?open=${order.id}`);
    await page.locator('[data-action="order-return"]').click({ timeout: 15000 });
    const line = page.locator(".rt-line", { hasText: "Transmax" });
    await line.locator("[data-inc]").click();
    await expect(page.locator('#rt-res [data-res="credit"]')).toHaveAttribute("aria-pressed", "true"); // the default
    await expect(page.locator("#rt-res")).toContainText("Նվազեցնել գումարը");
    await expect(page.locator("#rt-res")).toContainText("Ուղարկել փոխարինող");
    if (resolution === "replacement") await page.locator('#rt-res [data-res="replacement"]').click();
    await page.locator('#rt-reasons [data-reason="damaged"]').click();
    if (shotName) {
      await page.locator("#rt-res").scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await shot(page, shotName);
    }
    await page.locator("#rt-send").click();
    await expect.poll(async () => (await pool.query("SELECT status, resolution FROM order_returns WHERE order_id = $1", [order.id])).rows[0] ?? null).toEqual({ status: "requested", resolution });
  }

  // the admin approves right on the order sheet
  async function approveOnOrder(browser, admin, order) {
    const { context, page } = await newIdentityPage(browser);
    await armenian(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, admin.email);
    await page.goto(`/#/orders?open=${order.id}`);
    await page.locator('.rt-order-decide [data-rt="approve"]').click({ timeout: 15000 });
    return { context, page };
  }

  test("reduce the total: the order sheet shows 250,000 / -9,000 / 241,000", async ({ page, browser, fixtures }) => {
    const { admin, rep, order } = await setup(fixtures, "C");
    await requestReturn(page, rep, order, "credit");
    // waiting: shown apart, not yet in the net
    await page.goto("/#/dashboard");
    await page.goto(`/#/orders?open=${order.id}`);
    await expect(page.locator("#order-returns-summary")).toContainText("սպասում է", { timeout: 15000 });

    const { context, page: adminPage } = await approveOnOrder(browser, admin, order);
    const sum = adminPage.locator("#order-returns-summary");
    await expect(sum).toContainText("−9,000", { timeout: 15000 });
    await expect(sum).toContainText("Մնում է");
    await expect(sum).toContainText("241,000");
    await expect(adminPage.locator(".order-detail-total")).toContainText("250,000");
    await expect(adminPage.locator(".rt-order-row")).toContainText("Նվազեցնել գումարը");
    await sum.scrollIntoViewIfNeeded();
    await adminPage.waitForTimeout(300);
    await shot(adminPage, "return-credit-order-390.png");
    // 320 px: nothing spills sideways
    await adminPage.setViewportSize({ width: 320, height: 700 });
    await adminPage.waitForTimeout(300);
    await sum.scrollIntoViewIfNeeded();
    const overflow = await adminPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    const box = await sum.boundingBox();
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    await shot(adminPage, "return-credit-order-320.png");
    await context.close();
    // the order's own total never changes (Excel / ERP match)
    expect(Number((await pool.query("SELECT total_amd FROM orders WHERE id = $1", [order.id])).rows[0].total_amd)).toBe(250000);
  });

  test("send a replacement: approval makes the new order, the order sheet links it, the new order names the old one", async ({ page, browser, fixtures }) => {
    const { admin, rep, order } = await setup(fixtures, "R");
    await requestReturn(page, rep, order, "replacement", "return-choice-390.png");

    const { context, page: adminPage } = await approveOnOrder(browser, admin, order);
    let repl;
    await expect.poll(async () => (repl = (await pool.query("SELECT o.* FROM orders o JOIN order_returns r ON r.id = o.replacement_for_return_id WHERE r.order_id = $1", [order.id])).rows[0]) ?? null, { timeout: 15000 }).not.toBeNull();
    fixtures.trackRow("orders", repl.id);
    expect(Number(repl.total_amd)).toBe(9000);
    expect(repl.status).toBe("submitted");
    const sum = adminPage.locator("#order-returns-summary");
    await expect(sum).toContainText("Փոխարինող պատվեր", { timeout: 15000 });
    await expect(sum).toContainText(repl.order_code);
    await expect(sum).not.toContainText("Մնում է"); // the total is not reduced: the goods go out again
    await sum.scrollIntoViewIfNeeded();
    await adminPage.waitForTimeout(300);
    await shot(adminPage, "return-replacement-order-390.png");
    // the link opens the replacement order, which names the order it replaces
    await sum.locator("[data-open-order]").click();
    const forLine = adminPage.locator("#order-returns-summary");
    await expect(forLine).toContainText(order.order_code, { timeout: 15000 });
    await expect(forLine).toContainText("պատվերի վերադարձը");
    await expect(adminPage.locator(".order-detail-sheet, .sheet").last()).toContainText("Transmax");
    // its lines are the return's credit: no Edit, and the sheet says why (review 2026-12-02)
    await expect(forLine).toContainText("չեն խմբագրվում");
    await expect(adminPage.locator('[data-action="edit-order"], [data-action="correct-order"], [data-action="unconfirm-edit"]')).toHaveCount(0);
    await adminPage.waitForTimeout(300);
    await shot(adminPage, "return-replacement-new-order-390.png");
    // the replacement is cancelled: the original's sheet reduces the total after all and says so
    await pool.query("UPDATE orders SET status = 'draft', cancelled_at = now() WHERE id = $1", [repl.id]);
    await adminPage.goto("/#/dashboard");
    await adminPage.goto(`/#/orders?open=${order.id}`);
    const after = adminPage.locator("#order-returns-summary");
    await expect(after).toContainText("Փոխարինողը չեղարկվեց", { timeout: 15000 });
    await expect(after).toContainText("241,000");
    await after.scrollIntoViewIfNeeded();
    await adminPage.waitForTimeout(300);
    await shot(adminPage, "return-replacement-cancelled-390.png");
    await context.close();
  });
  test("the approver changes the outcome on the request card: asked as a credit, approved as a replacement", async ({ page, browser, fixtures }) => {
    const { admin, rep, order } = await setup(fixtures, "Q");
    await requestReturn(page, rep, order, "credit");
    const { rows: [ret] } = await pool.query("SELECT id FROM order_returns WHERE order_id = $1", [order.id]);
    const { context, page: adminPage } = await newIdentityPage(browser);
    await armenian(adminPage);
    await adminPage.setViewportSize({ width: 320, height: 700 });
    await loginViaUi(adminPage, admin.email);
    await adminPage.goto(`/#/requests/return/${ret.id}`);
    const credit = adminPage.locator('#req-rt-res [data-res="credit"]');
    await expect(credit).toHaveAttribute("aria-pressed", "true", { timeout: 15000 });
    await adminPage.locator('#req-rt-res [data-res="replacement"]').click();
    expect(await adminPage.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await Promise.all([adminPage.waitForResponse((r) => r.url().includes(`/returns/${ret.id}/approve`) && r.status() === 200), adminPage.locator('.req-bar [data-act="approve"]').click()]);
    const { rows: [after] } = await pool.query("SELECT resolution, replacement_order_id FROM order_returns WHERE id = $1", [ret.id]);
    expect(after.resolution).toBe("replacement");
    expect(after.replacement_order_id).not.toBeNull();
    fixtures.trackRow("orders", after.replacement_order_id);
    await expect(adminPage.locator(".req-status-approved")).toBeVisible();
    await expect(adminPage.locator("body")).toContainText("Ուղարկել փոխարինող");
    await context.close();
  });
});
