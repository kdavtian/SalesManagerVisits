import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// docs/desktop-roadmap.md, step 7: on a desktop window management's Home shows the five numbers in one row, and under them
// "Needs attention" (each row a link to the page where it is dealt with) beside "Today" (the field team's plan vs visits and
// today's visits on a small map). A phone keeps its own Home without any of it.
// Owner, 2026-12-24 (screenshot of the Mac app): Safari's engine drew the company card above the numbers and cut the sync line in half,
// because the numbers block filled in after the first paint of a column layout. Runs in both engines (@iphone = the WebKit project), at a
// computer's width, on the second opening (from the saved copy), as it happened.
test("desktop Home keeps its order in Safari's engine too: numbers first, the sync line whole, the bell uncovered @iphone @smoke", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 1506, height: 860 });
  const admin = await fixtures.createUser("admin");
  await loginViaUi(page, admin.email);
  for (let i = 0; i < 2; i++) {
    await page.goto("/#/dashboard");
    await page.reload();
    await expect(page.locator("#home-kpis .home-kpi")).toHaveCount(5, { timeout: 20000 });
    await expect(page.locator("#erp-sync-slot .es-home")).toBeVisible({ timeout: 15000 });
  }
  const at = await page.evaluate(() => {
    const box = (sel) => document.querySelector(sel)?.getBoundingClientRect();
    const shown = [...document.querySelectorAll(".dashboard-grid > *")].filter((e) => e.getBoundingClientRect().height > 1);
    const values = [...document.querySelectorAll(".home-kpi-value")].map((e) => Math.round(e.getBoundingClientRect().bottom));
    return { first: shown.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0].id, kpis: box("#home-kpis"), sync: box(".es-home"), pieces: document.querySelector(".es-home").getClientRects().length, values };
  });
  expect(at.first).toBe("home-kpis");
  expect(at.pieces).toBe(1);
  expect(at.sync.top).toBeGreaterThanOrEqual(at.kpis.bottom);
  expect(Math.abs(at.sync.width - at.kpis.width)).toBeLessThan(2);
  expect(new Set(at.values).size).toBe(1); // the five numbers on one line
  // the count sits beside the bell, not over it
  const covered = await page.evaluate(() => {
    const badge = document.getElementById("topbar-bell-badge");
    badge.hidden = false;
    badge.textContent = "99+";
    const b = badge.getBoundingClientRect();
    const i = badge.parentElement.querySelector("svg").getBoundingClientRect();
    return (Math.max(0, Math.min(b.right, i.right) - Math.max(b.left, i.left)) * Math.max(0, Math.min(b.bottom, i.bottom) - Math.max(b.top, i.top))) / (i.width * i.height);
  });
  expect(covered).toBeLessThan(0.25);
});

// The company card repeats the sales tile, so it leaves the desktop Home -- but only when the tile really has everything the card had.
test("desktop Home: the plan is in the sales tile, and the company card leaves only when nothing goes with it", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const admin = await fixtures.createUser("admin");
  let sales = {};
  await page.route("**/api/dashboard/kpis", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({ response: res, json: { ...body, sales: { ...body.sales, mtd_amd: 40000000, ...sales } } });
  });
  await page.route(/\/api\/sales-performance/, (route) => route.fulfill({ json: [{ rep_name: "A", sales_amd: 40000000, collected_amd: 20000000, plan_amd: 100000000, app_only_amd: 0 }] }));
  const open = async (next) => {
    sales = next;
    await page.goto("/#/dashboard");
    await page.reload();
    await expect(page.locator(".home-kpi").first()).toContainText("40,000,000", { timeout: 20000 });
  };
  await loginViaUi(page, admin.email);
  const card = page.locator("#company-dashboard-preview-card");

  await open({ plan_amd: 160000000, collected_mtd_amd: 20000000 });
  await expect(page.locator(".home-kpi-plan")).toContainText("160,000,000");
  await expect(page.locator(".home-kpi-plan")).toContainText("25%");
  await expect(page.locator(".home-kpi").first()).toContainText("20,000,000"); // collected
  await expect(card).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });

  await open({ plan_amd: 160000000, collected_mtd_amd: undefined }); // the Excel still runs: collected is only on the card
  await expect(card).toBeVisible();
  await open({ plan_amd: 0, collected_mtd_amd: 20000000 });
  await expect(page.locator(".home-kpi-plan")).toHaveCount(0);
  await expect(card).toBeVisible();
});

