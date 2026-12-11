import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-11: "can't add new product" in Purchases. A product we never bought is added right there as a full product card with the
// supplier already chosen: in New purchase (under the supplier's list; it joins the list at 0 and what was typed stays) and in the purchase
// form's product search (it becomes a line).
const SHOTS = process.env.GB_SHOTS ?? null;
test("@smoke Purchases: New product from New purchase joins the supplier's list; from the purchase form it becomes a line", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const tag = `PNP${Date.now().toString(36)}`;
  const supplier = `${tag} Supplier`;
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [supplier]);
  const known = await fixtures.createProduct({ name: `${tag} Known 1L` });
  await pool.query("UPDATE products SET unit = '1L', items_per_pack = 12, stock_qty = 5, brand = 'Castrol' WHERE id = $1", [known.id]);
  const { rows: [inv] } = await pool.query("INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, CURRENT_DATE - 60, $2, 385, 'arrived', now()) RETURNING id", [`${tag}-1`, s.id]);
  await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 24, 3)", [inv.id, known.id]);
  const newName = `${tag} Fresh Oil`;
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, admin.email);
    await page.goto(`/#/purchases/suggestions?supplier=${encodeURIComponent(supplier)}&all=1`);
    const knownLine = page.locator(`.ps-line[data-line="${known.id}"]`);
    await expect(knownLine).toBeVisible({ timeout: 15000 });
    await knownLine.locator("[data-add]").click(); // something already typed must survive the new product
    const typed = await knownLine.locator(".ps-qty strong").textContent();
    const btn = page.locator(`.ps-supplier [data-new-product]`);
    await expect(btn).toBeVisible();
    expect((await btn.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await btn.click();
    const sheet = page.locator(".product-add-sheet");
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('[name="supplier_id"]')).toHaveValue(String(s.id)); // the supplier is already chosen
    await sheet.locator('[name="brand_pick"]').selectOption("__new"); // the brand chooser's "+ New brand"
    await sheet.locator('[name="brand"]').fill("Castrol");
    await sheet.locator('[name="name"]').fill(newName);
    await sheet.locator('[name="size"]').fill("4");
    await sheet.locator('[name="items_per_pack"]').fill("4");
    await sheet.locator('[name="bronze"]').fill("20000");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/new-product-sheet.png` });
    await sheet.locator("#pa-save").click();
    await expect(sheet).toBeHidden({ timeout: 15000 });
    const { rows: [made] } = await pool.query("SELECT id, supplier_id FROM products WHERE name = $1", [newName]);
    expect(made.supplier_id).toBe(s.id);
    const newLine = page.locator(`.ps-line[data-line="${made.id}"]`);
    await expect(newLine).toBeVisible({ timeout: 15000 });
    await expect(newLine.locator("[data-add]")).toBeVisible(); // at 0: the Add button
    await expect(knownLine.locator(".ps-qty strong")).toHaveText(typed);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/new-product-in-list.png` });

    // the purchase form: a name the catalog does not have -> "New product: «...»" -> saved -> a line of the purchase
    await page.goto("/#/purchases");
    await page.locator("#pu-new").click();
    await page.locator("#pn-empty").click();
    const form = page.locator(".pu-form-sheet");
    await expect(form.locator("#pu-supplier-chips")).toBeVisible({ timeout: 15000 });
    await form.locator(`[data-supplier="${supplier}"]`).click();
    const second = `${tag} Second Oil`;
    await form.locator("#pu-search").fill(second);
    const add = form.locator("[data-new-product]");
    await expect(add).toContainText(second);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/form-new-product.png` });
    await add.click();
    await expect(sheet.locator('[name="name"]')).toHaveValue(second);
    await expect(sheet.locator('[name="supplier_id"]')).toHaveValue(String(s.id));
    await sheet.locator('[name="brand_pick"]').selectOption("__new"); // the brand chooser's "+ New brand"
    await sheet.locator('[name="brand"]').fill("Castrol");
    await sheet.locator('[name="size"]').fill("1");
    await sheet.locator('[name="bronze"]').fill("6000");
    await sheet.locator("#pa-save").click();
    await expect(sheet).toBeHidden({ timeout: 15000 });
    await expect(form.locator(".pu-fl")).toHaveCount(1);
    await expect(form.locator(".pu-fl")).toContainText(second);

    // a supplier known only from the Excel purchases (no supplier row yet): the card adds it and chooses it, never a product without one
    const excelOnly = `${tag} Excel Only`;
    await page.evaluate((name) => import("/js/productAddSheet.js").then((m) => m.openAddProductSheet({ prefill: { supplier: name } })), excelOnly).catch(() => {});
    const { rows: [made2] } = await pool.query("SELECT id FROM suppliers WHERE name = $1", [excelOnly]).then(async (r) => {
      for (let i = 0; i < 30 && !r.rows.length; i += 1) {
        await new Promise((res) => setTimeout(res, 200));
        r = await pool.query("SELECT id FROM suppliers WHERE name = $1", [excelOnly]);
      }
      return r;
    });
    expect(made2?.id).toBeTruthy();
    await expect(page.locator(".product-add-sheet").last().locator('[name="supplier_id"]')).toHaveValue(String(made2.id));
    await pool.query("DELETE FROM suppliers WHERE id = $1", [made2.id]);
  } finally {
    await pool.query("DELETE FROM purchase_invoices WHERE supplier_id = $1", [s.id]);
    await pool.query("DELETE FROM products WHERE name LIKE $1", [`${tag}%`]);
    await pool.query("DELETE FROM suppliers WHERE id = $1", [s.id]);
  }
});

