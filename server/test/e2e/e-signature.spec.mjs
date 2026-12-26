import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-10-26: electronic signature of the delivery-acceptance act. The rep draws their own signature once (kept on the profile), the
// customer signs once on the rep's phone for every delivered order, one signed PDF per order is made and the orders lock.
test.use({ geolocation: { latitude: 40.18, longitude: 44.51, accuracy: 10 }, permissions: ["geolocation"] });

async function scribble(page) {
  // The pad slides in (and the second one opens only after the first one is saved): draw on the one that is open and settled.
  const canvas = page.locator(".sig-pad-canvas");
  await expect(canvas).toHaveCount(1);
  await expect(canvas).toBeVisible();
  await page.waitForTimeout(350);
  const box = await page.locator(".sig-pad-canvas").boundingBox();
  await page.mouse.move(box.x + 30, box.y + box.height * 0.6);
  await page.mouse.down();
  for (let i = 1; i <= 24; i++) await page.mouse.move(box.x + 30 + i * 8, box.y + box.height * (0.6 - 0.25 * Math.sin(i / 3)), { steps: 2 });
  await page.mouse.up();
}

test("check-in: the customer signs once for every ticked order; one signed PDF each, the orders lock", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const rep = await fixtures.createUser("sales_manager");
  const customer = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, lat: 40.18, lng: 44.51 });
  const product = await fixtures.createProduct({ unit: "4L" });
  const a = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "confirmed", total_amd: 12000, product, quantity: 3, order_code: "E2E-SIG-1" });
  const b = await fixtures.createOrder({ customer_id: customer.id, user_id: rep.id, status: "confirmed", total_amd: 8000, product, quantity: 2, order_code: "E2E-SIG-2" });

  await loginViaUi(page, rep.email);
  await page.goto(`/#/checkin/${customer.id}`);
  await expect(page.locator("#checkin-submit")).toBeEnabled({ timeout: 15000 });
  await page.locator('label.outcome-chip:has(input[value="customer_unavailable"])').click();
  await expect(page.locator(".delivered-order-row")).toHaveCount(2);

  // the signature belongs to the ticked orders: nothing ticked -> told to tick first
  for (const box of await page.locator("#delivered-orders-list input:checked").all()) await box.uncheck();
  await page.locator("#blank-sign-btn").click();
  await expect(page.locator("#blank-photo-error")).toBeVisible();

  await page.locator(".delivered-order-row").nth(0).click();
  await page.locator(".delivered-order-row").nth(1).click();
  await page.locator("#blank-sign-btn").click();

  // first time: the rep's own signature (kept on their profile)
  await expect(page.locator(".sig-pad-head h2")).toHaveText("Your signature");
  await page.locator('.sig-pad [data-act="done"]').click(); // empty -> refused
  await expect(page.locator("#sig-pad-error")).toBeVisible();
  await scribble(page);
  await page.locator('.sig-pad [data-act="done"]').click();

  // then the customer's, under the sentence he confirms (owner, 2026-10-27)
  await expect(page.locator(".sig-pad-head h2")).toHaveText("Customer signature");
  await expect(page.locator(".sig-pad-statement")).toContainText("Սույնով հաստատում եմ, որ ստացա");
  if (process.env.SIG_SHOTS) await page.screenshot({ path: `${process.env.SIG_SHOTS}/sign-orders.png` });
  await scribble(page);
  await page.locator('.sig-pad [data-act="done"]').click();
  await expect(page.locator("#blank-sign-chip")).toBeVisible();
  await expect(page.locator(".sig-pad")).toHaveCount(0);

  const [response] = await Promise.all([page.waitForResponse((res) => res.url().endsWith("/api/checkins") && res.request().method() === "POST"), page.locator("#checkin-submit").click()]);
  expect(response.status()).toBe(201);
  const created = await response.json();
  fixtures.trackRow("checkins", created.id);
  expect(created.signed_acts).toHaveLength(2);

  // one signed PDF per order; View opens it in the viewer as a picture, with Share and Save (owner, 2026-10-27)
  await expect(page.locator("[data-view-doc]")).toHaveCount(2);
  await page.locator("[data-view-doc]").first().click();
  await expect(page.locator(".file-viewer .file-viewer-page")).toBeVisible({ timeout: 15000 });
  await expect(page.locator('.file-viewer [data-act="share"]')).toBeVisible();
  await expect(page.locator('.file-viewer [data-act="save-image"]')).toBeVisible();
  await page.locator(".file-viewer-close").click();
  const { rows: files } = await pool.query("SELECT kind, mime, order_ids FROM customer_files WHERE checkin_id = $1 ORDER BY id", [created.id]);
  expect(files.map((f) => [f.kind, f.mime])).toEqual([["signed_act", "application/pdf"], ["signed_act", "application/pdf"]]);
  const { rows: orders } = await pool.query("SELECT status, signed_at FROM orders WHERE id = ANY($1)", [[a.id, b.id]]);
  expect(orders.every((o) => o.status === "delivered" && o.signed_at)).toBe(true);
  const me = await pool.query("SELECT signature_path FROM users WHERE id = $1", [rep.id]);
  expect(me.rows[0].signature_path).toBeTruthy();

  // the order sheet says it is signed and locked
  await page.evaluate(async (id) => (await import("/js/orderDetailSheet.js")).openOrderDetailSheet(id), a.id);
  await expect(page.locator(".order-signed-note")).toContainText("Only the admin or the CEO");
  await expect(page.locator('[data-action="edit-order"]')).toHaveCount(0);
  await expect(page.locator("#order-files-slot .files-blank")).toHaveCount(1);
  await pool.query("UPDATE orders SET signature_id = NULL WHERE id = ANY($1)", [[a.id, b.id]]);
  await pool.query("DELETE FROM customer_signatures WHERE customer_id = $1", [customer.id]);
  await pool.query("DELETE FROM customer_files WHERE checkin_id = $1", [created.id]);
});

