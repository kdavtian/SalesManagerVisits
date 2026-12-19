// "Propose this price" (docs/data-simplification-plan.md step B6; client js/priceProposalSheet.js, views/requests.js; server
// products/priceProposals.js). A sales director picks a product in the cost calculator, types a new base price and proposes it: Bronze /
// Silver / Gold follow today's ratios, a price below its net cost is red. The CEO opens it from Requests, cannot approve the price below
// net cost without the tick, approves; the product then carries the new prices and "Price set in the app (not from Excel)".
// SHOTS_DIR=<dir> also saves screenshots: SHOTS_LANG (hy | en, default hy), SHOTS_THEME=dark -> <dir>/b6-<name>-<lang>-<width>[-dark].png
import { test, expect, loginViaUi, newIdentityPage, pool } from "./fixtures.mjs";

const shots = process.env.SHOTS_DIR;
const lang = shots ? process.env.SHOTS_LANG || "hy" : "en";
const shot = async (page, name) => {
  if (!shots) return;
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  await page.screenshot({ path: `${shots}/b6-${name}-${lang}-${page.viewportSize().width}${process.env.SHOTS_THEME === "dark" ? "-dark" : ""}.png`, fullPage: false });
};
const prefs = async (page) =>
  page.addInitScript(
    ([l, theme]) => {
      localStorage.setItem("fieldvisits_lang", l);
      if (theme) localStorage.setItem("fieldvisits_theme", theme);
    },
    [lang, process.env.SHOTS_THEME || ""]
  );
const noSidewaysScroll = (page, sel) =>
  page.evaluate((s) => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(s)].every((el) => el.scrollWidth <= el.clientWidth + 1), sel);

