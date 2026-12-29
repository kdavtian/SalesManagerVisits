import { test, expect, loginViaUi, newIdentityPage, pool } from "./fixtures.mjs";

// The three money pages (owner, 2026-12-28, answer 6a; docs/money-plan.md M5), in Armenian: Payments, Recording, Cashflow, each with its tabs.
let before;
test.beforeAll(async () => {
  ({ rows: [before] } = await pool.query("SELECT excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1"));
  await pool.query("UPDATE app_settings SET excel_stopped_at = now() - interval '20 days', excel_last_order_day = (now() - interval '21 days')::date, excel_stopped_set_at = now() WHERE id = 1");
});
test.afterAll(async () => {
  await pool.query("UPDATE app_settings SET excel_stopped_at = $1, excel_last_order_day = $2, excel_stopped_set_at = $3 WHERE id = 1", [before.excel_stopped_at, before.excel_last_order_day, before.excel_stopped_set_at]);
});

test("one tile opens Payments with its tabs; Recording records in one tap; the desks are inside Cashflow; Back leaves the page", async ({ page, fixtures, browser }) => {
  const accountant = await fixtures.createUser("accountant", { name: "Anahit" });
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const shot = async (p, name) => {
    if (!process.env.GB_SHOTS) return;
    await p.waitForTimeout(700);
    await p.screenshot({ path: `${process.env.GB_SHOTS}/rec-mp-${name}.png` });
  };
  const fits = async (p) => expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const made = [];
  for (const [name, amount] of [["10211 Koryun", 50000], ["10378 Avto Service", 120000]]) {
    const c = await fixtures.createCustomer({ created_by: rep.id, name, erp_customer_id: `MP${Date.now() % 1000000}${amount}` });
    made.push(await fixtures.createPayment({ customer_id: c.id, customer_name_snapshot: name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: amount }));
  }
  const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by) VALUES ($1, $2, 120000, 'pending', $1) RETURNING id", [rep.id, accountant.id]);
  fixtures.track("cash_handoffs", h.id);
  await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) VALUES ($1, $2)", [h.id, made[1].id]);
  await pool.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = $2", [h.id, made[1].id]);
  const { rows: [e] } = await pool.query("INSERT INTO cash_expenses (user_id, amount_amd, purpose) VALUES ($1, 8000, 'Վառելիք') RETURNING id", [rep.id]);
  try {
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, accountant.email);
    await page.goto("/#/dashboard");
    await page.locator("#qa-money").click();
    await expect(page).toHaveURL(/#\/payments$/);
    // what waits for her is on top, its number on the tab
    await expect(page.locator("#cash-turn")).toContainText("Արտակ", { timeout: 15000 });
    await expect(page.locator('[data-money-count="handovers"]')).toHaveText("1");
    await shot(page, "payments");
    await page.locator('[data-money-tab="#/cash-handoffs"]').click();
    await expect(page).toHaveURL(/#\/cash-handoffs$/);
    await shot(page, "handovers");
    await page.locator('[data-money-tab="#/expenses"]').click();
    await expect(page.locator(`.expense-card[data-id="${e.id}"]`)).toBeVisible({ timeout: 15000 });
    await shot(page, "expenses");
    await page.goBack(); // the tabs are no steps of the history
    await expect(page).toHaveURL(/#\/dashboard$/);

    await page.goto("/#/recorded");
    await expect(page.locator('[data-money-count="rec_expenses"]')).toBeVisible({ timeout: 15000 });
    await shot(page, "rec-orders");
    await page.locator('[data-money-tab="#/recorded?tab=payments"]').click();
    const line = page.locator(".rq-row", { hasText: "10211 Koryun" });
    await expect(line).toBeVisible({ timeout: 15000 });
    await shot(page, "rec-payments");
    await page.setViewportSize({ width: 320, height: 700 });
    await fits(page);
    await shot(page, "rec-payments-320");
    await page.setViewportSize({ width: 390, height: 844 });
    await line.locator("[data-record]").click();
    await expect(line).toHaveCount(0);
    expect((await pool.query("SELECT 1 FROM payment_cash_links WHERE payment_id = $1", [made[0].id])).rows.length).toBe(1);
    await page.locator('[data-money-tab="#/recorded?tab=expenses"]').click();
    await page.locator(`[data-record="${e.id}"]`).click({ timeout: 15000 });
    await page.locator(".sheet [data-record]").click();
    await page.locator(".sheet [data-category]").selectOption({ label: "Վառելիք" });
    await page.locator(".sheet [data-go]").click();
    await expect(page.locator(`[data-record="${e.id}"]`)).toHaveCount(0);

    await page.goto("/#/cashflow");
    await expect(page.locator('[data-money-tab="#/bank-desk?tab=desks"]')).toBeVisible({ timeout: 15000 });
    await shot(page, "cashflow");
    await page.locator('[data-money-tab="#/bank-desk?tab=desks"]').click();
    await expect(page.locator(".bd-desk").first()).toBeVisible({ timeout: 15000 });
    await fits(page);
    await shot(page, "desks");
    // a tab is always drawn anew, and a slow answer of the tab just left never lands on this one
    await page.route("**/api/payments2/bank/payments**", async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
    await page.locator('[data-money-tab="#/bank-desk?tab=bank"]').click();
    await page.locator('[data-money-tab="#/bank-desk"]').click();
    await page.waitForTimeout(2000);
    await expect(page.locator("#bd-q")).toHaveCount(0);
    await page.unroute("**/api/payments2/bank/payments**");
    const fresh = page.waitForRequest((r) => /payments2\/desks/.test(r.url()));
    await page.locator('[data-money-tab="#/bank-desk?tab=desks"]').click();
    await fresh;
    await expect(page.locator(".bd-desk").first()).toBeVisible({ timeout: 15000 });
    await page.setViewportSize({ width: 1440, height: 860 });
    await expect(page.locator('.sidebar-item[data-hash="#/cashflow"]')).toHaveClass(/sidebar-item-active/);
    await expect(page.locator('.sidebar-item[data-hash="#/bank-desk"]')).toHaveCount(0);
    await fits(page);
    await shot(page, "desks-1440");
    await page.goto("/#/payments");
    await expect(page.locator(".desk-thead")).toBeVisible({ timeout: 15000 });
    await shot(page, "payments-1440");
    await page.goto("/#/money"); // an old link
    await expect(page).toHaveURL(/#\/payments$/);

    // the warehouse has its own small app (opsShell.js): no money page in it
    const wh = await newIdentityPage(browser);
    try {
      await loginViaUi(wh.page, (await fixtures.createUser("warehouse_manager")).email);
      await wh.page.goto("/#/payments");
      await expect(wh.page).toHaveURL(/#\/dashboard$/);
    } finally {
      await wh.context.close();
    }

    // the rep: the same page, nothing of the books
    const { context, page: his } = await newIdentityPage(browser);
    try {
      await his.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
      await his.setViewportSize({ width: 390, height: 844 });
      await loginViaUi(his, rep.email);
      await his.goto("/#/payments");
      await expect(his.locator(".money-tab")).toHaveCount(3, { timeout: 15000 });
      await expect(his.locator(".pay-row").first()).toBeVisible();
      await shot(his, "rep");
    } finally {
      await context.close();
    }
  } finally {
    await pool.query("DELETE FROM cash_expenses WHERE id = $1", [e.id]);
  }
});

test("Recording: a long queue says how many the button records, survives a failed page, skips nothing while recording", async ({ page, fixtures }) => {
  const accountant = await fixtures.createUser("accountant");
  const rep = await fixtures.createUser("sales_manager");
  const c = await fixtures.createCustomer({ created_by: rep.id, name: "Long Queue Shop", erp_customer_id: `LQ${Date.now() % 1000000}` });
  for (let i = 0; i < 34; i++) await fixtures.createPayment({ customer_id: c.id, customer_name_snapshot: c.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 1000 + i });
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, accountant.email);
  await page.goto("/#/recorded?tab=payments");
  await expect(page.locator("#rq-all")).toContainText("Record the 30 shown", { timeout: 15000 });
  // the next page fails: said, and the button works again
  await page.route("**/api/payments?**offset=30**", (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"no luck"}' }));
  await page.locator("#rq-more").click();
  await expect(page.locator("#rq-more")).toBeEnabled();
  await expect(page.locator(".rq-row")).toHaveCount(30);
  await page.unroute("**/api/payments?**offset=30**");
  // recorded while the next page is on its way: the list starts again, so no payment is missing from it
  await page.route("**/api/payments/record", async (route) => {
    await new Promise((r) => setTimeout(r, 1200));
    await route.continue();
  });
  await page.locator(".rq-row [data-record]").first().click();
  await page.locator("#rq-more").click();
  await expect(page.locator(".rq-row")).toHaveCount(29, { timeout: 10000 });
  await page.locator("#rq-more").click();
  const shown = () => page.locator(".rq-row [data-record]").evaluateAll((els) => els.map((e) => Number(e.dataset.record)));
  const waiting = async () => (await pool.query("SELECT p.id FROM payments p WHERE p.customer_id = $1 AND NOT EXISTS (SELECT 1 FROM payment_cash_links l WHERE l.payment_id = p.id)", [c.id])).rows.map((r) => r.id);
  await expect.poll(async () => { const on = new Set(await shown()); return (await waiting()).filter((id) => !on.has(id)).length; }, { timeout: 10000 }).toBe(0);
  expect((await waiting()).length).toBe(33);
  await expect(page.locator("#rq-all")).toContainText("Record all");
});
