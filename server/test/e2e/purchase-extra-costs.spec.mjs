import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Plan step C1 (owner 2026-12-20): the accountant types an extra cost on a purchase (freight in USD, the invoice's rate offered) and sees the
// landed cost per piece: supplier price + its share. The shares add up to the typed total; nothing is wider than the phone.
// SHOTS_DIR=<dir> saves pictures (c1-*.png); SHOTS_LANG=hy|en (default hy with SHOTS_DIR), SHOTS_THEME=dark. Made-up names and numbers.
const shots = process.env.SHOTS_DIR || "";
const lang = shots ? process.env.SHOTS_LANG || "hy" : "en";
const theme = process.env.SHOTS_THEME || "";
const noSidewaysScroll = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".sheet")].every((el) => el.scrollWidth <= el.clientWidth + 1));

async function seedPurchase(fixtures, tag) {
  const oil = await fixtures.createProduct({ name: `C1 ${tag} Շարժիչի սինթետիկ յուղ 5W-30`, brand: "Royal", unit: "4L" });
  const drum = await fixtures.createProduct({ name: `C1 ${tag} Hydraulic oil drum`, brand: "Royal", unit: "208L" });
  const stand = await fixtures.createProduct({ name: `C1 ${tag} Display stand`, brand: "Royal", unit: "pcs" });
  await pool.query("UPDATE products SET pack_netto_kg = 15.2, items_per_pack = 4, size_l = 4 WHERE id = $1", [oil.id]);
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [`C1 Supplier ${tag}`]);
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Yerevan" });
  const { rows: [inv] } = await pool.query(
    "INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, $2, $3, 400, 'arrived', now()) RETURNING id",
    [`C1-${tag}`, today, s.id]
  );
  await pool.query(
    `INSERT INTO purchase_lines (invoice_id, product_id, product_name, brand, size_l, qty, cost_usd)
     VALUES ($1, $2, $3, 'Royal', 4, 100, 12.5), ($1, $4, $5, 'Royal', 208, 2, 700), ($1, $6, $7, 'Royal', NULL, 1, 50)`,
    [inv.id, oil.id, oil.name, drum.id, drum.name, stand.id, stand.name]
  );
  return { supplierId: s.id, invoiceId: inv.id, supplier: `C1 Supplier ${tag}` };
}

