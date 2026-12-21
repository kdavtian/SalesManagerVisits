import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Plan step C4 (owner decision C-2, 2026-12-21): in "How this cost was built" the opening ("Start") shows the stock it values and where it
// came from; admin, CEO and accountant "Correct" it: an amount (thousands-aware) and the reason, both required, the error next to the
// buttons; a change made by someone else meanwhile keeps the typing and shows the value now; saved, the sheet comes back with the chain
// replayed (1,000 -> 1,500 with 20 on the shelf + 20 at 2,000: the average 1,500 -> 1,750) and the correction listed under "Opening changes".
// 390 px in English and dark mode, 320 px in Armenian (the form also at a keyboard-sized height). SHOTS_DIR=<dir> saves pictures (c4-*.png).
// Made-up names and numbers.
const shots = process.env.SHOTS_DIR || "";
const noSidewaysScroll = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && [...document.querySelectorAll(".sheet")].every((el) => el.scrollWidth <= el.clientWidth + 1));
const csrfFetch = (page, url, method, body) =>
  page.evaluate(
    async ([u, m, b]) => {
      const csrf = decodeURIComponent(document.cookie.match(/(?:^|; )csrf_token=([^;]+)/)[1]);
      const res = await fetch(u, { method: m, headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify(b) });
      return { status: res.status, body: await res.json() };
    },
    [url, method, body]
  );

