import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-30: the Payments module. Its pages open whole (never part by part), the filter is a sheet with every row in reach, and a new
// payment takes the customer's own sales manager by itself.
const HOLD = { wallets: 900, overview: 500, desk: 700 };

for (const [name, hash, parts] of [
  ["payments", "#/payments", /\/api\/(payments|cash-)/],
  ["hand-overs", "#/cash-handoffs", /\/api\/(payments|cash-)/],
]) {
  test(`${name}: on a slow connection the page appears once, nothing on it moves; opened again it is there at once`, async ({ page, fixtures }) => {
    const rep = await fixtures.createUser("sales_manager");
    const admin = await fixtures.createUser("admin");
    const customer = await fixtures.createCustomer({ created_by: rep.id, name: "E2E One Paint Shop" });
    await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, current_holder_id: rep.id, amount_amd: 21000 });
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, admin.email);
    let n = 0;
    await page.route(parts, async (route) => {
      await new Promise((r) => setTimeout(r, Object.values(HOLD)[n++ % 3]));
      await route.continue().catch(() => {});
    });
    // the parts of the page that are on screen, each time that changes
    await page.evaluate(() => {
      window.__states = [];
      const tick = () => {
        const view = document.querySelector(".detail-view:has(.money-tabs)");
        const seen = view ? [...view.children].filter((e) => e.offsetHeight && !e.matches(".pay-head, .detail-header, .money-tabs, .first-paint-wait")).map((e) => e.id || e.className || e.tagName).join(",") : "";
        if (seen !== window.__states.at(-1)) window.__states.push(seen);
        requestAnimationFrame(tick);
      };
      tick();
    });
    const open = () => page.evaluate((h) => (location.hash = h), hash);
    await open();
    await expect(page.locator(".first-paint-hold")).toHaveCount(1);
    await expect(page.locator(".first-paint-hold")).toHaveCount(0, { timeout: 8000 });
    await page.waitForTimeout(1200);
    expect((await page.evaluate(() => window.__states)).filter(Boolean)).toHaveLength(1);

    await page.evaluate(() => (location.hash = "#/expenses"));
    await expect(page.locator("#expenses-list")).toBeVisible();
    await page.waitForTimeout(500);
    await open();
    await expect(page.locator(name === "payments" ? "#payments-list" : "#handoff-history")).toBeVisible({ timeout: 400 }); // the saved copy, long before any answer
    if (name === "hand-overs") {
      await expect(page.locator(".detail-view.is-copy")).toHaveCount(1); // to be read only: no hand-over on an old list
      await expect(page.locator(".detail-view.is-copy")).toHaveCount(0, { timeout: 8000 });
    }
  });
}

test("filter: a sheet, its last row can be tapped; a new payment takes the customer's manager, and it can be changed", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager");
  const other = await fixtures.createUser("sales_manager");
  const admin = await fixtures.createUser("admin");
  const name = `E2E Manager Shop ${Date.now()}`;
  const customer = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, name });
  const nobody = await fixtures.createCustomer({ created_by: rep.id, name: `${name} alone` });
  await pool.query("UPDATE customers SET assigned_manager_id = NULL, sales_channel = NULL WHERE id = $1", [nobody.id]);
  await page.setViewportSize({ width: 320, height: 568 });
  await loginViaUi(page, admin.email);
  await page.goto("/#/payments");
  await page.locator("#payment-filter-btn").click();
  const sheet = page.locator("#payment-filter-sheet");
  const asked = page.waitForRequest((r) => r.url().includes("/api/payments?") && r.url().includes("sort=date") && r.url().includes("order=asc"));
  await sheet.locator('[data-sort="oldest"]').click();
  await asked;
  await expect(sheet).toHaveCount(0);

  await page.locator("#payments-new-btn").click();
  const manager = page.locator("#payment-manager-select");
  const pick = async (id, text) => {
    await page.locator("#payment-pick-customer").click();
    await page.locator("#payment-customer-search").fill(text);
    await page.locator(`#payment-customer-results [data-customer-id="${id}"]`).click();
  };
  await page.locator("#payment-amount-input").fill("15000");
  await pick(customer.id, name);
  await expect(manager).toHaveValue(String(rep.id));
  await expect(page.locator("#payment-amount-input")).toHaveValue("15000"); // what was typed stays
  await pick(nobody.id, `${name} alone`);
  await expect(manager).toHaveValue("");
  await pick(customer.id, name);
  await expect(manager).toHaveValue(String(rep.id));
  await manager.selectOption(String(other.id));
  await pick(nobody.id, `${name} alone`);
  await expect(manager).toHaveValue(String(other.id)); // chosen by hand: a customer nobody holds does not take it away
  await page.locator("#payment-amount-input").fill("7"); // (typed, then deleted: a field only tapped gets its old number back, app.js)
  await page.locator("#payment-amount-input").fill("");
  await page.locator("#payment-add-submit").click();
  await expect(page.locator("#payment-add-error")).toBeVisible();
  await pick(customer.id, name);
  await expect(page.locator("#payment-add-error")).toBeHidden(); // it was about the customer before
  await expect(manager).toHaveValue(String(rep.id));
  await manager.selectOption(String(other.id));
  await page.locator("#payment-amount-input").fill("15000");
  await page.locator("#payment-add-submit").click();
  await expect(page.locator("#payment-add-form")).toHaveCount(0);
  const { rows } = await pool.query("SELECT sales_manager_id FROM payments WHERE customer_id = $1", [customer.id]);
  await pool.query("DELETE FROM payment_status_history WHERE payment_id IN (SELECT id FROM payments WHERE customer_id = $1)", [customer.id]);
  await pool.query("DELETE FROM payments WHERE customer_id = $1", [customer.id]);
  expect(rows).toEqual([{ sales_manager_id: other.id }]);
});
