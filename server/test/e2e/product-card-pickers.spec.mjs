import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-11: "Correct Ապրանքագիծ. In some cases it shows one list, in other - another list. Should be unique"; "all products,
// brands, etc should be not case sensitive, so Castrol and CASTROL are the same"; "Allow user to add/edit SKU"; adding Edge 0w30 4L
// warned "already exists" when only the 1L was there -- "same product, different SKU": Another size on the product page.
test("@smoke product card: brand and line choosers list each name once, Another size keeps the product, SKU saved, the warning names the product", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const admin = await fixtures.createUser("admin");
  const tag = `PCK${Date.now().toString(36)}`;
  const brand = `${tag}oil`;
  const ids = [];
  const make = async (b, family, unit, size) => {
    const p = await fixtures.createProduct({ name: `${tag} Edge 0W-30` });
    await pool.query("UPDATE products SET brand = $2, family = $3, unit = $4, size_l = $5, unit_price_amd = 5000, bronze_price_amd = 5000, silver_price_amd = 5000 WHERE id = $1", [p.id, b, family, unit, size]);
    ids.push(p.id);
    return p;
  };
  // the same brand and line written two ways, and another brand's line
  const oneL = await make(brand, "Edge", "1L", 1);
  const fiveL = await make(brand.toUpperCase(), "EDGE", "5L", 5);
  const gear = await make(brand, "Transmission oils", "1L", 1);
  await make(brand, "Magnatec", "1L", 1);
  await make(`${tag}other`, "GTX", "1L", 1);
  try {
    await loginViaUi(page, admin.email);
    await page.goto(`/#/product/${oneL.id}`);
    await page.locator("#pd-new-size").click();
    const sheet = page.locator(".product-add-sheet");
    await expect(sheet.locator("h2")).toHaveText(`New size: ${tag} Edge 0W-30`);
    await expect(sheet.locator('[name="name"]')).toHaveValue(`${tag} Edge 0W-30`);
    // the brand once (the spelling most products use), its lines once, no other brand's line
    const brandOptions = await sheet.locator('[name="brand_pick"] option').allTextContents();
    expect(brandOptions.filter((o) => o.toLowerCase() === brand.toLowerCase())).toEqual([brand]);
    await expect(sheet.locator('[name="brand_pick"]')).toHaveValue(brand);
    const lineOptions = await sheet.locator('[name="family_pick"] option').allTextContents();
    expect(lineOptions).toEqual(["No line", "Edge", "Magnatec", "+ New product line"]);
    await expect(sheet.locator('[name="family_pick"]')).toHaveValue("Edge");
    // another brand: its own lines
    await sheet.locator('[name="brand_pick"]').selectOption(`${tag}other`);
    expect(await sheet.locator('[name="family_pick"] option').allTextContents()).toEqual(["No line", "GTX", "+ New product line"]);
    await sheet.locator('[name="brand_pick"]').selectOption(brand);
    await sheet.locator('[name="family_pick"]').selectOption("Edge");
    // the 4L with its own code
    const code = `${tag}-4`.toUpperCase();
    await sheet.locator('[name="size"]').fill("4");
    await sheet.locator('[name="sku"]').fill(code);
    await sheet.locator('[name="bronze"]').fill("20000");
    await sheet.locator("#pa-save").click();
    await expect(sheet).toBeHidden({ timeout: 15000 });
    const { rows: [four] } = await pool.query("SELECT id, brand, family, unit, sku FROM products WHERE name = $1 AND unit = '4L'", [`${tag} Edge 0W-30`]);
    ids.push(four.id);
    expect([four.brand, four.family, four.sku]).toEqual([brand, "Edge", code]);
    await expect(page).toHaveURL(new RegExp(`#/product/${four.id}$`));
    // the same 4L again, the line typed as new in capitals: refused, naming the product with its size and code, with a link to it
    await page.locator("#pd-new-size").click();
    await sheet.locator('[name="family_pick"]').selectOption("__new");
    await sheet.locator('[name="family"]').fill("EDGE");
    await sheet.locator('[name="size"]').fill("4");
    await sheet.locator('[name="bronze"]').fill("20000");
    await sheet.locator("#pa-save").click();
    const error = sheet.locator("#pa-error");
    await expect(error).toContainText("4L");
    await expect(error).toContainText(`SKU ${code}`);
    await expect(error.locator(".pa-open-existing")).toHaveAttribute("href", `#/product/${four.id}`);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/product-card-duplicate.png` });
    await error.locator(".pa-open-existing").click();
    await expect(sheet).toBeHidden();

    // an edit that only types a code changes only the code: the brand written another way, the line "EDGE" and a workbook family the
    // choosers cannot show ("Transmission oils") stay, and the product is not locked against the Excel (review 2026-12-11)
    for (const [prod, sku] of [[fiveL, `${tag}-5`], [gear, `${tag}-G`]]) {
      await page.goto(`/#/product/${prod.id}`);
      await page.locator("#edit-card-btn").click();
      await sheet.locator('[name="sku"]').fill(sku);
      await sheet.locator("#pa-save").click();
      await expect(sheet).toBeHidden({ timeout: 15000 });
    }
    const { rows: edited } = await pool.query("SELECT id, brand, family, name, sku, manually_edited_at FROM products WHERE id = ANY($1) ORDER BY id", [[fiveL.id, gear.id]]);
    expect(edited.map((r) => [r.brand, r.family, r.sku, r.manually_edited_at])).toEqual([
      [brand.toUpperCase(), "EDGE", `${tag}-5`, null],
      [brand, "Transmission oils", `${tag}-G`, null],
    ]);
  } finally {
    await pool.query("DELETE FROM products WHERE id = ANY($1)", [ids]);
  }
});
