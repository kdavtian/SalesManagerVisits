import { test, expect, loginViaUi, pool, TEST_PASSWORD } from "./fixtures.mjs";

// Owner, 2026-12-11 (iPhone, Armenian): in the order-correction sheet the "Save the changes" label ran out of both sides of its button,
// the note ran under the X, and same-name products came in any size order ("... Red 5L" before "... Red 1L"); on the special prices
// screen a price row with the "below cost" badge left the product name a 25 px column, broken mid-word.
const fits = (loc) => loc.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
const box = (loc) => loc.boundingBox();
// the lines of a text (not its padded box) against another box
const textHits = (textLoc, other) =>
  textLoc.evaluate((el, o) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    return [...r.getClientRects()].some((a) => a.width > 0 && a.x < o.x + o.width && o.x < a.x + a.width && a.y < o.y + o.height && o.y < a.y + a.height);
  }, other);
const overlaps = (a, b) => a && b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test("correction sheet: Save fits, the note clears the X, sizes go small to big", async ({ page, fixtures }) => {
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const acc = await fixtures.createUser("accountant");
  const rep = await fixtures.createUser("sales_manager");
  const tag = `Zz Coolant ${Date.now().toString(36)}`;
  const big = await fixtures.createProduct({ name: tag, unit: "5L", unit_price_amd: 8000, brand: "Royal" });
  const small = await fixtures.createProduct({ name: tag, unit: "1L", unit_price_amd: 2000, brand: "Royal" });
  const customer = await fixtures.createCustomer({ name: "Overlap Garage", created_by: rep.id, assigned_manager_id: rep.id });
  const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "delivered", total_amd: 16000, product: big, quantity: 2, payment_method: "invoice" });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) await loginViaUi(page, acc.email);
    await page.goto(`/#/orders?open=${order.id}`);
    await page.reload();
    const sheet = page.locator(".order-detail-sheet");
    // the second open answers from the phone's saved catalog; the fresh one lands before "+ Add product" is tapped (Codex review of #775)
    const fresh = page.waitForResponse((r) => /\/api\/products(\?|$)/.test(r.url()));
    await sheet.locator('[data-action="correct-order"]').click({ timeout: 15000 });
    await fresh;
    await page.waitForTimeout(300);
    const save = sheet.locator("#edit-order-save");
    await expect(save).toBeVisible();
    expect(await fits(save), `Save label fits its button at ${width}`).toBe(true);
    expect(await textHits(sheet.locator(".oc-correct-note"), await box(sheet.locator(".sheet-close-x").first())), `note clear of the X at ${width}`).toBe(false);
    await sheet.locator("#edit-add-product-btn").click();
    await sheet.locator("#edit-add-product-search").fill(tag);
    expect(await sheet.locator(".edit-brand-chip").count(), `brand chips shown at ${width}`).toBeGreaterThan(1);
    const rows = sheet.locator("#edit-add-product-results [data-add-product-id]");
    await expect(rows).toHaveCount(2, { timeout: 15000 });
    expect(await rows.evaluateAll((els) => els.map((e) => Number(e.dataset.addProductId)))).toEqual([small.id, big.id]);
    await page.screenshot({ path: `test-results/correction-sheet-${width}.png` });
  }
});

test("special prices: a row with the below-cost badge keeps the name readable and nothing overlaps", async ({ page, fixtures }) => {
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const admin = await fixtures.createUser("admin");
  const product = await fixtures.createProduct({ name: "CAR RADIATOR COOLANT CONCENTRATE", unit: "1L", unit_price_amd: 3000, brand: "Lotos" });
  await pool.query("UPDATE products SET landing_cost_amd = 2900, silver_price_amd = 3000, gold_price_amd = 2950 WHERE id = $1", [product.id]);
  const customer = await fixtures.createCustomer({ name: "Gold Overlap", created_by: admin.id });
  await pool.query("UPDATE customers SET customer_tier = 'gold' WHERE id = $1", [customer.id]);
  await pool.query("INSERT INTO customer_product_prices (customer_id, product_id, price_amd) VALUES ($1, $2, 2700)", [customer.id, product.id]);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) await loginViaUi(page, admin.email);
    await page.goto(`/#/customers/${customer.id}/special-prices`);
    await page.reload();
    await page.getByRole("button", { name: /Հատուկ գներ/ }).click({ timeout: 15000 }); // the "Special prices" list
    const row = page.locator(`.sp-row[data-product-id="${product.id}"]`);
    await expect(row.locator(".sp-below")).toBeVisible({ timeout: 15000 });
    const info = await box(row.locator(".order-product-info"));
    const rowBox = await box(row);
    expect(info.width, `name column at ${width}`).toBeGreaterThan(rowBox.width * 0.35);
    expect(overlaps(await box(row.locator(".order-product-info")), await box(row.locator(".sp-side")))).toBeFalsy();
    await row.screenshot({ path: `test-results/special-price-row-${width}.png` });
  }
});

