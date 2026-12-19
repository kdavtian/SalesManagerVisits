// Tier prices from Excel (migration 247), since 1.671.0 one of the switches of Settings > Excel sync (docs/data-simplification-plan.md
// step A1): the row says how many products differ from Excel and opens the differences sheet; turning the switch off asks first, turning it on again
// says how many records Excel changes and applies Excel's prices at once. The five linked books (debt, sales lines, payments, Cashflow
// sheet, stock) warn in red and switch together.
// SHOTS_DIR=<dir> also saves Armenian screenshots at SHOTS_WIDTH (default 390) px (for the owner).
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

test("@smoke admin turns Tier prices from Excel off after seeing the differences, and on again (Settings > Excel sync)", async ({ page, fixtures }) => {
  const saved = (await pool.query("SELECT tier_prices_from_excel, excel_sync_switches FROM app_settings WHERE id = 1")).rows[0];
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
    await page.goto("/#/settings?section=a-integrations");
    await expect(page.locator("#toggle-tier-excel")).toHaveCount(0); // one place only: the old switch is gone from Finance
    await page.locator("#row-excel-sync").click();
    const row = page.locator('.exs-row[data-key="product_prices"]');
    const toggle = row.locator(".exs-toggle");
    await expect(page.locator(".exs-row")).toHaveCount(17);
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    const width = page.viewportSize().width;
    if (shots) await page.screenshot({ path: `${shots}/excel-sync-${width}.png`, fullPage: false });

    // the differences sheet, from the row's "N differ from Excel" line (since 1.673.0 the sheet of step A3: excel-differences.spec.mjs)
    await row.locator(".exs-diff-link:not(.exs-app-set-link)").click();
    const sheet = page.locator(".exd-sheet");
    await expect(sheet).toBeVisible();
    const item = sheet.locator(".exd-card", { hasText: "EDGE 5W-30 Tier" });
    await expect(item).toBeVisible();
    await expect(item.locator(".exd-field")).toHaveCount(3); // base, Bronze, Gold differ; Silver is equal
    if (shots) {
      await item.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${shots}/differences-${width}.png` });
    }
    await sheet.locator(".sheet-close-x").click();
    await expect(sheet).toBeHidden();

    // off: a question first; Cancel changes nothing
    await toggle.click();
    const confirm = page.locator(".exs-confirm");
    await expect(confirm).toBeVisible();
    await expect(confirm.locator(".exs-warning")).toHaveCount(0); // prices are low risk: no red warning
    if (shots) await page.waitForTimeout(500).then(() => page.screenshot({ path: `${shots}/confirm-off-${width}.png` }));
    await confirm.locator("#exs-cancel").click();
    await expect(confirm).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-checked", "true"); // nothing changed yet
    await toggle.click();
    await confirm.locator("#exs-go").click();
    await expect(confirm).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    expect((await pool.query("SELECT tier_prices_from_excel FROM app_settings WHERE id = 1")).rows[0].tier_prices_from_excel).toBe(false);
    await expect(row.locator(".exs-last")).toBeVisible(); // who turned it off, and when
    if (shots) await page.screenshot({ path: `${shots}/excel-sync-off-${width}.png` });

    await toggle.click(); // on again: says how many records Excel changes, then Excel's prices apply at once
    await expect(confirm.locator(".exs-confirm-text").first()).toContainText(/\d/);
    await confirm.locator("#exs-go").click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect
      .poll(async () => Number((await pool.query("SELECT bronze_price_amd FROM products WHERE id = $1", [p.id])).rows[0].bronze_price_amd))
      .toBe(25000);

    // one of the five linked books (debt, sales lines, payments, Cashflow sheet, stock): the question names all five and says why, warns
    // in red, and the confirmation switches all five (confirm_risk is sent); every one of the five rows repaints
    const LINKED = ["customer_debt", "sales_lines", "customer_payments", "cash_ledger", "product_stock"];
    const linkedToggle = (key) => page.locator(`.exs-row[data-key="${key}"] .exs-toggle`);
    const stored = async () => (await pool.query("SELECT excel_sync_switches AS v FROM app_settings WHERE id = 1")).rows[0].v;
    await expect(page.locator(".exs-linked")).toHaveCount(5);
    const debt = linkedToggle("customer_debt");
    await debt.scrollIntoViewIfNeeded();
    await debt.click();
    await expect(confirm.locator(".exs-linked-list li")).toHaveCount(5);
    await expect(confirm.locator(".exs-warning")).toBeVisible();
    await expect(confirm.locator("#exs-go")).toHaveClass(/btn-danger/);
    if (shots) await page.waitForTimeout(500).then(() => page.screenshot({ path: `${shots}/confirm-raw-${width}.png` }));
    await confirm.locator("#exs-go").click();
    await expect(confirm).toBeHidden();
    for (const key of LINKED) await expect(linkedToggle(key)).toHaveAttribute("aria-checked", "false");
    await expect(linkedToggle("sales_results")).toHaveAttribute("aria-checked", "true"); // a raw switch outside the set stands alone
    const off = await stored();
    for (const key of LINKED) expect(off[key]).toBe(false);
    if (shots) await page.screenshot({ path: `${shots}/excel-sync-linked-off-${width}.png` });
    // ... and any other of the five turns all five on again
    const stock = linkedToggle("product_stock");
    await stock.scrollIntoViewIfNeeded();
    await stock.click();
    await expect(confirm.locator(".exs-linked-list li")).toHaveCount(5);
    await expect(confirm.locator(".exs-warning")).toHaveCount(0);
    await confirm.locator("#exs-go").click();
    await expect(confirm).toBeHidden();
    for (const key of LINKED) await expect(linkedToggle(key)).toHaveAttribute("aria-checked", "true");
    const on = await stored();
    for (const key of LINKED) expect(on[key]).toBe(true);
  } finally {
    await pool.query("DELETE FROM product_price_history WHERE product_id = $1", [p.id]);
    await pool.query("UPDATE app_settings SET tier_prices_from_excel = $1, excel_sync_switches = $2 WHERE id = 1", [saved.tier_prices_from_excel, saved.excel_sync_switches]);
    await pool.query("DELETE FROM excel_sync_switch_log WHERE key IN ('product_prices', 'customer_debt', 'sales_lines', 'customer_payments', 'cash_ledger', 'product_stock')");
  }
});
