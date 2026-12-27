import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-27: Martin recorded Artak's cash himself and it still waited for Martin. Now he counts it in the same sheet.
test("hand-over: the director records a rep's cash, counts it there, and nothing is left waiting", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: `Artak ${Date.now() % 100000}` });
  const director = await fixtures.createUser("sales_director", { name: "Martin" });
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: "10211 Koryun" });
  const p = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 100000 });
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, director.email);
  await page.goto("/#/cash-handoffs");
  const who = page.locator("#handoff-available select").first();
  await who.selectOption(String(rep.id));
  await page.locator("#handoff-submit-all:not([disabled])").click();
  const sheet = page.locator("#handoff-confirm-overlay .sheet");
  await expect(sheet.locator("#handover-counted")).toHaveValue("100,000");
  await sheet.locator("#handover-counted").fill("90000");
  await expect(sheet.locator("#handover-note")).toBeVisible();
  await sheet.locator("#handover-counted").fill("100000");
  await expect(sheet.locator("#handover-note")).toBeHidden();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth), `no sideways scroll at ${width}`).toBe(true);
  }
  if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/one-step.png` });
  await sheet.locator("#handoff-confirm-go").click();
  await expect(page.locator("#handoff-confirm-overlay")).toHaveCount(0);
  const { rows: [h] } = await pool.query("SELECT id, status, confirmed_by FROM cash_handoffs WHERE from_user_id = $1", [rep.id]);
  fixtures.track("cash_handoffs", h.id);
  expect([h.status, h.confirmed_by]).toEqual(["confirmed", director.id]);
  const { rows: [now] } = await pool.query("SELECT current_holder_id AS holder, pending_handoff_id AS inside FROM payments WHERE id = $1", [p.id]);
  expect(now).toEqual({ holder: director.id, inside: null });
});
