// The differences sheet of an Excel sync switch (docs/data-simplification-plan.md step A3; client js/views/settings/excelDifferences.js,
// server erp/excelDifferences.js): Settings > Excel sync > "N differ from Excel" opens one card per record with the app's value → Excel's
// value per field and "Take Excel's value". Taking one applies Excel's stored value to that record only: the card leaves the list, the
// count drops in the sheet and on the switch's row, and the switch itself stays as it was. The stock is shown without the button.
// SHOTS_DIR=<dir> also saves screenshots: SHOTS_LANG (hy | en, default hy), SHOTS_WIDTH (default 390), SHOTS_THEME=dark.
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

const shots = process.env.SHOTS_DIR;
const shotName = (name, page) => `${shots}/excel-differences-${name}-${process.env.SHOTS_LANG || "hy"}-${page.viewportSize().width}${process.env.SHOTS_THEME === "dark" ? "-dark" : ""}.png`;
const noSidewaysScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".exd-sheet, .exd-card")].every((el) => el.scrollWidth <= el.clientWidth + 1));

async function setUp(page, width) {
  await page.addInitScript(
    ([lang, theme]) => {
      localStorage.setItem("fieldvisits_lang", lang);
      if (theme) localStorage.setItem("fieldvisits_theme", theme);
    },
    [shots ? process.env.SHOTS_LANG || "hy" : "en", process.env.SHOTS_THEME || ""]
  );
  await page.setViewportSize({ width, height: 844 });
}

// A product as the Excel sync leaves it, with Excel's stored values differing where `excel` says so.
async function linkedProduct(fixtures, tag, n, name, excel = {}) {
  const side = { erp_name: name, erp_brand: "Castrol", erp_unit: "4L", erp_family: "Edge", erp_active: true, erp_stock_qty: 10, erp_sku: `${tag}S${n}`, erp_hc_code: "2710198100", erp_unit_price_amd: 24000, erp_bronze_price_amd: 24000, erp_silver_price_amd: 23000, erp_gold_price_amd: 22000, ...excel };
  const cols = Object.keys(side);
  const { rows: [p] } = await pool.query(
    `INSERT INTO products (erp_product_id, name, brand, unit, family, sku, hc_code, stock_qty, unit_price_amd, bronze_price_amd, silver_price_amd, gold_price_amd, ${cols.join(", ")})
     VALUES ($1, $2, 'Castrol', '4L', 'Edge', $3, '2710198100', 10, 24000, 24000, 23000, 22000, ${cols.map((_, i) => `$${i + 4}`).join(", ")}) RETURNING id`,
    [`${tag}-${n}`, name, `${tag}S${n}`, ...cols.map((c) => side[c])]
  );
  fixtures.trackRow("products", p.id);
  return p.id;
}

// The two widths one after the other: each reads the switch's count before and after its own take.
test.describe.configure({ mode: "serial" });