// Codex review of #775: the catalog is redacted per role, so a response still on its way when A logs out must not be kept for B (same
// tab, no reload): B's first correction sheet asks the server for B's own copy.
test("a catalog that lands after logout is not served to the next login", async ({ page, fixtures }) => {
  const a = await fixtures.createUser("accountant");
  const b = await fixtures.createUser("accountant");
  const rep = await fixtures.createUser("sales_manager");
  const product = await fixtures.createProduct({ name: `Zz Held ${Date.now().toString(36)}`, unit: "1L", unit_price_amd: 2000, brand: "Royal" });
  const customer = await fixtures.createCustomer({ name: "Held Garage", created_by: rep.id, assigned_manager_id: rep.id });
  const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "delivered", total_amd: 2000, product, quantity: 1, payment_method: "invoice" });
  let release;
  const held = new Promise((r) => (release = r));
  let productRequests = 0;
  await page.route(/\/api\/products(\?|$)/, async (route) => {
    productRequests += 1;
    if (productRequests === 1) await held; // A's request waits until B is signed in
    await route.continue();
  });
  await loginViaUi(page, a.email);
  await page.evaluate((id) => (location.hash = `#/orders?open=${id}`), order.id);
  await page.locator('.order-detail-sheet [data-action="correct-order"]').click({ timeout: 15000 });
  await expect.poll(() => productRequests).toBe(1);
  await page.evaluate(() => (location.hash = "#/settings"));
  await page.locator("#settings-logout").click();
  await page.locator('input[name="email"]').fill(b.email);
  await page.locator('input[name="password"]').fill(TEST_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await expect(page.locator("#top-bar")).toBeVisible({ timeout: 10000 });
  release();
  await page.waitForTimeout(500); // A's late answer lands now
  const before = productRequests;
  await page.evaluate((id) => (location.hash = `#/orders?open=${id}`), order.id);
  await page.locator('.order-detail-sheet [data-action="correct-order"]').click({ timeout: 15000 });
  await expect.poll(() => productRequests, { message: "B's sheet asks the server for B's catalog" }).toBeGreaterThan(before);
});

// Codex review of #775: the catalog is asked for when the sheet opens; if that fails with nothing saved (a dropped connection), the
// "+ Add product" tap asks again instead of showing an empty list for the rest of the sheet.
test("a failed catalog prefetch is retried when the product panel opens", async ({ page, fixtures }) => {
  const acc = await fixtures.createUser("accountant");
  const rep = await fixtures.createUser("sales_manager");
  const tag = `Zz Retry ${Date.now().toString(36)}`;
  const product = await fixtures.createProduct({ name: tag, unit: "1L", unit_price_amd: 2000, brand: "Royal" });
  const customer = await fixtures.createCustomer({ name: "Retry Garage", created_by: rep.id, assigned_manager_id: rep.id });
  const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "delivered", total_amd: 2000, product, quantity: 1, payment_method: "invoice" });
  let calls = 0;
  await page.route(/\/api\/products(\?|$)/, (route) => (++calls === 1 ? route.abort("internetdisconnected") : route.continue()));
  await loginViaUi(page, acc.email);
  await page.evaluate((id) => (location.hash = `#/orders?open=${id}`), order.id);
  const sheet = page.locator(".order-detail-sheet");
  await sheet.locator('[data-action="correct-order"]').click({ timeout: 15000 });
  await expect.poll(() => calls).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(300);
  await sheet.locator("#edit-add-product-btn").click();
  await sheet.locator("#edit-add-product-search").fill(tag);
  await expect(sheet.locator("#edit-add-product-results [data-add-product-id]")).toHaveCount(1, { timeout: 15000 });
});
