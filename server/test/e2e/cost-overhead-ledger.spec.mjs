// Overhead items measured from the cash ledger every month (docs/data-simplification-plan.md step B5; server products/overheadFromLedger.js,
// client js/costOverheadLedger.js inside the Cost model sheet). An accountant opens Settings > Finance > Cost model from the monthly
// notification's link, sees where every overhead item comes from (Ledger / Manual / Frozen / Pending), how one was measured, freezes one
// and confirms the value that waits because it moved more than 25 %. A role that only reads the cost model sees the values, no ledger.
// The measurement is seeded straight into the database (the run's record); the values themselves are put back at the end.
// SHOTS_DIR=<dir> also saves screenshots: SHOTS_LANG (hy | en, default hy), SHOTS_THEME=dark -> <dir>/b5-<name>-<lang>-<width>[-dark].png
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

const shots = process.env.SHOTS_DIR;
const shot = async (page, name) => {
  if (!shots) return;
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  await page.screenshot({ path: `${shots}/b5-${name}-${process.env.SHOTS_LANG || "hy"}-${page.viewportSize().width}${process.env.SHOTS_THEME === "dark" ? "-dark" : ""}.png`, fullPage: false });
};
const noSidewaysScroll = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".sheet.cost-calc")].every((el) => el.scrollWidth <= el.clientWidth + 1));
// a word of an item's name never wraps inside (a long Armenian word on a narrow phone): every word's box is on one line
const brokenWords = (page) =>
  page.evaluate(() => {
    const broken = [];
    for (const el of document.querySelectorAll(".cc-settings .cc-item-name")) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        for (const m of n.data.matchAll(/\S+/g)) {
          const r = document.createRange();
          r.setStart(n, m.index);
          r.setEnd(n, m.index + m[0].length);
          const tops = new Set([...r.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)));
          if (tops.size > 1) broken.push(m[0]);
        }
      }
    }
    return broken;
  });
const modelItems = async () => {
  const stored = (await pool.query("SELECT cost_model FROM app_settings WHERE id = 1")).rows[0]?.cost_model ?? {};
  return stored.items ?? null;
};
const putModel = (page, patch) =>
  page.evaluate(async (p) => {
    const csrf = decodeURIComponent(document.cookie.match(/(?:^|; )csrf_token=([^;]+)/)[1]);
    const res = await fetch("/api/settings/cost-model", { method: "PUT", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify({ patch: p }) });
    return res.status;
  }, patch);

// what one monthly run left: payroll measured at its current value, office lower (within 25 %), marketing half (waits), fuel per litre
async function seedRun(current) {
  const cat = async (name) => (await pool.query("SELECT id, name FROM cash_categories WHERE lower(name) = $1", [name])).rows[0] ?? { id: null, name };
  const c = async (...names) => Promise.all(names.map(async (n) => ({ name: n, ...(await cat(n)), category: (await cat(n)).name })));
  const pct = (id, value, spend, extra = {}) => ({ kind: "pct", spend_amd: spend, net_amd: spend - (extra.commission_amd ?? 0), base: 120000000, value, problem: null, ...extra });
  const measured = {
    payroll: {
      ...pct("payroll", current.payroll, Math.round((current.payroll / 100) * 120000000) + 2400000, { commission_amd: 2400000, commission_months: { payroll: 6, rates: 6 }, fx_missing_rows: 2 }),
      categories: await c("salary"),
    },
    office: { ...pct("office", 4.2, 5040000), categories: await c("office", "other") },
    marketing: { ...pct("marketing", Math.round(current.marketing * 50) / 100, Math.round(current.marketing * 600000)), categories: await c("marketing") },
    finance: { ...pct("finance", current.finance, Math.round(current.finance * 1200000)), categories: await c("interest") },
    fuel: { kind: "liter", spend_amd: 1080000, net_amd: 1080000, base: 36000, value: 30, problem: null, categories: await c("fuel") },
    maintenance: { kind: "liter", spend_amd: 240000, net_amd: 240000, base: 36000, value: 6.67, problem: null, categories: await c("maintenance") },
  };
  // the commission: December-May at the cost model's rates, June-November from Payroll
  const months = ["2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"];
  const commission_by_month = Object.fromEntries(months.map((m, i) => [m, { source: i < 6 ? "rates" : "payroll", amd: 200000 }]));
  // the last change of a value: this run (the cash ledger, no person)
  await pool.query("INSERT INTO cost_model_log (key, old_value, new_value, changed_by, source, version, note) VALUES ('items.office', '{}'::jsonb, '{}'::jsonb, NULL, 'ledger', 0, 'e2e B5')");
  const breakdown = { months, commission_by_month, totals: { sales_amd: 120000000, liters: 36000, months_with_sales: 12, months_with_ledger: 12 }, reasons: [] };
  const { rows } = await pool.query(
    `INSERT INTO cost_overhead_runs (period_from, period_to, trigger, status, measured, breakdown, outcome, note)
     VALUES ('2025-12-01', '2026-11-30', 'manual', 'done', $1::jsonb, $2::jsonb, '{}'::jsonb, 'e2e B5') RETURNING id`,
    [JSON.stringify(measured), JSON.stringify(breakdown)]
  );
  await pool.query("UPDATE cost_overhead_proposals SET status = 'superseded' WHERE status = 'pending'");
  await pool.query("INSERT INTO cost_overhead_proposals (run_id, item_id, old_value, new_value) VALUES ($1, 'marketing', $2, $3)", [rows[0].id, current.marketing, measured.marketing.value]);
  return { runId: rows[0].id, marketingNew: measured.marketing.value };
}

