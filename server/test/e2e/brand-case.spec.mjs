import { test, expect, loginViaUi } from "./fixtures.mjs";

// Owner, 2026-12-11: "all products, brands, etc should be not case sensitive, so Castrol and CASTROL are the same". New order shows ONE
// brand chip for products of "Castrol" and "CASTROL", and that chip lists both.
test("New order: Castrol and CASTROL are one brand chip that lists both", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const stamp = `${Date.now() % 100000}${Math.floor(Math.random() * 1000)}`;
  const rep = await fixtures.createUser("sales_manager");
  const shop = await fixtures.createCustomer({ name: `BrandCase${stamp}`, created_by: rep.id, assigned_manager_id: rep.id });
  const lower = await fixtures.createProduct({ name: `Bc${stamp} Magnatec 5W-30 4L`, unit: "4L", unit_price_amd: 9000, brand: "Castrol" });
  const upper = await fixtures.createProduct({ name: `Bc${stamp} Edge 0W-20 1L`, unit: "1L", unit_price_amd: 5000, brand: "CASTROL" });
  const spaced = await fixtures.createProduct({ name: `Bc${stamp} GTX 10W-40 1L`, unit: "1L", unit_price_amd: 3000, brand: " castrol  " });

  await loginViaUi(page, rep.email);
  await page.goto(`/#/orders/new/${shop.id}`);
  const chips = page.locator("#oc-chips [data-chip]");
  await expect(chips.first()).toBeVisible({ timeout: 15000 });
  const castrolChips = await chips.evaluateAll((els) => els.map((e) => e.dataset.chip).filter((k) => k.trim().toLowerCase() === "castrol"));
  expect(castrolChips).toHaveLength(1);

  await page.locator(`#oc-chips [data-chip="${castrolChips[0]}"]`).click();
  for (const p of [lower, upper, spaced]) {
    await expect(page.locator(`#order-product-list [data-product-id="${p.id}"]`)).toBeVisible({ timeout: 15000 });
  }
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/brand-case-390.png` });
});
