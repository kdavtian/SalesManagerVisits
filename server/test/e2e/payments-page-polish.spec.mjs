import { test, expect, loginViaUi } from "./fixtures.mjs";

// Owner, 2026-11-05: the Payments page checkup. Banner with the money and the oldest wait, group totals, two-tap approve, inline reject
// reason (no browser pop-ups), the native date field, a return from Back shows no loading flash.
test("Payments page: banner, group totals, two-tap approve, inline reason", async ({ page, fixtures }) => {
  const manager = await fixtures.createUser("sales_manager");
  const accountant = await fixtures.createUser("accountant");
  const customer = await fixtures.createCustomer({ created_by: manager.id, name: "E2E Pay Polish Shop" });
  const mk = (amount, daysAgo) =>
    fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: manager.id, current_holder_id: accountant.id, amount_amd: amount, payment_date: new Date(Date.now() - daysAgo * 86400000).toISOString() });
  const first = await mk(25000, 0);
  await mk(40000, 6);
  const dialogs = [];
  page.on("dialog", (d) => { dialogs.push(d.type()); d.dismiss(); });
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, accountant.email);
  await page.goto("/#/payments");
  await Promise.all([page.waitForResponse((res) => res.url().includes("/api/payments?") && res.url().includes("q=")), page.locator("#payment-search").fill(customer.name)]);
  await expect(page.locator(`[data-payment-id="${first.id}"]`).first()).toBeVisible({ timeout: 10000 });

  // the line under the title: how many and how much of the list below it
  const banner = page.locator("#payments-pending-summary");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(/65,000/);
  await expect(banner).toContainText(/^2 /);
  // group heading: count and money
  await expect(page.locator(".list-group-heading .list-group-sum").first()).toContainText(/2 · 65,000/);
  await page.screenshot({ path: "/tmp/payments-list.png" });

  // approve is two taps: the first only arms the button
  const approve = page.locator(`[data-payment-id="${first.id}"] .payment-approve-btn`);
  await approve.click();
  await expect(approve).toHaveText(/Confirm\?/);
  await page.screenshot({ path: "/tmp/payments-armed.png" });

  // reject: an inline reason, no prompt(). Cash already with the accountant is rejected by admin / the CEO only (1.614.0, plan 0.16), so
  // the accountant rejects a payment still in its collector's hands
  const held = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: manager.id, amount_amd: 17000 });
  await page.reload();
  await page.locator(`[data-payment-id="${held.id}"] .payment-row-main`).click();
  await page.locator('[data-action="reject"]').click();
  await expect(page.locator("#payment-reason")).toBeVisible();
  await page.locator("#payment-reason-go").click();
  await expect(page.locator("#payment-detail-error")).toBeVisible(); // empty reason is refused
  await page.locator("#payment-reason").fill("Wrong amount");
  await page.screenshot({ path: "/tmp/payments-reject.png" });
  await page.locator("#payment-reason-go").click();
  await expect(page.locator(".sheet .badge", { hasText: /Rejected|Մերժված/ }).first()).toBeVisible({ timeout: 10000 });
  expect(dialogs).toEqual([]); // not one browser dialog
});

test("Payments page: a rep adds a payment with the native date field; a far-future date is refused", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager");
  await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, name: "E2E Pay Date Shop" });
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, rep.email);
  await page.goto("/#/payments");
  await page.locator("#payments-new-btn").click();
  await expect(page.locator("#payment-date-btn")).toBeVisible();
  await expect(page.locator("#payment-date-input")).toHaveAttribute("type", "hidden");
  await page.screenshot({ path: "/tmp/payments-add.png" });
  const date = page.locator(".date-over:has(#payment-date-btn) input[type=date]");
  await date.fill("2026-12-20");
  await expect(page.locator("#payment-date-btn")).toHaveText("20-12-2026");
  await expect(page.locator("#payment-date-input")).toHaveValue("2026-12-20");
  await date.fill("2030-01-01");
  await page.locator("#payment-pick-customer").click();
  await page.locator("#payment-customer-search").fill("E2E Pay Date Shop");
  await page.locator("#payment-customer-results [data-customer-id]").first().click();
  await page.locator("#payment-amount-input").fill("1000");
  await page.locator("#payment-add-submit").click();
  await expect(page.locator("#payment-add-error")).toBeVisible();
});
