import { test, expect, loginViaUi, newIdentityPage, pool } from "./fixtures.mjs";

// Owner, 2026-12-27: the receiver approves or returns; the rep changes the payments and the receiver and sends it again, or deletes it.
test("hand-over: returned with a note, changed and sent to the CEO, approved; another one taken back and deleted", async ({ page, browser, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const director = await fixtures.createUser("sales_director", { name: "Martin" });
  const ceo = await fixtures.createUser("ceo", { name: "Ilona" });
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: "10211 Koryun" });
  const ids = [];
  for (const amount_amd of [100000, 14000]) ids.push((await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd })).id);
  const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by) VALUES ($1, $2, 114000, 'pending', $1) RETURNING id", [rep.id, director.id]);
  fixtures.track("cash_handoffs", h.id);
  await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) SELECT $1, unnest($2::int[])", [h.id, ids]);
  await pool.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = ANY($2)", [h.id, ids]);
  const shot = (p, name) => (process.env.GB_SHOTS ? p.screenshot({ path: `${process.env.GB_SHOTS}/${name}.png` }) : null);
  const open = async (who) => {
    const id = await newIdentityPage(browser);
    await id.page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await id.page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(id.page, who.email);
    return id;
  };

  const martin = await open(director);
  await martin.page.goto(`/#/cash-handoffs/${h.id}`);
  const theirs = martin.page.locator("#handoff-detail-overlay .sheet");
  await theirs.locator("#handoff-reject-btn").click();
  await theirs.locator("#handoff-reason").fill("14,000-ը չկա");
  await shot(martin.page, "p-return");
  await theirs.locator("#handoff-reject-btn").click();
  await expect(martin.page.locator("#handoff-detail-overlay")).toHaveCount(0);
  await martin.context.close();

  // the rep: his turn says it came back and why
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, rep.email);
  await page.goto("/#/payments");
  const row = page.locator(`#cash-turn [data-go="#/cash-handoffs/${h.id}"]`);
  await expect(row).toContainText("14,000-ը չկա", { timeout: 15000 });
  await shot(page, "p-turn");
  await row.click();
  await page.waitForTimeout(500);
  await shot(page, "p-returned");
  await page.locator("#handoff-change").click();
  await expect(page.locator("#handoff-revise")).toContainText("14,000-ը չկա");
  await page.locator(`[data-pick="${ids[1]}"]`).uncheck();
  await page.locator("#handoff-recipient-select").selectOption(String(ceo.id));
  await shot(page, "p-change");
  await page.locator("#handoff-submit-all").click();
  const sheet = page.locator("#handoff-confirm-overlay .sheet");
  await expect(sheet.locator("#handover-sheet-recipient")).toHaveValue(String(ceo.id));
  await sheet.locator("#handover-note").fill("Ուղղված է");
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll at ${width}`).toBe(true);
  }
  await sheet.locator("#handoff-confirm-go").click();
  await expect(page.locator("#handoff-confirm-overlay")).toHaveCount(0);
  await expect(page.locator("#handoff-revise")).toHaveCount(0);

  const ilona = await open(ceo);
  await ilona.page.goto(`/#/cash-handoffs/${h.id}`);
  const hers = ilona.page.locator("#handoff-detail-overlay .sheet");
  await hers.locator(".handover-events summary").click();
  await expect(hers.locator(".handover-events li")).toHaveCount(2); // returned, sent again (it was made in the database: no "sent")
  await shot(ilona.page, "p-ceo");
  await hers.locator("#handoff-confirm-btn").click();
  await expect(ilona.page.locator("#handoff-detail-overlay")).toHaveCount(0);
  await ilona.context.close();
  const { rows } = await pool.query("SELECT status, current_holder_id AS holder FROM payments WHERE id = ANY($1) ORDER BY id", [ids]);
  expect(rows).toEqual([{ status: "approved", holder: ceo.id }, { status: "pending", holder: rep.id }]);

  // the rest: handed over, taken back, deleted (two taps)
  await page.goto("/#/payments");
  await page.goto("/#/cash-handoffs?handover=1");
  await page.locator("#handoff-confirm-go").click();
  await expect(page.locator("#handoff-confirm-overlay")).toHaveCount(0);
  const { rows: [h2] } = await pool.query("SELECT id FROM cash_handoffs WHERE from_user_id = $1 AND status = 'pending'", [rep.id]);
  fixtures.track("cash_handoffs", h2.id);
  await page.goto(`/#/cash-handoffs/${h2.id}`);
  await page.locator("#handoff-take-back").click();
  await expect(page.locator("#handoff-detail-overlay")).toHaveCount(0);
  await page.locator(`[data-open-handoff="${h2.id}"]`).first().click();
  await page.locator("#handoff-delete").click();
  await page.locator("#handoff-delete").click();
  await expect(page.locator(`[data-open-handoff="${h2.id}"]`)).toHaveCount(0);
  expect((await pool.query("SELECT deleted_at IS NOT NULL AS gone FROM cash_handoffs WHERE id = $1", [h2.id])).rows[0].gone).toBe(true);
});
