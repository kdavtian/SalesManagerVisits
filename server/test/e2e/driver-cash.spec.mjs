import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Improvement plan 1.5 (owner, 2026-11-29): money a customer pays the driver at the door is a payment held by the driver. His Home shows
// the cash in his hands and a "Hand over cash" button that opens the normal hand-over sheet (receiver: sales director / accountant).
const SHOTS = process.env.OPS_SHOTS; // optional folder for review screenshots (390 / 320 px, Armenian)
test.describe.configure({ mode: "serial" });

async function seed(fixtures) {
  const driver = await fixtures.createUser("delivery_manager", { name: "Արամ Վարորդյան" });
  const rep = await fixtures.createUser("sales_manager");
  const director = await fixtures.createUser("sales_director", { name: "Գոռ Տնօրենյան" });
  const customer = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, name: "Garage Masters Mall" });
  // what a delivery with 126,000 AMD paid at the door makes (deliveryCollection.js): pending, the rep credited, the driver holding it
  const p1 = await fixtures.createPayment({ customer_id: customer.id, sales_manager_id: rep.id, created_by: driver.id, current_holder_id: driver.id, amount_amd: 126000 });
  const p2 = await fixtures.createPayment({ customer_id: customer.id, sales_manager_id: rep.id, created_by: driver.id, current_holder_id: driver.id, amount_amd: 42000 });
  return { driver, rep, director, customer, payments: [p1, p2] };
}

test("driver: cash in hand on his Home, hand it over to the sales director, then it waits for the count", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { driver, director, payments } = await seed(fixtures);
  try {
    await loginViaUi(page, driver.email);
    const card = page.locator(".ops-cash");
    await expect(card).toBeVisible({ timeout: 15000 });
    await expect(card).toContainText("168,000");
    await expect(card).toContainText("2 payment");
    await card.locator("[data-hand-over]").click();
    const sheet = page.locator("#handoff-confirm-overlay");
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText("168,000");
    await sheet.locator("#handover-sheet-recipient").selectOption(String(director.id));
    await sheet.locator("#handoff-confirm-go").click();
    await expect(sheet).toHaveCount(0);
    await expect(card).toContainText(/Waiting for .*Գոռ Տնօրենյան/, { timeout: 10000 });
    await expect(card.locator("[data-hand-over]")).toHaveCount(0);
    const { rows } = await pool.query("SELECT DISTINCT h.to_user_id FROM payments p JOIN cash_handoffs h ON h.id = p.pending_handoff_id WHERE p.id = ANY($1)", [payments.map((p) => p.id)]);
    expect(rows).toEqual([{ to_user_id: director.id }]);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    // his hand-overs (where the confirmation / refusal notifications lead) open in the driver's app, not bounced back to Home
    await card.locator('[data-go="#/cash-handoffs"]').click();
    await expect(page).toHaveURL(/#\/cash-handoffs/);
    await expect(page.locator("#back-btn")).toBeVisible({ timeout: 10000 });
    await page.waitForTimeout(500);
    expect(new URL(page.url()).hash).toBe("#/cash-handoffs");
  } finally {
    await pool.query("UPDATE payments SET pending_handoff_id = NULL WHERE id = ANY($1)", [payments.map((p) => p.id)]);
    await pool.query("DELETE FROM cash_handoff_items WHERE payment_id = ANY($1)", [payments.map((p) => p.id)]);
    await pool.query("DELETE FROM cash_handoffs WHERE from_user_id = $1", [driver.id]);
  }
});

test("driver with no cash: no card; Armenian at 390 and 320 px fits (review screenshots)", async ({ page, fixtures }) => {
  const { driver } = await seed(fixtures);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await page.context().clearCookies();
    await loginViaUi(page, driver.email);
    const card = page.locator(".ops-cash");
    await expect(card).toBeVisible({ timeout: 15000 });
    await expect(card).toContainText("Կանխիկը Ձեր մոտ");
    await expect(card.locator("[data-hand-over]")).toContainText("Հանձնել կանխիկը");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${width}px`).toBeLessThanOrEqual(1);
    const box = await card.locator("[data-hand-over]").boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(44);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/driver-cash-hy-${width}.png` });
    if (SHOTS) {
      await card.locator("[data-hand-over]").click();
      await expect(page.locator("#handoff-confirm-overlay")).toBeVisible();
      await page.waitForTimeout(600); // the sheet's slide-in
      await page.screenshot({ path: `${SHOTS}/driver-cash-sheet-hy-${width}.png` });
      await page.locator("#handoff-confirm-cancel").click();
    }
  }
  // nothing in hand: the card is gone
  await pool.query("UPDATE payments SET status = 'approved', approved_by = $1 WHERE current_holder_id = $1", [driver.id]);
  await page.reload();
  await expect(page.locator(".ops-view")).toBeVisible({ timeout: 15000 });
  await expect(page.locator(".ops-cash")).toHaveCount(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/driver-nocash-hy-320.png` });
});
