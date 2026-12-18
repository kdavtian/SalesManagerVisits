// The product page's "Cost" card (docs/data-simplification-plan.md step B3; client js/views/product/costCard.js, server
// products/productCost.js): an admin sees the landing cost with its source chip, opens how it is built, changes the box weight with a live
// preview, saves it, and the history shows old -> new; a sales manager sees no Cost card at all; at 320 px nothing sticks out (Armenian).
// SHOTS_DIR=<dir> also saves screenshots: SHOTS_LANG (hy | en, default hy), SHOTS_WIDTH (default 390), SHOTS_THEME=dark.
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";
import { applyLandingCosts } from "../../src/products/landingCalc.js";

const shots = process.env.SHOTS_DIR;
const shotName = (name, page) => `${shots}/b3-${name}-${process.env.SHOTS_LANG || "hy"}-${page.viewportSize().width}${process.env.SHOTS_THEME === "dark" ? "-dark" : ""}.png`;
// (a sheet slides in: the picture waits for it to stand still)
const shot = async (page, name) => {
  if (!shots) return;
  await page.waitForTimeout(500);
  await page.screenshot({ path: shotName(name, page), fullPage: false });
};
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function setLang(page, lang, width) {
  await page.addInitScript(
    ([l, theme]) => {
      localStorage.setItem("fieldvisits_lang", l);
      if (theme) localStorage.setItem("fieldvisits_theme", theme);
    },
    [lang, process.env.SHOTS_THEME || ""]
  );
  await page.setViewportSize({ width, height: 844 });
}

// a product added in the app with its full box figures (the landing cost is calculated) and a long Armenian name
async function costedProduct(fixtures, tag, extra = "") {
  const p = await fixtures.createProduct({ name: `${tag} Castrol Magnatec Stop-Start 5W-30 շարժիչի սինթետիկ յուղ 4L${extra}`, unit: "4L", unit_price_amd: 24000 });
  await pool.query(
    `UPDATE products SET brand = 'Castrol', family = 'Magnatec', size_l = 4, items_per_pack = 4, pack_netto_kg = 14, pack_cost_usd = 40,
            bronze_price_amd = 24000, silver_price_amd = 23000 WHERE id = $1`,
    [p.id]
  );
  await applyLandingCosts(pool, null, { productIds: [p.id] });
  await pool.query("DELETE FROM product_cost_log WHERE product_id = $1", [p.id]);
  return p;
}