// Owner, 2026-10-27: money collected without a delivery -> the customer signs the payment slip, which opens in the viewer with Share and Save.
test("@smoke check-in: payment collected -> the customer signs the payment slip; View shows it with Share and Save", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const rep = await fixtures.createUser("sales_manager");
  const customer = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, lat: 40.18, lng: 44.51 });
  await loginViaUi(page, rep.email);
  await page.goto(`/#/checkin/${customer.id}`);
  await expect(page.locator("#checkin-submit")).toBeEnabled({ timeout: 15000 });
  await page.locator('label.outcome-chip:has(input[value="payment_collected"])').click();
  await page.locator("#amount-collected-input").fill("45000");
  await expect(page.locator("#slip-sign-block")).toBeVisible();
  // no signature and no slip photo: a warning sheet (owner, 2026-10-27) -- "Go back" returns to the form
  await page.locator("#checkin-submit").click();
  await expect(page.locator(".unconfirmed-payment-sheet")).toBeVisible();
  await page.locator('.unconfirmed-payment-sheet [data-act="back"]').click();
  await expect(page.locator(".unconfirmed-payment-sheet")).toHaveCount(0);
  await expect(page.locator("#slip-sign-error")).toBeVisible();
  await page.locator("#slip-sign-btn").click();
  await scribble(page); // the rep's own signature, the first time
  await page.locator('.sig-pad [data-act="done"]').click();
  await expect(page.locator(".sig-pad-head h2")).toContainText(/Customer/); // the customer's pad is the one open now
  await expect(page.locator(".sig-pad-statement")).toContainText("վճարեցի 45,000 դրամ");
  if (process.env.SIG_SHOTS) await page.screenshot({ path: `${process.env.SIG_SHOTS}/sign-payment.png` });
  await scribble(page); // the customer's
  await page.locator('.sig-pad [data-act="done"]').click();
  await expect(page.locator("#slip-sign-chip")).toBeVisible();
  if (process.env.SIG_SHOTS) await page.screenshot({ path: `${process.env.SIG_SHOTS}/slip-form.png`, fullPage: true });
  const [response] = await Promise.all([page.waitForResponse((res) => res.url().endsWith("/api/checkins") && res.request().method() === "POST"), page.locator("#checkin-submit").click()]);
  expect(response.status()).toBe(201);
  const created = await response.json();
  fixtures.trackRow("checkins", created.id);
  expect(created.payment_slip?.id).toBeTruthy();
  try {
    if (process.env.SIG_SHOTS) await page.screenshot({ path: `${process.env.SIG_SHOTS}/slip-result.png` });
    await page.locator("[data-view-doc]").click();
    await expect(page.locator(".file-viewer .file-viewer-page")).toBeVisible({ timeout: 15000 });
    if (process.env.SIG_SHOTS) await page.screenshot({ path: `${process.env.SIG_SHOTS}/slip-viewer.png` });
    await expect(page.locator(".file-viewer-title")).toContainText(/Payment slip/);
    const ids = await page.locator(".file-viewer-bar button").evaluateAll((els) => els.map((e) => e.dataset.act));
    expect(ids.slice(0, 2)).toEqual(["share", "save-image"]);
  } finally {
    await pool.query("DELETE FROM customer_files WHERE checkin_id = $1", [created.id]);
    await pool.query("DELETE FROM payment_status_history WHERE payment_id IN (SELECT id FROM payments WHERE customer_id = $1)", [customer.id]);
    await pool.query("DELETE FROM payments WHERE customer_id = $1", [customer.id]);
  }
});

