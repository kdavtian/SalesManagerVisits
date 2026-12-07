import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// The order sheet's decisions (owner, 2026-12-07): a pending price change is a card with its numbers and Approve / Reject, "Confirm order"
// waits until it is decided (the server refuses it before), "Approve price change and order" does both in one tap, the buttons fit a
// 320 px phone, the chips no longer repeat the payment terms, and the timeline's notes are in the reader's language.
// ORDER_SHOTS=<folder> also saves screenshots (hy 320 / 390 / desktop, en 390).
const SHOTS = process.env.ORDER_SHOTS;

test("order sheet: price-change card, no Confirm before the decision, approve both in one tap", async ({ page, fixtures }) => {
  test.setTimeout(120000); // three screen sizes and two languages
  const admin = await fixtures.createUser("admin");
  const rep = await fixtures.createUser("sales_manager");
  const customer = await fixtures.createCustomer({ name: "Հրազդան Գարիկ Ավտոսերվիս ՍՊԸ", created_by: rep.id, erp_customer_id: `OD${Date.now()}` });
  await pool.query("UPDATE customers SET customer_tier = 'silver' WHERE id = $1", [customer.id]);
  const product = await fixtures.createProduct({ unit_price_amd: 10000 });
  // 10 x 10,000 = 100,000 before the change, 95,000 after it (-5,000 = -5%)
  const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "submitted", total_amd: 95000, discount_amd: 5000, approval_status: "pending", payment_method: "invoice", product, quantity: 10 });
  await pool.query("UPDATE orders SET payment_term_days = 60, note = 'Մշտական հաճախորդ է' WHERE id = $1", [order.id]);
  await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by) VALUES ($1, NULL, 'submitted', 'Created', $2)", [order.id, rep.id]);
  const shot = async (name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });

  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await loginViaUi(page, admin.email);
  const open = async () => {
    await page.goto("/#/orders");
    await page.reload(); // a fresh page: the sheet opened at the previous size is gone
    await page.locator(`[data-order-id="${order.id}"]`).first().click();
    await expect(page.locator(".od-decide")).toBeVisible({ timeout: 15000 });
  };
  for (const [w, h] of [[320, 700], [390, 844], [1280, 900]]) {
    await page.setViewportSize({ width: w, height: h });
    await open();
    const card = page.locator(".od-decide");
    await expect(card).toContainText("100,000");
    await expect(card).toContainText(/−5,000\D*\(5%\)/);
    await expect(card).toContainText("95,000");
    await expect(card).toContainText(rep.name);
    await expect(card).toContainText("Մշտական հաճախորդ է");
    // 1: no "Confirm order" while the price change waits; the line says what to decide first
    await expect(page.locator('#order-detail-actions [data-status="confirmed"]')).toHaveCount(0);
    await expect(page.locator(".od-confirm-wait")).toBeVisible();
    await expect(page.locator('[data-action="approve-both"]')).toBeVisible();
    // 8: the chips under the name: no payment method / due-days chip (the terms line says it)
    const chips = await page.locator(".order-detail-head .badge").allTextContents();
    expect(chips.join("|")).not.toMatch(/Անկանխիկ|60/);
    await expect(page.locator(".order-terms-line")).toContainText("60");
    // 4: the timeline note in Armenian
    await expect(page.locator(".order-timeline")).toContainText("Ստեղծվել է");
    await expect(page.locator(".order-timeline")).not.toContainText("Created");
    // 2: every button and the card fit the screen
    await page.locator(".od-decide").scrollIntoViewIfNeeded();
    await shot(`order-hy-${w}`);
    const over = await page.evaluate(() =>
      [...document.querySelectorAll("#order-detail-actions .btn, .od-decide, .order-detail-head .badge")]
        .filter((el) => { const r = el.getBoundingClientRect(); const sheet = el.closest(".sheet").getBoundingClientRect(); return r.right > sheet.right + 1 || r.left < sheet.left - 1; })
        .map((el) => el.className)
    );
    expect(over, `overflow at ${w}`).toEqual([]);
  }

  // English at 390
  await page.evaluate(() => localStorage.setItem("fieldvisits_lang", "en"));
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "en"));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/orders");
  await page.reload();
  await page.locator(`[data-order-id="${order.id}"]`).first().click();
  await expect(page.locator(".od-decide")).toContainText("Price change waiting for you", { timeout: 15000 });
  await expect(page.locator(".order-timeline")).toContainText("Created");
  await page.locator(".od-decide").scrollIntoViewIfNeeded();
  await shot("order-en-390");

  // 9: one tap approves the price change AND confirms the order (a second tap cannot double it: the buttons lock at once)
  // count what the browser sends: one price approval and one confirm, even on a double tap
  const sent = { approve: 0, patch: 0 };
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (r.method() === "POST" && path === `/api/orders/${order.id}/approve-discount`) sent.approve++;
    if (r.method() === "PATCH" && path === `/api/orders/${order.id}`) sent.patch++;
  });
  const both = page.locator('[data-action="approve-both"]');
  await Promise.all([page.waitForResponse((r) => r.url().includes(`/orders/${order.id}`) && r.request().method() === "PATCH"), both.dblclick()]);
  await expect.poll(async () => (await pool.query("SELECT status, approval_status FROM orders WHERE id = $1", [order.id])).rows[0]).toEqual({ status: "confirmed", approval_status: "approved" });
  const confirms = await pool.query("SELECT count(*)::int AS n FROM order_status_history WHERE order_id = $1 AND new_status = 'confirmed'", [order.id]);
  expect(confirms.rows[0].n).toBe(1);
  await page.waitForTimeout(500);
  expect(sent).toEqual({ approve: 1, patch: 1 });
});

test("order sheet: the rep sees no decision buttons on their pending price change", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager");
  const customer = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, erp_customer_id: `OR${Date.now()}` });
  const product = await fixtures.createProduct({ unit_price_amd: 10000 });
  const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "submitted", total_amd: 95000, discount_amd: 5000, approval_status: "pending", payment_method: "invoice", product, quantity: 10 });
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, rep.email);
  await page.goto("/#/orders");
  await page.locator(`[data-order-id="${order.id}"]`).first().click();
  await expect(page.locator("#order-detail-actions")).toBeVisible({ timeout: 15000 });
  await expect(page.locator(".od-decide")).toHaveCount(0);
  await expect(page.locator('[data-action="approve-discount"], [data-action="approve-both"], .od-confirm-wait')).toHaveCount(0);
  await expect(page.locator('#order-detail-actions [data-status="confirmed"]')).toHaveCount(0);
});

test("order sheet: the accountant sees the price change waiting for a director, no decision buttons", async ({ page, fixtures }) => {
  const accountant = await fixtures.createUser("accountant");
  const rep = await fixtures.createUser("sales_manager");
  const customer = await fixtures.createCustomer({ created_by: rep.id, erp_customer_id: `OA${Date.now()}` });
  const product = await fixtures.createProduct({ unit_price_amd: 10000 });
  const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "submitted", total_amd: 95000, discount_amd: 5000, approval_status: "pending", payment_method: "invoice", product, quantity: 10 });
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, accountant.email);
  await page.goto("/#/orders");
  await page.locator(`[data-order-id="${order.id}"]`).first().click();
  await expect(page.locator(".od-confirm-wait")).toContainText("director", { timeout: 15000 });
  await expect(page.locator(".od-decide")).toHaveCount(0);
  await expect(page.locator('#order-detail-actions [data-status="confirmed"]')).toHaveCount(0);
});
