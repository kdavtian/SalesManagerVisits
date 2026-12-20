import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Plan step C2 (owner 2026-12-20): a purchase arrives and its sheet says what it does to the product's moving average landed cost
// ("would move 1,000 → X" while the company switch is off); Settings > Finance turns the switch on; the product's Cost card then says
// "Purchases" with Excel's own figure beside it, and the purchase sheet says "Average: before → after". Nothing is wider than the phone.
// SHOTS_DIR=<dir> saves pictures (c2-*.png); SHOTS_LANG=hy|en (default hy with SHOTS_DIR), SHOTS_THEME=dark. Made-up names and numbers.
const shots = process.env.SHOTS_DIR || "";
const lang = shots ? process.env.SHOTS_LANG || "hy" : "en";
const theme = process.env.SHOTS_THEME || "";
const noSidewaysScroll = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".sheet")].every((el) => el.scrollWidth <= el.clientWidth + 1));
const shot = async (page, name, width) => {
  if (!shots) return;
  await page.waitForTimeout(450); // a sheet has slid in
  await page.screenshot({ path: `${shots}/c2-${name}-${lang}-${width}${theme ? `-${theme}` : ""}.png` });
};
const csrfFetch = (page, url, method, body) =>
  page.evaluate(
    async ([u, m, b]) => {
      const csrf = decodeURIComponent(document.cookie.match(/(?:^|; )csrf_token=([^;]+)/)[1]);
      const res = await fetch(u, { method: m, headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify(b) });
      return { status: res.status, body: await res.json() };
    },
    [url, method, body]
  );
const whole = (v) => Math.round(v).toLocaleString("en-US");
// "1,000 AMD → 2,800 AMD" (the currency word is the language's own)
const move = (from, to) => new RegExp(`${whole(from)}\\D*→ ${whole(to)}`);

