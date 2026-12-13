import sharp from "sharp";
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-13: each check-in photo gets a type (Shelf / Storefront / Other); "Products at this shop" on the customer card opens the
// shop's shelf page -- product tiles on shelves, who recorded it and when, the earlier checks and the latest shelf photos.
test.use({ geolocation: { latitude: 40.18, longitude: 44.51, accuracy: 10 }, permissions: ["geolocation"] });

const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test("@smoke shelf: photo type chips at check-in (hy, 320 px), then the card opens the shelf page with tiles, photos and earlier checks", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const rep = await fixtures.createUser("sales_manager");
  const customer = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, lat: 40.18, lng: 44.51 });
  const product = await fixtures.createProduct({ name: "E2E Shelf Oil 5W-30", unit: "4L", brand: "Castrol" });
  // two earlier shelf checks: the older one without Lotos, the newer one with our product, Lotos missing and a competitor with a drum
  const ins = async (days, brandStatus, products) =>
    (
      await pool.query(
        `INSERT INTO checkins (customer_id, user_id, lat, lng, distance_meters, within_range, outcomes, brand_status, available_products, timestamp)
         VALUES ($1, $2, 40.18, 44.51, 5, true, ARRAY['assortment_check'], $3, $4, now() - ($5 || ' days')::interval) RETURNING id`,
        [customer.id, rep.id, JSON.stringify(brandStatus), products, String(days)]
      )
    ).rows[0].id;
  const olderId = await ins(30, { castrol: ["unavailable"], competitors: ["mobil"] }, null);
  fixtures.trackRow("checkins", olderId);
  fixtures.trackRow("checkins", await ins(3, { castrol: ["available"], lotos: ["unavailable"], competitors: ["motul"], competitor_packs: { motul: ["drum"] } }, [`Castrol — ${product.name}`, "Unknown Brand — Mystery Oil"]));

  await loginViaUi(page, rep.email);

  // the check-in: the hint, and type chips under every photo; the first stays Shelf, the second becomes Storefront
  await page.goto(`/#/checkin/${customer.id}`);
  await expect(page.locator("#checkin-submit")).toBeEnabled({ timeout: 15000 });
  await expect(page.locator("#photo-step-hint")).toContainText("Դարակի նկարը");
  const shot = await sharp({ create: { width: 300, height: 400, channels: 3, background: { r: 200, g: 210, b: 220 } } }).jpeg().toBuffer();
  await page.locator("#photo-input").setInputFiles({ name: "a.jpg", mimeType: "image/jpeg", buffer: shot });
  await expect(page.locator("#photo-thumb-grid .photo-typed-row")).toHaveCount(1);
  await page.locator("#photo-input").setInputFiles({ name: "b.jpg", mimeType: "image/jpeg", buffer: shot });
  const rows = page.locator("#photo-thumb-grid .photo-typed-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator('input[value="shelf"]')).toBeChecked();
  await rows.nth(1).locator(".photo-type-chip", { hasText: "Ֆասադ" }).click();
  await expect(rows.nth(1).locator('input[value="storefront"]')).toBeChecked();
  // every chip is a full 44 px target, and nothing sticks out at 320 px
  const chipBox = await rows.nth(1).locator(".photo-type-chip span").first().boundingBox();
  expect(chipBox.height).toBeGreaterThanOrEqual(44);
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  await rows.nth(1).scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-results/shelf-checkin-photo-types-320-hy.png" });

  await page.locator('label.outcome-chip:has(input[value="follow_up_required"])').click();
  const [response] = await Promise.all([page.waitForResponse((res) => res.url().endsWith("/api/checkins") && res.request().method() === "POST"), page.locator("#checkin-submit").click()]);
  expect(response.ok()).toBeTruthy();
  const created = await response.json();
  fixtures.trackRow("checkins", created.id);
  const { rows: saved } = await pool.query("SELECT photo_type FROM checkin_photos WHERE checkin_id = $1 ORDER BY id", [created.id]);
  expect(saved.map((r) => r.photo_type)).toEqual(["shelf", "storefront"]);

  // the card: tapping "Products at this shop" opens the shelf page
  await page.goto(`/#/customers/${customer.id}`);
  await expect(page.locator("#product-chips-card .product-chip").first()).toBeVisible();
  await page.locator("#product-chips-card").scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-results/shelf-card-title-320-hy.png" });
  await page.locator("#shelf-open-btn").click();
  await expect(page).toHaveURL(new RegExp(`#/customers/${customer.id}/shelf$`));
  await expect(page.locator("#shelf-meta")).toContainText(rep.name);
  const tiles = page.locator("#shelf-board .shelf-tile");
  await expect(tiles.filter({ hasText: product.name })).toContainText("4 L");
  await expect(tiles.filter({ hasText: product.name })).toContainText("Դարակում է");
  await expect(tiles.filter({ hasText: "Lotos" })).toContainText("Առկա չէ");
  // a product not in the catalogue keeps its brand on the tile
  await expect(tiles.filter({ hasText: "Mystery Oil" }).locator(".shelf-tile-name")).toHaveText("Unknown Brand — Mystery Oil");
  await expect(tiles.filter({ hasText: "Motul" })).toContainText("Տակառ");
  // the shelf photo only (not the storefront one), tap = full screen
  await expect(page.locator("#shelf-photo-strip .shelf-photo")).toHaveCount(1);
  await expect(page.locator(".shelf-section:has(#shelf-photo-strip) h2")).toHaveText("Դարակի վերջին նկարները"); // the latest, not the opened check's
  expect(await noOverflow(page)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: "test-results/shelf-page-320-hy.png" });
  await page.locator("#shelf-photo-strip").scrollIntoViewIfNeeded();
  await expect.poll(() => page.locator("#shelf-photo-strip img").first().evaluate((img) => img.complete && img.naturalWidth > 0), { timeout: 10000 }).toBe(true);
  await page.screenshot({ path: "test-results/shelf-page-320-hy-photos.png" });
  await page.locator("#shelf-photo-strip .shelf-photo").first().click();
  await expect(page.locator(".photo-lightbox-overlay")).toBeVisible();
  await page.locator(".photo-lightbox-close").click();

  // an earlier check opens from the list, and "Show the latest" comes back
  await page.locator(`#shelf-history [data-checkin="${olderId}"]`).click();
  await expect(page).toHaveURL(new RegExp(`shelf\\?checkin=${olderId}$`));
  await expect(page.locator("#shelf-board .shelf-tile").filter({ hasText: "Castrol" })).toContainText("Առկա չէ");
  await expect(page.locator("#shelf-board .shelf-tile").filter({ hasText: "Mobil" })).toBeVisible();
  await page.locator("#shelf-history").scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-results/shelf-page-320-hy-history.png" });
  await page.locator("#shelf-latest-btn").click();
  await expect(page.locator("#shelf-board .shelf-tile").filter({ hasText: "Motul" })).toBeVisible();
});

test("shelf: another rep's customer does not open (390 px, en)", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const rep = await fixtures.createUser("sales_manager");
  const other = await fixtures.createUser("sales_manager");
  const theirs = await fixtures.createCustomer({ created_by: other.id, assigned_manager_id: other.id });
  await loginViaUi(page, rep.email);
  await page.goto(`/#/customers/${theirs.id}/shelf`);
  await expect(page.locator(".shelf-view .form-error")).toBeVisible();
  await expect(page.locator("#shelf-board")).toHaveCount(0);
});
