import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// The customer card's "Today" line (owner, 2026-12-07, plan G): the ONE next action at the top of the card -- collect the overdue debt,
// else take the order that is due, else the visit that is due, else no line at all. 320 / 390 px, Armenian and English.
// CARD_SHOTS=<folder> also saves screenshots.
const SHOTS = process.env.CARD_SHOTS;

test("customer card: the Today line says the one next action, or nothing", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const rep = await fixtures.createUser("sales_manager");
  const stamp = Date.now();
  const debtId = `TD${stamp}`;
  const orderId = `TO${stamp}`;
  const collect = await fixtures.createCustomer({ name: "Ավտոսերվիս Էրեբունի Խաղաղ Դոնի ՍՊԸ", created_by: admin.id, erp_customer_id: debtId });
  const order = await fixtures.createCustomer({ name: "Today order", created_by: admin.id, erp_customer_id: orderId });
  const visit = await fixtures.createCustomer({ name: "Today visit", created_by: admin.id });
  const calm = await fixtures.createCustomer({ name: "Today nothing", created_by: admin.id });
  await pool.query("UPDATE customers SET credit_term_days = 30, visit_frequency_days = 7 WHERE id = ANY($1)", [[collect.id, order.id, visit.id, calm.id]]);
  // collect: an invoice 539 days old (overdue) and four order days this year (the usual order = their median, 350,000)
  const { rows: [d] } = await pool.query(
    `SELECT ((now() AT TIME ZONE 'Asia/Yerevan')::date - 539)::text AS d539, ((now() AT TIME ZONE 'Asia/Yerevan')::date - 100)::text AS d100,
            ((now() AT TIME ZONE 'Asia/Yerevan')::date - 60)::text AS d60, ((now() AT TIME ZONE 'Asia/Yerevan')::date - 150)::text AS d150, ((now() AT TIME ZONE 'Asia/Yerevan')::date - 20)::text AS d20`
  );
  await pool.query(
    `INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, brand, product_name, size_l, qty, unit_price_amd, revenue_amd) VALUES
     ($1, $1 || 'A', $2, 'Castrol', 'GTX', '4', 10, 107610, 1076100), ($1, $1 || 'B', $3, 'Castrol', 'GTX', '4', 1, 300000, 300000),
     ($1, $1 || 'C', $4, 'Castrol', 'GTX', '4', 1, 400000, 400000), ($1, $1 || 'D', $5, 'Castrol', 'GTX', '4', 1, 350000, 350000),
     ($1, $1 || 'E', $6, 'Castrol', 'GTX', '4', 1, 350000, 350000)`,
    [debtId, d.d539, d.d100, d.d60, d.d20, d.d150]
  );
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, debt_amd, synced_at) VALUES ($1, 2476100, now())", [debtId]);
  // order: usually every 14 days, the last order 20 days ago -> due
  await pool.query("INSERT INTO customer_order_rhythm (erp_customer_id, last_order_date, order_days, median_gap_days) VALUES ($1, $2, 6, 14)", [orderId, d.d20]);
  // visit: every 7 days, last visited by the rep 20 days ago
  await pool.query("INSERT INTO checkins (customer_id, user_id, lat, lng, distance_meters, within_range, timestamp) VALUES ($1, $2, 40.18, 44.51, 5, true, now() - interval '20 days')", [visit.id, rep.id]);
  const shot = async (name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
  const open = async (c) => {
    await page.goto(`/#/customers/${c.id}`);
    await expect(page.locator("#customer-detail-name")).toHaveText(c.name, { timeout: 15000 });
  };
  const noOverflow = async (w) => {
    const over = await page.evaluate(() => [...document.querySelectorAll(".cd-today, .cd-today *")].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1).map((el) => el.className));
    expect(over, `overflow at ${w}`).toEqual([]);
  };
  try {
    await page.addInitScript(() => {
      localStorage.setItem("fieldvisits_lang", "hy");
      localStorage.setItem("fieldvisits_om_hint", "1");
    });
    await loginViaUi(page, admin.email);
    for (const [w, h] of [[320, 700], [390, 844], [1280, 900]]) {
      await page.setViewportSize({ width: w, height: h });
      await open(collect);
      const today = page.locator(".cd-today");
      await expect(today).toHaveAttribute("data-today", "collect");
      await expect(today).toContainText("Գանձել ժամկետանց պարտքը");
      await expect(today.locator(".cd-today-fact")).toHaveText(["սովորական պատվեր՝ ~350,000 դր"]);
      // the line is the action, the debt block keeps the numbers (said once)
      await expect(today).not.toContainText("1,076,100");
      await expect(page.locator('[data-stat="debt"] .detail-stat-debtline.is-late')).toBeVisible();
      // above the fold, right under the heading
      const box = await today.boundingBox();
      expect(box.y + box.height).toBeLessThan(h);
      expect(box.height).toBeGreaterThanOrEqual(44);
      await noOverflow(w);
      await shot(`today-collect-hy-${w}`);
      if (w > 1000) continue;
      await open(order);
      await expect(today).toHaveAttribute("data-today", "order");
      await expect(today.locator(".cd-today-fact")).toHaveText(["վերջին պատվերը՝ 20 օր առաջ", "սովորաբար՝ 14 օրը մեկ"]);
      await noOverflow(w);
      await shot(`today-order-hy-${w}`);
      await open(visit);
      await expect(today).toHaveAttribute("data-today", "visit");
      await expect(today.locator(".cd-today-action")).toHaveText("Այցելել");
      await noOverflow(w);
      await shot(`today-visit-hy-${w}`);
      await open(calm);
      await expect(page.locator(".detail-facts-card")).toBeVisible();
      await expect(today).toHaveCount(0);
    }
    // English, and a tap starts the action
    await page.evaluate(() => localStorage.setItem("fieldvisits_lang", "en"));
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "en"));
    await page.setViewportSize({ width: 320, height: 700 });
    await page.goto(`/#/customers/${collect.id}`);
    await page.reload();
    const today = page.locator(".cd-today");
    await expect(today).toContainText("Collect the overdue debt", { timeout: 15000 });
    await expect(today.locator(".cd-today-fact")).toHaveText(["usual order ~350,000 AMD"]);
    await noOverflow(320);
    await shot("today-collect-en-320");
    await today.click();
    await expect(page).toHaveURL(new RegExp(`#/checkin/${collect.id}`));
    await open(order);
    await expect(today.locator(".cd-today-action")).toHaveText("Take an order");
    await today.click();
    await expect(page).toHaveURL(new RegExp(`#/orders/new/${order.id}`));
    // a direction whose debt is asked by phone (OEM): call, not a check-in; one never chased (KF): no collect line at all
    await pool.query("UPDATE customers SET sales_channel = 'OEM' WHERE id = $1", [collect.id]);
    await open(collect);
    await page.reload();
    await expect(today).toHaveAttribute("data-today", "call", { timeout: 15000 });
    await expect(today.locator(".cd-today-action")).toHaveText("Call about the overdue debt");
    await pool.query("UPDATE customers SET sales_channel = 'KF' WHERE id = $1", [collect.id]);
    await page.reload();
    await expect(page.locator(".detail-facts-card")).toBeVisible({ timeout: 15000 });
    await expect(today).toHaveCount(0, { timeout: 15000 });
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [debtId]);
    await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = $1", [debtId]);
    await pool.query("DELETE FROM customer_order_rhythm WHERE erp_customer_id = $1", [orderId]);
    await pool.query("DELETE FROM checkins WHERE customer_id = $1", [visit.id]);
  }
});