test("@smoke admin: source chip, breakdown, edit the box weight with a preview, save, history shows old -> new", async ({ page, fixtures }) => {
  const tag = `B3${Date.now().toString(36)}`;
  const product = await costedProduct(fixtures, tag);
  const admin = await fixtures.createUser("admin", { name: `${tag} Admin` });
  const lang = shots ? process.env.SHOTS_LANG || "hy" : "en";
  if (shots) await setLang(page, lang, Number(process.env.SHOTS_WIDTH || 390));
  await loginViaUi(page, admin.email);
  await page.goto(`/#/product/${product.id}`);
  const card = page.locator(".pcost-card");
  await expect(card).toBeVisible();
  await expect(card.locator(".pcost-chip")).toHaveText(lang === "en" ? "Calculated" : "Հաշվարկված");
  await expect(card.locator(".pcost-chip")).toHaveAttribute("aria-label", lang === "en" ? "Landing cost source: Calculated" : "Ինքնարժեքի աղբյուրը՝ Հաշվարկված");
  await expect(card.locator(".pcost-amount")).not.toHaveText("—");
  // closed, the card still says what the old one did: the box figures, the net cost and the net margin
  await expect(card.locator(".pcost-figures")).toBeVisible();
  if (lang === "en") {
    await expect(card.locator(".pcost-figures")).toContainText("Pieces per box: 4");
    await expect(card.locator(".pcost-figures")).toContainText("$40.00");
    await expect(card).toContainText("Net margin");
  }
  await card.scrollIntoViewIfNeeded();
  await shot(page, "collapsed");

  // tap: how it is built
  await card.locator("#pcost-toggle").click();
  await expect(card.locator("#pcost-toggle")).toHaveAttribute("aria-expanded", "true");
  const detail = card.locator(".pcost-detail");
  await expect(detail).toBeVisible();
  if (lang === "en") for (const part of ["Supplier price per item", "Freight paid", "Customs", "Excise", "Import VAT", "Clearance costs"]) await expect(detail).toContainText(part); // B4: "Transport (real)" is now "Freight paid", as in the cost model's history
  await expect(detail.locator(".pcost-total")).toHaveCount(2); // landing cost and net cost
  // the whole-AMD parts on screen add up to the totals on screen (landing parts; net cost parts), and the landing total is the big number
  const sections = await detail.evaluate((el) => {
    const out = [];
    let cur = null;
    for (const node of el.children) {
      if (node.matches(".pcost-sub")) out.push((cur = []));
      else if (cur && node.matches(".pd-row")) cur.push({ total: node.matches(".pcost-total"), text: node.querySelector(".pd-amount")?.textContent ?? "" });
    }
    return out;
  });
  const num = (x) => Number(String(x).replace(/[^0-9-]/g, ""));
  const summed = sections.filter((rows) => rows.some((r) => r.total));
  expect(summed.length).toBe(2);
  for (const rows of summed) {
    const i = rows.findIndex((r) => r.total);
    expect(rows.slice(0, i).reduce((a, r) => a + num(r.text), 0)).toBe(num(rows[i].text));
  }
  expect(num(summed[0].find((r) => r.total).text)).toBe(num(await card.locator(".pcost-amount").textContent()));
  expect(await noOverflow(page)).toBe(true);
  await detail.locator(".pcost-sub").first().scrollIntoViewIfNeeded();
  await shot(page, "expanded");
  await detail.locator(".pcost-total").last().scrollIntoViewIfNeeded();
  await shot(page, "expanded-net");

  // edit: the box weight, the preview says what a save would store, then save
  await card.locator("#pcost-edit").click();
  const sheet = page.locator(".pcost-sheet");
  await expect(sheet).toBeVisible();
  await sheet.locator('[name="pack_netto_kg"]').fill("18");
  await expect(sheet.locator("#pcost-preview-body strong")).toBeVisible(); // old -> new
  await shot(page, "editing");
  await sheet.locator("#pcost-save").click();
  await expect(sheet).toHaveCount(0);
  expect(Number((await pool.query("SELECT pack_netto_kg FROM products WHERE id = $1", [product.id])).rows[0].pack_netto_kg)).toBe(18);

  // the history: the box weight 14 -> 18 by this admin, and the landing cost that followed
  // the card is read again after the save: its History button counts the two new rows
  await expect(page.locator(".pcost-card #pcost-history")).toContainText("(2)");
  await page.locator(".pcost-card #pcost-history").click();
  const history = page.locator(".pcost-sheet .pcost-history");
  await expect(history).toBeVisible();
  const weight = history.locator("li", { hasText: lang === "en" ? "Box weight, kg" : "Տուփի քաշ, կգ" });
  await expect(weight).toContainText("14 → 18");
  await expect(weight).toContainText(`${tag} Admin`);
  await expect(history.locator("li")).toHaveCount(2);
  expect(await noOverflow(page)).toBe(true);
  await shot(page, "history");
});

test("@smoke a sales manager sees no Cost card; at 320 px in Armenian nothing sticks out", async ({ page, fixtures }) => {
  const tag = `B3r${Date.now().toString(36)}`;
  const product = await costedProduct(fixtures, tag, " (մեծ տուփ, 4 հատ, երկար անուն ստուգման համար)");
  const rep = await fixtures.createUser("sales_manager");
  await loginViaUi(page, rep.email);
  await page.goto(`/#/product/${product.id}`);
  await expect(page.locator(".pd-title-block")).toBeVisible();
  await expect(page.locator(".pcost-card")).toHaveCount(0);
  await expect(page.locator("#pd-calc-btn")).toHaveCount(0);

  // the accountant (sees and edits costs) on the smallest phone, in Armenian, card open
  const accountant = await fixtures.createUser("accountant");
  await page.context().clearCookies();
  await setLang(page, "hy", 320);
  await loginViaUi(page, accountant.email);
  await page.goto(`/#/product/${product.id}`);
  const card = page.locator(".pcost-card");
  await expect(card.locator(".pcost-chip")).toHaveText("Հաշվարկված");
  await card.locator("#pcost-toggle").click();
  await expect(card.locator(".pcost-detail")).toBeVisible();
  expect(await noOverflow(page)).toBe(true);
  for (const b of await card.locator(".pcost-actions .btn, #pcost-toggle").all()) expect((await b.boundingBox()).height).toBeGreaterThanOrEqual(44);
  const width = 320;
  for (const amount of await card.locator(".pd-amount").all()) {
    const box = await amount.boundingBox();
    if (box) expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
});
