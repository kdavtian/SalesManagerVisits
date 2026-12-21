import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Plan step C3 (owner 2026-12-20): the product's Cost card opens "How this cost was built": the cost in use, the purchases' average
// ("would be ... not used yet" while the company switch is off; Excel's figure beside it once on), the opening, one card per receipt in the
// order the goods came in (a receipt without its USD rate: pieces only), the purchase link, the average's changes folded. One card per
// receipt, nothing wider than the phone. 320 px runs in Armenian, 390 px in English and dark mode. SHOTS_DIR=<dir> saves pictures
// (c3-*.png). Made-up names and numbers.
const shots = process.env.SHOTS_DIR || "";
const noSidewaysScroll = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".sheet")].every((el) => el.scrollWidth <= el.clientWidth + 1));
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

for (const [width, lang, theme] of [[390, "en", "dark"], [320, "hy", ""]]) {
  test(`@smoke Cost card C3: "How this cost was built", receipts as cards, shadow then on (${width} px, ${lang}${theme ? `, ${theme}` : ""})`, async ({ page, fixtures }) => {
    test.setTimeout(120_000);
    await page.addInitScript(
      ([l, th]) => {
        localStorage.setItem("fieldvisits_lang", l);
        if (th) localStorage.setItem("fieldvisits_theme", th);
      },
      [lang, theme]
    );
    await page.setViewportSize({ width, height: 844 });
    const shot = async (name) => {
      if (!shots) return;
      await page.waitForTimeout(450); // the sheet has slid in
      await page.screenshot({ path: `${shots}/c3-${name}-${lang}-${width}${theme ? `-${theme}` : ""}.png` });
    };
    const tag = `${width}-${Date.now().toString(36)}`;
    const { rows: [saved] } = await pool.query("SELECT landing_from_purchases, landing_from_purchases_since, landing_from_purchases_by, landing_from_purchases_at FROM app_settings WHERE id = 1");
    await pool.query("UPDATE app_settings SET landing_from_purchases = false WHERE id = 1");
    const admin = await fixtures.createUser("admin", { name: `C3 ${tag} Admin` });
    const oil = await fixtures.createProduct({ name: `C3 ${tag} Շարժիչի սինթետիկ յուղ 5W-30 Long Life`, brand: "Royal", unit: "4L" });
    await pool.query("UPDATE products SET stock_qty = 20, landing_cost_amd = 1000, landing_workbook_amd = 1000, landing_source = 'workbook' WHERE id = $1", [oil.id]);
    const supplier = `C3 Supplier ${tag} Մատակարար ՍՊԸ`;
    const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [supplier]);
    const invoice = async (no, rate, qty, usd) => {
      const { rows: [inv] } = await pool.query(
        "INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, created_by, status, expected_date) VALUES ($1, current_date, $2, $3, $4, 'ordered', current_date + 3) RETURNING id",
        [no, s.id, rate, admin.id]
      );
      await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, brand, size_l, qty, cost_usd) VALUES ($1, $2, $3, 'Royal', 4, $4, $5)", [inv.id, oil.id, oil.name, qty, usd]);
      return inv.id;
    };
    // A: 30 pieces at 10 USD x 400 = 4,000 dr, + 15,000 dr freight; B: 12 pieces, no USD rate yet
    const a = await invoice(`C3-A-${tag}`, 400, 30, 10);
    const b = await invoice(`C3-B-${tag}`, null, 12, 9);
    try {
      await loginViaUi(page, admin.email);
      expect((await csrfFetch(page, `/api/purchases/${a}/costs`, "POST", { kind: "freight", amount: 15000, currency: "AMD", distribution: "qty" })).status).toBe(201);
      expect((await csrfFetch(page, `/api/purchase-receiving/${a}/receive`, "POST", {})).status).toBe(200);
      expect((await csrfFetch(page, `/api/purchase-receiving/${b}/receive`, "POST", {})).status).toBe(200);
      const { rows: layers } = await pool.query(
        "SELECT invoice_id, landed_unit_amd::float8 AS landed, avg_after::float8 AS after FROM product_cost_layers WHERE product_id = $1 ORDER BY posted_on, arrived_at, seq, line_no",
        [oil.id]
      );
      expect(layers.map((l) => l.invoice_id)).toEqual([a, b]);
      expect(layers[0].landed).toBeCloseTo(4500, 6);
      expect(layers[1].landed).toBeNull();
      const avg = layers[0].after;

      // the Cost card: "How this cost was built" under the figure
      await page.goto(`/#/product/${oil.id}`);
      const card = page.locator(".pcost-card");
      await expect(card).toBeVisible({ timeout: 15000 });
      const open = card.locator("[data-pcost-built]");
      await expect(open).toBeVisible();
      expect((await open.boundingBox()).height).toBeGreaterThanOrEqual(44);
      await card.scrollIntoViewIfNeeded();
      await shot("card");
      await open.click();
      const sheet = page.locator(".pch-sheet");
      await expect(sheet.locator("[data-pch-in-use]")).toContainText("1,000");
      await expect(sheet.locator("[data-pch-would]")).toContainText(whole(avg));
      if (lang === "en") await expect(sheet.locator("[data-pch-would]")).toContainText("not used yet");
      await expect(sheet.locator("[data-pch-shadow]")).toBeVisible();
      await expect(sheet.locator("[data-pch-opening]")).toContainText("1,000");
      const cards = sheet.locator(".pch-layer");
      await expect(cards).toHaveCount(2);
      await expect(cards.nth(0)).toHaveAttribute("data-pch-layer", "shadow");
      await expect(cards.nth(0).locator("[data-pch-landed]")).toContainText("4,500");
      await expect(cards.nth(0)).toContainText("500"); // the freight share of one piece
      await expect(cards.nth(0).locator("[data-pch-avg]")).toContainText(`${whole(avg)}`);
      await expect(cards.nth(1)).toHaveAttribute("data-pch-layer", "pending");
      if (lang === "en") await expect(cards.nth(1)).toContainText("Needs the USD rate");
      await expect(cards.nth(1).locator("[data-pch-landed]")).toHaveCount(0);
      // the cards are stacked, each as wide as the sheet allows (no table)
      const boxes = await cards.evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((r) => ({ x: r.x, w: r.width, y: r.y })));
      expect(boxes[1].y).toBeGreaterThan(boxes[0].y);
      expect(boxes[0].w).toBeLessThanOrEqual(width);
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot("shadow");
      await cards.nth(0).scrollIntoViewIfNeeded();
      await shot("receipts");
      // the changes are folded; opened they list why the average moved
      const changes = sheet.locator("[data-pch-changes]");
      await changes.locator("summary").scrollIntoViewIfNeeded();
      await changes.locator("summary").click();
      await expect(changes.locator("li").first()).toBeVisible();
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot("changes");
      // Back closes the sheet, the product page stays
      await page.goBack();
      await expect(sheet).toHaveCount(0);
      await expect(card).toBeVisible();

      if (width === 390) {
        // on: the cost is the purchases' average, Excel's figure beside it (first receipt today: within the 2 months)
        expect((await csrfFetch(page, "/api/settings/landing-from-purchases", "PUT", { on: true })).status).toBe(200);
        await page.reload();
        await expect(card.locator("[data-pcost-excel]")).toContainText("1,000", { timeout: 15000 });
        await card.locator("[data-pcost-built]").click();
        await expect(sheet.locator("[data-pch-in-use]")).toContainText(whole(avg));
        await expect(sheet.locator("[data-pch-excel]")).toContainText("1,000");
        // the last day it is shown (inclusive): switched on today, first receipt today -> today + 2 months - 1 day
        const last = await page.evaluate(() => {
          const now = new Date(Date.now() + 4 * 3600 * 1000); // Yerevan
          const y = now.getUTCFullYear();
          const m = now.getUTCMonth() + 2;
          const d = Math.min(now.getUTCDate(), new Date(Date.UTC(y, m + 1, 0)).getUTCDate());
          const until = new Date(Date.UTC(y, m, d - 1));
          return `${until.getUTCDate()} ${until.toLocaleDateString("en", { month: "short", timeZone: "UTC" })} ${until.getUTCFullYear()}`;
        });
        await expect(sheet.locator("[data-pch-excel]")).toContainText(`through ${last}`);
        await expect(sheet.locator("[data-pch-rounded]")).toHaveCount(0); // 4,000 + 500 = 4,500: nothing to say
        await expect(sheet.locator("[data-pch-would]")).toHaveCount(0);
        await expect(cards.nth(0)).toHaveAttribute("data-pch-layer", "applied");
        expect(await noSidewaysScroll(page)).toBe(true);
        await shot("on");
        // the purchase link opens that purchase
        await cards.nth(0).locator("[data-pch-purchase]").click();
        await expect(page).toHaveURL(/#\/purchases$/);
        await expect(page.locator(".pu-sheet")).toContainText(`C3-A-${tag}`, { timeout: 15000 });
      }
      // parts per piece rounded one by one that do not add up to the landed cost rounded once: "Rounded to whole dram" under them
      await page.route(/\/api\/products\/\d+\/cost-history/, async (route) => {
        const res = await route.fetch();
        const h = await res.json();
        h.layers[0] = { ...h.layers[0], supplier_unit_amd: 4000, parts: { freight: 500.4, unloading: 0.4 }, landed_unit_amd: 4500.8 };
        await route.fulfill({ response: res, json: h });
      });
      await page.goto(`/#/product/${oil.id}`);
      await page.locator(".pcost-card [data-pcost-built]").click();
      await expect(sheet.locator(".pch-layer").first().locator("[data-pch-landed]")).toContainText("4,501");
      await expect(sheet.locator(".pch-layer").first().locator("[data-pch-rounded]")).toBeVisible();
      if (lang === "en") await expect(sheet.locator("[data-pch-rounded]")).toHaveText("Rounded to whole dram");
      await sheet.locator(".pch-layer").first().locator("[data-pch-rounded]").scrollIntoViewIfNeeded();
      await shot("rounded");
    } finally {
      if (!saved.landing_from_purchases) await csrfFetch(page, "/api/settings/landing-from-purchases", "PUT", { on: false }).catch(() => {});
      await pool.query("UPDATE app_settings SET landing_from_purchases = $1, landing_from_purchases_since = $2, landing_from_purchases_by = $3, landing_from_purchases_at = $4 WHERE id = 1", [
        saved.landing_from_purchases, saved.landing_from_purchases_since, saved.landing_from_purchases_by, saved.landing_from_purchases_at,
      ]);
      await pool.query("DELETE FROM purchase_invoices WHERE id = ANY($1::int[])", [[a, b]]);
      await pool.query("DELETE FROM purchase_log WHERE invoice_id = ANY($1::int[])", [[a, b]]);
      await pool.query("DELETE FROM suppliers WHERE id = $1", [s.id]);
    }
  });
}
