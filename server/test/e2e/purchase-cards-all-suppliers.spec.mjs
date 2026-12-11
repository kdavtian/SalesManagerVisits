import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-11 (idea 4 of the product-cards report): one card per product across ALL suppliers. The 1 L of an oil is bought from one
// supplier and its 4 L from another: apart they are two cards (one in each supplier card); "All together" makes them one card with each
// size's supplier on it, and the supplier cards keep their heads (totals, Create) under the products. A + on a size counts in ITS supplier.
test("@smoke purchases, product cards with all suppliers together: one card, each size's supplier, the order counted per supplier", async ({ page, fixtures }) => {
  test.setTimeout(90000);
  const ceo = await fixtures.createUser("ceo");
  const tag = `PCA${Date.now().toString(36)}`;
  const one = await fixtures.createProduct({ name: `${tag} Magnatec 10W-40 1L` });
  const four = await fixtures.createProduct({ name: `${tag} Magnatec 10W-40 4L` });
  const set = (p, erp, unit, items, kg, size) =>
    pool.query("UPDATE products SET erp_product_id = $2, unit = $3, items_per_pack = $4, pack_netto_kg = $5, size_l = $6, stock_qty = 10, brand = 'Castrol', created_at = now() - interval '2 years' WHERE id = $1", [p.id, erp, unit, items, kg, size]);
  await set(one, `${tag}-1`, "1L", 12, 10.8, 1);
  await set(four, `${tag}-4`, "4L", 4, 14.4, 4);
  await pool.query("UPDATE products SET stock_qty = 60 WHERE id = $1", [four.id]); // the 4 L lasts past the arrival (not urgent, still to order), the 1 L does not
  for (let w = 0; w < 30; w += 1) {
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, CURRENT_DATE - $3::int, $4, 12, 1)", [tag, `${tag}-a${w}`, w * 7 + 1, `${tag}-1`]);
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, CURRENT_DATE - $3::int, $4, 8, 1)", [tag, `${tag}-b${w}`, w * 7 + 1, `${tag}-4`]);
  }
  const supA = `${tag} North`;
  const supB = `${tag} South`;
  const ids = [];
  const invs = [];
  for (const [name, product, cost] of [[supA, one, 3.5], [supB, four, 12]]) {
    const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [name]);
    ids.push(s.id);
    const { rows: [inv] } = await pool.query("INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, CURRENT_DATE - 100, $2, 400, 'arrived', now() - interval '100 days') RETURNING id", [`${tag}-${s.id}`, s.id]);
    invs.push(inv.id);
    await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 60, $3)", [inv.id, product.id, cost]);
  }
  const shots = process.env.GB_SHOTS ?? "/tmp";
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.setItem("fieldvisits_ps_view", "cards"));
    await loginViaUi(page, ceo.email);
    await page.goto("/#/purchases/suggestions");
    const cards = page.locator(".pc-card", { hasText: `${tag} Magnatec 10W-40` });
    // apart (the default): one card in each supplier's card
    await expect(cards).toHaveCount(2, { timeout: 15000 });
    await expect(page.locator(".ps-supplier", { hasText: supA }).locator(".pc-card")).toHaveCount(1);
    // all together: one card with both sizes, each with its supplier
    await page.locator('#ps-group [data-group-mode="all"]').click();
    await expect(cards).toHaveCount(1);
    const card = cards.first();
    await expect(card.locator(".pc-size")).toHaveCount(2);
    await expect(card.locator(".pc-suppliers")).toContainText(supA);
    await expect(card.locator(".pc-suppliers")).toContainText(supB);
    await expect(card.locator(`.pc-size[data-line="${one.id}"] .pc-size-supplier`)).toHaveText(supA);
    await expect(card.locator(`.pc-size[data-line="${four.id}"] .pc-size-supplier`)).toHaveText(supB);
    // the supplier cards stay under the products, with their totals and Create, but without the products again
    const headA = page.locator(".ps-supplier", { hasText: supA });
    const headB = page.locator(".ps-supplier", { hasText: supB });
    await expect(headA.locator("[data-create]")).toBeVisible();
    await expect(headA.locator(".pc-card, .ps-line")).toHaveCount(0);
    // + on the 4 L counts in the South order only
    const totalsA = await headA.locator(".ps-totals").textContent();
    const totalsB = await headB.locator(".ps-totals").textContent();
    await card.locator(`.pc-size[data-line="${four.id}"] [data-plus]`).click();
    await expect(headB.locator(".ps-totals")).not.toHaveText(totalsB);
    await expect(headA.locator(".ps-totals")).toHaveText(totalsA);
    await card.screenshot({ path: `${shots}/purchase-cards-all-390.png` });
    // "only urgent": the product stays whole (its 1 L is urgent) and the South card, whose 4 L is on it, stays to be ordered (review 2026-12-11)
    await expect(card.locator(`.pc-size[data-line="${four.id}"] .badge-danger`)).toHaveCount(0); // South has nothing urgent
    await expect(card.locator(`.pc-size[data-line="${one.id}"] .badge-danger`)).toHaveCount(1);
    await page.locator("#ps-urgent").click();
    await expect(cards).toHaveCount(1);
    await expect(card.locator(".pc-size")).toHaveCount(2);
    await expect(headB.locator("[data-create]")).toBeVisible();
    await page.locator("#ps-urgent").click();
    // remembered; Armenian at 320 px has no sideways scroll
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await page.setViewportSize({ width: 320, height: 700 });
    await page.reload();
    await expect(page.locator(".pc-card", { hasText: `${tag} Magnatec 10W-40` })).toHaveCount(1, { timeout: 15000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.locator(".pc-card", { hasText: `${tag} Magnatec 10W-40` }).screenshot({ path: `${shots}/purchase-cards-all-hy-320.png` });
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [tag]);
    await pool.query("DELETE FROM purchase_invoices WHERE id = ANY($1)", [invs]);
    await pool.query("DELETE FROM suppliers WHERE id = ANY($1)", [ids]);
  }
});