test("@smoke propose a price from the calculator, the CEO approves it with the below-net-cost tick (390 and 320 px)", async ({ page, browser, fixtures }) => {
  test.setTimeout(90_000);
  await prefs(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const director = await fixtures.createUser("sales_director", { name: "Proposer Director" });
  const ceo = await fixtures.createUser("ceo", { name: "Approver Ceo" });
  const p = await fixtures.createProduct({ name: `PPTest Synthetic Long Name 5W-30 ${Date.now()}`, brand: "E2E Oil", unit: "4L", unit_price_amd: 35000 });
  await pool.query("UPDATE products SET size_l = 4, silver_price_amd = 31000, bronze_price_amd = 35000, gold_price_amd = 24000, landing_cost_amd = 20000, net_cost_amd = 30000 WHERE id = $1", [p.id]);

  // ---- the proposer: calculator -> "Propose" -> the sheet
  await loginViaUi(page, director.email);
  await page.goto("/#/pricelist");
  await page.locator("#calc-btn").click();
  await page.locator("#cc-search").fill("PPTest");
  await page.locator(".cc-result").first().click();
  await page.locator("#cc-price").fill("36000");
  const propose = page.locator("#cc-propose");
  await expect(propose).toBeVisible();
  await propose.click();
  const sheet = page.locator(".pp-sheet");
  await expect(sheet).toBeVisible();
  // the tiers follow today's ratio to the base price, whole AMD
  await expect(sheet.locator("#pp-in-unit_price_amd")).toHaveValue("36000");
  await expect(sheet.locator("#pp-in-bronze_price_amd")).toHaveValue("36000");
  await expect(sheet.locator("#pp-in-silver_price_amd")).toHaveValue("31886");
  await expect(sheet.locator("#pp-in-gold_price_amd")).toHaveValue("24686");
  await expect(sheet.locator("#pp-in-retail_price_amd")).toHaveValue("");
  // gold is below its net cost: red, said in words
  await expect(sheet.locator('[data-row="gold_price_amd"]')).toHaveClass(/pp-row-below/);
  await expect(sheet.locator('[data-row="gold_price_amd"] .pp-below')).toBeVisible();
  await expect(sheet.locator('[data-row="unit_price_amd"]')).not.toHaveClass(/pp-row-below/);
  // typing a tier stops it following the base
  await sheet.locator("#pp-in-silver_price_amd").fill("32000");
  await sheet.locator("#pp-in-unit_price_amd").fill("36500");
  await expect(sheet.locator("#pp-in-silver_price_amd")).toHaveValue("32000");
  await expect(sheet.locator("#pp-in-bronze_price_amd")).toHaveValue("36500");
  await sheet.locator("#pp-in-unit_price_amd").fill("36000");
  await sheet.locator("#pp-note").fill("Competitor raised prices");
  // (measured once the sheet's opening animation has finished: a box mid-slide is scaled)
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  expect(await noSidewaysScroll(page, ".pp-sheet")).toBe(true);
  const small = await sheet.locator("button, .pp-input").evaluateAll((els) => els.filter((b) => b.getBoundingClientRect().height < 44).map((b) => `${b.className}:${b.getBoundingClientRect().height}`));
  expect(small).toEqual([]);
  await shot(page, "propose");
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await noSidewaysScroll(page, ".pp-sheet")).toBe(true);
  await shot(page, "propose");
  await page.setViewportSize({ width: 390, height: 844 });

  const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/price-proposals") && r.request().method() === "POST"), sheet.locator('[data-act="send"]').click()]);
  expect(res.status()).toBe(201);
  await expect(sheet).toHaveCount(0);
  const { rows: made } = await pool.query("SELECT id, status, unit_price_amd::float8 AS unit, silver_price_amd::float8 AS silver, gold_price_amd::float8 AS gold, retail_price_amd, note FROM price_proposals WHERE product_id = $1", [p.id]);
  expect(made).toEqual([{ id: made[0].id, status: "pending", unit: 36000, silver: 32000, gold: 24686, retail_price_amd: null, note: "Competitor raised prices" }]);
  const id = made[0].id;

  // ---- the CEO: Requests -> the card -> approve (the tick first)
  const { context, page: cp } = await newIdentityPage(browser);
  try {
    await prefs(cp);
    await cp.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(cp, ceo.email);
    await cp.goto("/#/requests");
    const item = cp.locator(`[data-open="#/requests/price_proposal/${id}"]`);
    await expect(item).toBeVisible({ timeout: 10000 });
    await item.click();
    const card = cp.locator("#req-card");
    await expect(card.locator(".pp-rows .pp-row")).toHaveCount(4); // no retail price today and none proposed: no retail row
    await expect(card.locator(".pp-row-below")).toHaveCount(1);
    await expect(card).toContainText("Competitor raised prices");
    const tick = card.locator("#req-pp-confirm");
    await expect(tick).toBeVisible();
    expect(await noSidewaysScroll(cp, "#req-card")).toBe(true);
    await shot(cp, "approve");
    // approve without the tick: refused next to the button, nothing sent
    await cp.locator('.req-bar [data-act="approve"]').click();
    await expect(cp.locator(".req-bar-error")).toBeVisible();
    expect((await pool.query("SELECT status FROM price_proposals WHERE id = $1", [id])).rows[0].status).toBe("pending");
    await tick.check();
    await expect(cp.locator(".req-bar-error")).toHaveCount(0);
    await cp.setViewportSize({ width: 320, height: 640 });
    expect(await noSidewaysScroll(cp, "#req-card")).toBe(true);
    await shot(cp, "approve");
    await cp.setViewportSize({ width: 390, height: 844 });
    const [ok] = await Promise.all([cp.waitForResponse((r) => r.url().includes(`/api/price-proposals/${id}/approve`)), cp.locator('.req-bar [data-act="approve"]').click()]);
    expect(ok.status()).toBe(200);
    await expect(cp.locator(".req-status-approved")).toBeVisible();
    const { rows: prod } = await pool.query(
      "SELECT unit_price_amd::float8 AS unit, bronze_price_amd::float8 AS bronze, silver_price_amd::float8 AS silver, gold_price_amd::float8 AS gold, prices_from_excel, retail_price_from_excel FROM products WHERE id = $1",
      [p.id]
    );
    expect(prod[0]).toEqual({ unit: 36000, bronze: 36000, silver: 32000, gold: 24686, prices_from_excel: false, retail_price_from_excel: true });
    expect((await pool.query("SELECT status, below_net_cost_confirmed, decided_by FROM price_proposals WHERE id = $1", [id])).rows[0]).toEqual({
      status: "approved",
      below_net_cost_confirmed: true,
      decided_by: ceo.id,
    });

    // the product card says where its price comes from
    await cp.goto(`/#/product/${p.id}`);
    await expect(cp.locator(".pp-chip")).toBeVisible();
    await shot(cp, "chip");
  } finally {
    await context.close();
  }
});

