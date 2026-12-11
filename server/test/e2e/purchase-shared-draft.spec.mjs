import { test, expect, loginViaUi, newIdentityPage, pool } from "./fixtures.mjs";

// Owner, 2026-12-10: "ceo or admin and sales director work on purchases orders together ... both can work on the same draft and track
// changes from other user". The CEO saves a supplier's order as a draft; the sales director opens it from the Purchases page's Drafts
// button; a change by one shows on the other's screen with the name and old -> new, and the Changes list keeps the history.
// Owner, 2026-12-11: each sees who else has the draft open now ("Here now: <name>"), never themself.
test("shared purchase draft: Drafts button, two people on one draft, who is here now, the other's change and the history @smoke", async ({ page, browser, fixtures }) => {
  test.setTimeout(90000);
  const ceo = await fixtures.createUser("ceo");
  const director = await fixtures.createUser("sales_director");
  const tag = `PSD${Date.now().toString(36)}`;
  const oil = await fixtures.createProduct({ name: `${tag} Edge 5W-30 1L` });
  const erpId = `${tag}-ERP`;
  await pool.query("UPDATE products SET erp_product_id = $2, unit = '1L', items_per_pack = 12, stock_qty = 40, brand = 'Castrol', created_at = now() - interval '2 years' WHERE id = $1", [oil.id, erpId]);
  for (let w = 0; w < 26; w += 1) {
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, CURRENT_DATE - $3::int, $4, 14, 1)", [tag, `${tag}-${w}`, w * 7 + 1, erpId]);
  }
  const supplier = `${tag} Supplier`;
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [supplier]);
  const { rows: [inv] } = await pool.query("INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, CURRENT_DATE - 100, $2, 400, 'arrived', now() - interval '100 days') RETURNING id", [`${tag}-INV`, s.id]);
  await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 60, 3.5)", [inv.id, oil.id]);
  const shots = process.env.GB_SHOTS ?? "/tmp";
  const { context, page: other } = await newIdentityPage(browser);
  try {
    // the CEO: What to order -> the supplier's card -> Save as draft; the card is the shared draft from then on
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, ceo.email);
    await page.goto("/#/purchases/suggestions");
    const card = page.locator(".ps-supplier", { hasText: supplier });
    const line = page.locator(`.ps-line[data-line="${oil.id}"]`);
    await expect(line).toBeVisible({ timeout: 15000 });
    const boxes = Number((await line.locator(".ps-qty strong").textContent()).match(/^(\d+) boxes/)[1]);
    await card.locator("[data-share-menu]").click();
    await card.locator("[data-save-draft]").click();
    await expect(card.locator("[data-live]")).toContainText("Shared draft");

    // the sales director (full Purchases since 2026-12-10): Purchases -> Drafts -> Open
    await other.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(other, director.email);
    await other.goto("/#/purchases");
    await expect(other.locator("#pu-drafts-count")).toBeVisible({ timeout: 15000 });
    await other.locator("#pu-drafts").click();
    const row = other.locator(".pu-draft", { hasText: supplier });
    await expect(row).toContainText("Last change:");
    await other.waitForTimeout(500); // the sheet has slid in
    await other.screenshot({ path: `${shots}/purchase-drafts-sheet.png` });
    await row.locator("[data-open]").click();
    await expect(other).toHaveURL(/draft=\d+/);
    const otherLine = other.locator(`.ps-line[data-line="${oil.id}"]`);
    await expect(otherLine.locator(".ps-qty strong")).toHaveText(`${boxes} boxes`, { timeout: 15000 });
    await expect(other.locator("[data-live]")).toContainText("Shared draft");
    // the CEO already has it open: the director sees "Here now: <CEO>" on the first answer, and never their own name
    const otherHere = other.locator("[data-live] [data-live-here]");
    await expect(otherHere).toHaveText(`Here now: ${ceo.name}`, { timeout: 20000 });

    // the director adds a step: saved by itself ...
    await otherLine.locator("[data-plus]").click();
    const savedQty = async () => {
      const { rows: [d] } = await pool.query("SELECT lines FROM purchase_suggestion_drafts WHERE lower(btrim(supplier)) = lower($1)", [supplier]);
      return d.lines.find((l) => l.product_id === oil.id).qty;
    };
    await expect.poll(savedQty, { timeout: 10000 }).toBe((boxes + 5) * 12);
    await expect(other.locator("[data-live-state]")).toHaveText("saved");

    // ... and it comes onto the CEO's screen with the director's name and old -> new (asked at once when the screen is looked at again)
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(line.locator(".ps-qty strong")).toHaveText(`${boxes + 5} boxes`, { timeout: 20000 });
    await expect(line.locator(".ps-by")).toContainText(`${boxes * 12} → ${(boxes + 5) * 12}`);
    await expect(card.locator("[data-live-here]")).toHaveText(`Here now: ${director.name}`);
    await page.screenshot({ path: `${shots}/purchase-shared-draft.png` });

    // the history
    await card.locator("[data-draft-changes]").click();
    const sheet = page.locator(".ps-changes-sheet");
    await expect(sheet.locator(".ps-change")).toHaveCount(2);
    await expect(sheet.locator(".ps-change").first()).toContainText(`${boxes * 12} → ${(boxes + 5) * 12}`);
    await expect(sheet.locator(".ps-change-other")).toHaveCount(1);
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${shots}/purchase-draft-changes.png` });
    await sheet.locator(".sheet-close-x").click();

    // Armenian at 320 px: the shared-draft line and the Purchases page's two buttons fit (rule 65)
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy")); // after the fixture's own "en"
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto("/#/purchases");
    await page.reload();
    await expect(page.locator("#pu-drafts-count")).toBeVisible({ timeout: 15000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `${shots}/purchases-hy-320.png` });
    await page.locator("#pu-drafts").click();
    await page.locator(".pu-draft", { hasText: supplier }).locator("[data-open]").click();
    await expect(page.locator("[data-live]").first()).toBeVisible({ timeout: 15000 });
    // the director's screen is still open: the Armenian line names them (asked at once instead of waiting 15 s)
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(page.locator("[data-live] [data-live-here]")).toHaveText(`Հիմա այստեղ՝ ${director.name}`, { timeout: 20000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${shots}/purchase-shared-draft-hy-320.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${shots}/purchase-shared-draft-hy-390.png` });
  } finally {
    await context.close();
    await pool.query("DELETE FROM purchase_suggestion_drafts WHERE lower(btrim(supplier)) = lower($1)", [supplier]);
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [tag]);
    await pool.query("DELETE FROM purchase_invoices WHERE id = $1", [inv.id]);
    await pool.query("DELETE FROM suppliers WHERE id = $1", [s.id]);
  }
});