for (const width of [390, 320]) {
  test(`@smoke admin opens a switch's differences, sees app → Excel, takes one record and the count drops (${width} px)`, async ({ page, fixtures }) => {
    const tag = `XDF${Date.now().toString(36)}`;
    // a long Armenian name, as on the real price list (made-up product)
    const long = `${tag} Շարժիչի սինթետիկ յուղ երկարաժամկետ պաշտպանությամբ 5W-30`;
    // HC code and SKU: the switch no other browser test turns on (tier-prices-switch.spec.mjs turns the prices and the stock on, which
    // applies Excel's values to every product of the database, these too)
    const a = await linkedProduct(fixtures, tag, 1, long, { erp_hc_code: "3403990000", erp_sku: `${tag}-EXCEL-SKU-0001`, erp_unit_price_amd: 25000, erp_bronze_price_amd: 25000, erp_gold_price_amd: 22500 });
    const b = await linkedProduct(fixtures, tag, 2, `${tag} Magnatec 10W-40`, { erp_sku: `${tag}-EXCEL-SKU-0002` });
    const stocked = await linkedProduct(fixtures, tag, 3, `${tag} Stock oil`, { erp_stock_qty: 4 });
    // Excel's name, brand, size and family differ; and a retail price that differs only after the decimal point
    const renamed = await linkedProduct(fixtures, tag, 4, `${tag} Old name`, { erp_name: `${tag} New name`, erp_brand: "CASTROL", erp_unit: "5L", erp_family: "Magnatec" });
    const cents = await linkedProduct(fixtures, tag, 5, `${tag} Retail oil`, { erp_retail_price_amd: 6363.6364 });
    await pool.query("UPDATE products SET retail_price_amd = 6364 WHERE id = $1", [cents]);
    const row = async (id) => (await pool.query("SELECT * FROM products WHERE id = $1", [id])).rows[0];
    try {
      // no switch is touched here (they are company-wide and excel-lock.spec.mjs reads them at the same moment): a take works with the
      // switch on or off (both in test/integration/excelDifferences.test.js) and leaves it as it is
      const admin = await fixtures.createUser("admin");
      await setUp(page, shots ? Number(process.env.SHOTS_WIDTH || width) : width);
      await loginViaUi(page, admin.email);
      await page.goto("/#/settings?section=a-integrations");
      await page.locator("#row-excel-sync").click();
      const codes = page.locator('.exs-row[data-key="product_codes"]');
      const link = codes.locator(".exs-diff-link");
      await expect(link).toBeVisible();
      const switchWas = await codes.locator(".exs-toggle").getAttribute("aria-checked");
      const before = Number((await link.textContent()).match(/\d+/)[0]);
      expect(before).toBeGreaterThanOrEqual(2);
      expect(await noSidewaysScroll(page)).toBe(true);
      const sheet = page.locator(".exd-sheet");

      // (pictures only: the prices sheet, money as AMD)
      if (shots) {
        await page.locator('.exs-row[data-key="product_prices"] .exs-diff-link:not(.exs-app-set-link)').click();
        await expect(sheet.locator(`.exd-card[data-id="${a}"]`)).toBeVisible();
        await page.waitForTimeout(400); // the sheet slides in
        await sheet.locator(`.exd-card[data-id="${a}"]`).scrollIntoViewIfNeeded();
        await page.screenshot({ path: shotName("prices", page) });
        await page.keyboard.press("Escape");
        await expect(sheet).toBeHidden();
      }

      await link.click();
      await expect(sheet).toBeVisible();
      await expect(sheet.locator(".exd-count")).toContainText(String(before));
      const cardA = sheet.locator(`.exd-card[data-id="${a}"]`);
      const cardB = sheet.locator(`.exd-card[data-id="${b}"]`);
      await expect(cardA.locator(".exd-label")).toContainText(long);
      await expect(cardA.locator(".exd-field")).toHaveCount(2); // HC code and SKU differ
      await expect(cardA.locator(".exd-field").first().locator(".exd-app")).toHaveText("2710198100");
      await expect(cardA.locator(".exd-field").first().locator(".exd-excel")).toHaveText("3403990000");
      await expect(cardB.locator(".exd-field")).toHaveCount(1); // only the SKU
      if (!shots) {
        await expect(sheet.locator(".exd-title")).toHaveText("HC code and SKU");
        await expect(cardA.locator(".exd-field-name").first()).toHaveText("HC code");
        await expect(cardA.locator(".exd-take")).toHaveText("Take Excel's value");
      }
      // a full touch target, and nothing sticks out of the phone
      const take = cardA.locator(".exd-take");
      await take.scrollIntoViewIfNeeded();
      expect((await take.boundingBox()).height).toBeGreaterThanOrEqual(44);
      const box = await cardA.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width);
      expect(await noSidewaysScroll(page)).toBe(true);
      if (shots) {
        await page.waitForTimeout(400);
        await cardA.scrollIntoViewIfNeeded();
        await page.screenshot({ path: shotName("sheet", page) });
      }

      // take one: the card leaves, the other stays, the count drops, the product has Excel's codes (and nothing else of Excel's), and
      // there is a trace of who took it
      await take.click();
      await expect(cardA).toHaveCount(0);
      await expect(cardB).toBeVisible();
      await expect(sheet.locator(".exd-count")).toContainText(String(before - 1));
      const now = await row(a);
      expect([now.hc_code, now.sku, now.name]).toEqual(["3403990000", `${tag}-EXCEL-SKU-0001`, long]);
      expect((await row(b)).sku).toBe(`${tag}S2`);
      const { rows: trace } = await pool.query("SELECT record_ids, taken_by FROM excel_take_log WHERE key = 'product_codes' AND $1 = ANY(record_ids)", [a]);
      expect(trace).toEqual([{ record_ids: [a], taken_by: admin.id }]);
      if (shots) await page.screenshot({ path: shotName("after-take", page) });

      // a refused take (the server is the judge): the reason shows next to the button, the card stays and can be tried again
      await page.route("**/api/settings/excel-sync/product_codes/take-excel", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Could not save, try again" }) }));
      await cardB.locator(".exd-take").click();
      await expect(cardB.locator(".exd-error")).toBeVisible();
      await expect(cardB.locator(".exd-take")).toBeEnabled();
      if (shots) {
        await cardB.locator(".exd-error").scrollIntoViewIfNeeded();
        await page.screenshot({ path: shotName("error", page) });
      }
      await page.unroute("**/api/settings/excel-sync/product_codes/take-excel");
      expect((await row(b)).sku).toBe(`${tag}S2`);

      // closing the sheet: the switch's row shows the new count, and the switch did not move
      await sheet.locator(".sheet-close-x").click();
      await expect(sheet).toBeHidden();
      await expect(codes.locator(".exs-diff-link")).toContainText(String(before - 1));
      await expect(codes.locator(".exs-toggle")).toHaveAttribute("aria-checked", switchWas);

      // the stock: the same list, no button, and the reason why
      const stock = page.locator('.exs-row[data-key="product_stock"] .exs-diff-link');
      await stock.scrollIntoViewIfNeeded();
      await stock.click();
      await expect(sheet).toBeVisible();
      const stockCard = sheet.locator(`.exd-card[data-id="${stocked}"]`);
      await expect(stockCard.locator(".exd-app")).toHaveText("10");
      await expect(stockCard.locator(".exd-excel")).toHaveText("4");
      await expect(sheet.locator(".exd-take")).toHaveCount(0);
      await expect(sheet.locator(".exd-note")).toBeVisible();
      if (!shots) await expect(sheet.locator(".exd-note")).toContainText("turn the Stock switch on");
      expect(await noSidewaysScroll(page)).toBe(true);
      if (shots) await page.waitForTimeout(400).then(() => page.screenshot({ path: shotName("stock", page) }));
      await page.keyboard.press("Escape");
      await expect(sheet).toBeHidden();

      // every field has its name in words (no raw text key), here the four of "Product names"
      const names = page.locator('.exs-row[data-key="product_identity"] .exs-diff-link');
      await names.scrollIntoViewIfNeeded();
      await names.click();
      const renamedCard = sheet.locator(`.exd-card[data-id="${renamed}"]`);
      await expect(renamedCard.locator(".exd-field")).toHaveCount(4);
      for (const text of await renamedCard.locator(".exd-field-name").allTextContents()) expect(text).not.toMatch(/exl_|_/);
      if (!shots) expect(await renamedCard.locator(".exd-field-name").allTextContents()).toEqual(["name", "brand", "size", "product line / category"]);
      if (shots) await page.waitForTimeout(400).then(() => page.screenshot({ path: shotName("names", page) }));
      await page.keyboard.press("Escape");
      await expect(sheet).toBeHidden();

      // two prices that differ must not read the same: whole AMD would show 6,364 → 6,364, so both show their decimals
      const retail = page.locator('.exs-row[data-key="product_retail"] .exs-diff-link');
      await retail.scrollIntoViewIfNeeded();
      await retail.click();
      const centsCard = sheet.locator(`.exd-card[data-id="${cents}"]`);
      await expect(centsCard.locator(".exd-app")).toContainText("6,364");
      await expect(centsCard.locator(".exd-excel")).toContainText("6,363.64");
      if (shots) await page.waitForTimeout(400).then(() => page.screenshot({ path: shotName("decimals", page) }));
      await page.keyboard.press("Escape");
      await expect(sheet).toBeHidden();
    } finally {
      await pool.query("DELETE FROM product_price_history WHERE product_id = ANY($1::int[])", [[a, b, stocked, renamed, cents]]);
      await pool.query("DELETE FROM excel_take_log WHERE record_ids && $1::int[]", [[a, b, stocked, renamed, cents]]);
    }
  });
}

