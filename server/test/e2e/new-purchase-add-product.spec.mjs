import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-10: "I am preparing a purchase order to get new products from Castrol. Some brand new products don't exist in our stock
// and products. I want to add them right from the new purchase page" (search + new in one place; selling prices optional).
// SHOTS=<dir> also writes the Armenian 390 / 320 px screenshots.
const shot = (page, name) => (process.env.SHOTS ? page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }) : null);

async function seed(fixtures, tag) {
  const supplier = `${tag} Supplier`;
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [supplier]);
  const known = await fixtures.createProduct({ name: `${tag} Magnatec 1L` });
  const elsewhere = await fixtures.createProduct({ name: `${tag} Transmax 1L` }); // in the catalog, never bought from this supplier
  await pool.query("UPDATE products SET unit = '1L', items_per_pack = 12, stock_qty = 30, brand = 'Castrol' WHERE id = ANY($1)", [[known.id, elsewhere.id]]);
  const { rows: [inv] } = await pool.query("INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, CURRENT_DATE - 60, $2, 400, 'arrived', now() - interval '60 days') RETURNING id", [`${tag}-INV`, s.id]);
  await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 24, 4)", [inv.id, known.id]);
  return { supplier, sid: s.id, known, elsewhere };
}
async function unseed(tag, sid) {
  await pool.query("DELETE FROM purchase_invoices WHERE supplier_id = $1", [sid]);
  await pool.query("DELETE FROM suppliers WHERE id = $1", [sid]);
  await pool.query("DELETE FROM products WHERE name LIKE $1", [`${tag}%`]);
}

test("@smoke new purchase: + Product puts a catalog product on the list, or makes a brand-new one without a selling price", async ({ page, fixtures }) => {
  const acc = await fixtures.createUser("accountant");
  const tag = `NPA${Date.now().toString(36)}`;
  const { supplier, sid, known, elsewhere } = await seed(fixtures, tag);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, acc.email);
    await page.goto(`/#/purchases/suggestions?supplier=${encodeURIComponent(supplier)}&all=1`);
    const card = page.locator(".ps-supplier", { hasText: supplier });
    await expect(card.locator(`.ps-line[data-line="${known.id}"]`)).toBeVisible({ timeout: 15000 });
    await expect(card.locator(`.ps-line[data-line="${elsewhere.id}"]`)).toHaveCount(0);

    // 1. an existing catalog product: search, tap -> on this supplier's list at 0
    await card.locator("[data-add-product]").click();
    const sheet = page.locator(".pn-add-sheet");
    await sheet.locator("#pn-add-find").fill(`${tag} Transmax`);
    await expect(sheet.locator(`[data-pick="${elsewhere.id}"]`)).toBeVisible();
    await expect(sheet.locator(`[data-pick="${known.id}"]`)).toHaveCount(0); // already on the card
    await sheet.locator(`[data-pick="${elsewhere.id}"]`).click();
    const added = card.locator(`.ps-line[data-line="${elsewhere.id}"]`);
    await expect(added.locator(".ps-qty strong")).toHaveText("0 boxes");
    await expect(added).toContainText("New"); // never bought yet

    // 2. a brand-new product: not found -> New product, the typed name carried over, only the purchase price
    await card.locator("[data-add-product]").click();
    await sheet.locator("#pn-add-find").fill(`${tag} Edge 0W-16`);
    await expect(sheet).toContainText("Not found");
    await sheet.locator("#pn-add-new").click();
    const form = page.locator(".product-add-sheet");
    await expect(form).toContainText(`For the ${supplier} order`);
    await expect(form.locator('[name="name"]')).toHaveValue(`${tag} Edge 0W-16`);
    await form.locator('[name="brand"]').fill("Castrol");
    await form.locator('[name="size"]').fill("4");
    await form.locator('[name="cost_usd"]').fill("18.50");
    await form.locator('[name="items_per_pack"]').fill("4");
    await form.locator("#pa-save").click(); // no Bronze price: allowed here
    await expect(form).toHaveCount(0); // saved: the sheet closed
    const { rows: [made] } = await pool.query("SELECT id, stock_qty::float8 AS stock, purchase_supplier FROM products WHERE name = $1", [`${tag} Edge 0W-16`]);
    expect(made).toBeTruthy();
    expect(made.stock).toBe(0);
    expect(made.purchase_supplier).toBe(supplier);
    const fresh = card.locator(`.ps-line[data-line="${made.id}"]`);
    await expect(fresh).toContainText("New");
    await expect(fresh.locator(".ps-price")).toContainText("18.5$");
    // the order of it: + by whole boxes of 4; then Create carries it into the purchase form with the price
    await fresh.locator("[data-plus]").click();
    await expect(fresh.locator(".ps-qty strong")).toHaveText("5 boxes");
    await card.locator(".ps-create").click();
    const purchase = page.locator(".pu-form-sheet");
    await expect(purchase).toContainText(`${tag} Edge 0W-16`);
    await expect(purchase).not.toContainText(`${tag} Transmax`); // left at 0: not carried (only ordered lines)
  } finally {
    await unseed(tag, sid);
  }
});

// The New product sheet everywhere else keeps asking for the Bronze price (the Price list's "+")
test("Price list + keeps the Bronze price required", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto("/#/pricelist");
  await page.locator("#add-product-btn").click();
  const form = page.locator(".product-add-sheet");
  await expect(form.locator('[name="cost_usd"]')).toHaveCount(0);
  await form.locator('[name="brand"]').fill("Castrol");
  await form.locator('[name="name"]').fill(`NPA price ${Date.now()}`);
  await form.locator('[name="size"]').fill("1");
  await form.locator("#pa-save").click();
  await expect(form.locator("#pa-error")).toContainText("Bronze");
});

test("New purchase + Product: screenshots", async ({ page, fixtures }) => {
  test.skip(!process.env.SHOTS, "screenshots only when SHOTS is set");
  const acc = await fixtures.createUser("accountant");
  const tag = `NPS${Date.now().toString(36)}`;
  const { supplier, sid } = await seed(fixtures, tag);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  try {
    await loginViaUi(page, acc.email);
    for (const [w, h] of [[390, 844], [320, 700]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.goto(`/#/purchases/suggestions?supplier=${encodeURIComponent(supplier)}&all=1`);
      await page.reload();
      const card = page.locator(".ps-supplier", { hasText: supplier });
      await expect(card.locator("[data-add-product]")).toBeVisible({ timeout: 15000 });
      await card.locator("[data-add-product]").scrollIntoViewIfNeeded();
      await shot(page, `np-${w}-card`);
      await card.locator("[data-add-product]").click();
      await page.locator("#pn-add-find").fill(`${tag} Edge New`);
      await page.waitForTimeout(400);
      await shot(page, `np-${w}-search`);
      await page.locator("#pn-add-new").click();
      await page.locator('.product-add-sheet [name="brand"]').fill("Castrol");
      await page.waitForTimeout(400);
      await shot(page, `np-${w}-new`);
      await page.locator("#pa-cancel").click();
    }
  } finally {
    await unseed(tag, sid);
  }
});
