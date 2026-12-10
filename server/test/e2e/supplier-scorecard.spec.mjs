// Purchases > Supplier scorecard (owner, 2026-12-10, idea 6): a supplier card groups a transporter's invoices under the real supplier, shows
// the one-line score, a picked card gives the lead time advice and opens the scorecard sheet (6 / 12 / 24 months); the admin's "Change the
// setting" opens Settings at the lead time field. SHOTS=<dir> also writes the Armenian 390 / 320 px and desktop screenshots.
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

test.describe.configure({ mode: "serial" });
const stamp = Date.now() % 100000;
const REAL = `Castrol E2E ${stamp}`;
const CARRIER = `Sole Trans E2E ${stamp}`;
const OTHER = `Liqui Moly E2E ${stamp}`;
const supplierIds = [];
const products = [];

// Yerevan's calendar day (UTC+4, no summer time), as the scorecard counts: with the UTC day these dates were a day off from 20:00 to
// 24:00 UTC and the test failed in those hours (2026-12-10)
const ago = (n) => new Date(Date.now() + 4 * 3600000 - n * 86400000).toISOString().slice(0, 10);
async function seed() {
  for (const [name, goodsFrom] of [[REAL, null], [CARRIER, REAL], [OTHER, null]]) {
    const { rows: [s] } = await pool.query("INSERT INTO suppliers (name, goods_from) VALUES ($1, $2) RETURNING id", [name, goodsFrom]);
    supplierIds.push(s.id);
  }
  for (const [name, unit] of [[`Edge 5W-30 4L E2E ${stamp}`, "4L"], [`Magnatec 10W-40 1L E2E ${stamp}`, "1L"]]) {
    const { rows: [p] } = await pool.query("INSERT INTO products (name, unit, size_l, unit_price_amd, active) VALUES ($1, $2, $3, 1000, true) RETURNING id, name", [name, unit, parseFloat(unit)]);
    products.push(p);
  }
  const [real, carrier, other] = supplierIds;
  const [edge, mag] = products;
  // [supplier, lead days, arrived days ago, days late (negative = early), Edge $ per piece, Magnatec $, Edge pieces counted]
  const plan = [
    [carrier, 48, 300, -2, 30.0, 6.0, 120],
    [real, 50, 240, -1, 30.5, 6.0, 120],
    [carrier, 52, 180, 0, 31.0, 6.1, 116],
    [real, 54, 120, 3, 31.0, 6.1, 120],
    [carrier, 58, 60, -3, 31.8, 6.2, 120],
    [real, 70, 15, 9, 32.4, 6.2, 118],
    [other, 20, 200, -1, 12.0, 4.0, 50],
    [other, 22, 100, 0, 12.0, 4.1, 50],
    [other, 25, 20, 2, 12.3, 4.1, 50],
  ];
  for (const [k, [sid, lead, arrived, late, edgeUsd, magUsd, counted]] of plan.entries()) {
    const entered = arrived + lead;
    const no = `SC-E2E-${stamp}-${k}`;
    const { rows: [i] } = await pool.query(
      `INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, expected_date, arrived_at, created_at)
       VALUES ($1, $2, $3, 390, 'arrived', $4, now() - make_interval(days => $5::int), now() - make_interval(days => $6::int)) RETURNING id`,
      [no, ago(entered), sid, ago(arrived + late), arrived, entered]
    );
    const edgeQty = sid === other ? 50 : 120;
    await pool.query(
      "INSERT INTO purchase_lines (invoice_id, product_id, product_name, size_l, qty, cost_usd, received_qty) VALUES ($1, $2, $3, 4, $4, $5, $6), ($1, $7, $8, 1, 240, $9, 240)",
      [i.id, edge.id, edge.name, edgeQty, edgeUsd, counted, mag.id, mag.name, magUsd]
    );
    // the Excel has every invoice; the last one of Castrol with other pieces
    const excelQty = k === 5 ? edgeQty - 2 : edgeQty;
    const supplierName = sid === real ? REAL : sid === carrier ? CARRIER : OTHER;
    await pool.query(
      `INSERT INTO erp_purchase_lines (invoice_no, invoice_date, supplier, erp_product_id, product_name, size_l, qty, cost_usd, amount_amd)
       VALUES ($1, $2, $3, NULL, 'Edge', 4, $4, $5, 0), ($1, $2, $3, NULL, 'Magnatec', 1, 240, $6, 0)`,
      [no, ago(entered), supplierName, excelQty, edgeUsd, magUsd]
    );
  }
}
async function unseed() {
  await pool.query("DELETE FROM erp_purchase_lines WHERE invoice_no LIKE $1", [`SC-E2E-${stamp}-%`]);
  await pool.query("DELETE FROM purchase_invoices WHERE supplier_id = ANY($1)", [supplierIds]);
  await pool.query("DELETE FROM suppliers WHERE id = ANY($1)", [supplierIds]);
  await pool.query("DELETE FROM products WHERE id = ANY($1)", [products.map((p) => p.id)]);
}
test.beforeAll(seed);
test.afterAll(unseed);

