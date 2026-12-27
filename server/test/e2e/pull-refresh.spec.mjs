import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-27: pulling a page down at its top refreshes it, as on a native iPhone screen.
// The finger is played as touch events on the page (Playwright has no touch drag); the same code answers a real finger.
async function pull(page, { from = 200, by = 260, steps = 12, sideways = 0, repaintAt = 0 } = {}) {
  return page.evaluate(
    async ({ from, by, steps, sideways, repaintAt }) => {
      const app = document.getElementById("app");
      const el = document.elementFromPoint(190, from);
      const fire = (type, y, x = 190) => {
        const e = new Event(type, { bubbles: true, cancelable: true });
        const p = [{ clientX: x, clientY: y, identifier: 1, target: el }];
        Object.defineProperty(e, "touches", { value: type === "touchend" ? [] : p });
        Object.defineProperty(e, "changedTouches", { value: p });
        el.dispatchEvent(e);
      };
      fire("touchstart", from);
      for (let i = 1; i <= steps; i++) {
        if (repaintAt === i) app.firstElementChild.replaceWith(app.firstElementChild.cloneNode(true)); // the answer arrives under the finger
        fire("touchmove", from + (by * i) / steps, 190 + (sideways * i) / steps);
        await new Promise((r) => requestAnimationFrame(r));
      }
      const top = parseFloat(app.style.top) || 0;
      fire("touchend", from + by);
      return { top, spinning: Boolean(document.querySelector(".pull-spinner.is-spinning")) };
    },
    { from, by, steps, sideways, repaintAt }
  );
}

test("@iphone @smoke pull down on the customer card: the new value appears, a short or sideways pull does nothing", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const shop = await fixtures.createCustomer({ name: `Pull before ${Date.now() % 100000}`, created_by: admin.id });
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto(`/#/customers/${shop.id}`);
  await expect(page.locator("#app h1").first()).toContainText("Pull before", { timeout: 15000 });
  await page.waitForTimeout(800);
  await pool.query("UPDATE customers SET name = 'Pull after' WHERE id = $1", [shop.id]);

  expect((await pull(page, { by: 60 })).spinning).toBe(false);
  expect((await pull(page, { by: 60, sideways: 200 })).top).toBe(0);
  await expect(page.locator("#app h1").first()).toContainText("Pull before");

  const r = await pull(page);
  expect(r.top).toBeGreaterThan(64);
  expect(r.top).toBeLessThan(200); // it follows with resistance
  expect(r.spinning).toBe(true);
  await page.screenshot({ path: "test-results/pull-refresh.png" });
  await expect(page.locator("#app h1").first()).toContainText("Pull after", { timeout: 10000 });
  await expect(page.locator(".pull-spinner")).toBeHidden({ timeout: 12000 });
  expect(await page.evaluate(() => document.getElementById("app").style.top)).toBe("");
});

test("pull down keeps the chosen period, and leaves a screen with something typed alone", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const shop = await fixtures.createCustomer({ name: `Pull order ${Date.now() % 100000}`, created_by: admin.id });
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto("/#/company-dashboard");
  const first = page.waitForResponse(/sales-performance\/\?period=qtd/); // answered before the pull: two asks at once share one request
  await page.locator('[data-period="quarter"]').click({ timeout: 15000 });
  await first;
  await page.waitForTimeout(500);
  const asked = page.waitForRequest(/sales-performance\/\?period=qtd/);
  expect((await pull(page)).spinning).toBe(true);
  await asked;
  await expect(page.locator('[data-period="quarter"]')).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".pull-spinner")).toBeHidden({ timeout: 12000 });

  // work in progress, also when it was entered with buttons only (review: quantities of a purchase suggestion were lost)
  for (const hash of [`#/orders/new/${shop.id}`, `#/customers/${shop.id}/special-prices`, "#/purchases/suggestions", "#/cash-handoffs"]) {
    await page.goto(`/${hash}`);
    await page.waitForTimeout(1000);
    expect((await pull(page)).top, hash).toBe(0);
  }
});

test("a screen repainted under the finger does not leave the page half pulled", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto("/#/company-dashboard");
  await expect(page.locator('[data-period="quarter"]')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(800);
  expect((await pull(page, { by: 80, repaintAt: 6 })).top).toBeGreaterThan(20);
  await expect.poll(() => page.evaluate(() => document.getElementById("app").style.top), { timeout: 3000 }).toBe("");
  expect((await pull(page)).spinning).toBe(true); // and the next pull works
});