for (const [width, lang, theme] of [[390, "en", "dark"], [320, "hy", ""]]) {
  test(`@smoke C4: correct the opening in "How this cost was built" (${width} px, ${lang}${theme ? `, ${theme}` : ""})`, async ({ page, fixtures }) => {
    test.setTimeout(120_000);
    await page.addInitScript(
      ([l, th]) => {
        localStorage.setItem("fieldvisits_lang", l);
        if (th) localStorage.setItem("fieldvisits_theme", th);
      },
      [lang, theme]
    );
    await page.setViewportSize({ width, height: 844 });
    const shot = async (name) => {
      if (!shots) return;
      await page.waitForTimeout(450);
      await page.screenshot({ path: `${shots}/c4-${name}-${lang}-${width}${theme ? `-${theme}` : ""}.png` });
    };
    const tag = `${width}-${Date.now().toString(36)}`;
    const { rows: [saved] } = await pool.query("SELECT landing_from_purchases FROM app_settings WHERE id = 1");
    await pool.query("UPDATE app_settings SET landing_from_purchases = false WHERE id = 1");
    const accountant = await fixtures.createUser("accountant", { name: `C4 ${tag} Accountant` });
    const oil = await fixtures.createProduct({ name: `C4 ${tag} Շարժիչի սինթետիկ յուղ 5W-30 Long Life`, brand: "Royal", unit: "4L" });
    await pool.query("UPDATE products SET stock_qty = 20, landing_cost_amd = 1000, landing_workbook_amd = 1000, landing_source = 'workbook' WHERE id = $1", [oil.id]);
    const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [`C4 Supplier ${tag}`]);
    // 20 pieces at 5 USD x 400 = 2,000 dr
    const { rows: [inv] } = await pool.query(
      "INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, created_by, status, expected_date) VALUES ($1, current_date, $2, 400, $3, 'ordered', current_date + 3) RETURNING id",
      [`C4-A-${tag}`, s.id, accountant.id]
    );
    await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, brand, size_l, qty, cost_usd) VALUES ($1, $2, $3, 'Royal', 4, 20, 5)", [inv.id, oil.id, oil.name]);
    try {
      await loginViaUi(page, accountant.email);
      expect((await csrfFetch(page, `/api/purchase-receiving/${inv.id}/receive`, "POST", {})).status).toBe(200);

      await page.goto(`/#/product/${oil.id}`);
      const card = page.locator(".pcost-card");
      await expect(card).toBeVisible({ timeout: 15000 });
      await card.locator("[data-pcost-built]").click();
      const sheet = page.locator(".pch-sheet");
      const opening = sheet.locator("[data-pch-opening]");
      await expect(opening.locator("[data-pch-op-value]")).toContainText("1,000");
      await expect(opening).toContainText("20"); // the stock it values
      await expect(sheet.locator("[data-pch-avg]").first()).toContainText("1,500");
      const correct = opening.locator("[data-pch-op-open]");
      await expect(correct).toBeVisible();
      expect((await correct.boundingBox()).height).toBeGreaterThanOrEqual(44);
      if (lang === "en") await expect(correct).toHaveText("Correct");
      await opening.scrollIntoViewIfNeeded();
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot("sheet");

      // the form: thousands-aware amount; the reason is required, the error next to the buttons
      await correct.click();
      const form = opening.locator("[data-pch-op-form]");
      await expect(form).toBeVisible();
      const amount = form.locator("[data-pch-op-amount]");
      // today's value as the faint "ghost" of the focused field (app.js): typing replaces it
      await expect(amount).toHaveAttribute("placeholder", "1,000");
      await amount.pressSequentially("1500");
      await expect(amount).toHaveValue("1,500");
      await form.locator("[data-pch-op-save]").click();
      await expect(form.locator("#pch-op-err-note")).toBeVisible();
      for (const b of [form.locator("[data-pch-op-save]"), form.locator("[data-pch-op-cancel]")]) expect((await b.boundingBox()).height).toBeGreaterThanOrEqual(44);
      const note = lang === "hy" ? "Մնացորդը գնվել է 1,500 դրամով" : "The counted stock was bought at 1,500";
      await form.locator("[data-pch-op-note]").fill(note);
      if (width === 320) {
        // the phone's keyboard takes half the screen: the form still fits, nothing sideways
        await page.setViewportSize({ width, height: 460 });
        await form.locator("[data-pch-op-note]").focus();
        await form.scrollIntoViewIfNeeded();
        expect(await noSidewaysScroll(page)).toBe(true);
        await shot("form-keyboard");
        await page.setViewportSize({ width, height: 844 });
      } else await shot("form");

      // someone else changes it meanwhile: 409, the typing stays, the value now is shown
      await pool.query("UPDATE product_cost_openings SET avg_amd = 1100 WHERE product_id = $1", [oil.id]);
      await form.locator("[data-pch-op-save]").click();
      const err = form.locator("[data-pch-op-error]");
      await expect(err).toBeVisible();
      await expect(err).toContainText("1,100");
      await expect(amount).toHaveValue("1,500");
      await expect(form.locator("[data-pch-op-note]")).toHaveValue(note);
      await err.scrollIntoViewIfNeeded();
      await shot("conflict");

      // saved again (knowingly): the sheet comes back with the chain replayed and the change listed
      // the page behind reads the product again, so the Cost card, net cost and calculator follow a moved landing cost (Codex, C4)
      const reread = page.waitForRequest((r) => r.method() === "GET" && new URL(r.url()).pathname === `/api/products/${oil.id}`, { timeout: 15000 });
      await form.locator("[data-pch-op-save]").click();
      await reread;
      await expect(form).toBeHidden();
      await expect(opening.locator("[data-pch-op-value]")).toContainText("1,500");
      await expect(opening.locator("[data-pch-op-origin]")).toHaveAttribute("data-pch-op-origin", "corrected");
      await expect(opening.locator("[data-pch-op-origin]")).toContainText(`C4 ${tag} Accountant`);
      await expect(opening.locator("[data-pch-op-note-shown]")).toContainText(note);
      await expect(sheet.locator("[data-pch-avg]").first()).toContainText("1,750");
      await expect(sheet.locator("[data-pch-would]")).toContainText("1,750");
      const log = opening.locator("[data-pch-op-log]");
      await log.locator("summary").click();
      await expect(log.locator("li")).toHaveCount(1);
      await expect(log.locator("li").first()).toContainText("1,100");
      await expect(log.locator("li").first()).toContainText(note);
      await log.scrollIntoViewIfNeeded();
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot("result");
      const { rows: [o] } = await pool.query("SELECT avg_amd::float8 AS avg, source, note FROM product_cost_openings WHERE product_id = $1", [oil.id]);
      expect(o).toEqual({ avg: 1500, source: "corrected", note });
    } finally {
      await pool.query("UPDATE app_settings SET landing_from_purchases = $1 WHERE id = 1", [saved.landing_from_purchases]);
      await pool.query("DELETE FROM purchase_invoices WHERE id = $1", [inv.id]);
      await pool.query("DELETE FROM purchase_log WHERE invoice_id = $1", [inv.id]);
      await pool.query("DELETE FROM suppliers WHERE id = $1", [s.id]);
    }
  });
}
