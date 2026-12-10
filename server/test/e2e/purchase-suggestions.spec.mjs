import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-11-25: smart purchase suggestions per supplier -- stock now, the order in whole steps (+ / − by 5 boxes), stock and days left
// after receiving; "Create purchase" opens the purchase form filled (Ordered, the supplier, the products and quantities).
test("@iphone purchase suggestions: a step up recomputes the line, Create purchase fills the form", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const tag = `PSE${Date.now().toString(36)}`;
  const oil = await fixtures.createProduct({ name: `${tag} Edge 5W-30 1L` });
  const erpId = `${tag}-ERP`;
  await pool.query("UPDATE products SET erp_product_id = $2, sku = '15D5A2', unit = '1L', items_per_pack = 12, stock_qty = 40, brand = 'Castrol', created_at = now() - interval '2 years' WHERE id = $1", [oil.id, erpId]);
  for (let w = 0; w < 26; w += 1) {
    await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, CURRENT_DATE - $3::int, $4, 14, 1)", [tag, `${tag}-${w}`, w * 7 + 1, erpId]);
  }
  const supplier = `${tag} Supplier`;
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [supplier]);
  const { rows: [inv] } = await pool.query("INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, CURRENT_DATE - 100, $2, 400, 'arrived', now() - interval '100 days') RETURNING id", [`${tag}-INV`, s.id]);
  await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 60, 3.5)", [inv.id, oil.id]);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, admin.email);
    await page.goto("/#/purchases");
    await page.locator("#pu-suggest").click();
    await expect(page).toHaveURL(/#\/purchases\/suggestions/);
    const line = page.locator(`.ps-line[data-line="${oil.id}"]`);
    await expect(line).toBeVisible();
    await expect(line).toContainText("In stock 40 pcs");
    await expect(line).toContainText("Runs out before arrival");
    const qty = line.locator(".ps-qty strong");
    const before = await qty.textContent();
    const boxes = Number(before.match(/^(\d+) boxes/)[1]);
    expect(boxes % 5).toBe(0);
    await line.locator("[data-plus]").click();
    await expect(qty).toHaveText(`${boxes + 5} boxes`);
    // compact row (owner 2026-11-26): the details open on a tap on the row: the numbers, back to the suggestion, the supplier
    await expect(line.locator(".ps-details")).toBeHidden();
    await line.locator("[data-toggle]").click();
    await expect(line.locator(".ps-details")).toBeVisible();
    await expect(line.locator("[data-reset]")).toBeVisible();
    // step 3 (owner 2026-11-26): why the order, and the sales lost before the goods come (40 in stock, 2 a day, 45 days: 25 empty days)
    await expect(line.locator(".ps-why")).toContainText("Why:");
    await expect(line.locator(".ps-lost")).toContainText("50 pcs");
    // urgent only: this product runs out before the goods come, so it stays
    const urgent = page.locator("#ps-urgent");
    await expect(urgent).toBeVisible();
    await urgent.click();
    await expect(urgent).toHaveAttribute("aria-pressed", "true");
    await expect(line).toBeVisible();
    await urgent.click();
    await expect(urgent).toHaveAttribute("aria-pressed", "false");
    await expect(line.locator(".ps-details")).toBeVisible(); // still open after the list was drawn again
    // owner 2026-11-26: more than twice the cover days after receiving is flagged "Too much" (2 a day: 2 more steps = well over 90 days)
    await expect(line.locator(".badge-warning")).toHaveCount(0);
    await line.locator("[data-plus]").click();
    await line.locator("[data-plus]").click();
    await expect(line.locator(".badge-warning")).toContainText(/Too much: \d+ days/);
    await line.locator("[data-minus]").click();
    await line.locator("[data-minus]").click();
    await expect(qty).toHaveText(`${boxes + 5} boxes`);
    // the details stay open through − / +
    await expect(line.locator(".ps-details")).toBeVisible();
    // "what if": another cover for this screen only, the chip says so; back to the settings
    await page.locator("#ps-plan-chip").click();
    await page.locator('#ps-plan-edit input[name="cover"]').fill("90");
    await page.locator('#ps-plan-edit button[type="submit"]').click();
    await expect(page.locator("#ps-plan-chip")).toContainText("90");
    await expect(page.locator(".ps-plan-note")).toBeVisible();
    await page.locator("#ps-plan-chip").click();
    await page.locator("#ps-plan-reset").click();
    await expect(page.locator("#ps-plan-chip")).toContainText("45");
    await expect(page.locator(".ps-plan-note")).toHaveCount(0);
    await expect(line).toBeVisible();
    // budget (owner 2026-11-26, step 4): 1$ fits nothing -> the product waits for the next order; "No budget" gives the suggestion back
    await page.locator("#ps-budget-chip").click();
    await page.locator('#ps-budget-edit input[name="budget"]').fill("1");
    await page.locator('#ps-budget-edit button[type="submit"]').click();
    await expect(line.locator(".ps-qty strong")).toHaveText("0 boxes");
    await expect(line).toContainText("Next order");
    await expect(page.locator("#ps-budget-chip")).toContainText("Budget 1$");
    await page.locator("#ps-budget-chip").click();
    await page.locator("#ps-budget-clear").click();
    await expect(line.locator(".ps-qty strong")).toHaveText(`${boxes} boxes`);
    await expect(line).not.toContainText("Next order");
    await line.locator("[data-plus]").click();
    // sort (owner 2026-11-26): products by default, urgency, price -- remembered
    await expect(page.locator('#ps-sort [data-sort="products"]')).toHaveAttribute("aria-pressed", "true");
    await page.locator('#ps-sort [data-sort="price"]').click();
    await expect(page.locator('#ps-sort [data-sort="price"]')).toHaveAttribute("aria-pressed", "true");
    await expect(line).toBeVisible();
    // share (owner 2026-11-27: on the supplier's card, not in the header; the header keeps only the "!"): Excel = SKU, product, size, pack size, packs, price, total
    await expect(page.locator(".detail-header-actions button")).toHaveCount(1);
    const supCard = page.locator(".ps-supplier", { hasText: supplier });
    await supCard.locator("[data-share-menu]").click();
    const [download] = await Promise.all([page.waitForEvent("download"), supCard.locator("[data-share-excel]").click()]);
    expect(download.suggestedFilename()).toMatch(/^purchase-.*\.xlsx$/);
    const ExcelJS = (await import("exceljs")).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(await download.path());
    const ws = wb.worksheets[0];
    // owner 2026-12-10: also the size, the pack size and the price (the Excel's Pack Cost USD, else the last price paid), a total line
    expect(ws.getRow(1).values.slice(1)).toEqual(["SKU", "Product", "Size", "Pack size, pcs", "Qty", "Unit", "Weight, kg", "Price per unit, USD", "Total, USD"]);
    const rowOf = ws.getRows(2, ws.rowCount - 1).find((r) => String(r.getCell(2).value).includes(oil.name));
    expect(rowOf.getCell(1).value).toBe("15D5A2"); // the Excel's SKU, not the product id (owner 2026-11-27)
    expect(rowOf.getCell(3).value).toBe("1 L");
    expect(rowOf.getCell(4).value).toBe(12);
    expect(rowOf.getCell(5).value).toBe(boxes + 5);
    expect(rowOf.getCell(6).value).toBe("box");
    expect(rowOf.getCell(7).value).toBe(null); // no Pack Netto kg: an estimated weight never goes to the supplier (owner 2026-12-10, idea 3)
    expect(rowOf.getCell(8).value).toBe(42); // 3.5 USD a piece x 12
    expect(rowOf.getCell(9).value).toBe(42 * (boxes + 5));
    const last = ws.getRow(ws.rowCount);
    expect(last.getCell(2).value).toBe("Total");
    expect(last.getCell(5).value).toBe(null);
    expect(last.getCell(9).value).toBe(42 * (boxes + 5));
    // a finger on the card while scrolling does not grey it (owner screenshot 2026-11-27: the shared .card pressed look)
    const cardEl = page.locator(".ps-supplier", { hasText: supplier });
    const bgBefore = await cardEl.evaluate((el) => getComputedStyle(el).backgroundColor);
    const box = await line.locator(".ps-price").boundingBox();
    await page.mouse.move(box.x + 5, box.y + 5);
    await page.mouse.down();
    await page.waitForTimeout(400); // past the pressed-look transition
    expect(await cardEl.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(bgBefore);
    await page.mouse.up();
    // save as draft, change the quantity, open the screen again: the draft brings the saved quantity back (owner 2026-11-27)
    await supCard.locator("[data-share-menu]").click();
    await supCard.locator("[data-save-draft]").click();
    await expect(supCard.locator(".ps-card-msg")).toContainText("Saved as a shared draft");
    // shared drafts (owner 2026-12-10): from the save on, every change of the card saves by itself; taken back before leaving, the draft
    // keeps the quantity
    await line.locator("[data-plus]").click();
    await expect(qty).toHaveText(`${boxes + 10} boxes`);
    await line.locator("[data-minus]").click();
    await expect(qty).toHaveText(`${boxes + 5} boxes`);
    await expect
      .poll(async () => (await pool.query("SELECT version FROM purchase_suggestion_drafts WHERE lower(btrim(supplier)) = lower($1)", [supplier])).rows[0]?.version, { timeout: 10000 })
      .toBeGreaterThanOrEqual(1);
    await page.waitForTimeout(1200); // the last change is sent a moment after the tap
    await page.reload();
    const draftsChip = page.locator("#ps-drafts-chip");
    await expect(draftsChip).toContainText("Drafts (");
    await draftsChip.click();
    const draftRow = page.locator(".ps-draft", { hasText: supplier });
    await draftRow.locator("[data-draft-open]").click();
    await expect(page.locator(`.ps-line[data-line="${oil.id}"] .ps-qty strong`)).toHaveText(`${boxes + 5} boxes`);
    await expect(page.locator(".ps-supplier", { hasText: supplier }).locator(".ps-card-msg")).toContainText("opened");
    // the supplier's card makes the purchase
    const card = page.locator(".ps-supplier", { hasText: supplier });
    await card.locator(".ps-create").click();
    const form = page.locator(".pu-form-sheet");
    await expect(form).toBeVisible();
    await expect(form).toContainText(supplier);
    await expect(form).toContainText(oil.name);
    // the pieces chosen on the screen and the last price per piece are in the form's line
    await expect(form.locator('input[data-f="qty"]').first()).toHaveValue(String((boxes + 5) * 12));
    await expect(form.locator('input[data-f="cost_usd"]').first()).toHaveValue("3.5");
  } finally {
    await pool.query("DELETE FROM purchase_suggestion_drafts WHERE lower(btrim(supplier)) = lower($1)", [supplier]);
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [tag]);
    await pool.query("DELETE FROM purchase_invoices WHERE supplier_id = $1", [s.id]);
    await pool.query("DELETE FROM suppliers WHERE id = $1", [s.id]);
    await pool.query("DELETE FROM purchase_suggestion_drafts WHERE supplier ILIKE $1", [`${tag}%`]);
  }
});

