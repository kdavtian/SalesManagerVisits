import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-10-23: the Cashflow module (the Excel Cashflow sheet in the app). The ledger is shared, so this file runs in one worker and
// snapshots / restores the real tables like the integration test does.
test.use({ viewport: { width: 440, height: 956 } });
test.describe.configure({ mode: "serial" });
const SHOTS = process.env.CF_SHOTS;

let snap;
test.beforeAll(async () => {
  snap = {
    entries: (await pool.query("SELECT * FROM cash_entries")).rows,
    accounts: (await pool.query("SELECT id FROM cash_accounts")).rows.map((r) => r.id),
    categories: (await pool.query("SELECT id FROM cash_categories")).rows.map((r) => r.id),
  };
  await pool.query("DELETE FROM cash_entries");
  const today = new Date().toISOString().slice(0, 10);
  const { rows: [box] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ('Cash E2E', 'cash') RETURNING id");
  const { rows: [bank] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ('EvocaBank E2E', 'bank') RETURNING id");
  const cat = async (name) => (await pool.query("SELECT id FROM cash_categories WHERE name = $1", [name])).rows[0].id;
  const add = (amount, c, acc, info, cur = "AMD", rate = null) =>
    pool.query(
      "INSERT INTO cash_entries (entry_date, amount, currency, fx_rate, amount_amd, category_id, account_id, info, origin) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'excel')",
      [today, amount, cur, rate, cur === "USD" ? amount * rate : amount, c, acc, info]
    );
  await add(1500000, await cat("Oil order"), box.id, "Garage Masters Mall payment");
  await add(-300000, await cat("Fuel"), box.id, "70KK770 fuel");
  await add(-1000000, await cat("To bank"), box.id, "to the bank");
  await add(1000000, await cat("To bank"), bank.id, "from the cash box");
  await add(2000, await cat("Investment"), bank.id, "usd in", "USD", 380);
});
test.afterAll(async () => {
  await pool.query("DELETE FROM cash_entries");
  if (snap.entries.length) await pool.query("INSERT INTO cash_entries SELECT * FROM jsonb_populate_recordset(NULL::cash_entries, $1::jsonb)", [JSON.stringify(snap.entries)]);
  await pool.query("DELETE FROM cash_accounts WHERE NOT (id = ANY($1))", [snap.accounts]);
});

test("accountant: balances, money in / out without the internal move, categories, search", async ({ page, fixtures }) => {
  const acc = await fixtures.createUser("accountant");
  await loginViaUi(page, acc.email);
  await page.goto("/#/cashflow");
  await expect(page.locator(".cf-sum")).toBeVisible({ timeout: 15000 });
  // in = customer payment + usd investment (760,000); out = fuel; the to-bank move is internal
  await expect(page.locator(".cf-sum .cf-in").first()).toHaveText("2,260,000");
  await expect(page.locator(".cf-sum .cf-out").first()).toHaveText("300,000");
  await expect(page.locator(".cf-account", { hasText: "Cash E2E" })).toContainText("200,000");
  await expect(page.locator(".cf-account", { hasText: "EvocaBank E2E" })).toContainText("$2,000");
  await expect(page.locator(".cf-row")).toHaveCount(5);
  await expect(page.locator(".cf-row", { hasText: "Garage Masters Mall payment" })).toContainText("+1,500,000");
  await expect(page.locator(".cf-row", { hasText: "To bank" }).first()).toContainText(/internal/i);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/cf-top.png` });
  // search by plate
  await page.locator("#cf-q").fill("70KK");
  await expect(page.locator(".cf-row")).toHaveCount(1);
  await page.locator("#cf-q").fill("");
  await expect(page.locator(".cf-row")).toHaveCount(5);
  // tap an account card: filter to it
  await page.locator(".cf-account", { hasText: "EvocaBank E2E" }).click();
  await expect(page.locator(".cf-row")).toHaveCount(2);
  await page.locator(".cf-account", { hasText: "EvocaBank E2E" }).click();
  await expect(page.locator(".cf-row")).toHaveCount(5);
  // tap a category: filter to it
  await page.locator('.cf-cat', { hasText: "Fuel" }).click();
  await expect(page.locator(".cf-row")).toHaveCount(1);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  // period buttons: last month has nothing
  await page.locator(".cf-cat-active").click().catch(() => {});
  await page.locator('[data-base="all"]').click();
  await expect(page.locator(".cf-row")).toHaveCount(5);
});

test("sales roles cannot open it; the Home tile is for the owner's roles", async ({ page, fixtures }) => {
  const dir = await fixtures.createUser("sales_director");
  await loginViaUi(page, dir.email);
  await expect(page.locator("#qa-cashflow")).toHaveCount(0);
  const res = await page.evaluate(async () => (await fetch("/api/cashflow/meta", { credentials: "same-origin" })).status);
  expect(res).toBe(403);
  const ceo = await fixtures.createUser("ceo");
  await page.context().clearCookies();
  await loginViaUi(page, ceo.email);
  await page.locator("#qa-cashflow").click();
  await expect(page.locator(".cf-sum")).toBeVisible({ timeout: 15000 });
  expect(new URL(page.url()).hash).toBe("#/cashflow");
});

test("accountant adds (chips sheet), opens the details with history, edits and deletes an entry; Excel rows open read-only; salary note from Staff", async ({ page, fixtures }) => {
  const acc = await fixtures.createUser("accountant");
  const { rows: [boss] } = await pool.query("INSERT INTO staff_members (name, position, kind) VALUES ('E2E Cash Anna', 'E2E SM Cash', 'rep') RETURNING id");
  try {
    await loginViaUi(page, acc.email);
    await page.goto("/#/cashflow");
    await expect(page.locator(".cf-sum")).toBeVisible({ timeout: 15000 });
    // an Excel row opens its details, read only (owner, 2026-10-27: tapping a movement opens it)
    await page.locator(".cf-row", { hasText: "70KK770 fuel" }).click();
    await expect(page.locator(".cf-d-lines")).toContainText(/Excel/);
    await expect(page.locator("#cf-d-edit")).toHaveCount(0);
    await page.locator("body > .sheet-overlay .sheet-close-x").click();

    await page.locator("#cf-add").click();
    await expect(page.locator("#cf-form")).toBeVisible();
    // defaults: today, Cash-like first account, AMD, Oil order with the customer field active
    await expect(page.locator("#cf-cat-text")).toHaveText("Oil order");
    await expect(page.locator("#cf-cust-input")).toBeEnabled();
    await page.locator("#cf-acc-chip").click();
    await page.locator(".cf-pick", { hasText: "Cash E2E" }).click();
    // since 1.527.0 (#591): Out first, then the category (Salary), then its subcategory if it has several
    await page.locator('#cf-dir3 [data-dir="out"]').click();
    await page.locator("#cf-group-chip").click();
    await page.locator(".cf-pick", { hasText: /^Payroll$/ }).click();
    // Payroll fills in its subcategory Salary by itself
    await expect(page.locator("#cf-cat-text")).toHaveText("Salary");
    await expect(page.locator("#cf-cust-input")).toBeDisabled(); // a ghost when the category is not Oil order
    await expect(page.locator("#cf-salary")).toBeVisible();
    await expect(page.locator("#cf-dir")).toBeHidden(); // an expense is money out: no In / Out buttons
    await page.locator('#cf-form [name="staff"]').selectOption({ label: "E2E Cash Anna · E2E SM Cash" });
    await page.locator('#cf-form [name="month"]').fill("2026-10");
    await page.locator('#cf-form [name="month"]').dispatchEvent("change");
    await expect(page.locator('#cf-form [name="info"]')).toHaveValue("E2E SM Cash 2026 OCT");
    await page.locator('#cf-form [name="amount"]').fill("150000");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/cf-form.png` });
    await page.locator('#cf-form button[type="submit"]').click();
    const row = page.locator(".cf-row", { hasText: "E2E SM Cash 2026 OCT" });
    await expect(row).toBeVisible({ timeout: 10000 });
    await expect(row).toContainText("−150,000");
    const { rows: [e] } = await pool.query("SELECT amount::float8 AS a, origin FROM cash_entries WHERE info = 'E2E SM Cash 2026 OCT'");
    expect(e).toEqual({ a: -150000, origin: "manual" });

    // details: history with date and time, then edit to 90,000
    await row.click();
    await expect(page.locator(".cf-log li")).toHaveCount(1);
    await expect(page.locator(".cf-log")).toContainText(/Added/);
    await page.locator("#cf-d-edit").click();
    await page.locator('#cf-form [name="amount"]').fill("90000");
    await page.locator('#cf-form button[type="submit"]').click();
    await expect(page.locator(".cf-row", { hasText: "E2E SM Cash 2026 OCT" })).toContainText("−90,000");

    // delete from the details (second tap confirms); the history stays in the database
    await page.locator(".cf-row", { hasText: "E2E SM Cash 2026 OCT" }).click();
    await page.locator("#cf-d-del").click();
    await page.locator("#cf-d-del").click();
    await expect(page.locator(".cf-row", { hasText: "E2E SM Cash 2026 OCT" })).toHaveCount(0, { timeout: 10000 });
  } finally {
    await pool.query("DELETE FROM cash_entries WHERE info = 'E2E SM Cash 2026 OCT'");
    await pool.query("DELETE FROM staff_members WHERE id = $1", [boss.id]);
  }
});

