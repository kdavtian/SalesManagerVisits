// The company cost model (docs/data-simplification-plan.md step B1; server products/costModelStore.js, client js/costCalculator.js +
// js/companyCostModel.js). The calculator's rates are ONE company setting read from the server. A number changed on a phone is a trial:
// an amber bar says "Trial values: not saved", Reset puts the company values back, and a reload forgets it. Admin, CEO and accountant
// can save the trial as the company values (a confirmation lists every value old → new); everybody else who opens the calculator then
// sees the new value. Settings > Finance > Cost model opens the same sheet, with who changed it last and the history.
// The one value these tests save is Royal's freight (the rate with the smallest reach: no other browser test reads it), put back at the end.
// SHOTS_DIR=<dir> also saves screenshots: SHOTS_LANG (hy | en, default hy), SHOTS_THEME=dark.
import { test, expect, loginViaUi, newIdentityPage, pool } from "./fixtures.mjs";

const shots = process.env.SHOTS_DIR;
const shot = async (page, name) => {
  if (!shots) return;
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  await page.screenshot({ path: `${shots}/cost-model-${name}-${process.env.SHOTS_LANG || "hy"}-${page.viewportSize().width}${process.env.SHOTS_THEME === "dark" ? "-dark" : ""}.png` });
};
const noSidewaysScroll = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".sheet.cost-calc")].every((el) => el.scrollWidth <= el.clientWidth + 1));
const storedModel = async () => (await pool.query("SELECT cost_model FROM app_settings WHERE id = 1")).rows[0]?.cost_model ?? {};
// through the API (the server keeps a short-lived copy of the model: a change behind its back would not be seen at once)
const saveModel = (page, patch) =>
  page.evaluate(async (p) => {
    const csrf = decodeURIComponent(document.cookie.match(/(?:^|; )csrf_token=([^;]+)/)[1]);
    const res = await fetch("/api/settings/cost-model", { method: "PUT", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify({ patch: p }) });
    return res.status;
  }, patch);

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
async function openRates(page) {
  await page.locator("#cc-gear").click();
  const settings = page.locator(".cc-settings");
  await settings.locator('details[data-sec="transport"] summary').click();
  return settings;
}

// one after the other: both widths save the same company value
test.describe.configure({ mode: "serial" });

