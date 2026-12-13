import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// The check-in screen's order (owner, 2026-12-13): the visit outcome first, right under the name; the location as a small chip and the
// potential as one row of chips after it; the tile that fits today's plan gets an accent and a reason (never pre-ticked); the KAD
// products' answers carry an icon each. 320 / 390 px, Armenian and English. CHECKIN_SHOTS=<folder> also saves screenshots.
const SHOTS = process.env.CHECKIN_SHOTS;
const HERE = { latitude: 40.18, longitude: 44.51, accuracy: 15 };

async function overdueShop(fixtures, rep) {
  const erpId = `CL${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const shop = await fixtures.createCustomer({ name: "Դավթաշեն / Ավտոսերվիս Էրեբունի Խաղաղ Դոնի ՍՊԸ", created_by: rep.id, assigned_manager_id: rep.id, erp_customer_id: erpId });
  await pool.query("UPDATE customers SET credit_term_days = 30 WHERE id = $1", [shop.id]);
  // an invoice 200 days old, unpaid: overdue debt
  await pool.query(
    `INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, brand, product_name, size_l, qty, unit_price_amd, revenue_amd)
     VALUES ($1, $1 || 'A', (now() AT TIME ZONE 'Asia/Yerevan')::date - 200, 'Castrol', 'GTX', '4', 10, 25000, 250000)`,
    [erpId]
  );
  await pool.query("INSERT INTO erp_customer_data (erp_customer_id, debt_amd, synced_at) VALUES ($1, 250000, now())", [erpId]);
  return { shop, erpId };
}
const dropErp = async (erpId) => {
  await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [erpId]);
  await pool.query("DELETE FROM erp_customer_data WHERE erp_customer_id = $1", [erpId]);
};
const top = async (locator) => (await locator.boundingBox()).y;

test("check-in: outcome first, location chip, potential chips, the tile that fits today highlighted", async ({ page, context, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager");
  const { shop, erpId } = await overdueShop(fixtures, rep);
  // a packed order: "Products delivered" fits this visit too
  await fixtures.createOrder({ customer_id: shop.id, user_id: rep.id, status: "packed_stock_out" });
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(HERE);
  try {
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await loginViaUi(page, rep.email);
    for (const [w, h] of [[320, 640], [390, 844]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.goto(`/#/checkin/${shop.id}`);
      await page.reload();
      const chip = page.locator("#verify-banner");
      await expect(chip).toHaveClass(/loc-chip-ok/, { timeout: 15000 });
      // near the customer the location is a small quiet chip: "✓ Location verified · <distance>", one row; no far card
      await expect(chip).toContainText("✓");
      await expect(chip).toContainText("Տեղադրությունը հաստատված է ·");
      await expect(chip).toHaveAttribute("aria-label", /±15/); // the accuracy stays in its accessible name
      await expect(page.locator("#checkin-far")).toBeHidden();
      expect((await chip.boundingBox()).height).toBeLessThanOrEqual(60);

      // the order: name, then the outcome tiles, then the location / potential row
      const grid = page.locator(".outcome-grid");
      const meta = page.locator(".checkin-meta");
      expect(await top(grid)).toBeLessThan(await top(meta));
      const head = await page.locator(".checkin-head").boundingBox();
      expect((await top(grid)) - (head.y + head.height)).toBeLessThan(48); // right under the name: only the "Visit outcome" title between
      expect(await top(page.locator('[data-pl-open]'))).toBeGreaterThan(await top(grid));

      // today's plan: Payment received (overdue debt) and Products delivered (a packed order) are marked with a reason, nothing ticked
      const hinted = page.locator(".outcome-chip-hint");
      await expect(hinted).toHaveCount(2);
      const pay = page.locator('label.outcome-chip:has(input[value="payment_collected"])');
      await expect(pay).toHaveClass(/outcome-chip-hint/);
      await expect(pay.locator(".outcome-hint")).toHaveText("Ժամկետանց պարտք");
      await expect(page.locator('label.outcome-chip:has(input[value="customer_unavailable"]) .outcome-hint')).toHaveText("Կա առաքելու պատվեր");
      await expect(page.locator('input[name="outcomes"]:checked')).toHaveCount(0);
      await expect(page.locator('label.outcome-chip:has(input[value="order_placed"])')).not.toHaveClass(/outcome-chip-hint/);

      // the potential is one row of chips: never rated -> "Rate now" on the chip, still one tap from the sheet; no big card
      await expect(page.locator(".checkin-view .pl-card")).toHaveCount(0);
      const rate = page.locator("[data-pl-open]");
      await expect(rate).toContainText("Չգնահատված");
      await expect(rate).toContainText("Գնահատել հիմա");
      await expect(page.locator("[data-vp-open]")).toContainText("Ծավալ");

      // tap targets and no sideways overflow
      for (const sel of ["[data-pl-open]", "[data-vp-open]", "[data-pl-more]", "label.outcome-chip"]) {
        const box = await page.locator(sel).first().boundingBox();
        expect(box.height, `${sel} at ${w}`).toBeGreaterThanOrEqual(43.5);
      }
      const over = await page.evaluate(() =>
        [...document.querySelectorAll(".checkin-view *")].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1).map((el) => el.className || el.tagName)
      );
      expect(over, `overflow at ${w}`).toEqual([]);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/checkin-hy-${w}.png`, fullPage: true });
    }

    // one tap opens the rating sheet; "more" opens the whole card (history, volume lines) under the chips
    await page.locator("[data-pl-open]").click();
    await expect(page.locator(".pl-sheet")).toBeVisible();
    await page.locator("#pl-cancel").click();
    await page.locator("[data-pl-more]").click();
    await expect(page.locator(".pl-compact-details .pl-card [data-pl-history]")).toBeVisible();

    // a picked tile shows a tick (not the colour alone)
    await page.locator('label.outcome-chip:has(input[value="payment_collected"])').click();
    const tick = await page.locator('label.outcome-chip:has(input[value="payment_collected"])').evaluate((el) => getComputedStyle(el, "::after").content);
    expect(tick).toContain("✓");

    // English
    await page.evaluate(() => localStorage.setItem("fieldvisits_lang", "en"));
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "en"));
    await page.setViewportSize({ width: 320, height: 640 });
    await page.reload();
    await expect(page.locator("#verify-banner")).toContainText("Location verified", { timeout: 15000 });
    await expect(page.locator('label.outcome-chip:has(input[value="payment_collected"]) .outcome-hint')).toHaveText("Overdue debt");
    await expect(page.locator("[data-pl-open]")).toContainText("Assess now");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/checkin-en-320.png`, fullPage: true });
  } finally {
    await dropErp(erpId);
  }
});

