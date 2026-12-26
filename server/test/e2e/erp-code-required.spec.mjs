import { test, expect, loginViaUi, newIdentityPage, pool } from "./fixtures.mjs";

// Plan step X3b (owner 2026-12-25): an order for a customer without an Excel code is saved as a draft and the app asks for the code right
// away; with it the order is submitted and the director can confirm it. While the Excel runs the person types the Excel's code (review M1:
// no suggestion); while it is stopped the app offers the next free code ("Give 10256" / "Type another" / "Later"). Made-up data.
// SHOTS_DIR=<folder> also saves pictures of the sheet (390 px English dark, 320 px Armenian) for the review.
// The second test stops the company-wide Excel for a moment: the two run one after the other, never side by side.
test.describe.configure({ mode: "serial" });

async function placeOrder(page, customer, product) {
  await page.goto(`/#/orders/new/${customer.id}`);
  await page.locator(`[data-chip="${product.brand}"]`).click();
  await expect(page.locator("#order-product-list")).toContainText(product.name, { timeout: 10000 });
  await page.locator(`[data-product-id="${product.id}"]`).locator('[data-action="add"]').click();
  await page.locator("#order-cart-bar").click();
  const [res] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/orders" && r.request().method() === "POST"),
    page.locator("#save-order-btn").click(),
  ]);
  return res.json();
}

// Stops / restarts the Excel through the admin's own setting (PUT /api/excel-stopped), so the running server sees it at once.
async function setExcelStopped(page, stopped) {
  const status = await page.evaluate(async (value) => {
    const csrf = decodeURIComponent(document.cookie.match(/(?:^|; )csrf_token=([^;]+)/)?.[1] ?? "");
    const r = await fetch("/api/excel-stopped", { method: "PUT", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify({ stopped: value }) });
    return r.status;
  }, stopped);
  expect(status).toBe(200);
}

test("@smoke Excel running: the sheet asks for the Excel's code (no suggestion); with it the order is submitted and can be confirmed", async ({ page, browser, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager");
  const director = await fixtures.createUser("sales_director");
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: `E2E X3b Shop ${Date.now()}` });
  const product = await fixtures.createProduct({ unit_price_amd: 5000 });
  const excelCode = `E2E-X3B-${Date.now()}`; // a customer the Excel already has
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id) VALUES ($1)", [excelCode]);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, rep.email);
    const order = await placeOrder(page, customer, product);
    fixtures.trackRow("orders", order.id);
    expect(order.status).toBe("draft");

    const sheet = page.locator(".erp-code-sheet");
    await expect(sheet.locator("#erp-code-input")).toBeVisible();
    await expect(sheet.locator("#erp-code-give")).toBeHidden(); // no suggestion while the Excel runs
    for (const id of ["#erp-code-save", "#erp-code-later"]) expect((await sheet.locator(id).boundingBox()).height).toBeGreaterThanOrEqual(44);
    await sheet.locator("#erp-code-input").fill(excelCode);
    const [submit] = await Promise.all([page.waitForResponse((r) => r.url().endsWith(`/api/orders/${order.id}/submit`)), sheet.locator("#erp-code-save").click()]);
    expect(submit.status()).toBe(200);
    await expect(sheet).toHaveCount(0);
    await expect(page.locator("#order-done-btn")).toBeVisible();
    await expect(page.locator(".app-toast")).toContainText(excelCode); // the code the server saved (review L4b)

    const { context, page: dp } = await newIdentityPage(browser);
    await dp.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(dp, director.email);
    await dp.goto("/#/orders");
    await dp.locator(`[data-order-id="${order.id}"]`).click();
    await expect(dp.locator('#order-detail-actions [data-status="confirmed"]')).toBeVisible({ timeout: 10000 });
    await expect(dp.locator(".erp-code-blocked")).toHaveCount(0);
    await context.close();
  } finally {
    await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = $1", [excelCode]);
  }
});

test("Excel stopped: the next free code is offered and given (390 px English dark); in Armenian at 320 px a taken code offers the next one", async ({ page, browser, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const rep = await fixtures.createUser("sales_manager");
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: `E2E X3b Stop ${Date.now()}` });
  const second = await fixtures.createCustomer({ created_by: rep.id, name: `E2E X3b Hy ${Date.now()}` });
  const holder = await fixtures.createCustomer({ created_by: rep.id, erp_customer_id: `E2E-X3B-H${Date.now()}` });
  const product = await fixtures.createProduct({ unit_price_amd: 3000 });
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id) VALUES ($1)", [holder.erp_customer_id]);

  const { context: ac, page: ap } = await newIdentityPage(browser);
  await loginViaUi(ap, admin.email);
  await setExcelStopped(ap, true);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    if (process.env.SHOTS_DIR) await page.addInitScript(() => localStorage.setItem("fieldvisits_theme", "dark"));
    await loginViaUi(page, rep.email);
    const order = await placeOrder(page, customer, product);
    fixtures.trackRow("orders", order.id);
    const sheet = page.locator(".erp-code-sheet");
    const give = sheet.locator("#erp-code-give");
    await expect(give).toBeEnabled();
    const suggested = (await give.textContent()).replace(/\D/g, "");
    expect(suggested).toMatch(/^\d{5}$/);
    await expect(sheet.locator("#erp-code-q")).toContainText(suggested);
    for (const id of ["#erp-code-give", "#erp-code-other", "#erp-code-later"]) expect((await sheet.locator(id).boundingBox()).height).toBeGreaterThanOrEqual(44);
    if (process.env.SHOTS_DIR) {
      await page.waitForTimeout(600); // the sheet's slide-in
      await page.screenshot({ path: `${process.env.SHOTS_DIR}/x3b-sheet-390-en-dark.png` });
    }
    const [submit] = await Promise.all([page.waitForResponse((r) => r.url().endsWith(`/api/orders/${order.id}/submit`)), give.click()]);
    expect(submit.status()).toBe(200);
    expect((await submit.json()).erp_customer_id).toBe(suggested);
    await expect(sheet).toHaveCount(0);
    await expect(page.locator("#order-done-btn")).toBeVisible();

    // Armenian, 320 px: Type another -> a code another customer has -> refused next to the buttons, the next free code on Give
    // (init scripts run in order on every load: these come after the fixture's "en")
    await page.addInitScript(() => {
      localStorage.setItem("fieldvisits_lang", "hy");
      localStorage.removeItem("fieldvisits_theme");
    });
    await page.setViewportSize({ width: 320, height: 640 });
    await page.reload();
    const order2 = await placeOrder(page, second, product);
    fixtures.trackRow("orders", order2.id);
    await expect(give).toBeEnabled();
    await expect(sheet).toContainText("Excel կոդ");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    if (process.env.SHOTS_DIR) {
      await page.waitForTimeout(600);
      await page.screenshot({ path: `${process.env.SHOTS_DIR}/x3b-sheet-320-hy.png` });
    }
    await sheet.locator("#erp-code-other").click();
    await sheet.locator("#erp-code-input").fill(holder.erp_customer_id);
    await sheet.locator("#erp-code-save").click();
    await expect(sheet.locator("#erp-code-error")).toContainText("զբաղված");
    await expect(give).toContainText(/\d{5}/);
    if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/x3b-sheet-320-hy-taken.png` });
    await sheet.locator("#erp-code-later").click();
    await expect(sheet).toHaveCount(0);
    await expect(page.locator("#draft-give-btn")).toBeVisible(); // Later: the order waits as a draft, the code can be given again
  } finally {
    await setExcelStopped(ap, false);
    await ac.close();
    await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = $1", [holder.erp_customer_id]);
  }
});