test("@smoke a long differences list: the first 100, a take, then Load more shows the rest, each record once", async ({ page, fixtures }) => {
  const tag = `XDM${Date.now().toString(36)}`;
  const ids = [];
  for (let i = 0; i < 105; i += 1) ids.push(await linkedProduct(fixtures, tag, i, `${tag} Oil ${String(i).padStart(3, "0")}`, { erp_hc_code: "3403990000" }));
  try {
    const admin = await fixtures.createUser("admin");
    await setUp(page, 320);
    await loginViaUi(page, admin.email);
    await page.goto("/#/settings?section=a-integrations");
    await page.locator("#row-excel-sync").click();
    await page.locator('.exs-row[data-key="product_codes"] .exs-diff-link').click();
    const sheet = page.locator(".exd-sheet");
    const cards = sheet.locator(".exd-card");
    const shownIds = () => cards.evaluateAll((els) => els.map((el) => Number(el.dataset.id)));
    const countNow = async () => Number((await sheet.locator(".exd-count").textContent()).match(/\d+/)[0]);
    // the first page is 100 records, whatever else the database holds (other tests' products are in this list too)
    await expect(cards).toHaveCount(100);
    const total = await countNow();
    expect(total).toBeGreaterThanOrEqual(105);
    await expect(sheet.locator(".exd-shown")).toContainText(String(total));
    // one record taken before the next page is asked for (one of this test's own when the first page has one): the next page starts
    // after the 99 still on screen, so nothing is skipped or doubled
    const firstPage = await shownIds();
    const takenId = firstPage.find((id) => ids.includes(id)) ?? firstPage[0];
    await sheet.locator(`.exd-card[data-id="${takenId}"] .exd-take`).click();
    await expect(sheet.locator(`.exd-card[data-id="${takenId}"]`)).toHaveCount(0);
    await expect(cards).toHaveCount(99);
    expect(await countNow()).toBe(total - 1);
    const more = sheet.locator("#exd-more");
    await more.scrollIntoViewIfNeeded();
    expect((await more.boundingBox()).height).toBeGreaterThanOrEqual(44);
    if (shots) await page.screenshot({ path: shotName("more", page) });
    // "Load more" until the list is whole (one tap here; more when other tests' records are in the list): every tap adds records
    for (let taps = 0; (await more.count()) > 0; taps += 1) {
      expect(taps).toBeLessThan(50);
      const had = await cards.count();
      await more.click();
      await expect.poll(() => cards.count()).toBeGreaterThan(had);
    }
    const shown = await shownIds();
    expect(new Set(shown).size).toBe(shown.length); // each record once
    expect(shown.length).toBe(await countNow()); // the count on top is the list
    // every one of this test's records that was not taken is there
    expect(ids.filter((id) => id !== takenId && !shown.includes(id))).toEqual([]);
    expect(shown).not.toContain(takenId);
    expect(await noSidewaysScroll(page)).toBe(true);
  } finally {
    await pool.query("DELETE FROM excel_take_log WHERE record_ids && $1::int[]", [ids]);
  }
});

