// Plan step B2 (server orders/discountPolicy.js costBasis): a product with no cost data at all (no landing cost, no Excel net cost) cannot
// be checked against cost. Whoever decides the discount, or reviews special prices, is told so in a small neutral note
// "No cost data for: <products>" -- on the request card, on the order sheet's decision card and on the special-price review -- instead of
// reading a margin that silently leaves the product out. Made-up products and prices.
// SHOTS_DIR=<dir> also saves screenshots: SHOTS_LANG (hy | en, default hy), SHOTS_THEME=dark.
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

const shots = process.env.SHOTS_DIR;
const shot = async (page, name) => {
  if (!shots) return;
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  await page.screenshot({ path: `${shots}/b2-${name}-${process.env.SHOTS_LANG || "hy"}-${page.viewportSize().width}${process.env.SHOTS_THEME === "dark" ? "-dark" : ""}.png` });
};
const noSidewaysScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
// the note stays inside its card (a long Armenian product name wraps)
const insideParent = (note) => note.evaluate((el) => el.getBoundingClientRect().right <= el.parentElement.getBoundingClientRect().right + 1 && el.scrollWidth <= el.clientWidth + 1);

for (const width of [320, 390]) {
  test(`@smoke the approver is told which products have no cost data: request card, order sheet, special-price review (${width} px, Armenian)`, async ({ page, fixtures }) => {
    test.setTimeout(60_000);
    await page.addInitScript(
      ([lang, theme]) => {
        localStorage.setItem("fieldvisits_lang", lang);
        if (theme) localStorage.setItem("fieldvisits_theme", theme);
      },
      [process.env.SHOTS_LANG || "hy", process.env.SHOTS_THEME || ""]
    );
    await page.setViewportSize({ width, height: 844 });
    const stamp = Date.now().toString(36);
    const rep = await fixtures.createUser("sales_manager", { name: "B2 Rep" });
    const director = await fixtures.createUser("sales_director", { name: "B2 Director" });
    const customer = await fixtures.createCustomer({ created_by: rep.id, name: `B2 Խանութ ${stamp}`, erp_customer_id: `E2E-B2-${stamp}` });
    await pool.query("UPDATE customers SET customer_tier = 'gold' WHERE id = $1", [customer.id]);
    const costed = await fixtures.createProduct({ name: `B2${stamp} Շարժիչի յուղ 5W-30 4L`, unit: "4L", unit_price_amd: 20000 });
    // a long Armenian name with no cost data at all
    const noCost = await fixtures.createProduct({ name: `B2${stamp} Փոխանցման տուփի սինթետիկ յուղ 75W-90 առանց ինքնարժեքի 1L`, unit: "1L", unit_price_amd: 6000 });
    const noCost2 = await fixtures.createProduct({ name: `B2${stamp} Արգելակի հեղուկ DOT-4 0.5L`, unit: "0.5L", unit_price_amd: 3000 });
    await pool.query("UPDATE products SET bronze_price_amd = unit_price_amd, silver_price_amd = unit_price_amd WHERE id = ANY($1)", [[costed.id, noCost.id, noCost2.id]]);
    // landing only: checked. (landing_workbook_amd too: a cost-model save by another spec recalculates every stored landing cost from it)
    await pool.query("UPDATE products SET landing_cost_amd = 14033, landing_workbook_amd = 14033, net_cost_amd = NULL WHERE id = $1", [costed.id]);
    await pool.query("UPDATE products SET landing_cost_amd = NULL, net_cost_amd = NULL WHERE id = ANY($1)", [[noCost.id, noCost2.id]]);

    // a rep's order with a 2 % discount, waiting for approval
    const subtotal = 2 * 20000 + 6000 + 3000;
    const order = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "submitted", total_amd: subtotal * 0.98, discount_pct: 2, approval_status: "pending", product: costed, quantity: 2 });
    for (const p of [noCost, noCost2]) {
      await pool.query("INSERT INTO order_items (order_id, product_id, product_name, brand, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, $3, $4, $5, 1, $5)", [order.id, p.id, p.name, p.brand, p.unit_price_amd]);
    }
    // special prices of the Gold customer: one far below net cost whatever rates another spec is trying (flagged), two that cannot be checked
    const noCostAbove = await fixtures.createProduct({ name: `B2${stamp} Հովացման հեղուկ 1L`, unit: "1L", unit_price_amd: 2000 });
    await pool.query("UPDATE products SET bronze_price_amd = 2000, silver_price_amd = 2000, landing_cost_amd = NULL, net_cost_amd = NULL WHERE id = $1", [noCostAbove.id]);
    // ... and one ABOVE the list price whose product has no cost data either: it is listed, with both flags (review point R2)
    for (const [p, price] of [[costed, 15000], [noCost, 5500], [noCost2, 2800], [noCostAbove, 2400]]) {
      await pool.query("INSERT INTO customer_product_prices (customer_id, product_id, price_amd, set_by) VALUES ($1, $2, $3, $4)", [customer.id, p.id, price, director.id]);
    }

    try {
      await loginViaUi(page, director.email);

      // 1. the request card: the margin (of the costed line), then the note naming both products
      await page.goto(`/#/requests/discount/${order.id}`);
      const cardNote = page.locator(".req-totals .no-cost-note");
      await expect(cardNote).toBeVisible();
      await expect(cardNote).toContainText(noCost.name);
      await expect(cardNote).toContainText(noCost2.name);
      await expect(cardNote).not.toContainText(costed.name);
      await expect(cardNote).toContainText(process.env.SHOTS_LANG === "en" ? "No cost data for" : "Ինքնարժեքի տվյալ չկա");
      await expect(page.locator(".req-warn")).toHaveCount(0); // neutral: not a warning, nothing is below cost at -2 %
      expect(await insideParent(cardNote)).toBe(true);
      expect(await noSidewaysScroll(page)).toBe(true);
      await cardNote.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot(page, "request-card");

      // 2. the order sheet's "price change waiting" card says the same; Approve is still offered (who approves did not change)
      await page.goto(`/#/orders?open=${order.id}`);
      const sheetNote = page.locator(".od-decide .no-cost-note");
      await expect(sheetNote).toBeVisible({ timeout: 10000 });
      await expect(sheetNote).toContainText(noCost.name);
      await expect(page.locator('.od-decide [data-action="approve-discount"], .od-decide [data-action="approve-both"]').first()).toBeVisible();
      expect(await insideParent(sheetNote)).toBe(true);
      expect(await noSidewaysScroll(page)).toBe(true);
      await sheetNote.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot(page, "order-sheet");

      // 3. special prices: "To check" counts only the flagged price; the two without cost data are named in the note
      await page.goto(`/#/customers/${customer.id}/special-prices`);
      const chip = page.locator('[data-chip="__review__"]');
      await expect(chip.locator(".oc-chip-n")).toHaveText("2");
      await chip.click();
      const listNote = page.locator("#sp-review-all").locator("xpath=preceding-sibling::p[contains(@class,'no-cost-note')]");
      await expect(listNote).toBeVisible();
      await expect(listNote).toContainText(noCost.name);
      await expect(listNote).toContainText(noCost2.name);
      await expect(page.locator(`[data-product-id="${costed.id}"]`)).toBeVisible();
      await expect(page.locator(`[data-product-id="${noCost.id}"]`)).toHaveCount(0);
      await expect(listNote).not.toContainText(noCostAbove.name); // it is in the list itself, with both flags
      await expect(page.locator(`[data-product-id="${noCostAbove.id}"] .sp-flag`)).toHaveCount(2);
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, "special-prices");
      await page.locator("#sp-review-all").click();
      const popupNote = page.locator(".info-popup-body .no-cost-note").filter({ hasText: noCost.name });
      await expect(popupNote).toBeVisible();
      await expect(page.locator(".info-popup-body .sp-review-item").filter({ hasText: noCostAbove.name }).locator(".sp-flag")).toHaveCount(2);
      expect(await insideParent(popupNote)).toBe(true);
      await popupNote.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot(page, "special-prices-all");
    } finally {
      await pool.query("DELETE FROM customer_product_prices WHERE customer_id = $1", [customer.id]);
      await pool.query("DELETE FROM order_items WHERE order_id = $1", [order.id]);
    }
  });
}

