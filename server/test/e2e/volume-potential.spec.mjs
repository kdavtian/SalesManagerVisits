import { test, expect, loginViaUi, pool, TEST_PASSWORD } from "./fixtures.mjs";

// Customer volume potential, phase 1 (owner, 2026-11-17): the rep opens the folded "Volume potential" part of the Potential card, fills
// the editor sheet, saves; then changes it with no signal: saved on the phone, sent when the signal is back; then the Opportunities report
// lists the customer. The sheet as the owner set it on 2026-12-13: boxes, cars a day / a month, vehicles, services, the oil potential
// (estimated from the cars, faded, until typed), oil types in litres or %.
test("a rep fills the volume potential, then edits it offline and it syncs @smoke", async ({ page, context, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const rep = await fixtures.createUser("sales_manager");
  const c = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, name: "E2E Potential Ararat" });
  await loginViaUi(page, rep.email);
  await page.goto(`/#/customers/${c.id}`);

  const head = page.locator(".vp-head");
  await expect(head).toBeVisible({ timeout: 15000 });
  await head.click();
  await page.locator("[data-vp-edit-open]").click();
  const form = page.locator("#vp-form");
  await expect(form).toBeVisible();
  // boxes with + twice
  await form.locator('[data-step="1"]').click();
  await form.locator('[data-step="1"]').click();
  await expect(form.locator('input[name="bays"]')).toHaveValue("2");
  // 4 cars a day -> 104 a month; passenger cars -> 520 L a month estimated
  await form.locator('input[name="cars_day"]').fill("4");
  await expect(form.locator('input[name="cars_per_month"]')).toHaveValue("104");
  await form.locator('[data-veh="passenger"]').click();
  await form.locator('[data-svc="engine_oil"]').click();
  await expect(form.locator('input[name="total_l"]')).toHaveValue("520");
  // oil types in five groups (owner, 2026-12-14): "Passenger car oils" opens on a tap, every grade ready to fill; one at 50 % of the total
  const grp = form.locator('[data-grp="passenger"]');
  await expect(form.locator("[data-grp]")).toHaveCount(5);
  await expect(grp.locator(".vp-grp-body")).toBeHidden();
  await grp.locator(".vp-grp-head").click();
  const row = grp.locator(".vp-trow[data-line]").first();
  await expect(row.locator(".vp-trow-name")).toHaveText(/^0W-/); // the grade alone inside its group, not "Մարդատար շարժիչի յուղ 0W-16"
  await row.locator(".vp-pct").fill("50");
  await expect(row.locator(".vp-amount")).toHaveValue("260");
  await expect(row.locator(".vp-amount")).toHaveClass(/vp-est/); // the box that follows the typed one is faded
  await expect(grp.locator(".vp-grp-sum")).toContainText("260");
  // closed and opened again: the typed 50 % and its litres stay
  await grp.locator(".vp-grp-head").click();
  await expect(grp.locator(".vp-grp-sum")).toContainText("260");
  await grp.locator(".vp-grp-head").click();
  await expect(row.locator(".vp-pct")).toHaveValue("50");
  await expect(row.locator(".vp-amount")).toHaveValue("260");
  await page.screenshot({ path: test.info().outputPath("vp-sheet-hy.png"), fullPage: true });
  await form.locator('button[type="submit"]').click();
  await expect(form).toHaveCount(0, { timeout: 10000 });

  const saved = async () => (await pool.query("SELECT expected_volume_l::float8 AS l FROM customers WHERE id = $1", [c.id])).rows[0].l;
  await expect.poll(saved, { timeout: 10000 }).toBe(520);
  const { rows: [p] } = await pool.query("SELECT cars_per_month, bays, vehicle_mix, services, oil_estimate_l::float8 AS est FROM volume_potential_profiles WHERE customer_id = $1", [c.id]);
  expect([p.cars_per_month, p.bays, p.vehicle_mix, p.services, p.est]).toEqual([104, 2, ["passenger"], { engine_oil: { does: true } }, 520]);
  expect((await pool.query("SELECT amount_month::float8 AS l FROM volume_potential_amounts WHERE customer_id = $1", [c.id])).rows.map((r) => r.l)).toEqual([260]);

  // edit with no signal: saved on the phone, sent once back online (after the card has reloaded the saved copy: Edit opens from it)
  await expect(page.locator(".vp-body")).toContainText("520");
  await page.locator("[data-vp-edit-open]").click();
  await expect(form).toBeVisible();
  await expect(form.locator('input[name="total_l"]')).toHaveClass(/vp-est/);
  await form.locator('input[name="total_l"]').fill("150");
  await context.setOffline(true);
  await form.locator('button[type="submit"]').click();
  await expect(form).toHaveCount(0, { timeout: 10000 });
  expect(await saved()).toBe(520);
  // reopened while the change still waits: the sheet shows the waiting value, not the old one (Codex review), and Cancel keeps it
  await page.locator("[data-vp-edit-open]").click();
  await expect(form.locator('input[name="total_l"]')).toHaveValue("150");
  await expect(form.locator('input[name="total_l"]')).not.toHaveClass(/vp-est/);
  // the group holding a value opens by itself
  await expect(form.locator('[data-grp="passenger"] .vp-grp-body')).toBeVisible();
  await expect(form.locator('[data-grp="passenger"] .vp-trow[data-line]').first().locator(".vp-amount")).toHaveValue("260");
  await page.locator("#vp-cancel").click();
  await expect(form).toHaveCount(0);
  await context.setOffline(false);
  await expect.poll(saved, { timeout: 20000 }).toBe(150);
  const hist = await pool.query("SELECT COUNT(*)::int AS n FROM volume_potential_history WHERE customer_id = $1", [c.id]);
  expect(hist.rows[0].n).toBe(2);

  // the Opportunities report lists the customer (the rep's own), with its whole potential still open
  await page.goto("/#/reports?r=volume_opportunities");
  const opp = page.locator(`.opp-row[data-cid="${c.id}"]`);
  await expect(opp).toBeVisible({ timeout: 15000 });
  await expect(opp).toContainText("150");
  await page.screenshot({ path: test.info().outputPath("vp-opportunities-hy.png") });
});

