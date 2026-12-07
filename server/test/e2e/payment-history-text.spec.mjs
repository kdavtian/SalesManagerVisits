import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// A payment's history in the reader's language (owner, 2026-12-07): each step says what happened, the server's English notes are
// translated, a note that repeats the step is left out, a person's own words stay as typed.
test("payment history: steps named in Armenian, server notes translated, typed reasons kept", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const rep = await fixtures.createUser("sales_manager");
  const customer = await fixtures.createCustomer({ created_by: rep.id });
  const p = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, amount_amd: 52000, status: "approved" });
  await pool.query(
    `INSERT INTO payment_status_history (payment_id, old_status, new_status, reason, changed_by, changed_at) VALUES
       ($1, NULL, 'pending', 'Submitted', $2, now() - interval '3 hours'),
       ($1, 'pending', 'approved', 'Approved', $3, now() - interval '2 hours'),
       ($1, 'approved', 'pending', 'Գումարը սխալ է', $3, now() - interval '90 minutes'),
       ($1, 'pending', 'approved', 'From ERP (payment found in the workbook)', NULL, now() - interval '1 hour')`,
    [p.id, rep.id, admin.id]
  );
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto(`/#/payments/${p.id}`);
  const rows = page.locator(".pay-hist-row");
  await expect(rows).toHaveCount(4, { timeout: 15000 });
  await expect(rows.nth(0)).toContainText("Ուղարկվել է");
  await expect(rows.nth(1)).toContainText("Հաստատված");
  await expect(rows.nth(2)).toContainText("Կրկին սպասում է հաստատման");
  await expect(rows.nth(2)).toContainText("Գումարը սխալ է");
  await expect(rows.nth(3)).toContainText("գտնվել է Excel-ում");
  if (process.env.PAY_SHOTS) { await page.locator(".pay-hist-row").first().scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.PAY_SHOTS}/pay-hist-hy-390.png` }); }
  for (const text of await rows.allTextContents()) {
    expect(text).not.toMatch(/Submitted|Approved|From ERP|· ·/);
  }
});
