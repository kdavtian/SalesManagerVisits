import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-27: the rep corrects a payment's amount himself while the cash is still with him, with a note.
test("payment sheet: the rep corrects the amount with a note; the history says it; no button once it is handed over", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const director = await fixtures.createUser("sales_director");
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: "10378 Vazgen" });
  const p = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 50000 });
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, rep.email);
  await page.goto(`/#/payments/${p.id}`);
  const sheet = page.locator(".sheet-overlay .sheet");
  await sheet.locator('[data-action="amount"]').click();
  await sheet.locator("#payment-new-amount").fill("40000");
  await expect(sheet.locator("#payment-new-amount")).toHaveValue("40,000");
  await sheet.locator("#payment-amount-go").click();
  await expect(page.locator("#payment-detail-error")).toBeVisible(); // the note is asked for, what was typed stays
  await sheet.locator("#payment-amount-reason").fill("Տվել է 40,000");
  await expect(page.locator("#payment-detail-error")).toBeHidden();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll at ${width}`).toBe(true);
    if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/fix-${width}.png` });
  }
  await sheet.locator("#payment-amount-go").click();
  await expect(sheet).toContainText("50,000 դր → 40,000 դր՝ Տվել է 40,000");
  await expect(sheet.locator(".pay-hist-row").last()).toContainText("Գումարը ուղղվել է");
  expect(Number((await pool.query("SELECT amount_amd FROM payments WHERE id = $1", [p.id])).rows[0].amount_amd)).toBe(40000);
  if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/fix-done.png` });
  await pool.query("DELETE FROM cash_handoff_corrections WHERE payment_id = $1", [p.id]);

  const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by) VALUES ($1, $2, 40000, 'pending', $1) RETURNING id", [rep.id, director.id]);
  fixtures.track("cash_handoffs", h.id);
  await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) VALUES ($1, $2)", [h.id, p.id]);
  await pool.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = $2", [h.id, p.id]);
  await page.reload();
  await expect(sheet.locator(".pay-open-handoff")).toBeVisible({ timeout: 15000 });
  await expect(sheet.locator('[data-action="amount"]')).toHaveCount(0);
});
