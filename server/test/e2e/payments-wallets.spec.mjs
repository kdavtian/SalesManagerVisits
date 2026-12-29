import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-27: cards on top say who holds the cash now; what waits for approval is a line on the receiver's card; no sales directions.
test("Payments: the cards filter the list, the groups are people and the office, titles are words", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const rep2 = await fixtures.createUser("sales_manager", { name: "Davit" });
  const driver = await fixtures.createUser("delivery_manager", { name: "Hayk" });
  const director = await fixtures.createUser("sales_director", { name: "Martin" });
  const accountant = await fixtures.createUser("accountant", { name: "Lilit" });
  const admin = await fixtures.createUser("admin", { name: "KAD" });
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: "10211 Koryun" });
  const mk = async (amount_amd, holder, extra = {}) => {
    const p = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: "Artak", amount_amd });
    await pool.query("UPDATE payments SET current_holder_id = $2, sales_channel = 'SM Davtashen', status = $3, approved_by = $4, approved_at = CASE WHEN $4::int IS NOT NULL THEN now() END WHERE id = $1", [p.id, holder.id, extra.by ? "approved" : "pending", extra.by ?? null]);
    return p.id;
  };
  const mine = await mk(63000, rep);
  const moving = await mk(100000, rep);
  const counted = await mk(90000, director);
  await mk(40000, rep2);
  await mk(7000, driver);
  const office = await mk(50000, accountant, { by: accountant.id });
  const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by) VALUES ($1, $2, 100000, 'pending', $1) RETURNING id", [rep.id, director.id]);
  fixtures.track("cash_handoffs", h.id);
  await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) VALUES ($1, $2)", [h.id, moving]);
  await pool.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = $2", [h.id, moving]);

  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto("/#/payments");
  const card = (u) => page.locator(`.pay-wallet[data-wallet="${u.id}"]`);
  await expect(card(rep)).toContainText("63,000", { timeout: 15000 });
  await expect(card(director)).toContainText("90,000");
  await expect(card(director).locator(".pay-wallet-line")).toHaveText("+100,000 դր Արտակից");
  await expect(card(driver)).toContainText("7,000");
  await expect(page.locator("#payments-list")).not.toContainText("Davtashen");
  if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/w-390.png` });
  const row = (id) => page.locator(`#payments-list .list-row[data-payment-id="${id}"]`);
  await card(director).click();
  await expect(card(director)).toHaveAttribute("aria-pressed", "true");
  await expect(row(mine)).toHaveCount(0);
  await expect(row(moving)).toHaveCount(1);
  await expect(row(counted)).toHaveCount(1);
  await expect(page.locator("#payments-pending-summary")).toHaveText("2 վճարում · 190,000 դր");
  await expect(page.locator(".list-group-heading")).toHaveText([/Արտակ → Մարտին/, /Մարտինի մոտ/]);
  if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/w-390-martin.png` });
  await page.setViewportSize({ width: 320, height: 700 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/w-320.png` });
  await card(director).click(); // again = everything
  await expect(row(mine)).toHaveCount(1);
  await page.locator('.pay-wallet[data-wallet="office"]').click();
  await expect(row(office)).toHaveCount(1);
  await expect(row(mine)).toHaveCount(0);
  // refused ones belong to nobody: that filter lets the card go
  await page.locator('#payment-quick-filters [data-filter="rejected"]').click();
  await expect(page.locator(".pay-wallet.is-on")).toHaveCount(0);
  await page.locator('#payment-quick-filters [data-filter=""]').click();

  await page.setViewportSize({ width: 1470, height: 860 });
  await expect(page.locator(".desk-thead")).toContainText("Գանձող");
  await expect(page.locator(".desk-thead")).toContainText("Հաշվառում");
  await expect(page.locator(`.pay-desk-row[data-payment-id="${mine}"] .cash-place-chip`)).toHaveText("Արտակի մոտ");
  // the bell stays visible beside a wide badge
  await page.evaluate(() => { const b = document.querySelector("#topbar-bell-badge"); b.hidden = false; b.textContent = "99+"; });
  const bell = await page.locator("#topbar-bell-btn svg").boundingBox();
  const badge = await page.locator("#topbar-bell-badge").boundingBox();
  expect(badge.x).toBeGreaterThan(bell.x + bell.width / 2);
  // the amount is whole beside Approve
  const line = page.locator(`.pay-desk-row[data-payment-id="${mine}"]`);
  for (const width of [1470, 1280, 1024]) {
    await page.setViewportSize({ width, height: 860 });
    const sum = await line.locator(".text-amount").boundingBox();
    expect(sum.x + sum.width, `amount beside Approve at ${width}`).toBeLessThanOrEqual((await line.locator(".payment-approve-btn").boundingBox()).x);
    if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/w-${width}.png` });
  }
});

test("Payments and Sales tables: right after an update the open page has the old texts; the new titles are words, after a repaint too", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const rep = await fixtures.createUser("sales_manager");
  const customer = await fixtures.createCustomer({ created_by: rep.id });
  await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, amount_amd: 1000 });
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  // the page still holds the text file of the release before (owner's screenshot: DESK_COL_COLLECTED); the fresh one is fetched on the miss
  await page.route(/\/js\/i18n\/hy\/money\.js$/, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replace(/desk_col_(collected|excel)/g, "gone_$1") });
  });
  await page.setViewportSize({ width: 1470, height: 860 });
  await loginViaUi(page, admin.email);
  await page.evaluate(() => (location.hash = "#/payments"));
  await expect(page.locator(".desk-thead")).toContainText("Գանձող", { timeout: 20000 });
  await page.locator('#payment-quick-filters [data-filter="today"]').click(); // draws the table again
  await page.waitForTimeout(1500);
  await expect(page.locator(".desk-thead")).toContainText("Գանձող", { timeout: 3000 });
});

test("Payments: his last payment approved -> his card goes, a chip says the filter; a slow old answer never brings old money back; a date-only payment has no made-up time", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const admin = await fixtures.createUser("admin");
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: `Gone ${Date.now()}` });
  const p = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 5000 });
  const p2 = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 3000 });
  await pool.query("UPDATE payments SET payment_date = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' WHERE id = $1", [p.id]);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto("/#/payments");
  const card = page.locator(`.pay-wallet[data-wallet="${rep.id}"]`);
  await card.click();
  const row = page.locator(`#payments-list .pay-row[data-payment-id="${p.id}"]`);
  await expect(row.locator(".list-row-meta")).toHaveText(/^\s*Արտակ\s*$/); // no 04:00
  // two approvals; the cards' answer after the first one is slow and arrives after the second one's
  const second = page.locator(`#payments-list .pay-row[data-payment-id="${p2.id}"]`);
  let release = null;
  await page.route("**/api/payments/wallets", async (route) => {
    if (release) return route.continue();
    const old = await route.fetch();
    await new Promise((r) => (release = r));
    await route.fulfill({ response: old });
  });
  const approve = async (r) => {
    await r.locator(".payment-approve-btn").click();
    await r.locator(".payment-approve-btn").click();
    await expect(r).toHaveCount(0);
  };
  await approve(row);
  await expect.poll(() => Boolean(release)).toBe(true);
  await approve(second);
  await expect(card).toHaveCount(0);
  release();
  await page.waitForTimeout(500);
  await expect(card).toHaveCount(0);
  const chip = page.locator("#payment-active-filters [data-clear-filter]");
  await expect(chip).toHaveCount(1, { timeout: 15000 });
  await chip.click();
  await expect(page.locator('#payment-quick-filters [data-filter=""]')).toHaveAttribute("aria-pressed", "true");
});

test("Payments cards right after an update: the money on its way is said also before the new texts are there", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const director = await fixtures.createUser("sales_director", { name: "Martin" });
  const admin = await fixtures.createUser("admin");
  const customer = await fixtures.createCustomer({ created_by: rep.id });
  const p = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 7000 });
  const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by) VALUES ($1, $2, 7000, 'pending', $1) RETURNING id", [rep.id, director.id]);
  fixtures.track("cash_handoffs", h.id);
  await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) VALUES ($1, $2)", [h.id, p.id]);
  await pool.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = $2", [h.id, p.id]);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.route(/\/js\/i18n\/hy\/money\.js$/, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replace(/wallet_(from|to)/g, "gone_$1") });
  });
  await loginViaUi(page, admin.email);
  await page.goto("/#/payments");
  const line = page.locator(`.pay-wallet[data-wallet="${director.id}"] .pay-wallet-line`);
  await expect(line).toContainText("7,000", { timeout: 15000 });
  await expect(line).toContainText("Արտակ");
  await expect(line).not.toContainText("{");
});