test("@smoke Cost model: where each overhead item comes from, how it was measured, freeze, confirm the value that waits (390 and 320 px)", async ({ page, fixtures }) => {
  test.setTimeout(90_000);
  const lang = shots ? process.env.SHOTS_LANG || "hy" : "en";
  await page.addInitScript(
    ([l, theme]) => {
      localStorage.setItem("fieldvisits_lang", l);
      if (theme) localStorage.setItem("fieldvisits_theme", theme);
    },
    [lang, process.env.SHOTS_THEME || ""]
  );
  await page.setViewportSize({ width: 390, height: 844 });
  const accountant = await fixtures.createUser("accountant", { name: "Overhead Accountant" });
  await loginViaUi(page, accountant.email);
  const itemsBefore = await modelItems();
  const current = Object.fromEntries((await page.evaluate(async () => (await (await fetch("/api/settings/cost-model")).json()).model.items)).map((i) => [i.id, i.value]));
  await pool.query("UPDATE cost_overhead_rules SET frozen = false, frozen_reason = NULL, frozen_by = NULL, frozen_at = NULL");
  // a custom item with a long Armenian name, as an accountant would add it
  const withCustom = (await page.evaluate(async () => (await (await fetch("/api/settings/cost-model")).json()).model.items))
    .map((i) => ({ id: i.id, kind: i.kind, value: i.value, on: i.on !== false, ...(i.custom ? { label: i.label } : {}) }))
    .concat([{ id: "e2e_b5_custom", label: "Ներկայացուցչական ծախսեր", kind: "pct", value: 0.1, on: true }]);
  expect(await putModel(page, { items: withCustom })).toBe(200);
  const { runId, marketingNew } = await seedRun(current);
  try {
    // the notification's link opens the Cost model sheet
    await page.goto("/#/settings?section=cost-model");
    const sheet = page.locator(".cc-settings");
    await expect(sheet).toBeVisible();
    await sheet.locator('details[data-sec="items"] summary').click();
    const box = sheet.locator("#cc-led");
    await expect(box.locator("#cc-led-recalc")).toBeVisible();
    const item = (id) => sheet.locator(`.cc-item[data-item="${id}"]`);
    await expect(item("office").locator(".cc-led-chip-ledger")).toBeVisible();
    await expect(item("marketing").locator(".cc-led-chip-pending")).toBeVisible();
    await expect(item("payroll_tax").locator(".cc-led-chip-manual")).toBeVisible();
    await expect(item("payroll_tax").locator("[data-led-freeze]")).toHaveCount(0); // not measured: nothing to freeze
    if (lang === "en") await expect(item("office").locator(".cc-led-text")).toContainText("measured 4.2 % of price · 2025-12 – 2026-11");
    await expect(box.locator(".cc-led-prop")).toHaveCount(1);
    await expect(box.locator(".cc-led-prop-fx")).toHaveCount(0); // marketing has no dollar rows without a rate
    if (lang === "en") await expect(sheet.locator("#cc-last")).toContainText("Last changed by Cash ledger");
    expect(await noSidewaysScroll(page)).toBe(true);
    expect(await brokenWords(page)).toEqual([]);
    // every button of the box and the item lines is a 44 px target
    const small = await sheet.locator("#cc-led button, .cc-led-line button").evaluateAll((els) => els.filter((b) => b.getBoundingClientRect().height < 44).length);
    expect(small).toBe(0);
    await box.scrollIntoViewIfNeeded();
    await shot(page, "ledger-box");

    // how payroll was measured: categories, spend, commissions taken out, sales, the formula
    await item("payroll").locator("[data-led-how]").click();
    const how = page.locator(".info-popup .cc-led-how-doc");
    await expect(how).toBeVisible();
    await expect(how.locator(".cc-led-cats li")).toHaveCount(1);
    await expect(how).toContainText("÷");
    await expect(how).toContainText("120");
    await expect(how.locator(".cc-led-how-fx")).toBeVisible();
    if (lang === "en") {
      await expect(how.locator(".cc-led-how-fx")).toContainText("2 dollar rows without a rate are not counted");
      await expect(how).toContainText("2025-12 – 2026-05: at the cost model's commission rates");
      await expect(how).toContainText("2026-06 – 2026-11: commission from Payroll");
    }
    await shot(page, "how-measured");
    await page.locator(".info-popup [data-action='close']").click();

    // freeze office: the chip says so at once, the server keeps it, the history has the row
    await item("office").locator("[data-led-freeze]").click();
    await expect(item("office").locator(".cc-led-chip-frozen")).toBeVisible();
    await expect(item("office").locator("[data-led-freeze]")).toHaveAttribute("aria-pressed", "true");
    await expect.poll(async () => (await pool.query("SELECT frozen FROM cost_overhead_rules WHERE item_id = 'office'")).rows[0].frozen).toBe(true);
    if (lang === "en") await expect(item("office").locator(".cc-led-text")).toContainText("measured 4.2 % of price, frozen at");

    // confirm marketing: the value becomes the company's, the proposal is gone, the history names the accountant
    await sheet.locator(`[data-prop-confirm]`).click();
    await expect(box.locator(".cc-led-prop")).toHaveCount(0);
    await expect(item("marketing").locator("[data-item-val]")).toHaveValue(String(marketingNew));
    await expect(item("marketing").locator(".cc-led-chip-ledger")).toBeVisible();
    const { rows: log } = await pool.query("SELECT key, source, changed_by FROM cost_model_log WHERE source = 'ledger_confirmed' AND changed_by = $1", [accountant.id]);
    expect(log.map((l) => l.key)).toEqual(["items.marketing"]);
    expect(await noSidewaysScroll(page)).toBe(true);
    await item("office").scrollIntoViewIfNeeded();
    await shot(page, "after-confirm");

    // the smallest phone: nothing sideways, every target still 44 px
    await page.setViewportSize({ width: 320, height: 700 });
    expect(await noSidewaysScroll(page)).toBe(true);
    expect(await sheet.locator("#cc-led button, .cc-led-line button").evaluateAll((els) => els.filter((b) => b.getBoundingClientRect().height < 44).length)).toBe(0);
    expect(await brokenWords(page)).toEqual([]);
    // every name on its own full row: the switch, value and unit under it
    const rows = await sheet.locator(".cc-item").evaluateAll((els) =>
      els.map((el) => ({ name: el.querySelector(".cc-item-name").getBoundingClientRect(), val: el.querySelector(".cc-item-val").getBoundingClientRect() }))
    );
    for (const r of rows) expect(r.val.top).toBeGreaterThanOrEqual(r.name.bottom - 1);
    await item("payroll_tax").scrollIntoViewIfNeeded();
    await shot(page, "items-320");
    await item("e2e_b5_custom").scrollIntoViewIfNeeded();
    await shot(page, "items-320-custom");
    await page.setViewportSize({ width: 390, height: 844 });

    // a value typed by hand for a measured item: the save confirmation says it will be frozen
    await item("fuel").locator("[data-item-val]").fill("31");
    await page.locator("#cc-set-trial .cc-trial-save").click();
    await expect(page.locator(".cc-confirm #cc-save-freeze")).toBeVisible();
    await shot(page, "save-freezes");
    await page.locator(".cc-confirm [data-action='close']").first().click();

    // the link opened the sheet once: closing it and redrawing the page (a language change) does not open it again
    await page.locator(".cc-confirm").waitFor({ state: "detached" }).catch(() => {});
    await sheet.locator("[data-action='close']").first().click();
    await expect(sheet).toHaveCount(0);
    await page.evaluate(() => document.querySelector("#toggle-language").click());
    await expect(page.locator("#row-cost-model")).toBeVisible();
    await page.waitForTimeout(600);
    await expect(page.locator(".cc-settings")).toHaveCount(0);
    await page.evaluate(() => document.querySelector("#toggle-language").click());
    await page.waitForTimeout(600);
    await expect(page.locator(".cc-settings")).toHaveCount(0);
  } finally {
    await putModel(page, { items: itemsBefore }).catch(() => {});
    await pool.query("UPDATE cost_overhead_rules SET frozen = false, frozen_reason = NULL, frozen_by = NULL, frozen_at = NULL");
    await pool.query("DELETE FROM cost_overhead_runs WHERE id = $1", [runId]);
    await pool.query("DELETE FROM cost_model_log WHERE changed_by = $1 OR note = 'e2e B5'", [accountant.id]);
  }
});

test("@smoke a role that only reads the cost model sees the values, nothing of the ledger", async ({ page, fixtures }) => {
  const director = await fixtures.createUser("operations_director");
  await loginViaUi(page, director.email);
  await page.setViewportSize({ width: 390, height: 844 });
  const res = await page.evaluate(async () => {
    const r = await fetch("/api/settings/cost-model/overhead");
    const m = await fetch("/api/settings/cost-model");
    return { overhead: r.status, model: m.status, ledger: m.ok ? "ledger" in (await m.json()) : null };
  });
  expect(res.overhead).toBe(403);
  if (res.model === 200) expect(res.ledger).toBe(false);
});
