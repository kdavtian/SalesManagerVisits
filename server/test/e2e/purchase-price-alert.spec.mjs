import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// No service worker here (the pattern of iphone.spec / orders-idb-hang): this test reloads several times, and in WebKit a reload while the
// worker's first install is still running starts a second install that waits, which the app rightly shows as "update available" -- its
// overlay then covered Apply (red e2e (iphone webkit) on main 2026-12-10/11). The worker's update path has its own test (pwa-update.spec).
test.use({ serviceWorkers: "block" });

// Owner, 2026-12-10: "alert all changes, both up and down". A new purchase invoice with another USD price per piece than the last one paid
// marks the invoice and adds a "Price changes" button to Purchases; a card shows old -> new price, landing cost, Silver margin before /
// after and the Silver price that keeps the old margin, applied with two taps (a price-list change never on a stray tap).
test("@smoke @iphone purchase price change: the invoice is marked, the card shows the figures, the suggested Silver price is applied", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const tag = `PPC${Date.now().toString(36)}`;
  const supplier = `${tag} Supplier`;
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [supplier]);
  const product = await fixtures.createProduct({ name: `${tag} Magnatec 1L` });
  await pool.query("UPDATE products SET unit = '1L', size_l = 1, brand = 'Castrol', landing_cost_amd = 5000, silver_price_amd = 7000 WHERE id = $1", [product.id]);
  // the last price paid: $2.00 a piece, 20 days ago
  const { rows: [old] } = await pool.query(
    "INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, CURRENT_DATE - 20, $2, 385, 'arrived', now()) RETURNING id",
    [`${tag}-1`, s.id]
  );
  await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 10, 2)", [old.id, product.id]);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, admin.email);
    await page.goto("/#/purchases");
    await expect(page.locator("#pu-new")).toBeVisible();
    // the new invoice at $1.80 a piece, saved as the form saves it
    const saved = await page.evaluate(
      ([name, pid, no]) => import("/js/api.js").then(({ api }) => api.savePurchase(null, { invoice_no: no, invoice_date: new Date().toISOString().slice(0, 10), supplier_name: name, usd_rate: 385, status: "arrived", lines: [{ product_id: pid, qty: 10, cost_usd: 1.8 }] })),
      [supplier, product.id, `${tag}-2`]
    );
    // the Home Purchases tile shows the open changes (owner 2026-12-10, idea 1)
    await page.goto("/#/dashboard");
    await page.reload(); // the badges come with the app's start (and its 60 s poll), as every Home tile's
    await expect(page.locator("#qa-purchases-badge")).toHaveText(/^[1-9]\d*\+?$/, { timeout: 15000 });
    await page.goto("/#/purchases");
    await page.reload();
    // the invoice row is marked, and the button above the list opens the open changes
    const row = page.locator(".pu-row", { hasText: supplier }).filter({ hasText: `${tag}-2` });
    await expect(row.locator(".badge-warning", { hasText: "Price changed" })).toBeVisible();
    await page.locator("#pu-prices-open").click();
    const card = page.locator(".ppc-card", { hasText: product.name });
    await expect(card).toBeVisible();
    await expect(card).toContainText("$2.00 → $1.80");
    await expect(card.locator(".ppc-end")).toContainText("-10 %");
    await card.locator(".ppc-open").click(); // a short row; a tap opens the figures and the buttons
    await expect(card).toContainText("5,000 AMD → 4,500 AMD");
    await expect(card).toContainText("28.6 % → 35.7 %");
    await expect(card).toContainText("7,000 AMD → 6,300 AMD");
    const apply = card.locator("[data-apply]");
    const box = await apply.boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(44);
    // first tap arms, the second applies
    await apply.click();
    await expect(apply).toHaveText("Apply 6,300 AMD?");
    const { rows: [mid] } = await pool.query("SELECT silver_price_amd FROM products WHERE id = $1", [product.id]);
    expect(Number(mid.silver_price_amd)).toBe(7000);
    await apply.click();
    const done = page.locator(".ppc-card", { hasText: product.name });
    await expect(done.locator(".ppc-ok")).toContainText("Silver set to 6,300 AMD");
    const { rows: [after] } = await pool.query("SELECT silver_price_amd FROM products WHERE id = $1", [product.id]);
    expect(Number(after.silver_price_amd)).toBe(6300);
    // the notification's link opens the invoice's changes, now handled
    // one fresh load of the link, as a tap on the notification (a hash change + reload would race the app removing the link)
    await page.goto("about:blank");
    await page.goto(`/#/purchases?prices=${saved.id}`);
    await expect(page.locator(".ppc-sheet .ppc-card", { hasText: product.name }).locator(".ppc-ok")).toContainText("Silver set to 6,300 AMD");
    await expect(page.locator(".ppc-sheet [data-apply]")).toHaveCount(0);
    await expect(page.locator(".ppc-sheet")).toHaveCount(1); // the screen drawn twice at start-up never stacks two sheets
    // closed: the link leaves the address (a reload does not open it again)
    await page.locator(".ppc-sheet [data-close]").click();
    await expect(page).toHaveURL(/#\/purchases$/);
  } finally {
    await pool.query("DELETE FROM notifications WHERE type = 'purchase_price_change' AND title LIKE $1", [`%${tag}%`]);
    await pool.query("DELETE FROM product_price_history WHERE product_id = $1", [product.id]);
    await pool.query("DELETE FROM purchase_invoices WHERE supplier_id = $1", [s.id]);
    await pool.query("DELETE FROM suppliers WHERE id = $1", [s.id]);
  }
});
