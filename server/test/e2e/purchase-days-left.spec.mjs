import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-10 ("reassess the products days left logic"): (1) a week the product was out of stock is left out of its sales history,
// and the line's details say how many weeks; (2) beside "days left now" the row also shows the days counting the goods on the way.
test("purchase suggestions: days with goods on the way beside days now, and the out-of-stock weeks in the details", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const tag = `PDL${Date.now().toString(36)}`;
  const oil = await fixtures.createProduct({ name: `${tag} Magnatec 10W-40 A3/B4 4L` });
  const erpId = `${tag}-ERP`;
  await pool.query("UPDATE products SET erp_product_id = $2, unit = '4L', items_per_pack = 4, stock_qty = 20, brand = 'Castrol', created_at = now() - interval '2 years' WHERE id = $1", [oil.id, erpId]);
  // 14 a week (2 a day), except weeks 1-6: the shelf was empty (recorded in the stock history on 5 days of each week)
  for (let w = 0; w < 26; w += 1) {
    if (w >= 1 && w <= 6) {
      for (let d = 1; d <= 5; d += 1) await pool.query("INSERT INTO product_stock_days (product_id, day, stock_qty, free_qty) VALUES ($1, CURRENT_DATE - $2::int, 0, 0)", [oil.id, w * 7 + d]);
      continue;
    }
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, CURRENT_DATE - $3::int, $4, 14, 1)", [tag, `${tag}-${w}`, w * 7 + 1, erpId]);
  }
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [`${tag} Supplier`]);
  // 40 pieces already ordered, expected in 10 days
  const { rows: [inv] } = await pool.query("INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, expected_date) VALUES ($1, CURRENT_DATE - 5, $2, 400, 'ordered', CURRENT_DATE + 10) RETURNING id", [`${tag}-INV`, s.id]);
  await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 40, 12)", [inv.id, oil.id]);
  const shots = process.env.SHOTS_DIR;
  try {
    for (const [lang, width] of [["en", 390], ["hy", 390], ["hy", 320]]) {
      await page.setViewportSize({ width, height: 844 });
      if (lang === "en") await loginViaUi(page, admin.email);
      else {
        await page.evaluate(() => localStorage.setItem("fieldvisits_lang", "hy"));
        await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
      }
      await page.goto("/#/purchases/suggestions");
      await page.reload();
      const line = page.locator(`.ps-line[data-line="${oil.id}"]`);
      await expect(line).toBeVisible();
      if (lang === "en") {
        // 20 on the shelf at 2 a day = 10 days; with the 40 on the way 30 days
        await expect(line.locator(".ps-row-sub")).toContainText("In stock 20 pcs • 10 d (30 d with goods on the way)");
        await line.locator("[data-toggle]").click();
        await expect(line.locator(".ps-stockout")).toHaveText("Sales a day: 6 weeks out of stock not counted");
        await expect(line.locator(".ps-rate")).toContainText("2 pcs");
        // − / + recomputes the line on the phone with the shared rule: the days with the goods on the way stay
        await line.locator("[data-plus]").click();
        await expect(line.locator(".ps-row-sub")).toContainText("(30 d with goods on the way)");
        await line.locator("[data-minus]").click();
      } else {
        await expect(line.locator(".ps-row-sub")).toContainText("ճանապարհինի հետ՝ 30");
        if (!(await line.locator(".ps-details").isVisible())) await line.locator("[data-toggle]").click();
        await expect(line.locator(".ps-stockout")).toContainText("առանց պաշարի 6 շաբաթը չի հաշվվել");
        // nothing sticks out of the phone's width
        const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(over).toBeLessThanOrEqual(0);
      }
      if (shots) await line.screenshot({ path: `${shots}/ps-${lang}-${width}.png` });
    }
  } finally {
    await pool.query("DELETE FROM purchase_invoices WHERE id = $1", [inv.id]);
    await pool.query("DELETE FROM suppliers WHERE id = $1", [s.id]);
    await pool.query("DELETE FROM erp_order_lines WHERE product_id = $1", [erpId]);
  }
});
