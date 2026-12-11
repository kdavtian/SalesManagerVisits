import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-10: "2 view versions for mobile: current one, and product by product (large scrollable cards) ... card should merge
// sizes and include all: 1l, 4l, ..208l ... Can write purchase price directly there." The 1 L and the 4 L of one oil are ONE card with
// its stock in litres and pieces, the six closed months, the order and its cost with customs; a price typed on the card is the order's
// price (and is kept by the shared draft); the view is remembered on the phone.
test("@smoke purchases, product by product: sizes in one card, months, price typed on the card, landing cost, remembered view", async ({ page, fixtures }) => {
  test.setTimeout(90000);
  const ceo = await fixtures.createUser("ceo");
  const tag = `PPC${Date.now().toString(36)}`;
  const one = await fixtures.createProduct({ name: `${tag} Edge 5W-30 1L` });
  const four = await fixtures.createProduct({ name: `${tag} Edge 5W-30 4L` });
  const set = (p, erp, unit, items, kg, size) =>
    pool.query("UPDATE products SET erp_product_id = $2, unit = $3, items_per_pack = $4, pack_netto_kg = $5, size_l = $6, stock_qty = 40, brand = 'Castrol', created_at = now() - interval '2 years' WHERE id = $1", [p.id, erp, unit, items, kg, size]);
  await set(one, `${tag}-1`, "1L", 12, 10.8, 1);
  await set(four, `${tag}-4`, "4L", 4, 14.4, 4);
  for (let w = 0; w < 40; w += 1) {
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, CURRENT_DATE - $3::int, $4, 14, 1)", [tag, `${tag}-a${w}`, w * 7 + 1, `${tag}-1`]);
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, CURRENT_DATE - $3::int, $4, 6, 1)", [tag, `${tag}-b${w}`, w * 7 + 1, `${tag}-4`]);
  }
  const supplier = `${tag} Supplier`;
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [supplier]);
  const { rows: [inv] } = await pool.query("INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, CURRENT_DATE - 100, $2, 400, 'arrived', now() - interval '100 days') RETURNING id", [`${tag}-1`, s.id]);
  await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 60, 3.5), ($1, $3, 'y', 40, 12)", [inv.id, one.id, four.id]);
  const shots = process.env.GB_SHOTS ?? "/tmp";
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, ceo.email);
    await page.goto("/#/purchases/suggestions");
    await expect(page.locator(`.ps-line[data-line="${one.id}"]`)).toBeVisible({ timeout: 15000 });
    // the list is the default; "By product" turns the supplier's rows into one card for the oil with both sizes
    await page.locator('#ps-view [data-view="cards"]').click();
    const card = page.locator(".pc-card", { hasText: `${tag} Edge 5W-30` });
    await expect(card).toHaveCount(1);
    await expect(card.locator(".pc-size")).toHaveCount(2);
    await expect(card.locator(".pc-size").first()).toContainText("1 L");
    await expect(card.locator(".pc-size").nth(1)).toContainText("4 L");
    // stock: 40 x 1 L + 40 x 4 L = 200 L in 80 pieces; six closed months drawn
    await expect(card.locator(".pc-grid .pc-cell").first()).toContainText("200 L");
    await expect(card.locator(".pc-grid .pc-cell").first()).toContainText("80 pcs");
    await expect(card.locator(".pc-month")).toHaveCount(6);
    await expect(card).toContainText("Sold, 12 months");
    await expect(card).toContainText("Bought, 12 months");
    // the months of the card are the data's: litres of both sizes of a whole month (14 x 1 + 6 x 4 = 38 L a week)
    const months = (await card.locator(".pc-month-val").allTextContents()).map((x) => Number(x.replace(/,/g, "")));
    expect(months.every((m) => m >= 38 * 4 && m <= 38 * 5)).toBe(true);
    // sales per: a month by default; "a year" is 12 times as much
    await expect(page.locator("#ps-per")).toBeVisible();
    const avgCell = card.locator(".pc-grid .pc-cell").nth(2);
    const perMonth = Number((await avgCell.locator("strong").textContent()).replace(/[^\d.]/g, ""));
    await page.locator('#ps-per [data-per="year"]').click();
    const perYear = Number((await page.locator(".pc-card", { hasText: `${tag} Edge 5W-30` }).locator(".pc-grid .pc-cell").nth(2).locator("strong").textContent()).replace(/[^\d.]/g, ""));
    expect(Math.abs(perYear / perMonth - 12)).toBeLessThan(0.2);
    await page.locator('#ps-per [data-per="month"]').click();
    // the price typed on the card is the order's price: the line's dollars and the cost with customs follow
    const row = page.locator(`.pc-size[data-line="${one.id}"]`);
    await expect(row.locator("[data-price]")).toHaveValue("3.5");
    const pieces = Number((await row.locator(".pc-size-money").textContent()).match(/([\d,]+) pcs/)[1].replace(/,/g, ""));
    expect(pieces).toBeGreaterThan(0);
    await row.locator("[data-price]").fill("4");
    // the next size's price is tapped straight away: the tap lands (the card is not rebuilt under the finger) and the first price is taken
    await page.locator(`.pc-size[data-line="${four.id}"] [data-price]`).click();
    await expect(page.locator(`.pc-size[data-line="${four.id}"] [data-price]`)).toBeFocused();
    await expect(page.locator(`.pc-size[data-line="${one.id}"] .pc-size-money`)).toContainText(`${(pieces * 4).toLocaleString("en-US")}$`);
    const total = page.locator(".pc-card", { hasText: `${tag} Edge 5W-30` }).locator(".pc-total");
    await expect(total).toContainText("Cost with customs");
    const landing = Number((await total.locator("div").nth(1).locator("strong").textContent()).replace(/[^\d]/g, ""));
    const orderUsd = Number((await total.locator("div").first().locator("strong").textContent()).match(/([\d,]+)\$/)[1].replace(/,/g, ""));
    expect(landing).toBeGreaterThan(orderUsd * 380); // more than the supplier's money in AMD: freight, customs and taxes are in it
    // "Why this quantity" folds out under the size with the sum behind the suggestion and the product's page
    const why = page.locator(`.pc-size[data-line="${one.id}"] [data-why]`);
    await why.locator("summary").click();
    await expect(why.locator(".ps-why")).toContainText(`= ${pieces.toLocaleString("en-US")} pcs`);
    await expect(why.locator(`a[href="#/product/${one.id}"]`)).toBeVisible();
    // + adds a step on the card, as in the list
    await page.locator(`.pc-size[data-line="${one.id}"] [data-plus]`).click();
    await expect(page.locator(`.pc-size[data-line="${one.id}"] .pc-size-money`)).toContainText(`${(pieces + 60).toLocaleString("en-US")} pcs`);
    // ... and the card redrawn by + keeps it unfolded
    await expect(page.locator(`.pc-size[data-line="${one.id}"] [data-why]`)).toHaveAttribute("open", "");
    await page.locator(".pc-card", { hasText: `${tag} Edge 5W-30` }).screenshot({ path: `${shots}/purchase-product-card-390.png` });
    // saved as the shared draft with the typed price; the price typed afterwards saves by itself
    const sup = page.locator(".ps-supplier", { hasText: supplier });
    await sup.locator("[data-share-menu]").click();
    await sup.locator("[data-save-draft]").click();
    await expect(sup.locator("[data-live]")).toContainText("Shared draft");
    const savedPrice = async () => {
      const { rows: [d] } = await pool.query("SELECT lines FROM purchase_suggestion_drafts WHERE lower(btrim(supplier)) = lower($1)", [supplier]);
      return d?.lines.find((l) => l.product_id === one.id)?.cost_usd ?? null;
    };
    expect(await savedPrice()).toBe(4);
    await page.locator(`.pc-size[data-line="${one.id}"] [data-price]`).fill("4.25");
    await page.locator(`.pc-size[data-line="${one.id}"] [data-price]`).blur();
    await expect.poll(savedPrice, { timeout: 10000 }).toBe(4.25);
    // an empty price is not a price: the one before stays
    await page.locator(`.pc-size[data-line="${one.id}"] [data-price]`).fill("");
    await page.locator(`.pc-size[data-line="${one.id}"] [data-price]`).blur();
    await expect(page.locator(`.pc-size[data-line="${one.id}"] [data-price]`)).toHaveValue("4.25");
    // the view is remembered; Armenian at 320 px has no sideways scroll
    await page.reload();
    await expect(page.locator(".pc-card", { hasText: `${tag} Edge 5W-30` })).toBeVisible({ timeout: 15000 });
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy")); // after the fixture's own "en"
    await page.setViewportSize({ width: 320, height: 700 });
    await page.reload();
    const hy = page.locator(".pc-card", { hasText: `${tag} Edge 5W-30` });
    await expect(hy).toBeVisible({ timeout: 15000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const box = await hy.locator("[data-price]").first().boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(44);
    // the unfolded "why" in Armenian at 320 px: still no sideways scroll
    await hy.locator("[data-why] summary").first().click();
    await expect(hy.locator("[data-why] .ps-why").first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await hy.screenshot({ path: `${shots}/purchase-product-card-hy-320.png` });
    await page.screenshot({ path: `${shots}/purchase-product-view-hy-320.png` });
  } finally {
    await pool.query("DELETE FROM purchase_suggestion_drafts WHERE lower(btrim(supplier)) = lower($1)", [supplier]);
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [tag]);
    await pool.query("DELETE FROM purchase_invoices WHERE id = $1", [inv.id]);
    await pool.query("DELETE FROM suppliers WHERE id = $1", [s.id]);
  }
});
