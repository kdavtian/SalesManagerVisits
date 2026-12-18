// Plan step B4 (1.677.0): the cost calculator checks every number against its limits (costModel.js INPUT_LIMITS): a wrong one is named
// next to its field, never only in a toast, and the results show "—" instead of a number made from it. Margin and markup are named with
// the cost they are measured on (landing cost / net cost). Armenian, 320 px (the smallest phone). Made-up product and prices.
// SHOTS_DIR=<dir> also saves screenshots (b4-*.png); SHOTS_THEME=dark for the dark theme.
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

const shots = process.env.SHOTS_DIR;
const theme = process.env.SHOTS_THEME || "";
const shot = async (page, name, scrollTo = null) => {
  if (!shots) return;
  if (scrollTo) await page.locator(scrollTo).first().evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  await page.screenshot({ path: `${shots}/b4-${name}-hy-320${theme === "dark" ? "-dark" : ""}.png` });
};
const noSidewaysScroll = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".sheet.cost-calc")].every((el) => el.scrollWidth <= el.clientWidth + 1));

test("calculator: a negative price is refused next to the field, the results show —, margin and markup are named (hy, 320 px)", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  await page.addInitScript((th) => {
    localStorage.setItem("fieldvisits_lang", "hy");
    if (th) localStorage.setItem("fieldvisits_theme", th);
  }, theme);
  await page.setViewportSize({ width: 320, height: 760 });
  const admin = await fixtures.createUser("admin");
  const tag = `B4${Date.now().toString(36)}`;
  const p = await fixtures.createProduct({ name: `${tag} Edge 5W-30 4L`, brand: "Castrol", unit: "4L", unit_price_amd: 35000 });
  await pool.query("UPDATE products SET silver_price_amd = 31000, bronze_price_amd = 35000, landing_cost_amd = 14033, size_l = 4 WHERE id = $1", [p.id]);

  await loginViaUi(page, admin.email);
  await page.goto("/#/pricelist");
  await page.locator("#calc-btn").click();
  await page.locator("#cc-search").fill(tag);
  await page.locator(".cc-result").first().click();
  await expect(page.locator("#cc-price")).toHaveValue("31000");

  // margin = (price − cost) / price, markup = (price − cost) / cost, against the landing cost and against the net cost
  const ratios = page.locator(".cc-ratios");
  await expect(ratios).toBeVisible();
  await expect(ratios.locator("th").nth(1)).toHaveText("Մարժա");
  await expect(ratios.locator("th").nth(2)).toHaveText("Հավելագին");
  const landingRow = ratios.locator("tr").nth(1);
  await expect(landingRow.locator("th")).toHaveText("ինքնարժեքից");
  // (31,000 − 14,033) / 31,000 = 54.7 %; (31,000 − 14,033) / 14,033 = 120.9 %
  await expect(landingRow.locator("td").nth(0)).toHaveText("54.7%");
  await expect(landingRow.locator("td").nth(1)).toHaveText("120.9%");
  await expect(ratios.locator("tr").nth(2).locator("th")).toHaveText("զուտ արժեքից");
  await expect(page.locator(".cc-fig.cc-hero .cc-k")).toHaveText("Զուտ մարժա");
  await expect(page.locator(".cc-levels th").nth(4)).toHaveText("Զուտ մարժա"); // the price levels' last column was a bare "%"
  expect(await noSidewaysScroll(page)).toBe(true);
  await shot(page, "results");
  await shot(page, "results-ratios", ".cc-caption");

  // a negative price: named under the field, every figure "—", no margin from it
  await page.locator("#cc-price").fill("-500");
  const err = page.locator(".cc-price .cc-in-err");
  await expect(err).toBeVisible();
  await expect(err).toHaveText("0-ից ավելի, առավելագույնը՝ 100,000,000");
  await expect(page.locator("#cc-price")).toHaveAttribute("aria-invalid", "");
  await expect(page.locator(".cc-figs .cc-v")).toHaveText(["—", "—", "—", "—"]);
  await expect(page.locator(".cc-ratios")).toHaveCount(0);
  await expect(page.locator(".cc-warn")).toContainText("ուղղեք նշված դաշտը");
  expect(await page.locator("#cc-results").innerText()).not.toMatch(/NaN|Infinity/);
  expect(await noSidewaysScroll(page)).toBe(true);
  await shot(page, "error", ".cc-price");

  // a comma decimal is a number; the error goes away and the figures come back
  await page.locator("#cc-price").fill("31000,5");
  await expect(err).toBeHidden();
  await expect(page.locator(".cc-ratios")).toBeVisible();

  // a target margin of 100 % can never be reached: named, and the price for it is "—"
  await page.locator("#cc-target").fill("100");
  await expect(page.locator("#cc-target-err")).toBeVisible();
  await expect(page.locator(".cc-target-out strong").first()).toHaveText("—");
  await page.locator('[data-preset="10"]').click();
  await expect(page.locator("#cc-target-err")).toHaveCount(0);

  // a new product: litres above 0 (empty is fine: a filter has none), pieces per box whole
  await page.locator('#cc-modes [data-mode="new"]').click();
  await page.locator("#cc-size").fill("0");
  await expect(page.locator("#cc-size")).toHaveAttribute("aria-invalid", "");
  await page.locator("#cc-size").fill("");
  await expect(page.locator("#cc-size")).not.toHaveAttribute("aria-invalid", "");
  await page.locator("#cc-items").fill("4,5");
  await expect(page.locator("#cc-items")).toHaveAttribute("aria-invalid", "");
  await expect(page.locator(".cc-field:has(#cc-items) .cc-in-err")).toHaveText("Գրեք ամբողջ թիվ");
  await page.locator("#cc-items").fill("4");
  await expect(page.locator("#cc-items")).not.toHaveAttribute("aria-invalid", "");
});
