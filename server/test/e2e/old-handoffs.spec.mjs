import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-27: hand-overs nobody confirmed since September. Admin closes together the ones the Excel holds completely.
test("old hand-overs: from the Cash screen, tick the ones in the Excel, one note, closed; the rest say what is missing", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const director = await fixtures.createUser("sales_director", { name: "Martin" });
  await fixtures.createUser("accountant", { name: "Lilit" });
  const admin = await fixtures.createUser("admin", { name: "KAD" });
  const erp = `E2E-OLD-${Date.now()}`;
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: "10131 Davtashen / Yero / Crystal Oil", erp_customer_id: erp });
  const make = async (amounts) => {
    const ids = [];
    for (const amount_amd of amounts) {
      const p = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd });
      await pool.query("UPDATE payments SET erp_customer_id_snapshot = $2, payment_date = now() - interval '90 days' WHERE id = $1", [p.id, erp]);
      ids.push(p.id);
    }
    const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by, submitted_at) VALUES ($1, $2, $3, 'pending', $2, now() - interval '89 days') RETURNING id", [rep.id, director.id, amounts.reduce((s, x) => s + x, 0)]);
    fixtures.track("cash_handoffs", h.id);
    await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) SELECT $1, unnest($2::int[])", [h.id, ids]);
    await pool.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = ANY($2)", [h.id, ids]);
    return h.id;
  };
  const full = await make([100000, 244000]);
  const partly = await make([246000, 20000]);
  for (const x of [100000, 244000, 246000]) await pool.query("INSERT INTO erp_cashflow_lines (erp_customer_id, cashflow_date, amount_amd) VALUES ($1, current_date - 90, $2)", [erp, x]);
  try {
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, admin.email);
    await page.goto("/#/payments");
    await page.locator('[data-go="#/cash-handoffs?old=1"]').click();
    const section = page.locator("#old-section");
    await expect(section.locator(`[data-open-handoff="${partly}"]`)).toContainText("20,000", { timeout: 15000 });
    await expect(section.locator(`.old-pick input[value="${partly}"]`)).toHaveCount(0);
    await section.locator(`.old-pick input[value="${full}"]`).check();
    await expect(section.locator(".hc-picked")).toContainText("344,000");
    await section.locator('[type="submit"]').click();
    await expect(section.locator(".hc-error")).toBeVisible();
    await section.locator(".hc-reason").fill("Լիլիթի հետ ստուգված է");
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll at ${width}`).toBe(true);
    }
    if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/old.png` });
    await section.locator('[type="submit"]').click();
    await expect(section.locator(`[data-open-handoff="${full}"]`)).toHaveCount(0, { timeout: 10000 });
    await expect(section.locator(`[data-open-handoff="${partly}"]`)).toBeVisible();
    const { rows } = await pool.query("SELECT id, status, closed_old FROM cash_handoffs WHERE id = ANY($1) ORDER BY id", [[full, partly]]);
    expect(rows).toEqual([{ id: full, status: "confirmed", closed_old: true }, { id: partly, status: "pending", closed_old: false }]);
  } finally {
    await pool.query("DELETE FROM cash_handoffs WHERE from_user_id = $1", [director.id]);
    await pool.query("DELETE FROM erp_cashflow_lines WHERE erp_customer_id = $1", [erp]);
  }
});