test("check-in: too far = a full amber card (title, distance, accuracy, the rule and the map); Save stays blocked", async ({ page, context, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager");
  const shop = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 40.3, longitude: 44.51, accuracy: 15 }); // ~13 km away
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await loginViaUi(page, rep.email);
  for (const [w, h] of [[320, 640], [390, 844]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`/#/checkin/${shop.id}`);
    await page.reload();
    const card = page.locator("#checkin-far");
    await expect(card).toBeVisible({ timeout: 15000 });
    // the far case is the big one: icon, "You are far from the customer", the distance and the accuracy; the small chip is gone
    await expect(card.locator(".loc-far-icon svg")).toBeVisible();
    await expect(card.locator(".loc-far-title")).toHaveText("Դուք հեռու եք հաճախորդից");
    await expect(card.locator(".loc-far-dist")).toContainText("կմ հեռու");
    await expect(card.locator(".loc-far-dist")).toContainText("±15");
    await expect(card.locator(".loc-far-dist")).toContainText("ճշգրտություն");
    await expect(page.locator("#verify-banner")).toBeHidden();
    const box = await card.boundingBox();
    expect(box.height).toBeGreaterThan(60);
    expect(box.x + box.width).toBeLessThanOrEqual(w + 1);
    // a sales manager this far is blocked: the rule and the map in the same card, Save off
    await expect(card.locator(".loc-far-rule")).toContainText("մ-ի սահմաններում");
    const map = page.locator("#checkin-see-map");
    await expect(map).toBeVisible();
    expect((await map.boundingBox()).height).toBeGreaterThanOrEqual(43.5);
    expect((await map.boundingBox()).x + (await map.boundingBox()).width).toBeLessThanOrEqual(w + 1);
    await expect(page.locator("#checkin-submit")).toBeDisabled();
    if (SHOTS) {
      await page.screenshot({ path: `${SHOTS}/checkin-far-hy-${w}.png` });
      await map.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await page.screenshot({ path: `${SHOTS}/checkin-far-map-hy-${w}.png` });
    }
  }
  // the reason Save is off also stands right above it, the whole sentence (ticking a tile pushes the location row down)
  const reason = page.locator("#checkin-far-reason");
  await expect(reason).toBeVisible();
  await expect(reason).toContainText("Դուք հաճախորդից");
  await page.locator('label.outcome-chip:has(input[value="customer_unavailable"])').click();
  const r = await reason.boundingBox();
  const b = await page.locator("#checkin-submit").boundingBox();
  expect(b.y - (r.y + r.height)).toBeGreaterThanOrEqual(0);
  expect(b.y - (r.y + r.height)).toBeLessThan(40);
});

