import { test, expect, loginViaUi, newIdentityPage, pool } from "./fixtures.mjs";

// A cash expense in Cashflow (owner, 2026-12-28; docs/money-plan.md M4), in Armenian: the accountant records it, takes it out; the rep's own list.
let before;
test.beforeAll(async () => {
  ({ rows: [before] } = await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1"));
  await pool.query("UPDATE app_settings SET excel_stopped_at = now() - interval '20 days', excel_last_order_day = (now() - interval '21 days')::date, excel_stopped_set_at = now() WHERE id = 1");
});
test.afterAll(async () => {
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [before.excel_stopped_at, before.excel_last_order_day, before.excel_stopped_set_at]);
});

test("record an expense from the payer's desk, see it recorded, take it out; the rep sees it locked", async ({ page, fixtures, browser }) => {
  const accountant = await fixtures.createUser("accountant", { name: "Anahit" });
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const amount = 10000 + (Date.now() % 9000);
  const words = `Վառելիք ${amount}`;
  const { rows: [e] } = await pool.query("INSERT INTO cash_expenses (user_id, amount_amd, purpose) VALUES ($1, $2, $3) RETURNING id", [rep.id, amount, words]);
  const shot = async (p, name) => {
    if (!process.env.GB_SHOTS) return;
    await p.waitForTimeout(3300); // the sheet has stopped moving, the last message is gone
    await p.screenshot({ path: `${process.env.GB_SHOTS}/rec-ex-${name}.png` });
  };
  try {
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, accountant.email);
    await page.goto("/#/expenses");
    const card = page.locator(`.expense-card[data-id="${e.id}"]`);
    await expect(card).toContainText("Չհաշվառված", { timeout: 15000 });
    expect((await page.locator("#expenses-search").boundingBox()).width).toBeGreaterThan(250);
    await shot(page, "list");
    await card.click();
    const sheet = page.locator(".sheet-overlay .sheet");
    await sheet.locator("[data-record]").click();
    await expect(sheet.locator("[data-desk] option").first()).toContainText("SM Artak desk");
    await sheet.locator("[data-go]").click();
    await expect(sheet.locator(".form-error")).toContainText("Ընտրեք ծախսի տեսակը");
    await sheet.locator("[data-category]").selectOption({ label: "Վառելիք" });
    await expect(sheet.locator(".form-error")).toBeHidden();
    await shot(page, "form");
    await page.setViewportSize({ width: 320, height: 700 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shot(page, "form-320");
    await page.setViewportSize({ width: 390, height: 844 });
    await sheet.locator("[data-go]").click();
    await expect(page.locator(".sheet-overlay")).toHaveCount(0);
    await expect(card.locator(".badge-success")).toHaveText("Հաշվառված");

    const { context, page: his } = await newIdentityPage(browser);
    try {
      await his.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
      await his.setViewportSize({ width: 390, height: 844 });
      await loginViaUi(his, rep.email);
      await his.goto("/#/expenses");
      await his.locator(`.expense-card[data-id="${e.id}"]`).click({ timeout: 15000 });
      await expect(his.locator(".sheet")).toContainText("խնդրեք հաշվապահին");
      await expect(his.locator(".sheet [data-edit], .sheet [data-unrecord], .sheet [data-record]")).toHaveCount(0);
    } finally {
      await context.close();
    }

    await card.click();
    await shot(page, "card");
    await sheet.locator("[data-unrecord]").click();
    await sheet.locator("input").fill("սխալ տեսակ");
    await shot(page, "out");
    await sheet.locator("[data-go]").click();
    await expect(card.locator(".badge-neutral")).toHaveText("Չհաշվառված");
    await page.locator("#expenses-unrecorded").click();
    await expect(card).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 860 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shot(page, "1440");
  } finally {
    await pool.query("DELETE FROM cash_expenses WHERE id = $1", [e.id]);
  }
});
