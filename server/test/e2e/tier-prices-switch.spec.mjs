// Tier prices from Excel (migration 247): turning the switch off first lists where the app's and Excel's prices differ, with "Turn off"
// in the list; turning it on again is one tap. SHOTS_DIR=<dir> also saves Armenian screenshots at 390 and 320 px (for the owner).
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

test("@smoke admin turns Tier prices from Excel off after seeing the differences, and on again", async ({ page, fixtures }) => {
  const saved = (await pool.query("SELECT tier_prices_from_excel FROM app_settings WHERE id = 1")).rows[0].tier_prices_from_excel;
  const erpId = `E2E-TIER-${Date.now()}`;
  const { rows: [p] } = await pool.query(
    `INSERT INTO products (erp_product_id, name, brand, unit, unit_price_amd, bronze_price_amd, silver_price_amd, gold_price_amd,
                           erp_unit_price_amd, erp_bronze_price_amd, erp_silver_price_amd, erp_gold_price_amd)
     VALUES ($1, 'EDGE 5W-30 Tier', 'Castrol', '4L', 24000, 24000, 23000, 22000, 25000, 25000, 23000, 22500) RETURNING id`,
    [erpId]
  );
  fixtures.trackRow("products", p.id);
  try {
    await pool.query("UPDATE app_settings SET tier_prices_from_excel = true WHERE id = 1");
    const admin = await fixtures.createUser("admin");
    const shots = process.env.SHOTS_DIR;
    if (shots) {
      await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
      await page.setViewportSize({ width: Number(process.env.SHOTS_WIDTH || 390), height: 844 });
    }
    await loginViaUi(page, admin.email);
    await page.goto("/#/settings?section=a-finance");
    const toggle = page.locator("#toggle-tier-excel");
    await toggle.scrollIntoViewIfNeeded();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    const width = page.viewportSize().width;
    if (shots) await page.screenshot({ path: `${shots}/settings-${width}.png` });

    await toggle.click();
    const popup = page.locator(".info-popup");
    await expect(popup).toBeVisible();
    const item = popup.locator(".tier-diff-product", { hasText: "EDGE 5W-30 Tier" });
    await expect(item).toBeVisible();
    await expect(item.locator(".tier-diff-prices li")).toHaveCount(3); // base, Bronze, Gold differ; Silver is equal
    await expect(toggle).toHaveAttribute("aria-checked", "true"); // nothing changed yet
    if (shots) {
      await item.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${shots}/differences-${width}.png` });
    }

    await popup.locator("#tier-diff-off").click();
    await expect(popup).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    expect((await pool.query("SELECT tier_prices_from_excel FROM app_settings WHERE id = 1")).rows[0].tier_prices_from_excel).toBe(false);
    if (shots) await page.screenshot({ path: `${shots}/settings-off-${width}.png` });

    await toggle.click(); // on again: Excel's prices apply at once
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect
      .poll(async () => Number((await pool.query("SELECT bronze_price_amd FROM products WHERE id = $1", [p.id])).rows[0].bronze_price_amd))
      .toBe(25000);
  } finally {
    await pool.query("DELETE FROM product_price_history WHERE product_id = $1", [p.id]);
    await pool.query("UPDATE app_settings SET tier_prices_from_excel = $1 WHERE id = 1", [saved]);
  }
});