test("check-in: far but not blocked (management) = the amber card without the rule; Save stays on", async ({ page, context, fixtures }) => {
  const boss = await fixtures.createUser("sales_director");
  const shop = await fixtures.createCustomer({ created_by: boss.id });
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 40.3, longitude: 44.51, accuracy: 15 });
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, boss.email);
  await page.goto(`/#/checkin/${shop.id}`);
  const card = page.locator("#checkin-far");
  await expect(card).toBeVisible({ timeout: 15000 });
  await expect(card.locator(".loc-far-title")).toHaveText("You are far from the customer");
  await expect(card.locator(".loc-far-dist")).toContainText("km away");
  await expect(card.locator(".loc-far-rule")).toHaveCount(0);
  await expect(page.locator("#checkin-see-map")).toHaveCount(0);
  await expect(page.locator("#checkin-far-reason")).toBeHidden();
  await expect(page.locator("#checkin-submit")).toBeEnabled();
});

test("check-in: a counterfeit flag is warned once, also with the whole card open; 'more' stays open after a save", async ({ page, context, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager");
  const shop = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  await pool.query("UPDATE customers SET counterfeit_flag = true WHERE id = $1", [shop.id]);
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(HERE);
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaUi(page, rep.email);
  await page.goto(`/#/checkin/${shop.id}`);
  const warnings = page.locator("#checkin-potential .pl-warn-banner:visible");
  await expect(page.locator("#checkin-potential [data-pl-open]")).toBeVisible({ timeout: 15000 });
  await expect(warnings).toHaveCount(1);
  await page.locator("[data-pl-more]").click();
  await expect(page.locator(".pl-compact-details .pl-card")).toBeVisible();
  await expect(warnings).toHaveCount(1);
  // a save redraws the chips: the whole card stays open
  await page.locator("[data-pl-open]").click();
  await page.locator('.pl-level-chip[data-level="3"]').click();
  const reason = page.locator('.pl-reason-chip[data-reason="gave_price_list"]');
  if ((await reason.getAttribute("aria-pressed")) !== "true") await reason.click();
  await page.locator('#pl-form button[type="submit"]').click();
  await expect(page.locator("#checkin-potential [data-pl-open] .pl-chip")).toContainText("Real potential", { timeout: 10000 });
  await expect(page.locator("[data-pl-more]")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".pl-compact-details .pl-card")).toBeVisible();
  await expect(warnings).toHaveCount(1);
});

test("check-in: every KAD products answer has its icon; picked = the tick and the filled icon", async ({ page, context, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager");
  const shop = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id });
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(HERE);
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await loginViaUi(page, rep.email);
  for (const [w, h] of [[320, 640], [390, 844]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`/#/checkin/${shop.id}`);
    await page.reload();
    await page.locator('[data-brand-card="kad"]').click();
    const sheet = page.locator(".brand-sheet-kad");
    await expect(sheet).toBeVisible();
    const chips = sheet.locator(".brand-chip");
    const n = await chips.count();
    expect(n).toBeGreaterThan(3);
    // every answer has its icon: an SVG, or the country's flag for the three imports (owner, 2026-12-13: flags, not the globe)
    await expect(sheet.locator(".brand-chip .bs-icon")).toHaveCount(n);
    await expect(sheet.locator(".brand-chip .bs-icon:has(svg), .brand-chip .bs-icon:has(.bs-flag)")).toHaveCount(n);
    for (const [v, f] of [["imported_us", "🇺🇸"], ["imported_dubai", "🇦🇪"], ["imported_ru", "🇷🇺"]]) {
      const icon = sheet.locator(`.bs-icon[data-bs-icon="${v}"]`);
      await expect(icon.locator(".bs-flag")).toHaveText(f);
      await expect(icon.locator("svg")).toHaveCount(0);
      const fb = await icon.boundingBox();
      expect(fb.width, `${v} flag box at ${w}`).toBeLessThanOrEqual(24);
    }
    await expect(sheet.locator('.bs-icon[data-bs-icon="available"]').first()).toBeVisible();
    await expect(sheet.locator('.bs-icon[data-bs-icon="unavailable"]').first()).toBeVisible();
    for (let i = 0; i < n; i += 1) {
      const box = await chips.nth(i).boundingBox();
      expect(box.height, `chip ${i} at ${w}`).toBeGreaterThanOrEqual(43.5);
      expect(box.x + box.width, `chip ${i} at ${w}`).toBeLessThanOrEqual(w + 1);
    }
    const available = sheet.locator('.brand-chip:has(.bs-icon[data-bs-icon="available"])').first();
    await available.click();
    await expect(available.locator("input")).toBeChecked();
    const fill = await available.locator(".cs-fill").first().evaluate((el) => getComputedStyle(el).fill);
    expect(fill).not.toBe("none");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/checkin-kad-hy-${w}.png` });
    await sheet.locator("#brand-sheet-done").click();
  }
});
