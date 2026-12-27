import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-27 (screenshots of the Payments table): the "where is the cash" badge ran under the Excel badge, the filters stood in five
// uneven rows, the group totals were not in the Amount column, and at 1024 px the amount itself was cut off.
test("desktop: Payments cells never overlap, totals stand in the Amount column, tools share one row", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const director = await fixtures.createUser("sales_director", { name: "Մարտին Սարգսյան-Հովհաննիսյան" });
  const admin = await fixtures.createUser("admin");
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: `Layout ${Date.now()}` });
  const pay = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 5511850 });
  const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by) VALUES ($1, $2, 5511850, 'pending', $1) RETURNING id", [rep.id, director.id]);
  fixtures.track("cash_handoffs", h.id);
  await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) VALUES ($1, $2)", [h.id, pay.id]);
  await pool.query("UPDATE payments SET pending_handoff_id = $1, approved_from_erp = true, erp_customer_id_snapshot = 'LAY1' WHERE id = $2", [h.id, pay.id]);

  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 1470, height: 860 });
  await loginViaUi(page, admin.email);
  await page.goto("/#/payments?status=all&place=on_the_way");
  await Promise.all([page.waitForResponse((res) => res.url().includes("/api/payments?") && res.url().includes("q=")), page.locator("#payment-search").fill(customer.name)]);
  await expect(page.locator(".pay-desk-row")).toHaveCount(1, { timeout: 15000 });
  const row = page.locator(`.pay-desk-row[data-payment-id="${pay.id}"]`);
  await expect(row.locator(".cash-place-chip")).toContainText("Artak → Մարտին");
  // a list narrowed to one place says its own count and money, not those of ALL waiting payments
  await expect(page.locator("#payments-pending-summary")).toHaveText("1 վճարում · 5,511,850 դր");

  const right = async (loc) => loc.boundingBox().then((b) => b.x + b.width);
  for (const width of [1470, 1280, 1024]) {
    await page.setViewportSize({ width, height: 860 });
    await page.waitForTimeout(200);
    const place = await row.locator(".cash-place-chip").boundingBox();
    const excel = await row.locator(".badge-success").last().boundingBox();
    expect(place.x + place.width, `badges apart at ${width}`).toBeLessThanOrEqual(excel.x);
    const amount = row.locator(".text-amount");
    expect(excel.x + excel.width, `Excel badge and amount apart at ${width}`).toBeLessThanOrEqual((await amount.boundingBox()).x);
    expect(await right(amount), `amount inside the table at ${width}`).toBeLessThanOrEqual(await right(page.locator("#payments-list")));
    for (const sum of await page.locator("#payments-list .dtl-group > :last-child").all()) {
      expect(Math.abs((await right(sum)) - (await right(amount))), `total under Amount at ${width}`).toBeLessThanOrEqual(1);
    }
  }
  await page.setViewportSize({ width: 1470, height: 860 });
  const middle = async (sel) => page.locator(sel).first().boundingBox().then((b) => b.y + b.height / 2);
  expect(Math.abs((await middle(".pay-tools .list-toolbar")) - (await middle("#payment-quick-filters")))).toBeLessThanOrEqual(2);
  expect(Math.abs((await middle("#payments-handoffs-btn")) - (await middle("#payments-new-btn")))).toBeLessThanOrEqual(2);
  // taking the place filter off: the line still says the list's own count and money
  await page.locator("#payment-active-filters [data-clear-filter]").click();
  await expect(page.locator("#payments-pending-summary")).toHaveText("1 վճարում · 5,511,850 դր");
  // the sheet leads to the hand-over it waits for
  await row.click();
  await expect(page.locator(".pay-open-handoff")).toBeVisible();
  if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/pay-sheet.png` });
  await page.locator(".pay-open-handoff").click();
  await expect(page).toHaveURL(new RegExp(`#/cash-handoffs/${h.id}$`));
  await expect(page.locator("#handoff-detail-overlay")).toContainText("5,511,850");
  // counted there, then Back: the sheet says what is true now
  await page.locator("#handoff-detail-overlay .btn-primary").click();
  await expect(page.locator("#handoff-detail-overlay")).toHaveCount(0);
  await page.goBack();
  const sheet = page.locator("body > .sheet-overlay .sheet");
  await expect(sheet.locator(".cash-place-chip")).toHaveAttribute("data-cash-place", "with_director", { timeout: 10000 });
  await expect(sheet.locator(".pay-open-handoff")).toHaveCount(0);
});