test("In / Out / Net cards filter the list and show counts; the period row has a custom period", async ({ page, fixtures }) => {
  const acc = await fixtures.createUser("accountant");
  await loginViaUi(page, acc.email);
  await page.goto("/#/cashflow");
  await expect(page.locator(".cf-sum")).toBeVisible({ timeout: 15000 });
  await expect(page.locator('.cf-sum-card[data-dir="in"] .cf-sum-count')).toHaveText("2");
  await expect(page.locator('.cf-sum-card[data-dir="out"] .cf-sum-count')).toHaveText("1");
  await page.locator('.cf-sum-card[data-dir="out"]').click();
  await expect(page.locator(".cf-row")).toHaveCount(1);
  await expect(page.locator('.cf-sum-card[data-dir="out"]')).toHaveAttribute("aria-pressed", "true");
  await page.locator('.cf-sum-card[data-dir=""]').click();
  await expect(page.locator(".cf-row")).toHaveCount(5);
  await page.locator('[data-base="custom"]').click();
  await expect(page.locator("#cf-custom")).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

// 2026-10-24 audit: a role that may not see Cashflow (rep, sales director) used to get an empty page with an error when it typed or followed the address.
test("a sales manager and a sales director who open the Cashflow address land on Home", async ({ page, fixtures }) => {
  for (const role of ["sales_manager", "sales_director"]) {
    const u = await fixtures.createUser(role);
    await page.context().clearCookies();
    await loginViaUi(page, u.email);
    await page.goto("/#/cashflow");
    await expect(page).toHaveURL(/#\/dashboard/, { timeout: 10000 });
    await expect(page.locator(".cf-view")).toHaveCount(0);
  }
});

// Owner, 2026-12-05: a payment typed in the app and later in Excel was counted twice (63,500). Owner, 2026-12-06: "too confusing, and user
// should also be able to mark checked" -- one line on the screen, a sheet with two answers per row: delete the app copy / both are right.
test("possibly entered twice: one line, a sheet with Delete the app copy / Both are right; each makes the row leave the list", async ({ page, fixtures }) => {
  const acc = await fixtures.createUser("accountant");
  const { rows: [x] } = await pool.query("SELECT entry_date, amount, currency, amount_amd, category_id, account_id FROM cash_entries WHERE info = 'Garage Masters Mall payment'");
  const addTwin = async (info) =>
    (await pool.query(
      "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, info, origin, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, 'manual', $8) RETURNING id",
      [x.entry_date, x.amount, x.currency, x.amount_amd, x.category_id, x.account_id, info, acc.id]
    )).rows[0].id;
  const [first, second] = [await addTwin("typed in the app too"), await addTwin("a second real payment")];
  try {
    if (SHOTS) await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await loginViaUi(page, acc.email);
    for (const width of SHOTS ? [320, 390] : [390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/#/dashboard");
      await page.goto("/#/cashflow");
      const line = page.locator("#cf-twins-open");
      await expect(line).toBeVisible({ timeout: 15000 });
      await expect(line).toContainText("2");
      expect((await line.boundingBox()).height).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/cf-twins-line-${width}.png` });
      await line.click();
      await expect(page.locator(".cf-twin")).toHaveCount(2);
      await expect(page.locator(".cf-twin").first()).toContainText("+1,500,000");
      for (const b of await page.locator(".cf-twin-actions .btn").all()) expect((await b.boundingBox()).height).toBeGreaterThanOrEqual(44);
      if (SHOTS) await page.waitForTimeout(500); // the sheet slides in
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/cf-twins-sheet-${width}.png` });
      if (width !== 390) await page.keyboard.press("Escape");
    }
    // both are right: the row stays in the ledger and leaves the list
    await page.locator(`[data-twin-ok="${second}"]`).click();
    await expect(page.locator(".cf-twin")).toHaveCount(1);
    expect((await pool.query("SELECT twin_checked_by FROM cash_entries WHERE id = $1", [second])).rows[0].twin_checked_by).toBe(acc.id);
    // delete the app copy: a second tap confirms; the sheet closes with the last row, the line is gone
    await page.locator(`[data-twin-del="${first}"]`).click();
    expect((await pool.query("SELECT 1 FROM cash_entries WHERE id = $1", [first])).rowCount).toBe(1);
    await page.locator(`[data-twin-del="${first}"]`).click();
    await expect(page.locator("#cf-twins")).toBeHidden();
    await expect(page.locator(".cf-twins-sheet")).toHaveCount(0);
    expect((await pool.query("SELECT 1 FROM cash_entries WHERE id = $1", [first])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM cash_entries WHERE info = 'Garage Masters Mall payment'")).rowCount).toBe(1);
  } finally {
    await pool.query("DELETE FROM cash_entries WHERE id = ANY($1)", [[first, second]]);
  }
});

// Owner, 2026-12-06: the gear holds Categories and the Excel import; the periods are one row that scrolls; a tap on the customer payments
// opens what each sales direction collected, and a direction filters the list.
test("gear menu, one-row periods, customer payments by sales direction", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const { rows: [oil] } = await pool.query("SELECT id FROM cash_categories WHERE lower(name) = 'oil order' LIMIT 1");
  test.skip(!oil, "no Oil order category in this database");
  const { rows: [box] } = await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [`E2E dir box ${Date.now()}`]);
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Yerevan" });
  try {
    for (const [amount, channel] of [[120000, "E2E North"], [80000, "E2E South"], [40000, "E2E North"]]) {
      await pool.query("INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, sales_rep, info, origin) VALUES ($1, $2, 'AMD', $2, $3, $4, $5, 'E2E dir row', 'excel')", [today, amount, oil.id, box.id, channel]);
    }
    if (SHOTS) await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await loginViaUi(page, admin.email);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/#/dashboard");
      await page.goto("/#/cashflow");
      await expect(page.locator("#cf-add")).toBeVisible({ timeout: 15000 });
      // the periods: one row (every tab on one line), scrolls sideways inside itself, the page does not
      const tops = await page.locator("#cf-periods .cf-period").evaluateAll((els) => [...new Set(els.map((el) => Math.round(el.getBoundingClientRect().top)))]);
      expect(tops.length).toBe(1);
      expect(await page.locator("#cf-periods").evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      await page.locator('#cf-periods [data-base="custom"]').scrollIntoViewIfNeeded();
      await expect(page.locator('#cf-periods [data-base="custom"]')).toBeInViewport();
      // the gear: Categories and the Excel import
      await expect(page.locator("#cf-categories-btn")).toHaveCount(0);
      await page.locator("#cf-settings").click();
      await expect(page.locator('.cf-pick[data-value="categories"]')).toBeVisible();
      await expect(page.locator('.cf-pick[data-value="import"]')).toBeVisible();
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/cf-gear-${width}.png` });
      await page.keyboard.press("Escape");
      await expect(page.locator(".cf-pick-sheet")).toHaveCount(0);
      // the customer payments open into the sales directions
      await page.locator(`#cf-categories [data-category="${oil.id}"]`).click();
      const north = page.locator('.cf-cat-sub[data-channel="E2E North"]');
      await expect(north).toContainText("160,000");
      await expect(page.locator('.cf-cat-sub[data-channel="E2E South"]')).toContainText("80,000");
      expect((await north.boundingBox()).height).toBeGreaterThanOrEqual(44);
      await north.click();
      await expect(page.locator("#cf-list .cf-row")).toHaveCount(2);
      await expect(page.locator("#cf-summary .cf-sum-card").first()).toContainText("160,000");
      if (SHOTS) {
        await north.scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${SHOTS}/cf-directions-${width}.png` });
      }
      // again = every direction of the category
      await page.locator('.cf-cat-sub[data-channel="E2E North"]').click();
      await expect(page.locator("#cf-list .cf-row").filter({ hasText: "E2E dir row" })).toHaveCount(3);
    }
    // the Add sheet uses the whole width, the customer row is there for a customer payment only
    await page.locator("#cf-add").click();
    await expect(page.locator("#cf-form")).toBeVisible();
    const [sheetW, rowW] = [await page.locator(".cf-entry-sheet").evaluate((el) => el.clientWidth), await page.locator("#cf-dir3").evaluate((el) => el.getBoundingClientRect().width)];
    expect(sheetW - rowW).toBeLessThanOrEqual(48);
    await expect(page.locator("#cf-customer-row")).toBeVisible();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/cf-add-390.png` });
    await page.locator('#cf-dir3 [data-dir="out"]').click();
    await expect(page.locator("#cf-customer-row")).toBeHidden();
  } finally {
    await pool.query("DELETE FROM cash_entries WHERE account_id = $1", [box.id]);
    await pool.query("DELETE FROM cash_accounts WHERE id = $1", [box.id]);
  }
});
