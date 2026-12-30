// Phase 0 items 0.1, 0.8 and 0.21 (owner 2026-11-28): work saved on the phone is never deleted by the phone, is sent only under the login
// that saved it, a 502 / no answer queues instead of failing, and a too-old app shows the update screen without "Later" while the work waits.
import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

async function openOrderSheet(page, customer, product) {
  await page.goto(`/#/orders/new/${customer.id}`);
  await page.locator(`[data-chip="${product.brand}"]`).click();
  await expect(page.locator("#order-product-list")).toContainText(product.name, { timeout: 10000 });
  await page.locator(`[data-product-id="${product.id}"]`).locator('[data-action="add"]').click();
  await page.locator("#order-cart-bar").click();
}

const queuedHeading = (page) => page.locator(".checkin-result").getByRole("heading", { name: /saved on this phone/i });

async function ordersOf(customerId) {
  const { rows } = await pool.query("SELECT id, user_id FROM orders WHERE customer_id = $1 ORDER BY id", [customerId]);
  return rows;
}

async function setup(fixtures) {
  const manager = await fixtures.createUser("sales_manager");
  const customer = await fixtures.createCustomer({ created_by: manager.id, erp_customer_id: `E2E-Q-${Date.now()}-${Math.random()}` });
  const product = await fixtures.createProduct({ unit_price_amd: 5000 });
  return { manager, customer, product };
}

// the customer is another rep's, and was already on the day of the money (otherwise the server takes it, money/lateMoney.js)
async function moveLongAgo(customerId, repId) {
  await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [customerId, repId]);
  await pool.query("UPDATE customer_manager_changes SET changed_at = now() - interval '30 days' WHERE customer_id = $1", [customerId]);
}