// Owner, 2026-12-10 (idea 3, "Fill the truck or pallet"): each supplier card shows the order's weight and how full a truck it makes; under
// the threshold "Room for X more" and "Fill the truck", which adds whole steps in place (the card is not redrawn) and keeps within the truck.
test("purchase suggestions: the weight, % of a truck, the estimate behind the !, Fill the truck", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const tag = `PST${Date.now().toString(36)}`;
  const supplier = `${tag} Supplier`;
  const { rows: [s] } = await pool.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [supplier]);
  const make = async (name, unit, perPack, netto, perWeek, n) => {
    const p = await fixtures.createProduct({ name: `${tag} ${name}` });
    const erpId = `${tag}-ERP-${n}`;
    await pool.query("UPDATE products SET erp_product_id = $2, unit = $3, items_per_pack = $4, pack_netto_kg = $5, stock_qty = 0, brand = 'Castrol', created_at = now() - interval '2 years' WHERE id = $1", [p.id, erpId, unit, perPack, netto]);
    for (let w = 0; w < 26; w += 1) {
      await pool.query("INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, product_id, qty, revenue_amd) VALUES ($1, $2, CURRENT_DATE - $3::int, $4, $5, 1)", [tag, `${tag}-${n}-${w}`, w * 7 + 1, erpId, perWeek]);
    }
    const { rows: [inv] } = await pool.query("INSERT INTO purchase_invoices (invoice_no, invoice_date, supplier_id, usd_rate, status, arrived_at) VALUES ($1, CURRENT_DATE - 100, $2, 400, 'arrived', now() - interval '100 days') RETURNING id", [`${tag}-INV-${n}`, s.id]);
    await pool.query("INSERT INTO purchase_lines (invoice_id, product_id, product_name, qty, cost_usd) VALUES ($1, $2, 'x', 60, 3)", [inv.id, p.id]);
    return p;
  };
  const known = await make("Edge 1L", "1L", 12, 10.8, 14, 1); // 0.9 kg a bottle from the Excel
  const guessed = await make("Magnatec 4L", "4L", 4, null, 7, 2); // no Pack Netto kg: 4 L x 0.9
  await pool.query("UPDATE app_settings SET truck_fill_enabled = true, truck_capacity_kg = 1000, truck_pallet_kg = 100, truck_hint_below_pct = 80 WHERE id = 1");
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, admin.email);
    await page.goto("/#/purchases/suggestions");
    const card = page.locator(".ps-supplier", { hasText: supplier });
    await expect(card).toBeVisible();
    const truckLine = card.locator(".ps-truck");
    await expect(truckLine).toContainText(/\d+\skg · \d+%\sof\sa\struck · pallets:\s\d+/);
    const pct = async () => Number((await truckLine.textContent()).replace(/\u00a0/g, " ").match(/(\d+)% of a truck/)[1]);
    const before = await pct();
    expect(before).toBeLessThan(80);
    // the estimate is behind the "!" (owner taste), not a paragraph on the card
    const note = card.locator(".ps-truck-note");
    await expect(note).toBeHidden();
    await card.locator("[data-truck-note]").click();
    await expect(note).toContainText("estimated as litres × 0.9 kg");
    await expect(note).toContainText("ordered products: 1");
    const room = card.locator(".ps-truck-room");
    await expect(room).toContainText("Room for");
    // Fill the truck: in place (the card element survives), whole steps, never over the truck
    await card.evaluate((el) => (el.dataset.mark = "kept"));
    const qtyOf = (p) => page.locator(`.ps-line[data-line="${p.id}"] .ps-qty strong`);
    const knownBefore = Number((await qtyOf(known).textContent()).match(/^(\d+)/)[1]);
    await room.locator("[data-truck-fill]").click();
    await expect(card.locator(".ps-card-msg")).toContainText("Added to");
    expect(await card.evaluate((el) => el.dataset.mark)).toBe("kept");
    const after = await pct();
    expect(after).toBeGreaterThan(before);
    expect(after).toBeLessThanOrEqual(100);
    const knownAfter = Number((await qtyOf(known).textContent()).match(/^(\d+)/)[1]);
    expect(knownAfter).toBeGreaterThanOrEqual(knownBefore);
    expect(knownAfter % 5).toBe(0); // whole steps of 5 boxes
    await expect(note).toBeVisible(); // the open note stays open through the fill
    // − on a line updates the truck line live (rule 41)
    const text = await truckLine.textContent();
    await page.locator(`.ps-line[data-line="${guessed.id}"] [data-minus]`).click();
    await expect(truckLine).not.toHaveText(text);
  } finally {
    await pool.query("UPDATE app_settings SET truck_capacity_kg = 20000, truck_pallet_kg = 800, truck_hint_below_pct = 80 WHERE id = 1");
    await pool.query("DELETE FROM erp_order_lines WHERE erp_customer_id = $1", [tag]);
    await pool.query("DELETE FROM purchase_invoices WHERE supplier_id = $1", [s.id]);
    await pool.query("DELETE FROM suppliers WHERE id = $1", [s.id]);
  }
});
