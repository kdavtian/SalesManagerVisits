import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-27: a tender deposit is paid, tracked and returned from one sheet of the Cashflow screen (Armenian, phone).
test("@smoke tender deposit: paid from Cashflow, shown as money to get back, returned; a row typed as Office moved to a tender", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const n = Date.now() % 1000000;
  const code = `ՀԷՑ-ԳՀԱՊՁԲ-${n}`;
  const { rows: [acc] } = await pool.query("INSERT INTO cash_accounts (name, kind, sort_order) VALUES ($1, 'bank', -5) RETURNING id", [`E2E Bank ${n}`]);
  const { rows: [office] } = await pool.query(
    "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, origin, info) VALUES ((now() AT TIME ZONE 'Asia/Yerevan')::date, -3750000, 'AMD', -3750000, (SELECT id FROM cash_categories WHERE lower(name) = 'office'), $1, 'manual', $2) RETURNING id",
    [acc.id, `Tender ${n}`]
  );
  const shot = (name) => page.waitForTimeout(400).then(() => page.screenshot({ path: `test-results/tender-${name}.png` }));
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await loginViaUi(page, admin.email);
    await page.goto("/#/cashflow");
    // a new deposit, the usual way: Add -> OUT -> the category
    await page.locator("#cf-add").click({ timeout: 15000 });
    await page.locator('#cf-dir3 [data-dir="out"]').click();
    await page.locator("#cf-group-chip").click();
    await page.locator(".cf-pick-sheet [data-value]", { hasText: "Տենդերի ապահովում" }).click();
    const sheet = page.locator(".tn-sheet");
    await sheet.locator('[name="code"]').fill(code);
    await sheet.locator('[name="holder"]').fill("Հայաստանի էլեկտրական ցանցեր ՓԲԸ");
    await sheet.locator('[name="amount"]').fill("1250000");
    await sheet.locator('[name="account_id"]').selectOption(String(acc.id));
    await shot("new");
    await sheet.locator('[type="submit"]').click();
    await expect(sheet.locator("h2")).toHaveText(code);
    await expect(sheet.locator(".tn-total")).toContainText("1,250,000");
    // won: nothing is saved until the day is given and Save is tapped
    await sheet.locator('[data-status="won"]').click();
    await expect(sheet.locator('[data-status="waiting"]')).toHaveAttribute("aria-pressed", "true");
    await expect(sheet.locator('.tn-box [type="submit"]')).not.toContainText("tn_");
    await sheet.locator(".tn-box .date-over-input").fill("2027-03-04");
    await expect(sheet.locator('[data-status="waiting"]')).toHaveAttribute("aria-pressed", "true");
    await sheet.locator('.tn-box [type="submit"]').click();
    await expect(sheet.locator('[data-status="won"]')).toHaveAttribute("aria-pressed", "true");
    await expect(sheet.locator('[data-date="due_date"]')).toHaveText("04-03-2027");
    await sheet.locator('[data-status="lost"]').click();
    await expect(sheet.locator('[data-status="lost"]')).toHaveAttribute("aria-pressed", "true");
    await shot("one");
    // it came back
    await sheet.locator('[data-do="return"]').click();
    await expect(sheet.locator('.tn-box [name="amount"]')).toHaveValue("1,250,000");
    await sheet.locator('.tn-box [name="account_id"]').selectOption(String(acc.id));
    await sheet.locator('.tn-box [type="submit"]').click();
    await expect(sheet.locator(".tn-total strong")).toContainText("0");
    await expect(sheet.locator('[data-do="return"]')).toHaveCount(0);
    await sheet.locator("[data-close]").click();

    // the deposit somebody typed as "Office": Edit -> its category
    await page.locator(`[data-entry="${office.id}"]`).click();
    await page.locator("#cf-d-edit").click();
    await page.locator("#cf-group-chip").click();
    await page.locator(".cf-pick-sheet [data-value]", { hasText: "Տենդերի ապահովում" }).click();
    await sheet.locator('[name="code"]').fill(`${code}-B`);
    await sheet.locator('.tn-box [type="submit"]').click();
    await expect(sheet.locator(".tn-total")).toContainText("3,750,000");
    await sheet.locator("[data-back]").click();
    await expect(sheet.locator(".tn-card", { hasText: `${code}-B` })).toBeVisible();
    await shot("list");
    await sheet.locator("[data-close]").click();
    await expect(page.locator("#cf-tenders strong")).toHaveText(/\d,\d{3}/); // the total of every tender, other tests' too
    await shot("cashflow");
    expect((await pool.query("SELECT c.name, e.origin FROM cash_entries e JOIN cash_categories c ON c.id = e.category_id WHERE e.id = $1", [office.id])).rows).toEqual([{ name: "Tender deposits", origin: "manual" }]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.locator("#cf-tenders").click();
    await sheet.locator(".tn-card", { hasText: `${code}-B` }).click();
    await expect(sheet.locator(".tn-actions")).toBeVisible();
    expect(await sheet.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await shot("320");
  } finally {
    await pool.query("DELETE FROM cash_entries WHERE account_id = $1", [acc.id]);
    await pool.query("DELETE FROM tenders WHERE code LIKE $1", [`${code}%`]);
    await pool.query("DELETE FROM cash_accounts WHERE id = $1", [acc.id]);
  }
});
