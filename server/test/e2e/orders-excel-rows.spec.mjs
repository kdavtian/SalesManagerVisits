import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Excel-only orders in the Orders list (owner 2026-12-01): an order entered only in the Excel shows as a read-only "Excel" row on the
// All and Recorded tabs (not on the status tabs such as Sent), after the app orders of the same day; a tap opens the Excel order, a long
// press does not select it.
test("phone Orders: an Excel-only order shows as a read-only Excel row on All and Recorded", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const admin = await fixtures.createUser("admin");
  const stamp = `${Date.now() % 100000}${Math.floor(Math.random() * 1000)}`;
  const erpId = `E2EX${stamp}`;
  const erpOrder = `XO${stamp}`;
  const customer = await fixtures.createCustomer({ name: `Exr${stamp} Ավտոսերվիս`, created_by: admin.id, erp_customer_id: erpId });
  const product = await fixtures.createProduct({ name: `Exr${stamp} Magnatec 10W-40 1L`, unit_price_amd: 3000 });
  const appOrder = await fixtures.createOrder({ customer_id: customer.id, user_id: admin.id, status: "submitted", product, quantity: 2 });
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Yerevan" }).format(new Date());
  for (const [name, qty, revenue] of [
    ["Castrol EDGE 5W-30 4L", 6, 54000],
    ["Castrol GTX 10W-40 1L", 4, 8000],
  ]) {
    await pool.query(
      `INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, brand, product_name, size_l, qty, unit_price_amd, revenue_amd, sales_rep)
       VALUES ($1, $2, $3, 'Castrol', $4, '4', $5, $6, $7, 'SM YVN')`,
      [erpId, erpOrder, today, name, qty, revenue / qty, revenue]
    );
  }

  try {
    await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
    await loginViaUi(page, admin.email);
    await page.goto("/#/orders");
    await page.locator('#order-status-filters [data-status=""]').click();
    await page.locator("#order-search").fill(`Exr${stamp}`);

    const excelRow = page.locator("#orders-list > .order-excel-row");
    await expect(excelRow).toHaveCount(1, { timeout: 15000 });
    await expect(excelRow.locator(".order-excel-badge")).toHaveText("Excel");
    await expect(excelRow).toContainText(erpOrder);
    await expect(excelRow).toContainText("62,000");
    // the app order of the same day comes first, then the Excel one; the Excel row has no order id (never selectable)
    const rows = page.locator("#orders-list > .list-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAttribute("data-order-id", String(appOrder.id));
    await expect(rows.nth(1)).toHaveClass(/order-excel-row/);
    await expect(excelRow).not.toHaveAttribute("data-order-id", /.*/);
    if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/orders-excel-390.png` });

    // a long press does not start select mode (and its release opens nothing)
    const box = await excelRow.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(800);
    await page.mouse.up();
    await expect(page.locator("#orders-select-bar")).toBeHidden();
    await expect(page.locator(".detail-view.orders-select-mode")).toHaveCount(0);
    await expect(page.locator(".sheet-overlay")).toHaveCount(0);

    // a tap opens the Excel order with its lines
    await excelRow.click();
    const sheet = page.locator(".sheet-overlay .sheet");
    await expect(sheet.locator("h2")).toHaveText(erpOrder, { timeout: 15000 });
    await expect(sheet).toContainText("Castrol EDGE 5W-30 4L");
    await sheet.locator('[data-action="close-order-detail"]').first().click();
    await expect(page.locator(".sheet-overlay")).toHaveCount(0);

    // Recorded: the Excel row is there (the app order, only sent, is not)
    await page.locator('#order-status-filters [data-status="recorded"]').click();
    await expect(excelRow).toHaveCount(1, { timeout: 15000 });
    await expect(page.locator(`#orders-list > .list-row[data-order-id="${appOrder.id}"]`)).toHaveCount(0);

    // Sent (a status tab): app orders only
    await page.locator('#order-status-filters [data-status="submitted"]').click();
    await expect(page.locator(`#orders-list > .list-row[data-order-id="${appOrder.id}"]`)).toHaveCount(1, { timeout: 15000 });
    await expect(excelRow).toHaveCount(0);

    // 320 px: the Excel row fits the screen
    await page.locator('#order-status-filters [data-status=""]').click();
    await page.setViewportSize({ width: 320, height: 700 });
    await expect(excelRow).toHaveCount(1, { timeout: 15000 });
    const narrow = await excelRow.boundingBox();
    expect(narrow.x + narrow.width).toBeLessThanOrEqual(320);
    const badge = await excelRow.locator(".order-excel-badge").boundingBox();
    expect(badge.x + badge.width).toBeLessThanOrEqual(320);
    if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/orders-excel-320.png` });
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE order_id = $1", [erpOrder]);
  }
});

// Desktop table: the Excel row fills the same columns, has no checkbox, and select-all / the CSV take the app orders only.
test("desktop Orders: an Excel row in the table is never selected or exported", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const admin = await fixtures.createUser("admin");
  const stamp = `${Date.now() % 100000}${Math.floor(Math.random() * 1000)}`;
  const erpId = `E2EXD${stamp}`;
  const erpOrder = `XD${stamp}`;
  const customer = await fixtures.createCustomer({ name: `ExrDesk${stamp} Shop`, created_by: admin.id, erp_customer_id: erpId });
  const appOrder = await fixtures.createOrder({ customer_id: customer.id, user_id: admin.id, status: "delivered", total_amd: 15000, order_code: `XD${stamp}-APP` });
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Yerevan" }).format(new Date());
  await pool.query(
    `INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, brand, product_name, size_l, qty, unit_price_amd, revenue_amd, sales_rep)
     VALUES ($1, $2, $3, 'Castrol', 'Castrol EDGE 5W-30 4L', '4', 3, 9000, 27000, 'SM YVN')`,
    [erpId, erpOrder, today]
  );
  try {
    await loginViaUi(page, admin.email);
    await page.goto("/#/orders");
    await page.locator('#order-status-filters [data-status=""]').click();
    await page.locator("#order-search").fill(`ExrDesk${stamp}`);
    const excelRow = page.locator("#orders-list > .order-excel-row");
    await expect(excelRow).toHaveCount(1, { timeout: 15000 });
    await expect(page.locator("#orders-list > .list-row")).toHaveCount(2);
    await expect(excelRow.locator(".desk-cell-amount")).toContainText("27,000");
    await expect(excelRow.locator(".desk-cell-code")).toHaveText(erpOrder);
    await expect(excelRow.locator(".desk-check")).toHaveCount(0);
    // the foot counts and select-all take the app order only
    await expect(page.locator("#orders-desk-foot .desk-foot-count")).toContainText("1");
    await page.locator(".desk-thead-orders .desk-select-all").click();
    await expect(page.locator("#orders-select-count")).toContainText("1");
    if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/orders-excel-desktop.png` });
    await page.locator("#orders-select-cancel").click();
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#orders-desk-foot [data-desk-export]").click()]);
    const csv = await (await import("node:fs/promises")).readFile(await download.path(), "utf8");
    expect(csv).toContain(`XD${stamp}-APP`);
    expect(csv).not.toContain(`"${erpOrder}"`);
    expect(csv.trim().split("\n")).toHaveLength(2); // the heading + the app order
    // a click on the Excel row opens the Excel order
    await excelRow.click();
    await expect(page.locator(".sheet-overlay h2")).toHaveText(erpOrder, { timeout: 15000 });
    expect(appOrder.id).toBeGreaterThan(0);
  } finally {
    await pool.query("DELETE FROM erp_order_lines WHERE order_id = $1", [erpOrder]);
  }
});