test("@smoke two takes on their way at once: a slow answer still removes its own record after the list was painted again", async ({ page, fixtures }) => {
  const tag = `XDR${Date.now().toString(36)}`;
  const [slow, fast, stays] = [
    await linkedProduct(fixtures, tag, 1, `${tag} Slow oil`, { erp_hc_code: "3403990000" }),
    await linkedProduct(fixtures, tag, 2, `${tag} Fast oil`, { erp_hc_code: "3403990000" }),
    await linkedProduct(fixtures, tag, 3, `${tag} Third oil`, { erp_hc_code: "3403990000" }),
  ];
  try {
    const admin = await fixtures.createUser("admin");
    await setUp(page, 390);
    await loginViaUi(page, admin.email);
    await page.goto("/#/settings?section=a-integrations");
    await page.locator("#row-excel-sync").click();
    await page.locator('.exs-row[data-key="product_codes"] .exs-diff-link').click();
    const sheet = page.locator(".exd-sheet");
    const card = (id) => sheet.locator(`.exd-card[data-id="${id}"]`);
    await expect(card(slow)).toBeVisible();
    const before = Number((await sheet.locator(".exd-count").textContent()).match(/\d+/)[0]);
    // the first take's answer is held back until the second take has been answered and the list painted again
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.route("**/api/settings/excel-sync/product_codes/take-excel", async (route) => {
      if (route.request().postDataJSON().ids[0] === slow) await held;
      await route.continue();
    });
    await card(slow).locator(".exd-take").click();
    await expect(card(slow).locator(".exd-take")).toBeDisabled(); // on its way: no second tap
    await card(fast).locator(".exd-take").click();
    await expect(card(fast)).toHaveCount(0);
    await expect(card(slow).locator(".exd-take")).toBeDisabled(); // still on its way after the list was painted again
    await expect(sheet.locator(".exd-count")).toContainText(String(before - 1));
    release();
    await expect(card(slow)).toHaveCount(0);
    await expect(card(stays)).toBeVisible();
    await expect(card(stays).locator(".exd-take")).toBeEnabled();
    await expect(sheet.locator(".exd-count")).toContainText(String(before - 2));
    const codes = (await pool.query("SELECT id, hc_code FROM products WHERE id = ANY($1::int[]) ORDER BY id", [[slow, fast, stays]])).rows.map((r) => r.hc_code);
    expect(codes).toEqual(["3403990000", "3403990000", "2710198100"]);
  } finally {
    await pool.query("DELETE FROM excel_take_log WHERE record_ids && $1::int[]", [[slow, fast, stays]]);
  }
});
