import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-27: pulling a page down at its top refreshes it, as on a native iPhone screen.
// The finger is played as touch events on the page (Playwright has no touch drag); the same code answers a real finger.
async function pull(page, { from = 200, by = 260, steps = 12, sideways = 0 } = {}) {
  return page.evaluate(
    async ({ from, by, steps, sideways }) => {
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
        fire("touchmove", from + (by * i) / steps, 190 + (sideways * i) / steps);
        await new Promise((r) => requestAnimationFrame(r));
      }
      const top = parseFloat(app.style.top) || 0;
      fire("touchend", from + by);
      return { top, spinning: Boolean(document.querySelector(".pull-spinner.is-spinning")) };
    },
    { from, by, steps, sideways }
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
  await page.locator('[data-period="quarter"]').click({ timeout: 15000 });
  await page.waitForTimeout(800);
  const asked = page.waitForRequest(/sales-performance\/\?period=qtd/);
  expect((await pull(page)).spinning).toBe(true);
  await asked;
  await expect(page.locator('[data-period="quarter"]')).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".pull-spinner")).toBeHidden({ timeout: 12000 });

  await page.goto(`/#/orders/new/${shop.id}`);
  await page.waitForTimeout(1500);
  expect((await pull(page)).top).toBe(0);
});
