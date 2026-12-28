import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Record / unrecord a payment in Cashflow (owner, 2026-12-28; docs/money-plan.md M2), in Armenian.
test.describe.configure({ mode: "serial" });
let before;
test.beforeAll(async () => {
  ({ rows: [before] } = await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1"));
  await pool.query("UPDATE app_settings SET excel_stopped_at = now() - interval '20 days', excel_last_order_day = (now() - interval '21 days')::date, excel_stopped_set_at = now() WHERE id = 1");
});
test.afterAll(async () => {
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [before.excel_stopped_at, before.excel_last_order_day, before.excel_stopped_set_at]);
});
const shot = async (page, name) => process.env.GB_SHOTS && (await page.waitForTimeout(3300), page.screenshot({ path: `${process.env.GB_SHOTS}/rec-${name}.png` }));

test("record one from its card and several at once, take one out with the warning; phone and computer", async ({ page, fixtures }) => {
  const accountant = await fixtures.createUser("accountant", { name: "Anahit" });
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const make = async (name, amount) => {
    const c = await fixtures.createCustomer({ created_by: rep.id, name, erp_customer_id: `RC${Date.now() % 1000000}${amount}` });
    return fixtures.createPayment({ customer_id: c.id, customer_name_snapshot: name, erp_customer_id_snapshot: c.erp_customer_id, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: amount });
  };
  const one = await make("10211 Koryun", 50000);
  const two = await make("10378 Avto Service", 120000);
  const three = await make("10090 Gazprom", 8000);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, accountant.email);
  await page.goto(`/#/payments?holder=${rep.id}`);
  const row = (p) => page.locator(`.pay-row[data-payment-id="${p.id}"]`);
  await expect(row(one)).toContainText("Չհաշվառված", { timeout: 15000 });

  await row(one).locator(".payment-row-main").click();
  await page.locator('[data-action="record"]').click();
  await expect(page.locator(".pay-recorded")).toContainText("Դրամական հոսքում՝ SM Artak desk");
  await expect(page.locator(".pay-hist-row").last()).toContainText("Հաշվառված · ");
  await shot(page, "card-390");
  await page.locator('[data-action="unrecord"]').click();
  const warn = page.locator(".rec-overlay");
  await expect(warn).toContainText("Հանե՞լ հաշվառումից");
  await expect(warn).toContainText("50,000 դր");
  await shot(page, "warn-390");
  await page.setViewportSize({ width: 320, height: 700 });
  await shot(page, "warn-320");
  await warn.locator("[data-go]").click();
  await expect(warn.locator(".form-error")).toBeVisible();
  await warn.locator("input").fill("սխալ վճարում");
  await warn.locator("[data-go]").click();
  await expect(warn).toHaveCount(0);
  await expect(page.locator('[data-action="record"]')).toBeVisible();
  await expect(page.locator(".pay-hist-row").last()).toContainText("սխալ վճարում");
  await page.keyboard.press("Escape");

  // several: ticked, one sheet, one button
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#payments-select-btn").click();
  await page.locator('[data-preset="record"]').click();
  await shot(page, "select-390");
  await page.setViewportSize({ width: 320, height: 700 });
  await shot(page, "select-320");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#payments-select-record").click();
  await expect(page.locator(".rec-overlay")).toContainText("178,000 դր");
  await shot(page, "many-390");
  await page.locator(".rec-overlay [data-go]").click();
  for (const p of [one, two, three]) await expect(row(p)).toContainText("Հաշվառված");
  await page.locator('[data-filter="unrecorded"]').click();
  await expect(row(two)).toHaveCount(0);
  await page.locator('[data-filter=""]').click();
  await expect(row(two)).toBeVisible();
  await shot(page, "list-390");
  await page.setViewportSize({ width: 1440, height: 860 });
  await expect(page.locator(".desk-thead")).toContainText("Հաշվառում");
  await shot(page, "list-1440");
});

test("the same money may be in Cashflow already: the app asks, the answer ties them", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin", { name: "KAD" });
  const rep = await fixtures.createUser("sales_manager", { name: "Martin" });
  const c = await fixtures.createCustomer({ created_by: rep.id, name: "10500 Smart Auto", erp_customer_id: `RS${Date.now() % 10000000}` });
  const p = await fixtures.createPayment({ customer_id: c.id, customer_name_snapshot: c.name, erp_customer_id_snapshot: c.erp_customer_id, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 30000 });
  const { rows: [e] } = await pool.query(
    `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, erp_customer_id, info, origin, created_by)
     VALUES ((now() AT TIME ZONE 'Asia/Yerevan')::date, 80000, 'AMD', 80000, (SELECT id FROM cash_categories WHERE lower(name) = 'oil order' LIMIT 1), $1, 'Martinic', 'manual', $2) RETURNING id`,
    [c.erp_customer_id, admin.id]
  );
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto(`/#/payments/${p.id}`);
  await page.locator('[data-action="record"]').click();
  const ask = page.locator(".rec-overlay");
  await expect(ask).toContainText("80,000 դր");
  await expect(ask.locator("[data-same]")).toBeDisabled();
  await ask.locator(".rec-row").click();
  await shot(page, "same-390");
  await ask.locator("[data-same]").click();
  await expect(ask).toHaveCount(0);
  await expect(page.locator('[data-action="unrecord"]')).toBeVisible();
  expect((await pool.query("SELECT cash_entry_id FROM payment_cash_links WHERE payment_id = $1", [p.id])).rows[0].cash_entry_id).toBe(e.id);
  await pool.query("DELETE FROM cash_entries WHERE id = $1", [e.id]);
});
