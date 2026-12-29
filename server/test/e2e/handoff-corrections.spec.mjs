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

// Owner, 2026-12-27 (screenshot): "waiting for confirmation, but there is no Approve button, I am with admin" -- he had declared it himself.
test("hand-over: admin confirms one he declared himself, with a note; the CEO is told who confirms it and may refuse it", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Davit" });
  const accountant = await fixtures.createUser("accountant", { name: "Lilit" });
  const admin = await fixtures.createUser("admin", { name: "KAD" });
  const ceo = await fixtures.createUser("ceo");
  const customer = await fixtures.createCustomer({ created_by: rep.id, name: "10378 Hrazdan / Yuxman ket Vahe" });
  const declared = async (by) => {
    const p = await fixtures.createPayment({ customer_id: customer.id, customer_name_snapshot: customer.name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: 50000 });
    const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by) VALUES ($1, $2, 50000, 'pending', $3) RETURNING id", [rep.id, accountant.id, by.id]);
    fixtures.track("cash_handoffs", h.id);
    await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) VALUES ($1, $2)", [h.id, p.id]);
    await pool.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = $2", [h.id, p.id]);
    return h.id;
  };
  const mine = await declared(admin);
  const ceos = await declared(ceo);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto(`/#/cash-handoffs/${mine}`);
  const sheet = page.locator("#handoff-detail-overlay .sheet");
  await sheet.locator("#handoff-confirm-btn").click();
  await expect(sheet.locator("#handoff-detail-error")).toBeVisible();
  await sheet.locator("#handoff-own-note").fill("Լիլիթը հաշվել է");
  if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/own-confirm.png` });
  await sheet.locator("#handoff-confirm-btn").click();
  await expect(page.locator("#handoff-detail-overlay")).toHaveCount(0);
  const { rows: [h] } = await pool.query("SELECT status, confirm_note FROM cash_handoffs WHERE id = $1", [mine]);
  expect(h).toEqual({ status: "confirmed", confirm_note: "Լիլիթը հաշվել է" });

  await page.context().clearCookies();
  await page.goto("about:blank");
  await loginViaUi(page, ceo.email);
  await page.goto(`/#/cash-handoffs/${ceos}`);
  await expect(sheet.locator(".handoff-diff-note")).toContainText("Լիլիթ");
  await expect(sheet.locator("#handoff-confirm-btn")).toHaveCount(0);
  await expect(sheet.locator("#handoff-reject-btn")).toBeVisible();
  if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/own-blocked.png` });
});

test("hand-over: admin returns several payments of another group at once, with one note", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager", { name: "Davit" });
  const accountant = await fixtures.createUser("accountant", { name: "Lilit" });
  const admin = await fixtures.createUser("admin", { name: "KAD" });
  const ids = [];
  for (const [name, amount_amd] of [["10153 Bgo Qanaqer", 50000], ["10246 Hrazdan Garik", 50000], ["10127 Balahovit / Auto Parts / Martun", 18000]]) {
    const c = await fixtures.createCustomer({ created_by: rep.id, name });
    ids.push((await fixtures.createPayment({ customer_id: c.id, customer_name_snapshot: name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd })).id);
  }
  const { rows: [h] } = await pool.query("INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by) VALUES ($1, $2, 118000, 'pending', $1) RETURNING id", [rep.id, accountant.id]);
  fixtures.track("cash_handoffs", h.id);
  await pool.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) SELECT $1, unnest($2::int[])", [h.id, ids]);
  await pool.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = ANY($2)", [h.id, ids]);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, admin.email);
  await page.goto(`/#/cash-handoffs/${h.id}`);
  const sheet = page.locator("#handoff-detail-overlay .sheet");
  await sheet.locator("#handoff-return-many").click();
  await sheet.locator('.hc-pick input[aria-label^="10246"]').check();
  await sheet.locator('.hc-pick input[aria-label^="10127"]').check();
  await expect(sheet.locator(".hc-picked")).toContainText("68,000");
  await expect(sheet.locator(".hc-picked")).toContainText("50,000");
  await sheet.locator(".hc-reason").fill("Ուրիշ խմբից են");
  // a second tap on the button keeps what was ticked and written
  await sheet.locator("#handoff-return-many").click();
  await expect(sheet.locator(".hc-picked")).toContainText("68,000");
  await expect(sheet.locator(".hc-reason")).toHaveValue("Ուրիշ խմբից են");
  await expect(sheet.locator("#handoff-return-many")).toHaveAttribute("aria-expanded", "true");
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth), `no sideways scroll at ${width}`).toBe(true);
  }
  if (process.env.GB_SHOTS) await page.screenshot({ path: `${process.env.GB_SHOTS}/return-many.png` });
  await sheet.locator('.hc-form [type="submit"]').click();
  await expect(sheet.locator(".hc-history")).toContainText("Ուրիշ խմբից են", { timeout: 10000 });
  const { rows } = await pool.query("SELECT pending_handoff_id AS inside, current_holder_id AS holder, status FROM payments WHERE id = ANY($1) ORDER BY id", [ids]);
  expect(rows).toEqual([{ inside: h.id, holder: rep.id, status: "pending" }, { inside: null, holder: rep.id, status: "pending" }, { inside: null, holder: rep.id, status: "pending" }]);
  expect((await pool.query("SELECT amount_amd::int AS amd FROM cash_handoffs WHERE id = $1", [h.id])).rows[0].amd).toBe(50000);
});