test("@smoke the CEO's own proposal applies at once; below net cost the sheet asks for the tick first", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  await prefs(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const ceo = await fixtures.createUser("ceo", { name: "Own Ceo" });
  const p = await fixtures.createProduct({ name: `PPOwn Synthetic 10W-40 ${Date.now()}`, brand: "E2E Oil", unit: "4L", unit_price_amd: 35000 });
  await pool.query("UPDATE products SET size_l = 4, silver_price_amd = 31000, bronze_price_amd = 35000, gold_price_amd = 24000, landing_cost_amd = 20000, net_cost_amd = 30000 WHERE id = $1", [p.id]);
  await loginViaUi(page, ceo.email);
  await page.goto("/#/pricelist");
  await page.locator("#calc-btn").click();
  await page.locator("#cc-search").fill("PPOwn");
  await page.locator(".cc-result").first().click();
  await page.locator("#cc-price").fill("36000");
  await page.locator("#cc-propose").click();
  const sheet = page.locator(".pp-sheet");
  await expect(sheet).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  // gold follows to 24,686, below its net cost: the tick is asked for, and Save waits for it
  const tick = sheet.locator("#pp-confirm");
  await expect(tick).toBeVisible();
  const send = sheet.locator('[data-act="send"]');
  await expect(send).toBeDisabled();
  // every price row names its figures
  await expect(sheet.locator('[data-row="unit_price_amd"] .pp-fig').first()).toContainText(lang === "en" ? "Margin" : "Մարժա");
  await expect(sheet.locator('[data-row="unit_price_amd"] .pp-fig').first()).toContainText(lang === "en" ? "Markup" : "Հավելագին");
  await tick.check();
  await expect(send).toBeEnabled();
  await send.scrollIntoViewIfNeeded();
  await shot(page, "own");
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await noSidewaysScroll(page, ".pp-sheet")).toBe(true);
  await shot(page, "own");
  await page.setViewportSize({ width: 390, height: 844 });
  const [res] = await Promise.all([page.waitForResponse((r) => r.url().endsWith("/api/price-proposals") && r.request().method() === "POST"), send.click()]);
  expect(res.status()).toBe(201);
  expect((await res.json()).applied).toBe(true);
  await expect(sheet).toHaveCount(0);
  const { rows } = await pool.query("SELECT status, decided_by, below_net_cost_confirmed FROM price_proposals WHERE product_id = $1", [p.id]);
  expect(rows).toEqual([{ status: "approved", decided_by: ceo.id, below_net_cost_confirmed: true }]);
  expect(Number((await pool.query("SELECT gold_price_amd FROM products WHERE id = $1", [p.id])).rows[0].gold_price_amd)).toBe(24686);
});

test("@smoke Settings > Excel sync: hand a product's prices back to Excel; it leaves the list and loses its chip", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  await prefs(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const admin = await fixtures.createUser("admin", { name: "Handback Admin" });
  const tag = `PPHB${Date.now().toString(36)}`;
  // a product linked to Excel whose prices an approved proposal set (Excel's stored beside them)
  const { rows: [p] } = await pool.query(
    `INSERT INTO products (erp_product_id, name, brand, unit, unit_price_amd, bronze_price_amd, silver_price_amd, gold_price_amd, active,
                           erp_unit_price_amd, erp_bronze_price_amd, erp_silver_price_amd, erp_gold_price_amd, prices_from_excel)
     VALUES ($1, $2, 'E2E Oil', '4L', 36000, 36000, 32000, 24686, true, 35000, 35000, 31000, 24000, false) RETURNING id`,
    [`${tag}-1`, `${tag} Synthetic Long Name 5W-30`]
  );
  fixtures.trackRow("products", p.id);
  await pool.query("INSERT INTO product_price_source_log (product_id, prices_from_excel, retail_price_from_excel, reason, changed_by) VALUES ($1, false, true, 'proposal_approved', $2)", [p.id, admin.id]);
  await loginViaUi(page, admin.email);
  // the product card says where its price comes from
  await page.goto(`/#/product/${p.id}`);
  await expect(page.locator(".pp-chip")).toBeVisible();
  await page.goto("/#/settings?section=a-integrations");
  await page.locator("#row-excel-sync").click();
  const link = page.locator('.exs-row[data-key="product_prices"] .exs-app-set-link');
  await expect(link).toBeVisible();
  await link.click();
  const sheet = page.locator(".exd-sheet");
  const card = sheet.locator(`.exd-card-app[data-app-id="${p.id}"]`);
  await expect(card).toBeVisible();
  await expect(card).toContainText("Handback Admin");
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  await card.scrollIntoViewIfNeeded();
  expect(await noSidewaysScroll(page, ".exd-sheet")).toBe(true);
  await shot(page, "handback");
  const [res] = await Promise.all([page.waitForResponse((r) => r.url().includes("/product_prices/hand-back")), card.locator("[data-handback]").click()]);
  expect(res.status()).toBe(200);
  await expect(card).toHaveCount(0);
  expect((await pool.query("SELECT prices_from_excel FROM products WHERE id = $1", [p.id])).rows[0].prices_from_excel).toBe(true);
  await page.keyboard.press("Escape");
  await page.goto(`/#/product/${p.id}`);
  await expect(page.locator(".pd-card").first()).toBeVisible();
  await expect(page.locator(".pp-chip")).toHaveCount(0);
});
