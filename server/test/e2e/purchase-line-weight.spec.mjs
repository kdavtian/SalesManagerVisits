import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Plan step C1 follow-up (1.682.0): the line weight on the purchase form. The extra costs warn that a line has no weight; "Type their
// weight" opens the form at that line; the accountant types it ("12,5" kg), saves, and the warning is gone; the database holds the weight.
// A piece count typed with a thousands comma ("1,000") is 1000 pieces. The other lines show the product card's or the estimated weight in
// grey and send nothing. SHOTS_DIR=<dir> saves pictures (c1b-*.png); SHOTS_LANG=hy|en (default hy with SHOTS_DIR), SHOTS_THEME=dark.
// Made-up names and numbers.
const shots = process.env.SHOTS_DIR || "";
const lang = shots ? process.env.SHOTS_LANG || "hy" : "en";
const theme = process.env.SHOTS_THEME || "";
const noSidewaysScroll = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".sheet")].every((el) => el.scrollWidth <= el.clientWidth + 1));

async function seedPurchase(fixtures, tag) {
  const oil = await fixtures.createProduct({ name: `C1b ${tag} Շարժիչի սինթետիկ յուղ 5W-30`, brand: "Royal", unit: "4L" });
  const drum = await fixtures.createProduct({ name: `C1b ${tag} Hydraulic oil drum`, brand: "Royal", unit: "208L" });
  const stand = await fixtures.createProduct({ name: `C1b ${tag} Display stand`, brand: "Royal", unit: "pcs" });
  await pool.query("UPDATE products SET pack_netto_kg = 15.2, items_per_pack = 4, size_l = 4 WHERE id = $1", [oil.id]);
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [`C1b Supplier ${tag}`]);
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Yerevan" });
  const { rows: [inv] } = await pool.query(
    "INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, $2, $3, 400, 'arrived', now()) RETURNING id",
    [`C1b-${tag}`, today, s.id]
  );
  await pool.query(
    `INSERT INTO purchase_lines (invoice_id, product_id, product_name, brand, size_l, qty, cost_usd)
     VALUES ($1, $2, $3, 'Royal', 4, 100, 12.5), ($1, $4, $5, 'Royal', 208, 2, 700), ($1, $6, $7, 'Royal', NULL, 1, 50)`,
    [inv.id, oil.id, oil.name, drum.id, drum.name, stand.id, stand.name]
  );
  // freight by weight: the stand has no weight at all, so its share is taken by value (the warning)
  await pool.query("INSERT INTO purchase_costs (invoice_id, kind, amount, currency, rate, distribution) VALUES ($1, 'freight', 1500, 'USD', 400, 'weight')", [inv.id]);
  return { supplierId: s.id, invoiceId: inv.id, supplier: `C1b Supplier ${tag}`, oil, drum, stand };
}