test("the sheet at 320 px in Armenian: sections in the owner's order, day -> month, the estimate faded then typed over, a new oil type", async ({ page, fixtures }) => {
  // a short screen: the phone with its keyboard open
  await page.setViewportSize({ width: 320, height: 480 });
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  const rep = await fixtures.createUser("sales_manager");
  const c = await fixtures.createCustomer({ created_by: rep.id, assigned_manager_id: rep.id, name: "E2E Potential Gyumri" });
  const typeName = `E2E յուղ ${Date.now()}`;
  try {
    await loginViaUi(page, rep.email);
    await page.goto(`/#/customers/${c.id}`);
    await page.locator(".vp-head").click();
    await page.locator("[data-vp-edit-open]").click();
    const form = page.locator("#vp-form");
    await expect(form).toBeVisible();

    // top to bottom: boxes, cars, vehicles, services (the eight), oil potential, oil types; no brands / source / confidence / share
    expect(await form.locator("[data-sec]").evaluateAll((els) => els.map((e) => e.dataset.sec))).toEqual(["bays", "cars", "vehicles", "services", "oil", "types"]);
    await expect(form.locator("[data-sec=services] .vp-tile")).toHaveCount(8);
    // six vehicle types (owner, 2026-12-14) and four origins, the origins small, on one line
    await expect(form.locator("[data-sec=vehicles] .vp-tile")).toHaveCount(10);
    await expect(form.locator('[data-veh="tractors"]')).toHaveCount(1);
    await expect(form.locator('[data-veh="construction"]')).toHaveCount(1);
    await expect(form.locator('[data-veh="agri_construction"]')).toHaveCount(0);
    const originYs = await form.locator(".vp-origin-tiles .vp-tile").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
    expect(new Set(originYs).size).toBe(1);
    // boxes: the heading and - [ n հատ ] + on one line, the stepper on the right; units inside the boxes, not in the headings
    const baysTitle = await form.locator("#vp-bays-t").boundingBox();
    const stepper = await form.locator(".vp-bays-row .vp-stepper").boundingBox();
    expect(Math.abs(baysTitle.y + baysTitle.height / 2 - (stepper.y + stepper.height / 2))).toBeLessThan(8);
    const secBox = await form.locator(".vp-bays-row").boundingBox();
    expect(secBox.x + secBox.width - (stepper.x + stepper.width)).toBeLessThan(2);
    await expect(form.locator("#vp-bays-t")).toHaveText("Բոքսեր");
    await expect(form.locator(".vp-bays-row .vp-unit")).toHaveText("հատ");
    await expect(form.locator('[data-sec="cars"] .vp-unit')).toHaveText(["հատ", "հատ"]);
    await expect(form.locator('[data-sec="oil"] .vp-unit')).toHaveText(["լ", "լ"]);
    await expect(form.locator(".vp-sec-title")).not.toContainText(["(հատ)"]);
    // the info button is an "i", not a "!" that reads like a warning
    await expect(page.locator("[data-vp-info] svg")).toHaveCount(1);
    await expect(form.locator(".vp-share, [data-radio], [data-chips=brands]")).toHaveCount(0);
    await expect(form.locator('[data-veh="hybrids"]')).toHaveCount(0);
    // the boxes' - / + are 44 px targets
    for (const b of await form.locator(".vp-step").all()) expect((await b.boundingBox()).height).toBeGreaterThanOrEqual(44);
    // nothing runs off the side of a 320 px screen
    const sheet = page.locator(".vp-sheet");
    expect(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    // the day and month boxes line up with the oil boxes below (same columns)
    const x = async (name) => Math.round((await form.locator(`input[name="${name}"]`).boundingBox()).x);
    expect(await x("cars_day")).toBe(await x("oil_day"));
    expect(await x("cars_per_month")).toBe(await x("total_l"));
    // cars are counted: the month box brings up the numeric keypad
    await expect(form.locator('input[name="cars_per_month"]')).toHaveAttribute("inputmode", "numeric");
    expect(await form.locator('input[name="cars_per_month"]').evaluate((el) => el.outerHTML.match(/inputmode=/g).length)).toBe(1);

    // a month typed fills the day; 3 cars a day of trucks -> 78 a month x 25 L = 1950 L a month, 75 L a day, faded
    await form.locator('input[name="cars_per_month"]').fill("78");
    await expect(form.locator('input[name="cars_day"]')).toHaveValue("3");
    await form.locator('[data-veh="trucks"]').click();
    const month = form.locator('input[name="total_l"]');
    const day = form.locator('input[name="oil_day"]');
    await expect(month).toHaveValue("1950");
    await expect(day).toHaveValue("75");
    await expect(month).toHaveClass(/vp-est/);
    expect(Number(await month.evaluate((el) => getComputedStyle(el).opacity))).toBeLessThan(1);
    await expect(form.locator(".vp-est-note")).not.toBeEmpty();
    // the person types the daily oil: it fills the month, is no longer faded and stops following the cars
    await day.fill("40");
    await expect(month).toHaveValue("1040");
    await expect(month).not.toHaveClass(/vp-est/);
    await form.locator('[data-veh="passenger"]').click();
    await form.locator('input[name="cars_per_month"]').fill("200");
    await expect(month).toHaveValue("1040");

    // Save stays reachable at the bottom while the keyboard-sized screen shows the oil boxes
    await day.focus();
    const save = form.locator('button[type="submit"]');
    const box = await save.boundingBox();
    expect(box.y + box.height).toBeLessThanOrEqual(480 + 1);
    // above what a save takes: said on the phone, in Armenian, nothing sent
    await month.fill("2000000");
    await save.click();
    await expect(form).toContainText("1 000 000");
    await expect(form).toHaveCount(1);
    await day.fill("40");
    await expect(month).toHaveValue("1040");

    // a new oil type on the spot: waiting for approval, usable at once
    await form.locator(".vp-type-new-open").click();
    await form.locator(".vp-type-new-name").fill(typeName);
    await form.locator(".vp-type-new-go").click();
    // it opens in its group, ready to fill
    const row = form.locator(".vp-trow[data-line]", { hasText: typeName });
    await expect(row).toHaveCount(1);
    await expect(row).toBeVisible();
    await row.locator(".vp-amount").fill("104");
    await expect(row.locator(".vp-pct")).toHaveValue("10");
    await page.screenshot({ path: test.info().outputPath("vp-sheet-320-hy.png"), fullPage: true });
    await save.click();
    await expect(form).toHaveCount(0, { timeout: 10000 });
    const { rows } = await pool.query(
      `SELECT l.status, a.amount_month::float8 AS l, c.expected_volume_l::float8 AS total FROM volume_potential_amounts a
         JOIN volume_potential_lines l ON l.id = a.line_id JOIN customers c ON c.id = a.customer_id WHERE a.customer_id = $1`,
      [c.id]
    );
    expect(rows).toEqual([{ status: "pending", l: 104, total: 1040 }]);
  } finally {
    await pool.query("DELETE FROM volume_potential_lines WHERE name_en = $1", [typeName]);
  }
});

// Codex review of #781: the oil-type list holds the signed-in rep's own waiting types, so after a logout the next rep on the same phone
// (same tab, no reload) gets their own list from the server, not the first rep's copy.
test("the oil-type list is the signed-in rep's own: the next rep on the same phone asks for theirs", async ({ page, fixtures }) => {
  const a = await fixtures.createUser("sales_manager");
  const b = await fixtures.createUser("sales_manager");
  const ca = await fixtures.createCustomer({ created_by: a.id, assigned_manager_id: a.id, name: "E2E VP Shared A" });
  const cb = await fixtures.createCustomer({ created_by: b.id, assigned_manager_id: b.id, name: "E2E VP Shared B" });
  let lineRequests = 0;
  page.on("request", (r) => {
    if (/\/api\/volume-potential\/lines(\?|$)/.test(r.url()) && r.method() === "GET") lineRequests += 1;
  });
  const openSheet = async (c) => {
    await page.evaluate((id) => (location.hash = `#/customers/${id}`), c.id);
    await page.locator(".vp-head").click({ timeout: 15000 });
    await page.locator("[data-vp-edit-open]").click();
    await expect(page.locator("#vp-form")).toBeVisible();
  };
  await loginViaUi(page, a.email);
  await openSheet(ca);
  await expect.poll(() => lineRequests).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await page.evaluate(() => (location.hash = "#/settings"));
  await page.locator("#settings-logout").click();
  await page.locator('input[name="email"]').fill(b.email);
  await page.locator('input[name="password"]').fill(TEST_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await expect(page.locator("#top-bar")).toBeVisible({ timeout: 10000 });
  const before = lineRequests;
  await openSheet(cb);
  await expect.poll(() => lineRequests, { message: "B's sheet asks the server for B's own oil types" }).toBeGreaterThan(before);
});
