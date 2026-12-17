// The "from Excel" lock on edit forms (docs/data-simplification-plan.md step A2; client js/excelLock.js, server erp/excelSwitches.js):
// while an Excel sync switch is on, the fields the next sync would overwrite are shown disabled with a lock and "from Excel", are not
// part of the save, and the rest of the form saves as always; with the switch off the field is editable again. A product made in the
// app shows no lock. The customer's tier is locked the same way for a customer linked to Excel.
// SHOTS_DIR=<dir> also saves screenshots: SHOTS_LANG (hy | en, default hy), SHOTS_WIDTH (default 390), SHOTS_THEME=dark.
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

const shots = process.env.SHOTS_DIR;
const shotName = (name, page) => `${shots}/excel-lock-${name}-${process.env.SHOTS_LANG || "hy"}-${page.viewportSize().width}${process.env.SHOTS_THEME === "dark" ? "-dark" : ""}.png`;

async function setUp(page) {
  if (!shots) return;
  await page.addInitScript(
    ([lang, theme]) => {
      localStorage.setItem("fieldvisits_lang", lang);
      if (theme) localStorage.setItem("fieldvisits_theme", theme);
    },
    [process.env.SHOTS_LANG || "hy", process.env.SHOTS_THEME || ""]
  );
  await page.setViewportSize({ width: Number(process.env.SHOTS_WIDTH || 390), height: 844 });
}