for (const width of [390, 320]) {
  test(`@smoke Purchases: an extra cost is typed on a purchase and the landed cost per piece follows (${width} px)`, async ({ page, browser, fixtures }) => {
    test.setTimeout(90_000);
    await page.addInitScript(
      ([l, th]) => {
        localStorage.setItem("fieldvisits_lang", l);
        if (th) localStorage.setItem("fieldvisits_theme", th);
      },
      [lang, theme]
    );
    await page.setViewportSize({ width, height: 844 });
    const tag = `${width}-${Date.now().toString(36)}`;
    const acc = await fixtures.createUser("accountant");
    const { supplierId, invoiceId, supplier } = await seedPurchase(fixtures, tag);
    try {
      await loginViaUi(page, acc.email);
      await page.goto("/#/purchases");
      await page.locator(".pu-row", { hasText: supplier }).click();
      const section = page.locator("#pu-costs");
      await expect(section.locator("[data-pcost-add]")).toBeVisible({ timeout: 15000 });
      await expect(section.locator(".pcost-line")).toHaveCount(3);
      await section.locator("[data-pcost-add]").click();
      const sheet = page.locator(".pcost-sheet");
      // the invoice's USD rate is offered for a USD cost; freight is shared by weight by default
      await sheet.locator('[data-kind="freight"]').click();
      await expect(sheet.locator('[data-dist="weight"]')).toHaveAttribute("aria-checked", "true");
      await sheet.locator("#pcost-amount").fill("1500");
      await sheet.locator('[data-cur="USD"]').click();
      await expect(sheet.locator("#pcost-rate")).toHaveValue("400");
      await expect(sheet.locator("#pcost-amd")).toContainText("600,000");
      await page.waitForTimeout(400); // the sheet has slid in
      if (shots) await page.screenshot({ path: `${shots}/c1-sheet-${lang}-${width}${theme ? `-${theme}` : ""}.png` });
      expect(await noSidewaysScroll(page)).toBe(true);
      await sheet.locator("[data-save]").click();
      await expect(sheet).toHaveCount(0);
      await expect(section.locator("[data-cost]")).toHaveCount(1);
      // saved as typed
      const { rows: [c] } = await pool.query("SELECT kind, amount::float8 AS amount, currency, rate::float8 AS rate, distribution FROM purchase_costs WHERE invoice_id = $1", [invoiceId]);
      expect(c).toEqual({ kind: "freight", amount: 1500, currency: "USD", rate: 400, distribution: "weight" });
      // the stand has no weight: its share of the freight is taken by value, said loudly (review 2026-12-20)
      await expect(section.locator(".pcost-warn")).toContainText(lang === "hy" ? "քաշ չունի" : "no weight");
      // an AMD amount typed with a thousands comma is 150,000 dr (review 2026-12-20: it was saved as 150); the echo shows it before saving
      await section.locator("[data-pcost-add]").click();
      await sheet.locator('[data-kind="unloading"]').click();
      await sheet.locator("#pcost-amount").fill("150,000");
      await expect(sheet.locator("#pcost-amd")).toContainText("150,000");
      await sheet.locator("[data-save]").click();
      await expect(sheet).toHaveCount(0);
      await expect(section.locator("[data-cost]")).toHaveCount(2);
      expect(Number((await pool.query("SELECT amount FROM purchase_costs WHERE invoice_id = $1 AND kind = 'unloading'", [invoiceId])).rows[0].amount)).toBe(150000);
      const lines = section.locator(".pcost-line");
      await expect(lines.filter({ hasText: "Hydraulic" })).toContainText(lang === "hy" ? "մոտավոր" : "estimated");
      await lines.first().locator("summary").click();
      await expect(section.locator(".pcost-parts").first()).toBeVisible();
      const preview = await page.evaluate(async (id) => (await fetch(`/api/purchases/${id}/landed-preview`)).json(), invoiceId);
      for (const c of preview.costs) expect(preview.lines.reduce((a, l) => a + l.shares[c.id], 0)).toBe(c.amount_amd);
      expect(preview.costs[0].amount_amd).toBe(600000);
      const oilLine = preview.lines.find((l) => l.qty === 100);
      expect(oilLine.landed_unit_amd).toBeCloseTo(5000 + oilLine.extra_amd / 100, 2);
      await expect(lines.first().locator(".pcost-line-landed")).toContainText(Math.round(oilLine.landed_unit_amd).toLocaleString("en-US"));
      expect(await noSidewaysScroll(page)).toBe(true);
      if (shots) {
        await section.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${shots}/c1-${lang}-${width}${theme ? `-${theme}` : ""}.png` });
      }
      // a long amount ("1,000,000 USD × 403.27") goes under the name, nothing is wider than the phone (review 2026-12-20)
      await pool.query("INSERT INTO purchase_costs (invoice_id, kind, amount, currency, rate, distribution) VALUES ($1, 'certificates', 1000000, 'USD', 403.27, 'value')", [invoiceId]);
      await page.locator(".pu-sheet [data-close]").first().click();
      await page.locator(".pu-row", { hasText: supplier }).click();
      await expect(section.locator("[data-cost]")).toHaveCount(3, { timeout: 15000 });
      expect(await noSidewaysScroll(page)).toBe(true);
      if (shots) {
        await section.locator("[data-cost]").last().scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${shots}/c1-long-${lang}-${width}${theme ? `-${theme}` : ""}.png` });
      }
      // the history of the purchase says who added it
      await expect(page.locator("[data-pu-log]")).toContainText(lang === "hy" ? "ավելացրեց ծախս" : "added a cost");

      // a sales director reads the costs, but has no Add button
      const ctx = await browser.newContext({ viewport: { width, height: 844 } });
      const other = await ctx.newPage();
      try {
        await other.addInitScript((l) => localStorage.setItem("fieldvisits_lang", l), lang);
        const director = await fixtures.createUser("sales_director");
        await loginViaUi(other, director.email);
        await other.goto("/#/purchases");
        await other.locator(".pu-row", { hasText: supplier }).click();
        await expect(other.locator("#pu-costs [data-cost], #pu-costs .pcost-row").first()).toBeVisible({ timeout: 15000 });
        await expect(other.locator("#pu-costs [data-pcost-add]")).toHaveCount(0);
      } finally {
        await ctx.close();
      }
    } finally {
      await pool.query("DELETE FROM purchase_invoices WHERE id = $1", [invoiceId]);
      await pool.query("DELETE FROM purchase_log WHERE invoice_id = $1", [invoiceId]);
      await pool.query("DELETE FROM suppliers WHERE id = $1", [supplierId]);
    }
  });
}