test("@smoke Supplier scorecard: transporter under the real supplier, the lead advice, the sheet, the way to the setting", async ({ page, fixtures }) => {
  const { rows: [st] } = await pool.query("SELECT COALESCE((SELECT demand_lead_time_days FROM app_settings WHERE id = 1), 45) AS lead");
  const admin = await fixtures.createUser("admin");
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto("/#/purchases");
  await page.locator('[data-period="year"]').click();
  await page.locator('[data-period="all"]').click();
  // owner 2026-12-10: the transporter keeps its own card ("Castrol · via Sole Trans"); both cards carry the real supplier's score:
  // 4 of 6 on time against the promised date; median lead of 48..70 = 53 days
  const card = page.locator(".pu-supplier", { hasText: REAL }).filter({ hasNotText: CARRIER });
  const carrierCard = page.locator(".pu-supplier", { hasText: `via ${CARRIER}` });
  await expect(card.locator(".pu-supplier-score")).toContainText("On time 67% · 53 days · Price +", { timeout: 15000 });
  await expect(carrierCard.locator(".pu-supplier-score")).toContainText("On time 67% · 53 days · Price +");
  await carrierCard.click();
  // the list shows the transporter's invoices only (the card filters by the invoice supplier, as before)
  await expect(page.locator(".pu-row", { hasText: CARRIER }).first()).toBeVisible();
  await expect(page.locator(".pu-row").filter({ hasNotText: CARRIER })).toHaveCount(0);
  const advice = page.locator("#pu-scorecard .pu-sc-advice");
  if (Math.abs(53 - st.lead) >= Math.max(3, Math.round(st.lead * 0.1))) await expect(advice).toContainText(`Lead time setting is ${st.lead} days; this supplier's real median is 53 days (6 deliveries).`);
  await page.locator("#pu-sc-open").click();
  const sheet = page.locator(".pu-sc-sheet");
  await expect(sheet.locator("#pu-sc-title")).toContainText(REAL);
  await expect(sheet.locator(".pu-sc-kind")).toContainText(`via ${CARRIER}`);
  await expect(sheet.locator(".pu-sc-row", { hasText: "Lead time" })).toContainText("53 days");
  await expect(sheet.locator(".pu-sc-row", { hasText: "Lead time" })).toContainText("longest 70 days · 6 deliveries");
  await expect(sheet.locator(".pu-sc-row", { hasText: "On time" })).toContainText("4 of 6 · late by 6 days on average, at most 9");
  // receiving: 2 of the 12 counted lines short, 6 of 2,160 pieces
  await expect(sheet.locator(".pu-sc-row", { hasText: "Short" })).toContainText("16.7% of lines");
  await expect(sheet.locator(".pu-sc-row", { hasText: "Short" })).toContainText("6 pcs (0.3% of pieces) · 12 lines counted");
  // prices: Edge $30.00 -> $32.40 (+8 %), Magnatec $6.00 -> $6.20 (+3.3 %), weighted by the pieces: +4.9 %
  await expect(sheet.locator(".pu-sc-row", { hasText: "Price change" })).toContainText("+4.9%");
  await expect(sheet.locator(".pu-sc-product").first()).toContainText("+3.3%"); // Magnatec: the most pieces
  await expect(sheet.locator(".pu-sc-product", { hasText: "Edge" })).toContainText("$30.00 → $32.40");
  // volume and the Excel: 5 of 6 invoices match
  await expect(sheet.locator(".pu-sc-row", { hasText: "Matches Excel" })).toContainText("83%");
  await expect(sheet.locator(".pu-sc-row", { hasText: "Liters" })).toContainText("4,320 L");
  // 6 months: the deliveries of the last half year only
  await sheet.locator('[data-months="6"]').click();
  await expect(sheet.locator(".pu-sc-row", { hasText: "Lead time" })).toContainText("4 deliveries");
  await expect(sheet.locator('[data-months="6"]')).toHaveAttribute("aria-pressed", "true");
  await sheet.locator('[data-months="12"]').click();
  await expect(sheet.locator(".pu-sc-row", { hasText: "Lead time" })).toContainText("6 deliveries");
  await sheet.locator("[data-close]").first().click();
  await expect(sheet).toHaveCount(0);
  // the admin's one tap to the setting: Settings opens at the lead time field
  if (await advice.count()) {
    await advice.locator("[data-sc-setting]").click();
    await expect(page).toHaveURL(/section=demand/);
    await expect(page.locator('#demand-form input[name="lead"]')).toBeFocused();
  }
});