test("@smoke product forms show what comes from Excel, save the rest, and unlock when the switch is off", async ({ page, fixtures }) => {
  const saved = (await pool.query("SELECT tier_prices_from_excel, retail_from_excel, excel_sync_switches FROM app_settings WHERE id = 1")).rows[0];
  const tag = `XLK${Date.now().toString(36)}`;
  // a product as the Excel sync leaves it (the app's values = Excel's stored ones), and one made in the app
  const { rows: [linked] } = await pool.query(
    `INSERT INTO products (erp_product_id, name, brand, unit, family, sku, hc_code, size_l, items_per_pack, pack_netto_kg, pack_cost_usd, stock_qty,
                           unit_price_amd, bronze_price_amd, silver_price_amd, gold_price_amd, retail_price_amd,
                           erp_family, erp_sku, erp_hc_code, erp_active, erp_stock_qty, erp_unit_price_amd, erp_bronze_price_amd, erp_silver_price_amd, erp_gold_price_amd, erp_retail_price_amd,
                           erp_size_l, erp_items_per_pack, erp_pack_netto_kg, erp_pack_cost_usd)
     VALUES ($1, $2, 'Castrol', '4L', 'Edge', $3, '2710198100', 4, 4, 14, 40, 10, 24000, 24000, 23000, 22000, 29000,
             'Edge', $3, '2710198100', true, 10, 24000, 24000, 23000, 22000, 29000, 4, 4, 14, 40) RETURNING id`,
    [`${tag}-ERP`, `${tag} Edge 5W-30`, `${tag}S`]
  );
  fixtures.trackRow("products", linked.id);
  // Excel gives this one its prices but no retail price: the price is locked, the retail price is the app's
  const { rows: [noRetail] } = await pool.query(
    `INSERT INTO products (erp_product_id, name, brand, unit, family, unit_price_amd, bronze_price_amd, retail_price_amd, erp_unit_price_amd, erp_bronze_price_amd)
     VALUES ($1, $2, 'Castrol', '1L', 'Edge', 8000, 7800, 9900, 8000, 7800) RETURNING id`,
    [`${tag}-ERP2`, `${tag} Retail by hand`]
  );
  fixtures.trackRow("products", noRetail.id);
  const own = await fixtures.createProduct({ name: `${tag} Own oil` });
  await pool.query("UPDATE products SET brand = 'Castrol', family = 'Edge', unit = '1L', size_l = 1, bronze_price_amd = 5000, silver_price_amd = 5000 WHERE id = $1", [own.id]);
  const row = async (id) => (await pool.query("SELECT * FROM products WHERE id = $1", [id])).rows[0];
  try {
    await pool.query("UPDATE app_settings SET tier_prices_from_excel = true, retail_from_excel = true, excel_sync_switches = '{}' WHERE id = 1");
    const admin = await fixtures.createUser("admin");
    await setUp(page);
    await loginViaUi(page, admin.email);

    // ---- the product card (the product's page > Edit) ----
    await page.goto(`/#/product/${linked.id}`);
    await page.locator("#edit-card-btn").click();
    const sheet = page.locator(".product-add-sheet");
    await expect(sheet).toBeVisible();
    const LOCKED = ["category", "family_pick", "size", "items_per_pack", "pack_netto_kg", "pack_cost_usd", "bronze", "silver", "gold", "retail", "sku", "hc_code"];
    for (const name of LOCKED) await expect(sheet.locator(`[name="${name}"]`), name).toBeDisabled();
    await expect(sheet.locator("#pa-active")).toBeDisabled();
    for (const name of ["name", "brand_pick", "supplier_id"]) await expect(sheet.locator(`[name="${name}"]`), name).toBeEnabled();
    // one mark per locked control on screen (the 12 fields and the Active switch), beside its label, and one hint with the way to the switches
    await expect(sheet.locator("label.excel-locked:visible .excel-lock-tag")).toHaveCount(LOCKED.length + 1);
    await expect(sheet.locator('label:has([name="bronze"]) .excel-lock-tag')).toBeVisible();
    await expect(sheet.locator(".excel-lock-hint")).toBeVisible();
    await expect(sheet.locator(".excel-lock-link")).toHaveAttribute("href", "#/settings?section=a-integrations");
    if (!shots) {
      await expect(sheet.locator('label:has([name="bronze"]) .excel-lock-tag')).toHaveText("from Excel");
      await expect(sheet.locator(".excel-lock-hint")).toContainText("Fields with a lock come from Excel");
    }
    // nothing sticks out of the sheet, and the two fields of a pair stay on one line
    const box = async (name) => sheet.locator(`[name="${name}"]`).boundingBox();
    const width = page.viewportSize().width;
    for (const name of ["bronze", "silver", "gold", "retail", "sku", "hc_code"]) expect((await box(name)).x + (await box(name)).width, name).toBeLessThanOrEqual(width);
    if (width > 340) for (const [a, b] of [["bronze", "silver"], ["gold", "retail"], ["sku", "hc_code"]]) expect(Math.abs((await box(a)).y - (await box(b)).y), `${a}/${b}`).toBeLessThan(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (shots) {
      await sheet.locator('[name="bronze"]').scrollIntoViewIfNeeded();
      await page.screenshot({ path: shotName("card-prices", page) });
      await sheet.locator(".excel-lock-hint").scrollIntoViewIfNeeded();
      await page.screenshot({ path: shotName("card-hint", page) });
      await sheet.locator('[name="category"]').scrollIntoViewIfNeeded();
      await page.screenshot({ path: shotName("card-top", page) });
    }
    // the name is the app's to correct: saved, and nothing Excel is in charge of was touched
    await sheet.locator('[name="name"]').fill(`${tag} Edge 5W-30 LL`);
    await sheet.locator("#pa-save").click();
    await expect(sheet).toBeHidden({ timeout: 15000 });
    let now = await row(linked.id);
    expect(now.name).toBe(`${tag} Edge 5W-30 LL`);
    expect([Number(now.unit_price_amd), Number(now.bronze_price_amd), Number(now.silver_price_amd), Number(now.retail_price_amd), now.family, now.sku, now.active]).toEqual([24000, 24000, 23000, 29000, "Edge", `${tag}S`, true]);

    // ---- the short sheet in Settings > Products ----
    await page.goto("/#/settings?section=a-finance");
    await page.locator("#row-product-catalog").click();
    await page.locator("#product-admin-search").fill(tag);
    await page.locator(`.product-admin-row[data-id="${linked.id}"] [data-action="edit"]`).click();
    const short = page.locator(".sheet:has(#product-form)");
    await expect(short.locator('[name="unit_price_amd"]')).toBeDisabled();
    await expect(short.locator('[name="retail_price_amd"]')).toBeDisabled();
    await expect(short.locator("#product-active-toggle")).toBeDisabled();
    await expect(short.locator('[name="name"]')).toBeEnabled();
    await expect(short.locator(".excel-lock-tag")).toHaveCount(3);
    if (shots) {
      await page.waitForTimeout(500); // the sheet slides in
      await page.screenshot({ path: shotName("short-sheet", page) });
    }
    await short.locator('[name="brand"]').fill("CASTROL");
    await short.locator('button[type="submit"]').click();
    await expect(short).toBeHidden({ timeout: 15000 });
    now = await row(linked.id);
    expect([now.brand, Number(now.unit_price_amd), Number(now.retail_price_amd), now.active]).toEqual(["CASTROL", 24000, 29000, true]);
    // "Deactivate" of a product Excel sells is locked too
    await page.locator(`.product-admin-row[data-id="${linked.id}"] [data-action="more"]`).click();
    await expect(page.locator('[data-act="delete"]')).toBeDisabled();
    await expect(page.locator('.product-action-list .excel-lock-tag')).toHaveCount(1);
    await page.keyboard.press("Escape");
    // a locked price beside a retail price that is the app's: emptying the retail price ("as the standard price") never saves a value
    // taken from the locked price, and neither the base nor the Bronze price is written (they differ in Excel)
    await page.locator("#product-admin-search").fill(`${tag} Retail`);
    await page.locator(`.product-admin-row[data-id="${noRetail.id}"] [data-action="edit"]`).click();
    await expect(short.locator('[name="unit_price_amd"]')).toBeDisabled();
    await expect(short.locator('[name="retail_price_amd"]')).toBeEnabled();
    await short.locator('[name="retail_price_amd"]').fill("");
    await short.locator('[name="brand"]').fill("CASTROL");
    await short.locator('button[type="submit"]').click();
    await expect(short).toBeHidden({ timeout: 15000 });
    now = await row(noRetail.id);
    expect([now.brand, Number(now.unit_price_amd), Number(now.bronze_price_amd), Number(now.retail_price_amd)]).toEqual(["CASTROL", 8000, 7800, 9900]);
    // ... and a typed retail price is saved
    await page.locator(`.product-admin-row[data-id="${noRetail.id}"] [data-action="edit"]`).click();
    await short.locator('[name="retail_price_amd"]').fill("9500");
    await short.locator('button[type="submit"]').click();
    await expect(short).toBeHidden({ timeout: 15000 });
    now = await row(noRetail.id);
    expect([Number(now.unit_price_amd), Number(now.bronze_price_amd), Number(now.retail_price_amd)]).toEqual([8000, 7800, 9500]);
    // a product made in the app: no lock anywhere, and an emptied retail price is the standard price as always
    await page.locator("#product-admin-search").fill(`${tag} Own`);
    await page.locator(`.product-admin-row[data-id="${own.id}"] [data-action="edit"]`).click();
    await expect(short.locator('[name="unit_price_amd"]')).toBeEnabled();
    await expect(short.locator(".excel-lock-tag")).toHaveCount(0);
    await expect(short.locator(".excel-lock-hint")).toHaveCount(0);
    await short.locator('[name="unit_price_amd"]').fill("5100");
    await short.locator('[name="retail_price_amd"]').fill("");
    await short.locator('button[type="submit"]').click();
    await expect(short).toBeHidden({ timeout: 15000 });
    now = await row(own.id);
    expect([Number(now.unit_price_amd), Number(now.bronze_price_amd), Number(now.retail_price_amd)]).toEqual([5100, 5100, 5100]);

    // ---- the switch off: the same field is the app's again ----
    await pool.query("UPDATE app_settings SET tier_prices_from_excel = false WHERE id = 1");
    await page.goto(`/#/product/${linked.id}`);
    await page.locator("#edit-card-btn").click();
    await expect(sheet.locator('[name="bronze"]')).toBeEnabled();
    await expect(sheet.locator('[name="silver"]')).toBeEnabled();
    await expect(sheet.locator('[name="retail"]')).toBeDisabled(); // its own switch is still on
    await sheet.locator('[name="silver"]').fill("23500");
    await sheet.locator("#pa-save").click();
    await expect(sheet).toBeHidden({ timeout: 15000 });
    expect(Number((await row(linked.id)).silver_price_amd)).toBe(23500);

    // ---- a form opened before the switch was turned on again: the server refuses, in the person's language, and nothing is saved ----
    await page.locator("#edit-card-btn").click();
    await expect(sheet.locator('[name="silver"]')).toBeEnabled();
    await pool.query("UPDATE app_settings SET tier_prices_from_excel = true WHERE id = 1");
    await pool.query("UPDATE products SET erp_silver_price_amd = 23500 WHERE id = $1", [linked.id]);
    await sheet.locator('[name="silver"]').fill("21000");
    await sheet.locator('[name="name"]').fill(`${tag} must not be saved`);
    await sheet.locator("#pa-save").click();
    await expect(sheet.locator("#pa-error")).toBeVisible();
    if (!shots) await expect(sheet.locator("#pa-error")).toContainText("Silver price");
    if (shots) await page.screenshot({ path: shotName("refused", page) });
    now = await row(linked.id);
    expect([Number(now.silver_price_amd), now.name]).toEqual([23500, `${tag} Edge 5W-30 LL`]);

    // ---- the hint's link (admin, CEO): the sheet closes and Settings opens on the page that holds Excel sync ----
    await sheet.locator(".excel-lock-link").click();
    await expect(page).toHaveURL(/#\/settings\?section=a-integrations$/);
    await expect(page.locator(".sheet-overlay")).toHaveCount(0);
    await expect(page.locator("#row-excel-sync")).toBeVisible();
  } finally {
    await pool.query("UPDATE app_settings SET tier_prices_from_excel = $1, retail_from_excel = $2, excel_sync_switches = $3 WHERE id = 1", [saved.tier_prices_from_excel, saved.retail_from_excel, saved.excel_sync_switches]);
    await pool.query("DELETE FROM product_price_history WHERE product_id = ANY($1::int[])", [[linked.id, own.id, noRetail.id]]);
  }
});

test("@smoke customer edit sheet: the tier of a customer linked to Excel is locked, the rest saves; an unlinked customer is free", async ({ page, fixtures }) => {
  const saved = (await pool.query("SELECT excel_sync_switches FROM app_settings WHERE id = 1")).rows[0];
  const admin = await fixtures.createUser("admin");
  const tag = `XLC${Date.now().toString(36)}`;
  const linked = await fixtures.createCustomer({ name: `${tag} Linked shop`, created_by: admin.id, erp_customer_id: `${tag}1` });
  await pool.query("UPDATE customers SET customer_tier = 'silver', erp_tier = 'silver' WHERE id = $1", [linked.id]);
  const free = await fixtures.createCustomer({ name: `${tag} Free shop`, created_by: admin.id });
  try {
    await pool.query("UPDATE app_settings SET excel_sync_switches = excel_sync_switches - 'customer_tier' WHERE id = 1");
    await setUp(page);
    await loginViaUi(page, admin.email);
    await page.goto(`/#/customers/${linked.id}`);
    await page.locator("#edit-customer-btn").click();
    const form = page.locator("#edit-customer-form");
    await expect(form.locator(".tier-btn")).toHaveCount(5);
    // the other tiers are Excel's; "Competitor" stays open (the sync never touches a competitor), and the customer's own tier to take it back
    for (const tier of ["potential", "bronze", "gold"]) await expect(form.locator(`.tier-btn[data-tier="${tier}"]`), tier).toBeDisabled();
    for (const tier of ["silver", "competitor"]) await expect(form.locator(`.tier-btn[data-tier="${tier}"]`), tier).toBeEnabled();
    await expect(form.locator('.tier-btn[data-tier="silver"]')).toHaveAttribute("aria-checked", "true");
    await expect(form.locator(".excel-lock-tag")).toHaveCount(1);
    await expect(form.locator(".excel-lock-hint")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (shots) await page.screenshot({ path: shotName("customer-tier", page) });
    await form.locator('[name="notes"]').fill("called on Monday");
    await page.locator("#submit-edit-customer").click();
    await expect(form).toBeHidden({ timeout: 15000 });
    const { rows: [now] } = await pool.query("SELECT customer_tier, notes FROM customers WHERE id = $1", [linked.id]);
    expect([now.customer_tier, now.notes]).toEqual(["silver", "called on Monday"]);

    // marking the linked customer as a competitor is allowed past the lock
    await page.goto(`/#/customers/${linked.id}`);
    await page.locator("#edit-customer-btn").click();
    await form.locator('.tier-btn[data-tier="competitor"]').click();
    await page.locator("#submit-edit-customer").click();
    await expect(form).toBeHidden({ timeout: 15000 });
    expect((await pool.query("SELECT customer_tier FROM customers WHERE id = $1", [linked.id])).rows[0].customer_tier).toBe("competitor");

    // not linked to Excel: the tier is chosen as always
    await page.goto(`/#/customers/${free.id}`);
    await page.locator("#edit-customer-btn").click();
    await expect(form.locator('.tier-btn[data-tier="competitor"]')).toBeEnabled();
    await expect(form.locator(".excel-lock-tag")).toHaveCount(0);
    await form.locator('.tier-btn[data-tier="competitor"]').click();
    await page.locator("#submit-edit-customer").click();
    await expect(form).toBeHidden({ timeout: 15000 });
    expect((await pool.query("SELECT customer_tier FROM customers WHERE id = $1", [free.id])).rows[0].customer_tier).toBe("competitor");
  } finally {
    await pool.query("UPDATE app_settings SET excel_sync_switches = $1 WHERE id = 1", [saved.excel_sync_switches]);
  }
});
