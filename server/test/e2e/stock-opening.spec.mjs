import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// The opening stock (plan X4, owner 2026-12-26): on the stock count's Month tab the accountant sees every product of the opening month's
// count with its difference in pieces and AMD, "recount needed" and "applied", and applies the chosen products after a confirm that shows
// the total difference. Made-up data. The Excel stop and the opening month are company settings: put back at the end.
const shots = process.env.SHOTS_DIR;
const shot = async (page, name) => {
  if (!shots) return;
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  await page.screenshot({ path: `${shots}/x4-${name}.png` });
};
const noSidewaysScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

async function setup(fixtures, tag) {
  const saved = (await pool.query("SELECT opening_count_month, excel_stopped_at, excel_last_order_day, excel_stopped_set_at FROM app_settings WHERE id = 1")).rows[0];
  const month = (await pool.query("SELECT to_char(date_trunc('month', (now() AT TIME ZONE 'Asia/Yerevan') - interval '1 month'), 'YYYY-MM-DD') AS m")).rows[0].m;
  const day = `${month.slice(0, 8)}03`;
  await pool.query(
    `UPDATE app_settings SET opening_count_month = $1, excel_stopped_at = COALESCE(excel_stopped_at, $1::date - interval '40 days'),
            excel_last_order_day = COALESCE(excel_last_order_day, $1::date - 42), excel_stopped_set_at = COALESCE(excel_stopped_set_at, $1::date - interval '40 days') WHERE id = 1`,
    [month]
  );
  const names = [["A Edge 0W-30 4L", 40, 38, 3200], ["B Magnatec 5W-40 1L", 60, 41, 1800], ["C GTX 10W-40 4L", 25, 25, 2900], ["D Transmax ATF 1L", 12, 15, 2100]];
  const ids = [];
  for (const [name, stock, counted, cost] of names) {
    const p = await fixtures.createProduct({ name: `${tag} ${name}` });
    await pool.query("UPDATE products SET stock_qty = $2, landing_cost_amd = $3, brand = 'Castrol', stock_changed_at = now() - interval '200 days' WHERE id = $1", [p.id, stock, cost]);
    await pool.query(
      `INSERT INTO stock_counts (month, product_id, planned_date, counted_qty, expected_qty, counted_at, counted_day, recount_required_at)
       VALUES ($1, $2, $3, $4, $5, ($3::date + interval '10 hours') AT TIME ZONE 'Asia/Yerevan', $3, $6)`,
      [month, p.id, day, counted, stock, Math.abs(counted - stock) > 10 ? new Date() : null]
    );
    ids.push(p.id);
  }
  await pool.query("INSERT INTO stock_count_days (day, planned, counted) VALUES ($1, 4, 4) ON CONFLICT (day) DO NOTHING", [day]);
  const restore = async () => {
    await pool.query("DELETE FROM stock_baseline_log WHERE product_id = ANY($1::int[])", [ids]);
    await pool.query("DELETE FROM stock_counts WHERE product_id = ANY($1::int[])", [ids]);
    await pool.query("UPDATE app_settings SET opening_count_month = $1, excel_stopped_at = $2, excel_last_order_day = $3, excel_stopped_set_at = $4 WHERE id = 1", [
      saved.opening_count_month, saved.excel_stopped_at, saved.excel_last_order_day, saved.excel_stopped_set_at,
    ]);
  };
  return { ids, restore };
}