test.describe("Offline queue safety", () => {
  test("a queued order the server refuses is kept as 'needs attention' with the reason, survives a reload, and only the rep discards it", async ({ page, context, fixtures }) => {
    const { manager, customer, product } = await setup(fixtures);
    await loginViaUi(page, manager.email);
    await openOrderSheet(page, customer, product);
    await context.setOffline(true);
    await page.locator("#save-order-btn").click();
    await expect(queuedHeading(page)).toBeVisible({ timeout: 10000 });

    // back online, the server refuses it (e.g. the customer was deleted meanwhile): before, the phone deleted the order without a word
    await page.route("**/api/orders", (route) =>
      route.request().method() === "POST" ? route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "Customer not found" }) }) : route.fallback()
    );
    await context.setOffline(false);
    await expect(page.locator("#sync-banner")).toContainText(/couldn.t sync/i, { timeout: 15000 });

    await page.reload();
    await expect(page.locator("#sync-banner")).toContainText(/couldn.t sync/i, { timeout: 15000 });
    await page.locator("#sync-banner").click();
    const sheet = page.locator(".sync-queue-sheet");
    await expect(sheet.locator(".sync-queue-item-stuck")).toHaveCount(1);
    await expect(sheet).toContainText("Needs attention");
    await expect(sheet.locator(".sync-queue-error")).toContainText(/no longer exists/i);
    await expect(sheet.locator(".sync-queue-refused-hint")).toBeVisible();

    // Retry gets the same refusal: still kept
    await sheet.locator('[data-action="retry"]').click();
    await expect(sheet.locator(".sync-queue-item-stuck")).toHaveCount(1);

    // Discard = two taps (the second confirms)
    await sheet.locator("[data-discard]").click();
    await sheet.locator("[data-discard]").click();
    await expect(page.locator(".sync-queue-sheet")).toHaveCount(0);
    await expect(page.locator("#sync-banner")).toBeHidden();
    expect(await ordersOf(customer.id)).toHaveLength(0);
  });

  test("work queued by one person is never sent under another person's login; it is sent when the first person signs in again", async ({ page, context, fixtures }) => {
    const { manager: repA, customer, product } = await setup(fixtures);
    const repB = await fixtures.createUser("sales_manager");
    await loginViaUi(page, repA.email);
    await openOrderSheet(page, customer, product);
    await context.setOffline(true);
    await page.locator("#save-order-btn").click();
    await expect(queuedHeading(page)).toBeVisible({ timeout: 10000 });

    // signal back but the server busy (503 during a deploy): the order waits untouched, not flagged
    await page.route("**/api/orders", (route) => (route.request().method() === "POST" ? route.fulfill({ status: 503, body: "busy" }) : route.fallback()));
    await context.setOffline(false);
    await expect(page.locator("#sync-banner")).toBeVisible();
    await expect(page.locator("#sync-banner")).not.toContainText(/couldn.t sync/i);
    await page.unroute("**/api/orders");

    // A's session ends; B signs in on the same phone
    await context.clearCookies();
    await loginViaUi(page, repB.email);
    await page.waitForTimeout(2500);
    expect(await ordersOf(customer.id)).toHaveLength(0);
    await expect(page.locator("#sync-banner")).toBeHidden();

    // A signs in again: the order is sent, as A
    await context.clearCookies();
    await loginViaUi(page, repA.email);
    await expect.poll(async () => (await ordersOf(customer.id)).length, { timeout: 15000 }).toBe(1);
    const [order] = await ordersOf(customer.id);
    fixtures.trackRow("orders", order.id);
    expect(order.user_id).toBe(repA.id);
  });

  test("a 502 on Save queues the order instead of showing an error; Retry sends it once", async ({ page, fixtures }) => {
    const { manager, customer, product } = await setup(fixtures);
    await loginViaUi(page, manager.email);
    await openOrderSheet(page, customer, product);
    let refused = 0;
    await page.route("**/api/orders", (route) => {
      if (route.request().method() === "POST" && refused === 0) {
        refused += 1;
        return route.fulfill({ status: 502, contentType: "text/html", body: "<html>Bad Gateway</html>" });
      }
      return route.fallback();
    });
    await page.locator("#save-order-btn").click();
    await expect(queuedHeading(page)).toBeVisible({ timeout: 10000 });
    await page.locator("#order-queue-btn").click();
    await page.locator('.sync-queue-sheet [data-action="retry"]').click();
    await expect.poll(async () => (await ordersOf(customer.id)).length, { timeout: 15000 }).toBe(1);
    fixtures.trackRow("orders", (await ordersOf(customer.id))[0].id);
  });

  test("426 update_required: the update screen has no 'Later', and the order waits on the phone", async ({ page, fixtures }) => {
    const { manager, customer, product } = await setup(fixtures);
    await loginViaUi(page, manager.email);
    await openOrderSheet(page, customer, product);
    await page.route("**/api/orders", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 426, contentType: "application/json", body: JSON.stringify({ error: "too old", code: "update_required", min_version: "9.0.0" }) })
        : route.fallback()
    );
    await page.locator("#save-order-btn").click();
    const overlay = page.locator("#update-overlay");
    await expect(overlay).toBeVisible({ timeout: 10000 });
    await expect(overlay).toContainText("Update the app");
    await expect(overlay.locator("#update-refresh-btn")).toBeVisible();
    await expect(overlay.locator("#update-dismiss")).toHaveCount(0);
    await expect(queuedHeading(page)).toHaveCount(1);
    expect(await ordersOf(customer.id)).toHaveLength(0);
  });

  test("a payment queued after a 502 keeps the duplicate check: the warning waits in the sheet, 'It is another payment: save' sends it", async ({ page, fixtures }) => {
    const rep = await fixtures.createUser("sales_manager");
    const c = await fixtures.createCustomer({ created_by: rep.id, name: `Dup Shop ${Date.now()}` });
    try {
      await loginViaUi(page, rep.email);
      await page.goto("/#/payments");
      await page.locator("#payments-new-btn").click({ timeout: 15000 });
      await page.locator("#payment-pick-customer").click();
      await page.locator("#payment-customer-search").fill(c.name);
      await page.locator(`[data-customer-id="${c.id}"]`).click({ timeout: 10000 });
      await page.locator("#payment-amount-input").fill("23000");
      let calls = 0;
      // 1st send: 502 (deploy) -> queued; next sends: the server's duplicate warning unless the rep confirmed it
      await page.route("**/api/payments", async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        calls += 1;
        if (calls === 1) return route.fulfill({ status: 502, contentType: "text/html", body: "Bad Gateway" });
        const body = route.request().postDataBuffer()?.toString("latin1") ?? "";
        if (!body.includes('name="confirm_duplicate"')) {
          return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "duplicate_warning", message: "Possible duplicate payment" }) });
        }
        return route.fallback();
      });
      await page.locator("#payment-add-submit").click();
      await page.locator("#pay-save-anyway").click(); // no proof: the rep saves anyway
      await expect(page.locator("#payment-add-submit")).toHaveCount(0, { timeout: 10000 });
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(page.locator("#sync-banner")).toContainText(/couldn.t sync/i, { timeout: 15000 });
      await page.locator("#sync-banner").click();
      const sheet = page.locator(".sync-queue-sheet");
      await expect(sheet.locator(".sync-queue-error")).toContainText(/duplicate/i);
      expect((await pool.query("SELECT count(*)::int AS n FROM payments WHERE customer_id = $1", [c.id])).rows[0].n).toBe(0);
      await sheet.locator("[data-record-anyway]").click();
      await expect.poll(async () => (await pool.query("SELECT count(*)::int AS n FROM payments WHERE customer_id = $1", [c.id])).rows[0].n, { timeout: 15000 }).toBe(1);
    } finally {
      await pool.query("DELETE FROM payment_status_history WHERE payment_id IN (SELECT id FROM payments WHERE customer_id = $1)", [c.id]);
      await pool.query("DELETE FROM payments WHERE customer_id = $1", [c.id]);
    }
  });

  test("cash collected without signal at a customer who meanwhile went to another rep stays on the phone, says it is not recorded and whom to tell", async ({ page, context, fixtures }) => {
    test.setTimeout(60000);
    const rep = await fixtures.createUser("sales_manager");
    const other = await fixtures.createUser("sales_manager");
    const c = await fixtures.createCustomer({ created_by: rep.id, name: `Moved Shop ${Date.now()}` });
    await loginViaUi(page, rep.email);
    await page.goto("/#/payments");
    await page.locator("#payments-new-btn").click({ timeout: 15000 });
    await page.locator("#payment-pick-customer").click();
    await page.locator("#payment-customer-search").fill(c.name);
    await page.locator(`[data-customer-id="${c.id}"]`).click({ timeout: 10000 });
    await page.locator("#payment-amount-input").fill("31000");
    await context.setOffline(true);
    await page.locator("#payment-add-submit").click();
    await page.locator("#pay-save-anyway").click(); // no proof: the rep saves anyway
    await expect(page.locator("#payment-add-submit")).toHaveCount(0, { timeout: 10000 });

    await moveLongAgo(c.id, other.id);
    await context.setOffline(false);
    // the real server refuses it (403): the automatic passes try three times, then it is flagged
    const waiting = () => page.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open("fieldvisits_offline", 1);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const all = open.result.transaction("queue", "readonly").objectStore("queue").getAll();
        all.onsuccess = () => resolve(all.result.map((e) => [e.type, e.lastCode, Boolean(e.needsAttention)]));
      };
    }));
    await expect
      .poll(async () => {
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        return waiting();
      }, { timeout: 20000 })
      .toEqual([["payment", "customer_not_assigned", true]]);
    await page.reload();
    await expect(page.locator("#payments-new-btn")).toBeVisible({ timeout: 15000 }); // the screen is drawn (drawing it closes open sheets)
    await expect(page.locator("#sync-banner")).toContainText(/couldn.t sync/i, { timeout: 15000 });
    await page.locator("#sync-banner").click();
    const sheet = page.locator(".sync-queue-sheet");
    await expect(sheet).toContainText(c.name);
    await expect(sheet).toContainText("31,000");
    await expect(sheet.locator(".sync-queue-error")).toContainText(/NOT recorded.*accountant.*in YOUR name/i);
    await expect(sheet.locator(".sync-queue-refused-hint")).toContainText(/do NOT discard an item with money/i);
    expect((await pool.query("SELECT count(*)::int AS n FROM payments WHERE customer_id = $1", [c.id])).rows[0].n).toBe(0);

    // the customer comes back to him, nobody recorded it: "Retry now" records it once
    try {
      await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [c.id, rep.id]);
      await sheet.locator('[data-action="retry"]').click();
      await expect.poll(async () => (await pool.query("SELECT count(*)::int AS n FROM payments WHERE customer_id = $1", [c.id])).rows[0].n, { timeout: 15000 }).toBe(1);
      await expect(page.locator(".sync-queue-sheet")).toHaveCount(0);
    } finally {
      await pool.query("DELETE FROM payment_status_history WHERE payment_id IN (SELECT id FROM payments WHERE customer_id = $1)", [c.id]);
      await pool.query("DELETE FROM payments WHERE customer_id = $1", [c.id]);
    }
  });

  test("a payment refused while ONLINE (the customer went to another rep) is kept on the phone when its form closes", async ({ page, fixtures }) => {
    test.setTimeout(60000);
    const rep = await fixtures.createUser("sales_manager");
    const other = await fixtures.createUser("sales_manager");
    const c = await fixtures.createCustomer({ created_by: rep.id, name: `Online Moved ${Date.now()}` });
    await loginViaUi(page, rep.email);
    await page.goto("/#/payments");
    await page.locator("#payments-new-btn").click({ timeout: 15000 });
    await page.locator("#payment-pick-customer").click();
    await page.locator("#payment-customer-search").fill(c.name);
    await page.locator(`[data-customer-id="${c.id}"]`).click({ timeout: 10000 });
    await page.locator("#payment-amount-input").fill("27000");
    await moveLongAgo(c.id, other.id);
    await page.locator("#payment-add-submit").click();
    await page.locator("#pay-save-anyway").click();
    await expect(page.locator(".app-toast")).toContainText(/NOT recorded.*kept on this phone/i, { timeout: 10000 });
    await expect(page.locator("#payment-add-submit")).toHaveCount(0);
    await page.reload();
    await expect(page.locator("#payments-new-btn")).toBeVisible({ timeout: 15000 });
    await expect(page.locator("#sync-banner")).toContainText(/couldn.t sync/i, { timeout: 15000 });
    await page.locator("#sync-banner").click();
    const sheet = page.locator(".sync-queue-sheet");
    await expect(sheet.locator(".sync-queue-item-stuck")).toContainText("27,000");
    await expect(sheet.locator(".sync-queue-error")).toContainText(/in YOUR name/);
    expect((await pool.query("SELECT count(*)::int AS n FROM payments WHERE customer_id = $1", [c.id])).rows[0].n).toBe(0);
  });

  // The office was told and typed the payment in itself; then the customer is his again and the phone sends its item: one payment, not two.
  const recordedByOffice = async (fixtures, customerId, repId, amount) => {
    const accountant = await fixtures.createUser("accountant");
    const { rows } = await pool.query(
      "INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot, status, created_by, current_holder_id) VALUES ($1, 'x', $2, now(), $3, 'x', 'pending', $4, $3) RETURNING id",
      [customerId, amount, repId, accountant.id]
    );
    await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [customerId, repId]);
    return rows[0].id;
  };
  const dropPayments = async (customerId) => {
    await pool.query("DELETE FROM payment_status_history WHERE payment_id IN (SELECT id FROM payments WHERE customer_id = $1)", [customerId]);
    await pool.query("DELETE FROM payments WHERE customer_id = $1", [customerId]);
  };

  test("a refused payment the office recorded meanwhile is not written twice: Retry now clears it, and the rep reads why", async ({ page, fixtures }) => {
    test.setTimeout(60000);
    const rep = await fixtures.createUser("sales_manager");
    const other = await fixtures.createUser("sales_manager");
    const c = await fixtures.createCustomer({ created_by: rep.id, name: `Twice Shop ${Date.now()}` });
    try {
      await loginViaUi(page, rep.email);
      await page.goto("/#/payments");
      await page.locator("#payments-new-btn").click({ timeout: 15000 });
      await page.locator("#payment-pick-customer").click();
      await page.locator("#payment-customer-search").fill(c.name);
      await page.locator(`[data-customer-id="${c.id}"]`).click({ timeout: 10000 });
      await page.locator("#payment-amount-input").fill("28000");
      await moveLongAgo(c.id, other.id);
      await page.locator("#payment-add-submit").click();
      await page.locator("#pay-save-anyway").click();
      await expect(page.locator("#payment-add-submit")).toHaveCount(0, { timeout: 10000 });
      const officeId = await recordedByOffice(fixtures, c.id, rep.id, 28000);
      await page.reload();
      await expect(page.locator("#payments-new-btn")).toBeVisible({ timeout: 15000 });
      await page.locator("#sync-banner").click();
      await page.locator('.sync-queue-sheet [data-action="retry"]').click();
      await expect(page.locator(".sync-queue-sheet")).toHaveCount(0, { timeout: 15000 });
      await expect(page.locator("#sync-banner")).toBeHidden();
      expect((await pool.query("SELECT id FROM payments WHERE customer_id = $1", [c.id])).rows.map((r) => r.id)).toEqual([officeId]);
      const { rows } = await pool.query("SELECT url FROM notifications WHERE user_id = $1 AND type = 'money_refused'", [rep.id]);
      expect(rows.map((r) => r.url)).toEqual([`/#/payments/${officeId}`]);
    } finally {
      await dropPayments(c.id);
    }
  });

  test.describe("a visit with money", () => {
    test.use({ geolocation: { latitude: 40.18, longitude: 44.51, accuracy: 10 }, permissions: ["geolocation"] });
    test("refused while online is kept too, and the waiting list shows its amount (320 px, hy)", async ({ page, fixtures }) => {
      test.setTimeout(60000);
      await page.setViewportSize({ width: 320, height: 700 });
      const rep = await fixtures.createUser("sales_manager");
      const other = await fixtures.createUser("sales_manager");
      const c = await fixtures.createCustomer({ created_by: rep.id, name: `Visit Moved ${Date.now()}`, lat: 40.18, lng: 44.51 });
      await loginViaUi(page, rep.email);
      await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
      await page.goto(`/#/checkin/${c.id}`);
      await page.reload();
      await expect(page.locator("#checkin-submit")).toBeEnabled({ timeout: 15000 });
      await page.locator('label.outcome-chip:has(input[value="payment_collected"])').click();
      await page.locator('input[name="amount_collected_amd"]').fill("36000");
      await moveLongAgo(c.id, other.id);
      await page.locator("#checkin-submit").click();
      await page.locator('.unconfirmed-payment-sheet [data-act="save"]').click();
      await expect(page.locator(".checkin-result")).toContainText("ԳՐԱՆՑՎԱԾ ՉԷ", { timeout: 15000 });
      await page.locator("#queue-btn").click();
      const sheet = page.locator(".sync-queue-sheet");
      await expect(sheet.locator(".sync-queue-item-stuck")).toContainText("36,000");
      await expect(sheet.locator(".sync-queue-error")).toContainText("ՁԵՐ անունով");
      await expect(sheet.locator(".sync-queue-refused-hint")).toContainText("ՄԻ հեռացրեք");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
      expect((await pool.query("SELECT count(*)::int AS n FROM checkins WHERE customer_id = $1", [c.id])).rows[0].n).toBe(0);

      try {
        // the office recorded the money, the customer is still not his: the item says so and may be discarded
        const officeId = await recordedByOffice(fixtures, c.id, rep.id, 36000);
        await moveLongAgo(c.id, other.id);
        await sheet.locator('[data-action="retry"]').click();
        await expect(sheet.locator(".sync-queue-error")).toContainText("արդեն գրանցել է", { timeout: 15000 });
        await expect(sheet.locator(".sync-queue-refused-hint")).not.toContainText("ՄԻ հեռացրեք");
        // his again: the visit is saved, the money stays one payment
        await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [c.id, rep.id]);
        await sheet.locator('[data-action="retry"]').click();
        await expect(page.locator(".sync-queue-sheet")).toHaveCount(0, { timeout: 15000 });
        expect((await pool.query("SELECT count(*)::int AS n FROM checkins WHERE customer_id = $1", [c.id])).rows[0].n).toBe(1);
        expect((await pool.query("SELECT id FROM payments WHERE customer_id = $1", [c.id])).rows.map((r) => r.id)).toEqual([officeId]);
      } finally {
        await dropPayments(c.id);
        await pool.query("DELETE FROM checkins WHERE customer_id = $1", [c.id]);
      }
    });

    test("on the hand-over day a live visit with money is saved at once: nothing is refused, nothing to record by hand", async ({ page, fixtures }) => {
      test.setTimeout(60000);
      const rep = await fixtures.createUser("sales_manager");
      const other = await fixtures.createUser("sales_manager");
      const c = await fixtures.createCustomer({ created_by: rep.id, name: `Today Moved ${Date.now()}`, lat: 40.18, lng: 44.51 });
      try {
        await loginViaUi(page, rep.email);
        await page.goto(`/#/checkin/${c.id}`);
        await expect(page.locator("#checkin-submit")).toBeEnabled({ timeout: 15000 });
        await page.locator('label.outcome-chip:has(input[value="payment_collected"])').click();
        await page.locator('input[name="amount_collected_amd"]').fill("37000");
        await pool.query("UPDATE customers SET assigned_manager_id = $2 WHERE id = $1", [c.id, other.id]);
        await page.locator("#checkin-submit").click();
        await page.locator('.unconfirmed-payment-sheet [data-act="save"]').click();
        await expect(page.locator(".checkin-result.result-success")).toBeVisible({ timeout: 15000 });
        const { rows } = await pool.query("SELECT status, late FROM payments WHERE customer_id = $1", [c.id]);
        expect(rows).toEqual([{ status: "pending", late: true }]);
      } finally {
        await dropPayments(c.id);
        await pool.query("DELETE FROM checkins WHERE customer_id = $1", [c.id]);
      }
    });
  });

  test("a save whose answer starts but never finishes is given up after the time limit and queued (no endless spinner)", async ({ page, fixtures }) => {
    test.setTimeout(90000);
    const { manager, customer, product } = await setup(fixtures);
    await loginViaUi(page, manager.email);
    await openOrderSheet(page, customer, product);
    // headers arrive at once, the JSON body never ends: the 30 s save limit must still end it
    await page.evaluate(() => {
      const real = window.fetch;
      window.fetch = (url, opts) => {
        if (String(url).endsWith("/api/orders") && opts?.method === "POST") {
          let ctrl;
          const stalled = new ReadableStream({ start: (c) => (ctrl = c) });
          // what a real fetch does: aborting its signal fails the body being read
          opts.signal?.addEventListener("abort", () => ctrl.error(new DOMException("aborted", "AbortError")));
          return Promise.resolve(new Response(stalled, { status: 201, headers: { "content-type": "application/json" } }));
        }
        return real(url, opts);
      };
    });
    const started = Date.now();
    await page.locator("#save-order-btn").click();
    await expect(queuedHeading(page)).toBeVisible({ timeout: 45000 });
    expect(Date.now() - started).toBeLessThan(45000);
  });
});
