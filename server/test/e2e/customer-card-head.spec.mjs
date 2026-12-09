import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// The top of the customer card (owner, 2026-12-07: plan A + C + D + E): one debt block (the total, its overdue part, the oldest unpaid
// invoice's days), the tiles fit a 320 px phone, the name then one line of tier · stage · visit, the region said once.
// CARD_SHOTS=<folder> also saves screenshots (hy, 320 / 390 / desktop).
const SHOTS = process.env.CARD_SHOTS;

test("customer card head: one debt block, tiles fit 320 px, one status line, the place said once", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const erpId = `HD${Date.now()}`;
  const customer = await fixtures.createCustomer({ name: "Ավտոսերվիս Էրեբունի Խաղաղ Դոնի ՍՊԸ", created_by: admin.id, erp_customer_id: erpId });
  // the address repeats the city and the district the card already says
  await pool.query("UPDATE customers SET region = 'Yerevan', subregion = 'Erebuni', address = 'Երևան, Էրեբունի, Խաղաղ Դոնի 5', customer_tier = 'silver', credit_term_days = 30, visit_frequency_days = 14, phone = '+37499123456' WHERE id = $1", [customer.id]);
  await pool.query("INSERT INTO customer_funnel_stage (customer_id, stage, since) VALUES ($1, 2, now() - interval '75 days')", [customer.id]);
  // unpaid invoices: one 539 days old (overdue), one from today (not due yet) -- a 7-digit month on the small Sales tile
  // both dates in Yerevan days (a UTC date was one day short every evening after 20:00 Yerevan)
  const { old, today } = await pool.query("SELECT ((now() AT TIME ZONE 'Asia/Yerevan')::date - 539)::text AS old, (now() AT TIME ZONE 'Asia/Yerevan')::date::text AS today").then((r) => r.rows[0]);
  await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, brand, product_name, size_l, qty, unit_price_amd, revenue_amd) VALUES ($1,$2,$3,'Castrol','GTX','4',10,107610,1076100), ($1,$4,$5,'Castrol','EDGE','4',1,9999999,9999999)", [erpId, `${erpId}A`, old, `${erpId}B`, today]);
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, debt_amd, synced_at) VALUES ($1, 11076099, now()) ON CONFLICT DO NOTHING", [erpId]);
  const shot = async (name) => SHOTS && page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
  try {
    await page.addInitScript(() => {
      localStorage.setItem("fieldvisits_lang", "hy");
      localStorage.setItem("fieldvisits_om_hint", "1"); // the long-press tip would cover the tiles
    });
    await loginViaUi(page, admin.email);
    for (const [w, h] of [[320, 700], [390, 844], [1280, 900]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.goto(`/#/customers/${customer.id}`);
      await expect(page.locator('[data-stat="debt"]')).toBeVisible({ timeout: 15000 });
      await page.waitForTimeout(800);
      await shot(`card-hy-${w}`);
      if (w < 1000) {
        await page.locator(".detail-stat-grid").scrollIntoViewIfNeeded();
        await shot(`card-tiles-hy-${w}`);
      }
      // A: the debt is said once -- the total, its overdue part and the oldest invoice's days in one block; no second overdue chip
      await expect(page.locator('[data-attn="overdue"]')).toHaveCount(0);
      const debt = page.locator('[data-stat="debt"]');
      await expect(debt).toContainText("11,076,099");
      await expect(debt.locator(".detail-stat-debtline.is-late")).toContainText("1,076,100");
      await expect(debt.locator(".detail-stat-debtline.is-late")).toContainText("509");
      // D: one status line: tier, stage, visit, ID
      await expect(page.locator(".cd-status-line")).toContainText("Երբեք չայցելված");
      await expect(page.locator(".cd-status-line .cd-dot")).toHaveCount(3);
      // E: Yerevan and Erebuni once, then the street
      const place = page.locator(".detail-facts-card .detail-fact").first();
      await expect(place).toHaveText(/^Երևան · Էրեբունի · Խաղաղ Դոնի 5/);
      // the 7-digit sales number stays on one line (it may only break before the currency)
      const salesLines = await page.locator('[data-stat="sales"] .detail-stat-value').evaluate((el) => {
        const text = el.firstChild;
        const range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, text.textContent.indexOf("9,999,999") + "9,999,999".length);
        return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
      });
      expect(salesLines, `sales number on one line at ${w}`).toBe(1);
      // nothing sticks out on the right
      const over = await page.evaluate(() => [...document.querySelectorAll(".detail-stat-tile, .detail-header-status-row > *, .cd-attention > *")].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1).map((el) => el.className));
      expect(over, `overflow at ${w}`).toEqual([]);
    }
    // English too: the same block in the other language
    await page.evaluate(() => localStorage.setItem("fieldvisits_lang", "en"));
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "en"));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/#/customers/${customer.id}`);
    await page.reload(); // the language is read when the app loads
    await expect(page.locator('[data-stat="debt"] .detail-stat-debtline')).toHaveText(/Overdue 1,076,100.*oldest 509 days/, { timeout: 15000 });
    await expect(page.locator(".detail-facts-card .detail-fact").first()).toHaveText(/^Yerevan · Erebuni · Խաղաղ Դոնի 5/);
    await shot("card-en-390");
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [erpId]);
    await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = $1", [erpId]);
    await pool.query("DELETE FROM customer_funnel_stage WHERE customer_id = $1", [customer.id]);
  }
});