for (const width of [390, 320]) {
  test(`@smoke a changed rate is a trial until an accountant saves it as the company value; then everybody sees it (${width} px)`, async ({ page, browser, fixtures }) => {
    test.setTimeout(90_000);
    await setUp(page, width);
    const accountant = await fixtures.createUser("accountant", { name: "Cost Model Accountant" });
    const director = await fixtures.createUser("sales_director");
    // a long Armenian name, as on the real price list (made-up product and prices)
    const p = await fixtures.createProduct({ name: `CM${Date.now().toString(36)} Շարժիչի սինթետիկ յուղ 5W-30 4L`, brand: "Royal", unit: "4L", unit_price_amd: 21000 });
    await pool.query("UPDATE products SET silver_price_amd = 19000, bronze_price_amd = 21000, landing_cost_amd = 11000, net_cost_amd = 15000 WHERE id = $1", [p.id]);
    await loginViaUi(page, accountant.email);
    expect(await saveModel(page, { tRealRoyal: null })).toBe(200);
    // what an older app left on this phone: its own rates (now ignored and removed) and the person's own choices (kept)
    await page.evaluate(() => localStorage.setItem("fv_cost_calc", JSON.stringify({ v: 2, rates: { rate: 999, customs: 33, tRealRoyal: 3 }, target: 15, channel: "CVO", withFixed: true })));
    try {
      await page.goto("/#/pricelist");
      await page.locator("#calc-btn").click();
      await expect(page.locator(".sheet.cost-calc")).toBeVisible();
      await expect(page.locator("#cc-trial")).toBeHidden(); // the phone's old rates are not used: no trial
      await expect(page.locator("#cc-channel")).toHaveValue("CVO");
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem("fv_cost_calc")))).toEqual({ target: 15, withFixed: true, channel: "CVO", v: 3 });

      // 1. a changed rate is a trial: the amber bar in the rates sheet and in the calculator, nothing saved
      let settings = await openRates(page);
      const royal = () => page.locator('.cc-settings [data-rate="tRealRoyal"]');
      await expect(royal()).toHaveValue("0.4");
      await expect(page.locator('.cc-settings [data-rate="rate"]')).toHaveValue("366");
      await royal().fill("0.45");
      await expect(page.locator("#cc-set-trial")).toBeVisible();
      await expect(page.locator("#cc-set-trial .cc-trial-save")).toBeVisible(); // an accountant may save
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, "rates-trial");
      await settings.locator('[data-action="close"]').last().click();
      await expect(page.locator("#cc-trial")).toBeVisible();
      if (!shots) await expect(page.locator("#cc-trial")).toContainText("Trial values: not saved");
      await expect(page.locator("#cc-custom")).toBeVisible();
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, "calculator-trial");
      expect((await storedModel()).tRealRoyal).toBeUndefined();

      // Reset puts the company value back
      await page.locator("#cc-trial .cc-trial-reset").click();
      await expect(page.locator("#cc-trial")).toBeHidden();
      settings = await openRates(page);
      await expect(royal()).toHaveValue("0.4");
      await royal().fill("0.45");
      await settings.locator('[data-action="close"]').last().click();
      await expect(page.locator("#cc-trial")).toBeVisible();

      // 2. a reload forgets the trial: the company value is back, nothing was kept on the phone
      await page.reload();
      await page.locator("#calc-btn").click();
      await expect(page.locator("#cc-trial")).toBeHidden();
      settings = await openRates(page);
      await expect(royal()).toHaveValue("0.4");
      expect(await page.evaluate(() => "rates" in JSON.parse(localStorage.getItem("fv_cost_calc")))).toBe(false);

      // 3. a value outside its range is named and cannot be saved. Since 1.677.0 (plan step B4) it is named next to the field as it is
      //    typed and never becomes a trial value (before, it became one and only the save confirmation refused it)
      await royal().fill("9");
      await expect(settings.locator(".cc-in-err").first()).toBeVisible();
      await expect(settings.locator(".cc-in-err").first()).toContainText("5");
      await expect(royal()).toHaveAttribute("aria-invalid", "");
      await expect(page.locator("#cc-set-trial")).toBeHidden(); // nothing to save: the company value stays in use
      expect((await storedModel()).tRealRoyal).toBeUndefined();

      // 4. "Save as company values": the confirmation lists the value old → new, then it is the company's
      await royal().fill("0.45");
      await page.locator("#cc-set-trial .cc-trial-save").click();
      const confirm = page.locator(".cc-confirm");
      await expect(confirm.locator(".cc-change")).toHaveCount(1);
      await expect(confirm.locator(".cc-change")).toContainText("Royal");
      await expect(confirm.locator(".cc-change-val s")).toContainText("0.4 USD");
      await expect(confirm.locator(".cc-change-val b")).toContainText("0.45 USD");
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, "save-confirm");
      await confirm.locator("#cc-save-go").click();
      await expect(confirm).toHaveCount(0);
      await expect(page.locator("#cc-set-trial")).toBeHidden();
      await expect.poll(async () => (await storedModel()).tRealRoyal).toBe(0.45);
      await expect(royal()).toHaveValue("0.45");
      await expect(page.locator("#cc-last")).toContainText("Cost Model Accountant");

      // 4b. somebody saves the same value on another device while this sheet is open: this save is refused and explained next to the
      // button, the list now starts from THEIR value, and saving again changes only what this person typed
      expect(await saveModel(page, { tRealRoyal: 0.42 })).toBe(200); // (straight to the server: this open app does not know)
      await royal().fill("0.5");
      await page.locator("#cc-set-trial .cc-trial-save").click();
      await expect(confirm.locator(".cc-change-val s")).toContainText("0.45 USD");
      await confirm.locator("#cc-save-go").click();
      await expect(confirm.locator("#cc-save-error")).toBeVisible();
      await expect(confirm.locator(".cc-change")).toHaveCount(1);
      await expect(confirm.locator(".cc-change-val s")).toContainText("0.42 USD");
      await expect(confirm.locator(".cc-change-val b")).toContainText("0.5 USD");
      expect((await storedModel()).tRealRoyal).toBe(0.42);
      await confirm.locator("#cc-save-go").click();
      await expect(confirm).toHaveCount(0);
      await expect.poll(async () => (await storedModel()).tRealRoyal).toBe(0.5);
      await expect(page.locator("#cc-set-trial")).toBeHidden();
      // back to the value the rest of this test (and the other person below) expects, through the screen
      await royal().fill("0.45");
      await page.locator("#cc-set-trial .cc-trial-save").click();
      await confirm.locator("#cc-save-go").click();
      await expect(confirm).toHaveCount(0);
      await expect.poll(async () => (await storedModel()).tRealRoyal).toBe(0.45);

      // 5. another person who may open the calculator sees the new company value; they may try numbers but not save them
      const other = await newIdentityPage(browser);
      try {
        await other.page.setViewportSize({ width, height: 844 });
        await loginViaUi(other.page, director.email);
        await other.page.goto("/#/pricelist");
        await other.page.locator("#calc-btn").click();
        await openRates(other.page);
        const theirs = other.page.locator('.cc-settings [data-rate="tRealRoyal"]');
        await expect(theirs).toHaveValue("0.45");
        await theirs.fill("0.6");
        await expect(other.page.locator("#cc-set-trial")).toBeVisible();
        await expect(other.page.locator("#cc-set-trial .cc-trial-save")).toHaveCount(0);
        await expect(other.page.locator('.cc-settings details[data-sec="history"]')).toHaveCount(0);
        await other.page.locator("#cc-set-trial .cc-trial-reset").click();
        await expect(other.page.locator('.cc-settings [data-rate="tRealRoyal"]')).toHaveValue("0.45");
        expect(await saveModel(other.page, { tRealRoyal: 0.6 })).toBe(403); // the server decides, not the hidden button
      } finally {
        await other.context.close();
      }

      // 6. Settings > Finance > Cost model: the same sheet, who changed it last, and the history
      await page.goto("/#/settings?section=a-finance");
      const row = page.locator("#row-cost-model");
      await expect(row).toBeVisible();
      await expect(page.locator("#cost-model-last")).toContainText("Cost Model Accountant");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await row.scrollIntoViewIfNeeded();
      await shot(page, "settings-row");
      await row.click();
      settings = page.locator(".cc-settings");
      await expect(settings).toBeVisible();
      await expect(settings.locator("#cc-last")).toContainText("Cost Model Accountant");
      await settings.locator('details[data-sec="history"] summary').click();
      const first = settings.locator(".cc-history-list .cc-change").first();
      await expect(first).toContainText("Royal");
      await expect(first).toContainText("Cost Model Accountant");
      await expect(first.locator(".cc-change-val b")).toContainText("0.45 USD");
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, "settings-history");

      // the built-in value typed again and saved from here: the company value is the built-in one again (nothing stored for it)
      await settings.locator('details[data-sec="transport"] summary').click();
      await royal().fill("0.4");
      await page.locator("#cc-set-trial .cc-trial-save").click();
      await page.locator(".cc-confirm #cc-save-go").click();
      await expect(page.locator(".cc-confirm")).toHaveCount(0);
      await expect.poll(async () => (await storedModel()).tRealRoyal).toBeUndefined();
      // survives a reload
      await page.reload();
      await page.locator("#row-cost-model").click();
      await page.locator('.cc-settings details[data-sec="transport"] summary').click();
      await expect(royal()).toHaveValue("0.4");
    } finally {
      await saveModel(page, { tRealRoyal: null }).catch(() => {});
      await pool.query("DELETE FROM cost_model_log WHERE changed_by = ANY($1)", [[accountant.id, director.id]]);
    }
  });
}
