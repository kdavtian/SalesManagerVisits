import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// December's cash desks (docs/money-plan.md M3): the card on Cash desks, before and after per desk, one button, then nothing left.
test("December's desks: shown before anything changes, corrected by one button; phone and computer, Armenian", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin", { name: "KAD" });
  const accountant = await fixtures.createUser("accountant", { name: "Anahit" });
  const rep = await fixtures.createUser("sales_manager", { name: "Artak" });
  const n = Date.now() % 100000;
  const account = async (name) => (await pool.query("INSERT INTO cash_accounts (name, kind) VALUES ($1, 'cash') RETURNING id", [name])).rows[0].id;
  const box = await account(`Cash YVN ${n}`);
  const office = await account(`Office desk ${n}`);
  await pool.query("INSERT INTO cash_desk_holders (account_id, user_id) VALUES ($1, $2)", [office, accountant.id]);
  const entries = [];
  try {
    for (const [name, amount] of [["10211 Koryun", 50000], ["10378 Avto Service", 120000]]) {
      const c = await fixtures.createCustomer({ created_by: rep.id, name });
      const p = await fixtures.createPayment({ customer_id: c.id, customer_name_snapshot: name, sales_manager_id: rep.id, sales_manager_name_snapshot: rep.name, amount_amd: amount, status: "approved", current_holder_id: accountant.id });
      const { rows: [e] } = await pool.query(
        `INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, origin, customer_id, created_at)
         VALUES ('2026-12-15', $1, 'AMD', $1, (SELECT id FROM cash_categories WHERE lower(name) = 'oil order' LIMIT 1), $2, 'app', $3, '2026-12-15') RETURNING id`,
        [amount, box, c.id]
      );
      entries.push(e.id);
      await pool.query("INSERT INTO payment_cash_links (payment_id, cash_entry_id, amount_amd, how) VALUES ($1, $2, $3, 'app')", [p.id, e.id, amount]);
    }
    const { rows: [typed] } = await pool.query(
      "INSERT INTO cash_entries (entry_date, amount, currency, amount_amd, category_id, account_id, info, origin) SELECT '2026-12-19', -30000, 'AMD', -30000, id, $1, 'Գրասենյակ', 'manual' FROM cash_categories WHERE lower(name) = 'transfer' RETURNING id", [box]);
    entries.push(typed.id);

    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, admin.email);
    await page.goto("/#/bank-desk?tab=desks");
    await page.locator("#bd-repair").click({ timeout: 15000 });
    const sheet = page.locator(".sheet-overlay .sheet");
    await expect(sheet.locator(".dr-desk", { hasText: `Cash YVN ${n}` })).toContainText("140,000 դր → -30,000 դր");
    await expect(sheet.locator(".dr-desk", { hasText: `Office desk ${n}` })).toContainText("0 դր → 170,000 դր");
    await expect(sheet.locator(".dr-warn")).toContainText("Գրասենյակ");
    for (const width of [390, 320, 1440]) {
      await page.setViewportSize({ width, height: 860 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `no sideways scroll at ${width}`).toBe(true);
      if (process.env.GB_SHOTS) {
        await page.waitForTimeout(600);
        await page.screenshot({ path: `${process.env.GB_SHOTS}/rec-dr-${width}.png` });
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await sheet.locator("summary").click();
    await expect(sheet.locator(".dr-list")).toContainText("10378 Avto Service");
    await sheet.locator("[data-go]").click();
    await expect(page.locator(".sheet-overlay")).toHaveCount(0);
    await expect(page.locator("#bd-repair")).toHaveCount(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM cash_entries WHERE account_id = $1", [office])).rows[0].n).toBe(2);
  } finally {
    await pool.query("DELETE FROM cash_entries WHERE id = ANY($1)", [entries]);
    await pool.query("DELETE FROM cash_accounts WHERE id = ANY($1)", [[box, office]]);
  }
});
