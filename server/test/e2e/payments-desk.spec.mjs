import { test, expect, loginViaUi, newIdentityPage, pool } from "./fixtures.mjs";

// Owner, 2026-12-27: "My cash desk" inside the person cards: what waits, what came back, the history.
test("Payments: a tapped card shows the person's hand-overs; the rep has his own open, fixes a returned one from there", async ({ page, browser, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const director = await fixtures.createUser("sales_director", { name: "Martin" });
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: "10211 Koryun" });
  const pay = async (amount_amd) => (await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd })).id;
  const hand = async (amount, status, note = null) => {
    const id = await pay(amount);
    const { rows: [h] } = await pool.query(
      `INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by, confirmed_at, confirmed_by, rejected_at, rejected_by, rejection_reason)
       VALUES ($1, $2, $3, $4::text, $1, CASE WHEN $4::text = 'confirmed' THEN now() END, CASE WHEN $4::text = 'confirmed' THEN $2::int END,
               CASE WHEN $4::text = 'rejected' THEN now() END, CASE WHEN $4::text = 'rejected' THEN $2::int END, $5) RETURNING id`,
      [rep.id, director.id, amount, status, note]
    );
    fixtures.track("cash_handoffs", h.id);
    await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) VALUES ($1, $2)", [h.id, id]);
    if (status === "pending") await pool.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = $2", [h.id, id]);
    if (status === "confirmed") await pool.query("UPDATE payments SET current_holder_id = $1 WHERE id = $2", [director.id, id]);
    return h.id;
  };
  const waits = await hand(100000, "pending");
  for (let i = 1; i <= 5; i++) await hand(1000 * i, "pending");
  const back = await hand(14000, "rejected", "14,000-ը չկա");
  await hand(90000, "confirmed");
  const shot = (p, name) => (process.env.GB_SHOTS ? p.screenshot({ path: `${process.env.GB_SHOTS}/${name}.png` }) : null);
  const fits = async (p, width) => {
    await p.setViewportSize({ width, height: 844 });
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll at ${width}`).toBe(true);
  };

  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, rep.email);
  await page.goto("/#/payments");
  const desk = page.locator("#payments-desk");
  await expect(desk).toContainText("14,000-ը չկա", { timeout: 15000 });
  await expect(desk.locator(".pay-desk-history summary")).toBeVisible();
  await expect(desk.locator(".cash-row", { hasText: "90,000" })).toBeHidden(); // the history is folded
  await shot(page, "d-rep");
  await fits(page, 320);
  await shot(page, "d-rep-320");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".pay-wallet")).toContainText("Artak"); // his own card has his name
  await desk.locator("[data-desk-all]").click(); // three first, then the other three
  await expect(desk.locator('[data-go^="#/cash-handoffs/"]:visible')).toHaveCount(7);
  await desk.locator("summary").click();
  await expect(desk.locator(".cash-row", { hasText: "90,000" })).toBeVisible();
  await desk.locator(`[data-go="#/cash-handoffs/${back}"]`).click();
  await expect(page.locator("#handoff-change")).toBeVisible();

  const martin = await newIdentityPage(browser);
  await martin.page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await martin.page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(martin.page, director.email);
  await martin.page.goto("/#/payments");
  const his = martin.page.locator("#payments-desk");
  await expect(martin.page.locator(`.pay-wallet[data-wallet="${director.id}"]`)).toBeVisible({ timeout: 15000 });
  await expect(his).toBeHidden(); // nobody chosen: the whole company
  await martin.page.locator(`.pay-wallet[data-wallet="${director.id}"]`).click();
  await expect(his.locator(`[data-go="#/cash-handoffs/${waits}"]`)).toContainText("Artak → Martin");
  await expect(his.locator(".cash-card-title").first()).toHaveText("Սպասում է քո հաստատմանը");
  await shot(martin.page, "d-martin");
  await fits(martin.page, 320);
  await martin.page.setViewportSize({ width: 1470, height: 860 });
  await shot(martin.page, "d-1470");
  await martin.page.setViewportSize({ width: 390, height: 844 });
  await his.locator(`[data-go="#/cash-handoffs/${waits}"]`).click();
  await martin.page.locator("#handoff-confirm-btn").click();
  await expect(martin.page.locator("#handoff-detail-overlay")).toHaveCount(0);
  await martin.page.goBack();
  await expect(martin.page.locator(`.pay-wallet[data-wallet="${director.id}"]`)).toContainText("190,000", { timeout: 15000 });
  await expect(his.locator(`.pay-desk-history [data-go="#/cash-handoffs/${waits}"]`)).toHaveCount(1); // done: from "waiting" into the history
  await martin.context.close();
});

test("Payments: Hand over is offered on the rep's own desk also when the balance comes after the hand-overs", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  await fixtures.createUser("sales_director");
  const customer = await fixtures.createCustomer({ created_by: rep.id });
  await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 5000 });
  await page.route(/\/api\/payments\/wallets$/, async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await loginViaUi(page, rep.email);
  await page.goto("/#/payments");
  await expect(page.locator("#payments-desk")).toBeVisible({ timeout: 15000 });
  await expect(page.locator('#payments-desk [data-go="#/cash-handoffs?handover=1"]')).toBeVisible({ timeout: 5000 });
});

test("Payments: the unfolded history keeps what was loaded when one of it was opened and Back was pressed", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const director = await fixtures.createUser("sales_director", { name: "Martin" });
  const ids = [];
  for (let i = 0; i < 14; i++) {
    const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by, confirmed_by, confirmed_at) VALUES ($1, $2, $3, 'confirmed', $1, $2, now() - $4::int * interval '1 hour') RETURNING id", [rep.id, director.id, 1000 + i, i]);
    fixtures.track("cash_handoffs", h.id);
    ids.push(h.id);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, rep.email);
  await page.goto("/#/payments");
  const rows = page.locator("#payments-desk .pay-desk-history [data-go]");
  await page.locator("#payments-desk .pay-desk-history summary").click({ timeout: 15000 });
  await expect(rows).toHaveCount(10);
  await page.locator("#payments-desk [data-desk-more]").click();
  await expect(rows).toHaveCount(14);
  await expect(page.locator("#payments-desk [data-desk-more]")).toHaveCount(0);
  await page.locator(`#payments-desk [data-go="#/cash-handoffs/${ids[13]}"]`).click();
  await expect(page.locator("#handoff-detail-overlay")).toBeVisible();
  await page.goBack(); // the sheet
  await expect(page.locator("#handoff-detail-overlay")).toHaveCount(0);
  if (!page.url().includes("#/payments")) await page.goBack(); // the page
  await page.waitForTimeout(700);
  await expect(rows).toHaveCount(14);
  await expect(page.locator(`#payments-desk [data-go="#/cash-handoffs/${ids[13]}"]`)).toBeVisible();
});