test("payment collected: a photo of the paper slip confirms it; without anything the rep saves after the warning and Payments finds it as Not confirmed", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const rep = await fixtures.createUser("sales_manager");
  const customer = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, lat: 40.18, lng: 44.51 });
  await loginViaUi(page, rep.email);
  const checkIn = async (amount, withPhoto, afterVisit = false) => {
    // a fresh check-in screen each time (the same address would not redraw it)
    await page.goto(`/#/customers/${customer.id}`);
    await expect(page.locator(".customer-detail-view")).toBeVisible();
    await page.goto(`/#/checkin/${customer.id}`);
    await expect(page.locator("#checkin-submit")).toBeEnabled({ timeout: 15000 });
    await page.locator('label.outcome-chip:has(input[value="payment_collected"])').click();
    await page.locator("#amount-collected-input").fill(String(amount));
    if (withPhoto) {
      const sharp = (await import("sharp")).default;
      const jpg = await sharp({ create: { width: 400, height: 300, channels: 3, background: "#dddddd" } }).jpeg().toBuffer();
      await page.locator("#slip-photo-input").setInputFiles({ name: "slip.jpg", mimeType: "image/jpeg", buffer: jpg });
      await expect(page.locator("#slip-thumb-grid .photo-thumb")).toHaveCount(1);
    }
    if (afterVisit) {
      // the shop now has a visit and still no shelf data, so the shelf is required (1.579.0, checkin-shelf.spec.mjs); this test is about
      // the payment slip, so the rep takes the "could not check" way out with a reason
      await expect(page.locator("#shelf-rule")).toHaveClass(/shelf-rule-required/);
      await page.locator("#shelf-skip-btn").click();
      await page.locator("#shelf-skip-reason").fill("Owner was away");
    }
    const responseP = page.waitForResponse((res) => res.url().endsWith("/api/checkins") && res.request().method() === "POST");
    await page.locator("#checkin-submit").click();
    if (!withPhoto) {
      await expect(page.locator(".unconfirmed-payment-sheet")).toBeVisible();
      if (process.env.SIG_SHOTS) {
        await page.waitForTimeout(500);
        await page.screenshot({ path: `${process.env.SIG_SHOTS}/unconfirmed-warning.png` });
      }
      await page.locator('.unconfirmed-payment-sheet [data-act="save"]').click();
    }
    const response = await responseP;
    expect(response.status()).toBe(201);
    const created = await response.json();
    fixtures.trackRow("checkins", created.id);
    return created;
  };
  const ids = [];
  try {
    const withPhoto = await checkIn(31000, true);
    ids.push(withPhoto.id);
    expect(withPhoto.customer_confirmation).toBe("photo");
    const bare = await checkIn(32000, false, true);
    ids.push(bare.id);
    expect(bare.customer_confirmation).toBe("none");

    // Payments: the Not confirmed filter shows only the unconfirmed one, with its badge
    await page.goto("/#/payments");
    await page.locator("#payment-filter-btn").click();
    await page.locator('[data-confirmation="none"]').click();
    await expect(page.locator("#payment-active-filters")).toContainText("Not confirmed");
    await expect(page.locator(".list-row", { hasText: "32,000" }).first()).toBeVisible();
    await expect(page.locator(".list-row", { hasText: "31,000" })).toHaveCount(0);
    if (process.env.SIG_SHOTS) await page.screenshot({ path: `${process.env.SIG_SHOTS}/payments-not-confirmed.png` });
  } finally {
    await pool.query("DELETE FROM customer_files WHERE checkin_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM payment_status_history WHERE payment_id IN (SELECT id FROM payments WHERE customer_id = $1)", [customer.id]);
    await pool.query("DELETE FROM payments WHERE customer_id = $1", [customer.id]);
  }
});