// Owner, 2026-12-18: "Those items shouldn't require the litres field on product cards" (filters, merch, other items without litres).
// The card: no litres field for Merch; an optional one for Grease and Other; a liquid still needs its size. The landing cost and the
// net cost show from the purchase price alone, and the product is saved with a landing cost.
for (const width of [320, 390]) {
  test(`@smoke the product card needs no litres for merch and a filter: landing and net cost shown, saved (${width} px, Armenian)`, async ({ page, fixtures }) => {
    test.setTimeout(90_000);
    await page.addInitScript(
      ([lang, theme]) => {
        localStorage.setItem("fieldvisits_lang", lang);
        if (theme) localStorage.setItem("fieldvisits_theme", theme);
      },
      [process.env.SHOTS_LANG || "hy", process.env.SHOTS_THEME || ""]
    );
    await page.setViewportSize({ width, height: 844 });
    const admin = await fixtures.createUser("admin", { name: "B2 Admin" });
    const stamp = `${Date.now().toString(36)}${width}`;
    const names = { merch: `B2${stamp} Գլխարկ լոգոյով`, filter: `B2${stamp} Յուղի ֆիլտր W 712/95` };
    await loginViaUi(page, admin.email);
    const sheet = page.locator(".product-add-sheet");
    const amount = async (sel) => Number((await sheet.locator(sel).textContent()).replace(/[^0-9]/g, ""));
    const open = async (name, category) => {
      await page.goto("/#/pricelist");
      await page.locator("#add-product-btn").click({ timeout: 15000 });
      await sheet.locator('[name="brand_pick"]').selectOption("__new");
      await sheet.locator('[name="brand"]').fill("B2 Brand");
      await sheet.locator('[name="name"]').fill(name);
      await sheet.locator('[name="category"]').selectOption(category);
    };
    const save = async (name) => {
      await sheet.locator("#pa-save").click();
      await expect(sheet).toHaveCount(0, { timeout: 15000 });
      const { rows } = await pool.query("SELECT id, unit, size_l, family, landing_cost_amd::float8 AS landing, landing_source, net_cost_amd FROM products WHERE name = $1", [name]);
      fixtures.trackRow("products", rows[0].id);
      return rows[0];
    };
    try {
      // 1. a liquid still needs its size (the rule kept for what is sold by the litre)
      await open(`${names.merch} x`, "Engine oil");
      await expect(sheet.locator("#pa-size-wrap")).toBeVisible();
      await expect(sheet.locator('[name="size"]')).toHaveAttribute("placeholder", "4");
      await sheet.locator('[name="bronze"]').fill("5000");
      await sheet.locator("#pa-save").click();
      await expect(sheet.locator("#pa-error")).toBeVisible();

      // 2. merch: no litres field at all; the purchase price alone gives the landing and the net cost
      await sheet.locator('[name="category"]').selectOption("Merch");
      await expect(sheet.locator("#pa-size-wrap")).toBeHidden();
      await sheet.locator('[name="name"]').fill(names.merch);
      await sheet.locator('[name="pack_cost_usd"]').fill("5");
      await expect.poll(() => amount("#pa-landing"), { timeout: 10000 }).toBeGreaterThan(5 * 300);
      const merchLanding = await amount("#pa-landing");
      expect(await amount("#pa-net")).toBeGreaterThan(merchLanding);
      await expect(sheet.locator("#pa-landing-note")).toBeVisible(); // an estimate, and it says so
      await expect(sheet.locator('[name="net_cost_amd"]')).toHaveCount(0); // never typed: computed (plan step C5)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await sheet.locator("#pa-landing").evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot(page, "card-merch");
      const merch = await save(names.merch);
      expect([merch.family, merch.unit, merch.size_l, merch.landing_source]).toEqual(["Merch", null, null, "estimated"]);
      expect(Math.round(merch.landing)).toBe(merchLanding);

      // 3. a filter ("Other"): the litres field is there, marked optional, and may stay empty
      await open(names.filter, "Other");
      await expect(sheet.locator("#pa-size-wrap")).toBeVisible();
      await expect(sheet.locator('[name="size"]')).toHaveAttribute("placeholder", process.env.SHOTS_LANG === "en" ? "optional" : "ըստ ցանկության");
      await sheet.locator('[name="items_per_pack"]').fill("10");
      await sheet.locator('[name="pack_netto_kg"]').fill("2.5");
      await sheet.locator('[name="pack_cost_usd"]').fill("30");
      await sheet.locator('[name="bronze"]').fill("4000");
      await expect.poll(() => amount("#pa-landing"), { timeout: 10000 }).toBeGreaterThan(3 * 300);
      const filterLanding = await amount("#pa-landing");
      const filterNet = await amount("#pa-net");
      expect(filterNet).toBeGreaterThan(filterLanding);
      await expect(sheet.locator("#pa-landing-note")).toBeHidden(); // pieces and weight known: exact
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await sheet.locator("#pa-landing").evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot(page, "card-filter");
      const filter = await save(names.filter);
      expect([filter.unit, filter.size_l, filter.landing_source, filter.net_cost_amd]).toEqual([null, null, "calculated", null]);
      expect(Math.round(filter.landing)).toBe(filterLanding);
      // the list shows the same net cost the card showed (computed at the Silver price, no litres)
      const res = await page.request.get(`/api/products/${filter.id}`);
      expect((await res.json()).net_cost_amd).toBe(filterNet);
    } finally {
      await pool.query("DELETE FROM products WHERE name = ANY($1)", [[names.merch, names.filter, `${names.merch} x`]]).catch(() => {});
    }
  });
}