for (const width of [390, 320]) {
  test(`@smoke Purchases: a line weight typed on the form clears the no-weight warning (${width} px)`, async ({ page, fixtures }) => {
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
    const { supplierId, invoiceId, supplier, oil, stand } = await seedPurchase(fixtures, tag);
    const suffix = `${lang}-${width}${theme ? `-${theme}` : ""}`;
    try {
      await loginViaUi(page, acc.email);
      await page.goto("/#/purchases");
      await page.locator(".pu-row", { hasText: supplier }).click();
      const section = page.locator("#pu-costs");
      const warn = section.locator(".pcost-warn");
      await expect(warn).toContainText(lang === "hy" ? "քաշ չունի" : "no weight", { timeout: 15000 });
      const typeWeight = warn.locator("[data-pcost-weights]");
      await expect(typeWeight).toBeVisible();
      expect((await typeWeight.boundingBox()).height).toBeGreaterThanOrEqual(44);
      if (shots) {
        await warn.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${shots}/c1b-warn-${suffix}.png` });
      }
      await typeWeight.click();

      // the form opens at the stand's weight (the one line with no weight at all)
      const form = page.locator(".pu-form-sheet");
      const standRow = form.locator(".pu-fl", { hasText: "Display stand" });
      const standKg = standRow.locator("[data-kg]");
      await expect(standKg).toBeFocused({ timeout: 15000 });
      // the others show a grey weight they would get, marked where it comes from, and send nothing
      const oilRow = form.locator(".pu-fl", { hasText: "5W-30" });
      await expect(oilRow.locator("[data-kg]")).toHaveValue("");
      await expect(oilRow.locator("[data-kg]")).toHaveAttribute("placeholder", "≈ 380");
      await expect(oilRow.locator("[data-kg-tag]")).toContainText(lang === "hy" ? "ապրանքի քարտից" : "product card");
      await expect(form.locator(".pu-fl", { hasText: "Hydraulic" }).locator("[data-kg-tag]")).toContainText(lang === "hy" ? "մոտավոր" : "estimated");
      expect((await standKg.boundingBox()).height).toBeGreaterThanOrEqual(44);

      // a typing mistake is named on the line, the form is not sent
      await standKg.fill("12 kg");
      await form.locator("#pu-save").click();
      await expect(standRow.locator("[data-err]")).toContainText(lang === "hy" ? "Քաշը" : "Weight");
      await expect(standKg).toHaveAttribute("aria-invalid", "true");

      await standKg.fill("12,5");
      // the weight as read is shown beside it
      await expect(standRow.locator("[data-kg-tag]")).toContainText("= 12.5");
      // a piece count with a thousands comma: 1,000 pieces (read back), and the product card weight follows the quantity
      const oilQty = oilRow.locator('[data-f="qty"]');
      await oilQty.fill("12,000");
      await expect(oilRow.locator("[data-qty-echo]")).toHaveText("= 12,000");
      // the whole count is visible at this width (320 px: "12,000" used to show as "000"), and the line still fits
      expect(await oilQty.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      expect((await oilQty.boundingBox()).height).toBeGreaterThanOrEqual(44);
      expect((await oilRow.locator("[data-remove]").boundingBox()).width).toBeGreaterThanOrEqual(44);
      await expect(oilRow.locator(".pu-fl-sum")).toBeVisible();
      await oilQty.fill("1,000");
      await expect(oilRow.locator("[data-kg]")).toHaveAttribute("placeholder", "≈ 3,800");
      await page.waitForTimeout(300);
      await standRow.scrollIntoViewIfNeeded();
      if (shots) await page.screenshot({ path: `${shots}/c1b-form-${suffix}.png` });
      expect(await noSidewaysScroll(page)).toBe(true);
      await form.locator("#pu-save").click();
      await expect(form).toHaveCount(0, { timeout: 15000 });

      // the database holds the typed weight; the untouched lines got none; 1,000 pieces saved as 1000
      const { rows } = await pool.query("SELECT product_id, qty::float8 AS qty, weight_kg::float8 AS kg FROM purchase_lines WHERE invoice_id = $1 ORDER BY product_id", [invoiceId]);
      const by = new Map(rows.map((r) => [r.product_id, r]));
      expect(by.get(stand.id).kg).toBe(12.5);
      expect(by.get(oil.id)).toEqual({ product_id: oil.id, qty: 1000, kg: null });
      expect(rows.filter((r) => r.kg !== null)).toHaveLength(1);

      // the purchase again: the warning has gone, the stand's weight is its own
      await page.locator(".pu-row", { hasText: supplier }).click();
      await expect(section.locator("[data-cost]")).toHaveCount(1, { timeout: 15000 });
      await expect(section.locator(".pcost-warn")).toHaveCount(0);
      await expect(section.locator("[data-pcost-weights]")).toHaveCount(0);
      const preview = await page.evaluate(async (id) => (await fetch(`/api/purchases/${id}/landed-preview`)).json(), invoiceId);
      expect(preview.lines.find((l) => l.product_id === stand.id)).toMatchObject({ weight_kg: 12.5, weight_source: "line" });
      expect(preview.costs[0].partial_fallback).toBe(0);
      if (shots) {
        await section.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${shots}/c1b-after-${suffix}.png` });
      }
      // the form again (an edit): the stored weight is in the field, the others still grey
      await page.locator("#pu-edit").click();
      await expect(form.locator(".pu-fl", { hasText: "Display stand" }).locator("[data-kg]")).toHaveValue("12.5", { timeout: 15000 });
      await expect(form.locator(".pu-fl", { hasText: "5W-30" }).locator("[data-kg]")).toHaveValue("");
      await form.locator("#pu-cancel").click();
    } finally {
      await pool.query("DELETE FROM purchase_invoices WHERE id = $1", [invoiceId]);
      await pool.query("DELETE FROM purchase_log WHERE invoice_id = $1", [invoiceId]);
      await pool.query("DELETE FROM suppliers WHERE id = $1", [supplierId]);
    }
  });
}