test("opening stock: the accountant sees the differences and applies the chosen products (en, 390 px, dark)", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  const tag = `SO${Date.now().toString(36)}`;
  const { ids, restore } = await setup(fixtures, tag);
  try {
    await page.addInitScript(() => {
      localStorage.setItem("fieldvisits_lang", "en");
      localStorage.setItem("fieldvisits_theme", "dark");
    });
    await page.setViewportSize({ width: 390, height: 844 });
    const acc = await fixtures.createUser("accountant");
    await loginViaUi(page, acc.email);
    await page.goto("/#/stock-count?tab=month");
    const rowA = page.locator(`.sco-row[data-id="${ids[0]}"]`);
    const rowB = page.locator(`.sco-row[data-id="${ids[1]}"]`);
    await expect(rowA).toBeVisible({ timeout: 15000 });
    await expect(rowB).toContainText("Recount needed");
    await expect(rowB.locator("input[type=checkbox]")).toBeDisabled();
    await expect(rowA).toContainText("−6,400");
    expect(await noSidewaysScroll(page)).toBe(true);
    await rowA.scrollIntoViewIfNeeded();
    await shot(page, "apply-list-en-390-dark");
    await rowA.locator("input[type=checkbox]").check();
    await page.locator("#sco-apply-picked").click();
    await expect(page.locator(".sco-sheet")).toBeVisible();
    await expect(page.locator(".sco-sheet")).toContainText("−6,400");
    await shot(page, "apply-confirm-en-390-dark");
    const applied = page.waitForResponse((r) => r.url().includes("/api/stock-count/apply") && r.request().method() === "POST");
    await page.locator('.sco-sheet [data-act="yes"]').click();
    expect((await applied).status()).toBe(200);
    await expect(rowA).toContainText("Applied");
    expect((await pool.query("SELECT stock_qty FROM products WHERE id = $1", [ids[0]])).rows[0].stock_qty).toBe(38);
    expect((await pool.query("SELECT stock_qty FROM products WHERE id = $1", [ids[2]])).rows[0].stock_qty).toBe(25);
  } finally {
    await restore();
  }
});

test("opening stock: Armenian, 320 px, the warehouse manager does not see it", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  const tag = `SO${Date.now().toString(36)}h`;
  const { ids, restore } = await setup(fixtures, tag);
  try {
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await page.setViewportSize({ width: 320, height: 700 });
    const ceo = await fixtures.createUser("ceo");
    await loginViaUi(page, ceo.email);
    await page.goto("/#/stock-count?tab=month");
    const rowB = page.locator(`.sco-row[data-id="${ids[1]}"]`);
    await expect(rowB).toBeVisible({ timeout: 15000 });
    await expect(rowB).toContainText("Պետք է կրկին հաշվել");
    expect(await noSidewaysScroll(page)).toBe(true);
    const box = await page.locator(`.sco-row[data-id="${ids[0]}"] .sco-pick`).boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    // scrolled to the end of the list: the last row stands above the sticky Apply bar, the bar above the bottom nav
    const gap = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".sco-row")];
      const last = rows.at(-1);
      const bar = document.querySelector(".sco-actions");
      let scroller = last.parentElement;
      while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
      (scroller ?? document.scrollingElement).scrollBy(0, last.getBoundingClientRect().bottom - bar.getBoundingClientRect().top + 8);
      const nav = document.querySelector("#nav-bar:not([hidden])");
      return { row: bar.getBoundingClientRect().top - last.getBoundingClientRect().bottom, nav: nav ? nav.getBoundingClientRect().top - bar.getBoundingClientRect().bottom : 0 };
    });
    expect(gap.row).toBeGreaterThanOrEqual(0);
    expect(gap.nav).toBeGreaterThanOrEqual(0);
    await shot(page, "apply-list-hy-320");

    const wm = await fixtures.createUser("warehouse_manager");
    await page.context().clearCookies();
    await loginViaUi(page, wm.email);
    await page.goto("/#/stock-count?tab=month");
    await expect(page.locator(".sc-days")).toBeVisible({ timeout: 15000 });
    await expect(page.locator(".sco-row")).toHaveCount(0);
  } finally {
    await restore();
  }
});

