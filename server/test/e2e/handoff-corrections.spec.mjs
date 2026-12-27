import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-27: admin fixes a hand-over that holds a payment not (fully) collected, with a note.
test("hand-over: admin corrects one payment's amount and undoes the confirmation, each with a note", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const director = await fixtures.createUser("sales_director", { name: "Martin" });
  const admin = await fixtures.createUser("admin");
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: "10220 777 Laconik service Davtashen" });
  const ids = [];
  for (const amount_amd of [100000, 30000]) ids.push((await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd, current_holder_id: director.id })).id);
  const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, counted_amd, status, submitted_by, confirmed_by, confirmed_at) VALUES ($1, $2, 130000, 130000, 'confirmed', $1, $2, now()) RETURNING id", [rep.id, director.id]);
  fixtures.track("cash_handoffs", h.id);
  await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) SELECT $1, unnest($2::int[])", [h.id, ids]);
  const shot = (name) => (process.env.GB_SHOTS ? page.screenshot({ path: `${process.env.GB_SHOTS}/${name}.png` }) : null);

  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto(`/#/cash-handoffs/${h.id}`);
  const sheet = page.locator("#handoff-detail-overlay .sheet");
  await sheet.locator(`[data-correct="${ids[0]}"]`).click();
  const form = sheet.locator(".hc-form");
  await form.locator('[value="amount"]').check();
  await form.locator(".hc-amount").fill("60000");
  await form.locator('[type="submit"]').click();
  await expect(form.locator(".hc-error")).toHaveText("Գրիր՝ ինչ է եղել");
  await form.locator(".hc-reason").fill("Մասամբ է վճարել");
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth), `no sideways scroll at ${width}`).toBe(true);
    await shot(`fix-form-${width}`);
  }
  await form.locator('[type="submit"]').click();
  await expect(sheet.locator(".hc-history")).toContainText("Մասամբ է վճարել", { timeout: 10000 });
  await expect(sheet.locator(".hc-history")).toContainText("100,000");
  await expect(sheet).toContainText("90,000");
  await page.waitForTimeout(500);
  await sheet.locator(".hc-history").scrollIntoViewIfNeeded();
  await shot("fix-done");

  await sheet.locator("#handoff-undo-btn").click();
  await sheet.locator(".hc-reason").fill("Սխալմամբ է հաստատվել");
  await shot("fix-undo");
  await sheet.locator('.hc-form [type="submit"]').click();
  await expect(sheet.locator("#handoff-confirm-btn")).toBeVisible({ timeout: 10000 });
  const { rows } = await pool.query("SELECT amount_amd::int AS amd, current_holder_id AS holder, pending_handoff_id AS inside FROM payments WHERE id = ANY($1) ORDER BY id", [ids]);
  expect(rows).toEqual([{ amd: 60000, holder: rep.id, inside: h.id }, { amd: 30000, holder: rep.id, inside: h.id }]);
});
