import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// The audit library (owner, 2026-12-28): opened from Settings > Administration; who did what, a line opens to before and after.
test("audit: from Settings, the lines read as sentences in Armenian, one opens to what changed; filters; phone and computer", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin", { name: "KAD" });
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: "10211 Koryun" });
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  const p = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 50000 });
  await pool.query("INSERT INTO payment_status_history (payment_id, old_status, new_status, reason, changed_by) VALUES ($1, 'pending', 'approved', 'Approved', $2)", [p.id, admin.id]);
  await pool.query("INSERT INTO audit_log (user_id, user_name, area, action, entity, entity_id, label, amount_amd, before, after) VALUES ($1, 'Artak', 'money', 'update', 'cash_expense', '7', 'Վառելիք', 9000, $2, $3)", [rep.id, { amount_amd: 5000, purpose: "Վառելիք" }, { amount_amd: 9000, purpose: "Վառելիք" }]);

  await page.goto("/#/settings");
  await page.locator("#settings-admin-tab").click();
  await page.locator('[data-nav-page="a-audit"]').click();
  await expect(page).toHaveURL(/#\/audit$/);
  const list = page.locator("#aud-list");
  await expect(list).toContainText("մուտք է գործել", { timeout: 15000 }); // my own sign-in
  await page.locator('#aud-areas [data-area="money"]').click();
  await page.locator("#aud-user").selectOption(String(rep.id));
  const line = list.locator(".aud-line", { hasText: "կանխիկ ծախս" });
  await expect(line).toHaveCount(1);
  await expect(list.locator(".aud-line")).toHaveCount(1);
  await expect(line.locator(".aud-change")).toHaveText("5,000 դր → 9,000 դր");
  await line.locator(".aud-row").click();
  await expect(line.locator(".aud-diff")).toContainText("Գումար");
  await expect(line.locator(".aud-was")).toHaveText("5,000 դր");
  await page.locator("#aud-user").selectOption("");
  await expect(list.locator(".aud-line", { hasText: "10211 Koryun" }).first()).toContainText("փոխել է կարգավիճակը");
  if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/aud-390.png` });
  for (const width of [320, 1440]) {
    await page.setViewportSize({ width, height: 860 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll at ${width}`).toBe(true);
    if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/aud-${width}.png` });
  }
  // every record link leads to its record
  await page.locator("#aud-user").selectOption(String(rep.id));
  const order = await pool.query("INSERT INTO audit_log (user_id, area, action, entity, entity_id, label) VALUES ($1, 'orders', 'update', 'order', '1', 'x'), ($1, 'products', 'update', 'product', '1', 'x') RETURNING id", [rep.id]);
  expect(order.rowCount).toBe(2);
  for (const [area, url] of [["orders", /#\/orders\?open=1$/], ["products", /#\/product\/1$/]]) {
    await page.goto("/#/audit");
    await page.locator(`#aud-areas [data-area="${area}"]`).click();
    await page.locator("#aud-user").selectOption(String(rep.id));
    await list.locator(".aud-row").first().click();
    await list.locator("[data-open]").first().click();
    await expect(page).toHaveURL(url);
  }
  await page.goto("/#/audit");
  await expect(list.locator(".aud-line").first()).toBeVisible();
  // the text has no raw names left
  await expect(page.locator(".aud-view")).not.toContainText(/aud_[a-z]/);
});