// 30 payments load at a time; the headings added up only the loaded ones as if they were everything.
test("Payments: a direction's count and money are the whole list's, before Load more too", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Total Rep" });
  const admin = await fixtures.createUser("admin");
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: `Totals ${Date.now()}` });
  for (let i = 0; i < 33; i++) {
    const p = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 1000 });
    await pool.query("UPDATE payments SET sales_channel = 'SM Total' WHERE id = $1", [p.id]);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginViaUi(page, admin.email);
  await page.goto("/#/payments?status=all");
  await Promise.all([page.waitForResponse((res) => res.url().includes("/api/payments?") && res.url().includes("q=")), page.locator("#payment-search").fill(customer.name)]);
  await expect(page.locator(".pay-desk-row")).toHaveCount(30, { timeout: 15000 });
  const heads = page.locator("#payments-list .dtl-group > :last-child");
  await expect(heads.first()).toHaveText(/^33 · 33,000/);
  await expect(heads.last()).toHaveText("30+");
  await page.locator("#payments-load-more").click();
  await expect(page.locator(".pay-desk-row")).toHaveCount(33);
  await expect(heads.first()).toHaveText(/^33 · 33,000/);
  await expect(heads.last()).toHaveText(/^33 · 33,000/);
});

test("payment sheet: the rep opens his own hand-over, not the one from the director to the accountant", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager");
  const director = await fixtures.createUser("sales_director");
  const accountant = await fixtures.createUser("accountant");
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: `Seen ${Date.now()}` });
  const handed = async (from, to) => {
    const p = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 1000, current_holder_id: from.id });
    const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by) VALUES ($1, $2, 1000, 'pending', $1) RETURNING id", [from.id, to.id]);
    fixtures.track("cash_handoffs", h.id);
    await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) VALUES ($1, $2)", [h.id, p.id]);
    await pool.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = $2", [h.id, p.id]);
    return p.id;
  };
  const own = await handed(rep, director);
  const onward = await handed(director, accountant);
  await loginViaUi(page, rep.email);
  const flags = await page.evaluate(async (ids) => {
    const { api } = await import("/js/api.js");
    return Promise.all(ids.map((id) => api.getPayment(id).then((p) => p.can_open_handoff)));
  }, [own, onward]);
  expect(flags).toEqual([true, false]);
});

// Sales shares the table's cells: its chip and amount stand on one line and must stay inside the table.
test("desktop: Sales amounts next to a long chip are not cut off", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  await page.setViewportSize({ width: 1470, height: 860 });
  await loginViaUi(page, admin.email);
  await page.goto("/#/sales");
  await expect(page.locator("#sales-list")).toBeAttached({ timeout: 15000 });
  const gap = await page.evaluate(() => {
    const list = document.querySelector("#sales-list");
    list.className = "card-list dtl-list sales-desk-list";
    list.innerHTML = `<div class="list-row dtl-row sales-desk-row">${"<span></span>".repeat(7)}<div class="dtl-cell dtl-end"><span class="dtl-main"><span class="badge badge-warning">App · Excel-ում չկա</span> <strong class="text-amount">1,250,000 դր</strong></span></div><span></span></div>`;
    return list.getBoundingClientRect().right - list.querySelector(".text-amount").getBoundingClientRect().right;
  });
  expect(gap).toBeGreaterThanOrEqual(0);
});