test("desktop Home: KPI row, Needs attention and Today side by side", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const admin = await fixtures.createUser("admin");
  const stamp = `${Date.now() % 100000}${Math.floor(Math.random() * 1000)}`;
  const rep = await fixtures.createUser("sales_manager", { name: `HomeRep${stamp}` });
  const shop = await fixtures.createCustomer({ name: `HomeShop${stamp}`, created_by: admin.id, assigned_manager_id: rep.id, lat: 40.18, lng: 44.51 });
  const { rows } = await pool.query(
    "INSERT INTO checkins (customer_id, user_id, lat, lng, distance_meters, within_range) VALUES ($1, $2, 40.18, 44.51, 3, true) RETURNING id",
    [shop.id, rep.id]
  );
  fixtures.trackRow("checkins", rows[0].id);

  await loginViaUi(page, admin.email);
  await page.goto("/#/dashboard");
  const kpis = page.locator("#home-kpis");
  await expect(kpis.locator(".home-kpi")).toHaveCount(5, { timeout: 15000 });

  // the five tiles share one row
  const tops = await kpis.locator(".home-kpi").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);

  // Needs attention: four rows that open in place (owner, 2026-10-29); Today beside it, the same width
  const att = kpis.locator(".home-attention");
  await expect(att.locator(".home-att-row")).toHaveCount(4);
  await expect(att.locator(".home-att-row").first()).toHaveAttribute("aria-expanded", "false");
  const today = kpis.locator(".home-today");
  await expect(today).toBeVisible();
  const [a, b] = await Promise.all([att.boundingBox(), today.boundingBox()]);
  expect(Math.abs(a.y - b.y)).toBeLessThan(2);
  expect(b.x).toBeGreaterThan(a.x + a.width - 1);
  expect(Math.abs(a.width - b.width)).toBeLessThan(2);

  // the rep who visited today, with 1 visit, and the visit on the map
  const repRow = today.locator(".home-rep-row", { hasText: `HomeRep${stamp}` });
  await expect(repRow).toBeVisible({ timeout: 15000 });
  await expect(repRow.locator(".home-rep-num")).toContainText("1");
  await expect(today.locator(".home-today-map-canvas .leaflet-interactive").first()).toBeVisible({ timeout: 20000 });
  await page.screenshot({ path: `${process.env.GB_SHOTS ?? "/tmp"}/desktop-home.png` });

  // a row opens its list in place; "See all" under it opens the page
  const tasksItem = att.locator('.home-att-item[data-att="tasks"]');
  await tasksItem.locator(".home-att-row").click();
  await expect(tasksItem.locator(".home-att-row")).toHaveAttribute("aria-expanded", "true");
  await tasksItem.locator(".home-att-drop-all").click();
  await expect(page).toHaveURL(/#\/tasks$/);

  // back on Home the Today block is there again (kept across repaints), the map included
  await page.goto("/#/dashboard");
  await expect(page.locator("#home-kpis .home-today .home-rep-row", { hasText: `HomeRep${stamp}` })).toBeVisible({ timeout: 15000 });

  // phone: no KPI block, no columns
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/activity");
  await page.goto("/#/dashboard");
  await expect(page.locator(".quick-actions-grid")).toBeVisible({ timeout: 15000 });
  await expect(page.locator("#home-kpis")).toBeHidden();
});