test("Supplier scorecard: the accountant sees the facts, the setting is the admin's", async ({ page, fixtures }) => {
  const acc = await fixtures.createUser("accountant");
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, acc.email);
  await page.goto("/#/purchases");
  await page.locator('[data-period="all"]').click();
  await page.locator(".pu-supplier", { hasText: OTHER }).click();
  await expect(page.locator("#pu-sc-open")).toBeVisible();
  await expect(page.locator("[data-sc-setting]")).toHaveCount(0);
  await page.locator("#pu-sc-open").click();
  await expect(page.locator(".pu-sc-sheet .pu-sc-row", { hasText: "Lead time" })).toContainText("22 days");
});

// SHOTS=<dir>: the Armenian screens at 390 and 320 px and on a computer (rule 65)
test("Supplier scorecard: screenshots", async ({ page, fixtures }) => {
  test.skip(!process.env.SHOTS, "screenshots only when SHOTS is set");
  const admin = await fixtures.createUser("admin");
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await loginViaUi(page, admin.email);
  for (const [w, h, tag] of [[390, 844, "390"], [320, 700, "320"], [1440, 900, "desktop"]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto("/#/purchases");
    await page.reload(); // a fresh screen each width (the same address does not load again)
    await page.locator('[data-period="all"]').click();
    const card = page.locator(".pu-supplier", { hasText: REAL }).filter({ hasNotText: CARRIER });
    await expect(card.locator(".pu-supplier-score")).toBeVisible({ timeout: 15000 });
    await page.screenshot({ path: `${process.env.SHOTS}/after-${tag}-cards.png` });
    await card.click();
    await expect(page.locator("#pu-sc-open")).toBeVisible();
    await page.locator("#pu-scorecard").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SHOTS}/after-${tag}-picked.png` });
    await page.locator("#pu-sc-open").click();
    await expect(page.locator(".pu-sc-sheet .pu-sc-row").first()).toBeVisible();
    await page.waitForTimeout(450);
    await page.screenshot({ path: `${process.env.SHOTS}/after-${tag}-sheet.png` });
    await page.locator(".pu-sc-sheet").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${process.env.SHOTS}/after-${tag}-sheet-end.png` });
    await page.keyboard.press("Escape");
  }
});