test("Purchases: saving a form whose purchase was saved meanwhile is refused, the typing is kept and comes back", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "en"));
  await page.setViewportSize({ width: 390, height: 844 });
  const tag = `chg-${Date.now().toString(36)}`;
  const acc = await fixtures.createUser("accountant");
  const { supplierId, invoiceId, supplier, stand } = await seedPurchase(fixtures, tag);
  try {
    await loginViaUi(page, acc.email);
    await page.goto("/#/purchases");
    await page.locator(".pu-row", { hasText: supplier }).click();
    await page.locator("#pu-edit").click();
    const form = page.locator(".pu-form-sheet");
    const standKg = form.locator(".pu-fl", { hasText: "Display stand" }).locator("[data-kg]");
    // no weight typed yet: the weights are behind the switch over the lines
    await expect(standKg).toBeHidden({ timeout: 15000 });
    await form.locator("#pu-kg-toggle").click();
    await standKg.fill("7");
    // someone else saves the purchase now: its lines are written again (new ids)
    const { rows: lines } = await pool.query("SELECT product_id, product_name, brand, size_l, qty, cost_usd FROM purchase_lines WHERE invoice_id = $1 ORDER BY id", [invoiceId]);
    await pool.query("DELETE FROM purchase_lines WHERE invoice_id = $1", [invoiceId]);
    for (const l of lines) {
      await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, brand, size_l, qty, cost_usd) VALUES ($1, $2, $3, $4, $5, $6, $7)", [invoiceId, l.product_id, l.product_name, l.brand, l.size_l, l.qty, l.cost_usd]);
    }
    await form.locator("#pu-save").click();
    await expect(form.locator("#pu-error")).toContainText("changed meanwhile");
    await expect(form).toBeVisible();
    expect((await pool.query("SELECT weight_kg FROM purchase_lines WHERE invoice_id = $1 AND product_id = $2", [invoiceId, stand.id])).rows[0].weight_kg).toBeNull();
    // closed and opened again: the typed weight is back from the draft, with a note to check the lines; Save now works
    await form.locator("#pu-cancel").click();
    await page.locator(".pu-row", { hasText: supplier }).click();
    await page.locator("#pu-edit").click();
    await expect(form.locator("#pu-draft")).toContainText("check the lines");
    await expect(form.locator(".pu-fl", { hasText: "Display stand" }).locator("[data-kg]")).toHaveValue("7");
    await form.locator("#pu-save").click();
    await expect(form).toHaveCount(0, { timeout: 15000 });
    expect(Number((await pool.query("SELECT weight_kg FROM purchase_lines WHERE invoice_id = $1 AND product_id = $2", [invoiceId, stand.id])).rows[0].weight_kg)).toBe(7);
  } finally {
    await pool.query("DELETE FROM purchase_invoices WHERE id = $1", [invoiceId]);
    await pool.query("DELETE FROM purchase_log WHERE invoice_id = $1", [invoiceId]);
    await pool.query("DELETE FROM suppliers WHERE id = $1", [supplierId]);
  }
});

test("Purchases: a role that does not type purchase costs sees no weight field on the form", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "en"));
  await page.setViewportSize({ width: 390, height: 844 });
  const tag = `rd-${Date.now().toString(36)}`;
  const director = await fixtures.createUser("sales_director");
  const { supplierId, invoiceId, supplier } = await seedPurchase(fixtures, tag);
  try {
    await loginViaUi(page, director.email);
    await page.goto("/#/purchases");
    await page.locator(".pu-row", { hasText: supplier }).click();
    await expect(page.locator("#pu-costs .pcost-warn")).toBeVisible({ timeout: 15000 });
    await expect(page.locator("#pu-costs [data-pcost-weights]")).toHaveCount(0);
    await page.locator("#pu-edit").click();
    await expect(page.locator(".pu-form-sheet .pu-fl").first()).toBeVisible({ timeout: 15000 });
    await expect(page.locator(".pu-form-sheet [data-kg]")).toHaveCount(0);
  } finally {
    await pool.query("DELETE FROM purchase_invoices WHERE id = $1", [invoiceId]);
    await pool.query("DELETE FROM purchase_log WHERE invoice_id = $1", [invoiceId]);
    await pool.query("DELETE FROM suppliers WHERE id = $1", [supplierId]);
  }
});