test("@iphone the counter: a product needing a recount is due again as 'Count again', still blind", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  const tag = `SR${Date.now().toString(36)}`;
  const saved = (await pool.query("SELECT opening_count_month FROM app_settings WHERE id = 1")).rows[0];
  const p = await fixtures.createProduct({ name: `${tag} Recount Edge 5W-30` });
  await pool.query("UPDATE products SET stock_qty = 50, landing_cost_amd = 3000, brand = 'Castrol' WHERE id = $1", [p.id]);
  // counted yesterday with a big difference (today the 1st: the last day of the opening month, inside the next month's 7-day window)
  const { rows: [d] } = await pool.query(
    `SELECT to_char(t, 'YYYY-MM-DD') AS today, to_char(t - 1, 'YYYY-MM-DD') AS yesterday, to_char(date_trunc('month', t - 1), 'YYYY-MM-DD') AS month
       FROM (SELECT (now() AT TIME ZONE 'Asia/Yerevan')::date AS t) x`
  );
  await pool.query("UPDATE app_settings SET opening_count_month = $1 WHERE id = 1", [d.month]);
  await pool.query(`DELETE FROM stock_count_days WHERE day = $1`, [d.today]);
  await pool.query(
    `INSERT INTO stock_counts (month, product_id, planned_date, counted_qty, expected_qty, counted_at, counted_day, recount_required_at, reported_at)
     VALUES ($1, $2, $3, 20, 50, now() - interval '1 day', $3, now() - interval '1 day', now() - interval '1 day')`,
    [d.month, p.id, d.yesterday]
  );
  try {
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "en"));
    await page.setViewportSize({ width: 390, height: 844 });
    const wm = await fixtures.createUser("warehouse_manager");
    await loginViaUi(page, wm.email);
    await page.goto("/#/stock-count");
    await page.locator("#sc-search").fill(tag);
    const row = page.locator(`.sc-row[data-id="${p.id}"]`);
    await expect(row).toBeVisible({ timeout: 15000 });
    await expect(row).toContainText("Count again: big difference");
    await expect(row.locator(".sc-excel")).toHaveCount(0); // blind: neither the app's number nor the first count
    await expect(row.locator(".sc-qty")).toHaveValue("");
    const saved2 = page.waitForResponse((r) => r.url().includes(`/api/stock-count/items/${p.id}`) && r.request().method() === "PUT");
    await row.locator(".sc-qty").fill("21");
    await row.locator(".sc-qty").press("Enter");
    expect((await saved2).status()).toBe(200);
    await expect(row).toHaveClass(/is-counted/);
    const r = (await pool.query("SELECT counted_qty, first_counted_qty, recount_required_at FROM stock_counts WHERE product_id = $1", [p.id])).rows[0];
    expect([r.counted_qty, r.first_counted_qty, r.recount_required_at]).toEqual([21, 20, null]);
  } finally {
    await pool.query("DELETE FROM stock_counts WHERE product_id = $1", [p.id]);
    await pool.query("UPDATE app_settings SET opening_count_month = $1 WHERE id = 1", [saved.opening_count_month]);
  }
});

test("opening stock: after Month -> Day -> Month one tap opens one confirm and sends one request", async ({ page, fixtures }) => {
  test.setTimeout(60_000);
  const tag = `SO${Date.now().toString(36)}t`;
  const { ids, restore } = await setup(fixtures, tag);
  try {
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "en"));
    await page.setViewportSize({ width: 390, height: 844 });
    const acc = await fixtures.createUser("accountant");
    await loginViaUi(page, acc.email);
    await page.goto("/#/stock-count?tab=month");
    await expect(page.locator(`.sco-row[data-id="${ids[0]}"]`)).toBeVisible({ timeout: 15000 });
    for (let i = 0; i < 2; i++) {
      await page.locator('[data-tab="day"]').click();
      await expect(page.locator("#sc-opening")).toBeHidden();
      await page.locator('[data-tab="month"]').click();
      await expect(page.locator(`.sco-row[data-id="${ids[0]}"]`)).toBeVisible();
    }
    let posts = 0;
    page.on("request", (r) => r.url().includes("/api/stock-count/apply") && r.method() === "POST" && (posts += 1));
    await page.locator(`.sco-row[data-id="${ids[0]}"] input[type=checkbox]`).check();
    await page.locator("#sco-apply-picked").click();
    await expect(page.locator(".sco-sheet")).toHaveCount(1);
    const applied = page.waitForResponse((r) => r.url().includes("/api/stock-count/apply") && r.request().method() === "POST");
    await page.locator('.sco-sheet [data-act="yes"]').click();
    expect((await applied).status()).toBe(200);
    await expect(page.locator(`.sco-row[data-id="${ids[0]}"]`)).toContainText("Applied");
    await page.waitForTimeout(500);
    expect(posts).toBe(1);
    await expect(page.locator(".sco-sheet")).toHaveCount(0);
  } finally {
    await restore();
  }
});