for (const width of [390, 320]) {
  test(`@smoke Purchases C2: an arrived purchase moves the product's average landed cost; the switch in Settings; the Cost card says Purchases (${width} px)`, async ({ page, fixtures }) => {
    test.setTimeout(120_000);
    await page.addInitScript(
      ([l, th]) => {
        localStorage.setItem("fieldvisits_lang", l);
        if (th) localStorage.setItem("fieldvisits_theme", th);
      },
      [lang, theme]
    );
    await page.setViewportSize({ width, height: 844 });
    const tag = `${width}-${Date.now().toString(36)}`;
    const { rows: [saved] } = await pool.query("SELECT landing_from_purchases, landing_from_purchases_since, landing_from_purchases_by, landing_from_purchases_at FROM app_settings WHERE id = 1");
    await pool.query("UPDATE app_settings SET landing_from_purchases = false WHERE id = 1");
    const admin = await fixtures.createUser("admin", { name: `C2 ${tag} Admin` });
    // Excel's product: 20 pieces in stock at 1,000 dr landed
    const oil = await fixtures.createProduct({ name: `C2 ${tag} Շարժիչի սինթետիկ յուղ 5W-30 Long Life`, brand: "Royal", unit: "4L" });
    await pool.query("UPDATE products SET stock_qty = 20, landing_cost_amd = 1000, landing_workbook_amd = 1000, landing_source = 'workbook' WHERE id = $1", [oil.id]);
    const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [`C2 Supplier ${tag}`]);
    const supplier = `C2 Supplier ${tag}`;
    const { rows: [inv] } = await pool.query(
      "INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, created_by, status, expected_date) VALUES ($1, current_date, $2, 400, $3, 'ordered', current_date + 3) RETURNING id",
      [`C2-${tag}`, s.id, admin.id]
    );
    // 30 pieces at 10 USD x 400 = 4,000 dr each, no extra costs
    await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, brand, size_l, qty, cost_usd) VALUES ($1, $2, $3, 'Royal', 4, 30, 10)", [inv.id, oil.id, oil.name]);
    try {
      await loginViaUi(page, admin.email);
      // the warehouse counts it: it arrived
      const got = await csrfFetch(page, `/api/purchase-receiving/${inv.id}/receive`, "POST", {});
      expect(got.status).toBe(200);
      const { rows: layers } = await pool.query("SELECT stock_before::float8 AS stock, avg_before::float8 AS before, avg_after::float8 AS after, applied FROM product_cost_layers WHERE invoice_id = $1", [inv.id]);
      expect(layers).toHaveLength(1);
      expect(layers[0].applied).toBe(false); // the switch is off: counted in the shadow
      expect(layers[0].before).toBe(1000);
      const after = layers[0].after;
      expect(after).toBeCloseTo((layers[0].stock * 1000 + 30 * 4000) / (layers[0].stock + 30), 6);
      // the product cost did not move
      expect(Number((await pool.query("SELECT landing_cost_amd FROM products WHERE id = $1", [oil.id])).rows[0].landing_cost_amd)).toBe(1000);

      // the purchase sheet: "would move the average 1,000 -> X"
      await page.goto("/#/purchases");
      await page.locator(".pu-row", { hasText: supplier }).click();
      const section = page.locator("#pu-costs");
      await expect(section.locator(".pcost-line")).toHaveCount(1, { timeout: 15000 });
      await expect(section.locator('[data-pcost-ledger="posted"]')).toBeVisible();
      const avg = section.locator("[data-pcost-avg]");
      await expect(avg).toContainText(move(1000, after));
      if (lang === "en") await expect(avg).toContainText("Would move the average");
      await expect(avg).toHaveClass(/muted/);
      expect(await noSidewaysScroll(page)).toBe(true);
      await section.locator(".pcost-line").first().evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot(page, "sheet-shadow", width);
      await page.locator(".pu-sheet [data-close]").first().click();

      // Settings > Finance: the switch, what it would change, then on
      await page.goto("/#/settings?section=a-finance");
      const row = page.locator("#row-landing-from-purchases");
      await expect(row).toBeVisible({ timeout: 15000 });
      await expect(row.locator("#lfp-row-value")).not.toBeEmpty();
      await row.scrollIntoViewIfNeeded();
      await row.click();
      const toggle = page.locator("[data-lfp-toggle]");
      await expect(toggle).toHaveAttribute("aria-checked", "false");
      await expect(page.locator(".lfp-row", { hasText: oil.name })).toContainText(move(1000, after));
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, "settings-off", width);
      // the intro is two short lines on a phone; the formula is behind the "?" (review of C2)
      const lines = await page.locator(".lfp-intro").evaluate((el) => {
        const lh = parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.2;
        return Math.round(el.getBoundingClientRect().height / lh);
      });
      expect(lines, "two lines at most").toBeLessThanOrEqual(2);
      await page.locator("[data-lfp-how]").click();
      const how = page.locator(".info-popup");
      await expect(how).toBeVisible();
      await expect(how).toContainText("×");
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, "settings-how", width);
      await how.locator('[data-action="close"]').click();
      await expect(how).toHaveCount(0);
      await toggle.click();
      const confirm = page.locator(".exs-confirm");
      await expect(confirm).toBeVisible();
      await shot(page, "settings-confirm", width);
      await confirm.locator("#lfp-go").click();
      await expect(confirm).toHaveCount(0);
      await expect(page.locator("[data-lfp-toggle]")).toHaveAttribute("aria-checked", "true");
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, "settings-on", width);
      const { rows: [p] } = await pool.query("SELECT landing_cost_amd::float8 AS landing, landing_source, landing_workbook_amd::float8 AS workbook FROM products WHERE id = $1", [oil.id]);
      expect(p).toEqual({ landing: Math.round(after), landing_source: "purchases", workbook: 1000 });

      // the product's Cost card: "Purchases", Excel's figure beside
      await page.goto(`/#/product/${oil.id}`);
      const card = page.locator(".pcost-card");
      await expect(card).toBeVisible({ timeout: 15000 });
      await expect(card.locator(".pcost-chip")).toHaveText(lang === "en" ? "Purchases" : /.+/);
      await expect(card.locator(".pcost-amount")).toContainText(whole(after));
      await expect(card.locator("[data-pcost-excel]")).toContainText("1,000");
      expect(await noSidewaysScroll(page)).toBe(true);
      await card.scrollIntoViewIfNeeded();
      await shot(page, "card", width);

      // the purchase sheet now says it moved the average
      await page.goto("/#/purchases");
      await page.locator(".pu-row", { hasText: supplier }).click();
      await expect(section.locator('[data-pcost-ledger="posted"]')).toBeVisible({ timeout: 15000 });
      await expect(section.locator("[data-pcost-avg]")).toContainText(move(1000, after));
      await expect(section.locator("[data-pcost-avg]")).not.toHaveClass(/muted/);
      if (lang === "en") await expect(section.locator("[data-pcost-avg]")).toContainText("Average:");
      expect(await noSidewaysScroll(page)).toBe(true);
      await section.locator(".pcost-line").first().evaluate((el) => el.scrollIntoView({ block: "center" }));
      await shot(page, "sheet-on", width);
    } finally {
      // the switch back as it was (off puts every product back to Excel / the formula)
      if (!saved.landing_from_purchases) await csrfFetch(page, "/api/settings/landing-from-purchases", "PUT", { on: false }).catch(() => {});
      await pool.query("UPDATE app_settings SET landing_from_purchases = $1, landing_from_purchases_since = $2, landing_from_purchases_by = $3, landing_from_purchases_at = $4 WHERE id = 1", [
        saved.landing_from_purchases, saved.landing_from_purchases_since, saved.landing_from_purchases_by, saved.landing_from_purchases_at,
      ]);
      await pool.query("DELETE FROM purchase_invoices WHERE id = $1", [inv.id]);
      await pool.query("DELETE FROM purchase_log WHERE invoice_id = $1", [inv.id]);
      await pool.query("DELETE FROM suppliers WHERE id = $1", [s.id]);
    }
  });
}
