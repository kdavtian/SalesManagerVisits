import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-10-20: (1) the freight / customs / excise ... rates of the landing-cost model are editable in Settings; since 1.674.0
// they are part of the company cost model (Settings > Finance > Cost model), whose editor, save, refusal of a wrong value and return
// to the built-in value are tested in cost-model.spec.mjs; (2) the long Armenian "Մանրածախ" label on product cards is shortened on
// phones and tablets and kept in full on a computer.
test.describe("Landing-cost rates and the retail label", () => {
  test("product cards: the Armenian retail label is short on a phone and a tablet, the full word is kept on a computer", async ({ page, fixtures }) => {
    const admin = await fixtures.createUser("admin");
    const product = await fixtures.createProduct({ unit_price_amd: 8000 });
    await pool.query("UPDATE products SET retail_price_amd = 10000, silver_price_amd = 8500 WHERE id = $1", [product.id]);
    await page.setViewportSize({ width: 440, height: 900 });
    await loginViaUi(page, admin.email);
    await page.evaluate(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await page.evaluate(() => { location.hash = "#/pricelist"; });
    const card = page.locator(".pricelist-row", { hasText: product.name }).first();
    await expect(card).toBeVisible({ timeout: 10000 });
    const short = card.locator(".pl-lbl-short");
    const full = card.locator(".pl-lbl-full");
    await expect(short).toBeVisible();
    // exactly the abbreviation with its own full stop: no colon after it
    await expect(short).toHaveText("Մանր.");
    await expect(full).toBeHidden();

    // a tablet is still below the computer layout (1024 px) and keeps the cards
    await page.setViewportSize({ width: 900, height: 900 });
    await expect(card.locator(".pl-lbl-short")).toBeVisible();

    // a computer shows the table with the full word in its column header
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.evaluate(() => { location.hash = "#/"; });
    await page.evaluate(() => { location.hash = "#/pricelist"; });
    await expect(page.locator("th", { hasText: "Մանրածախ" }).first()).toBeVisible();
  });
});
