import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-12-13: "If user types a 5-digit id (10001), search should bring exact ERP id matches only. No approximate matches for search
// by id. Everywhere." (client/public/js/shared/searchQuery.js). The Customers list shows only the customer with exactly that Excel ID (not
// a longer ID, a phone or a name with the digits), says which ID it did not find, and a phone is still found from 6 digits; the Orders
// search shows that customer's orders, not an order whose code contains the digits.
const stamp = Date.now();
const ID = String(30000 + (stamp % 39000));
const unusedId = () => (ID.endsWith("7") ? `${ID.slice(0, 4)}8` : `${ID.slice(0, 4)}7`);

test("Customers list: a 5-digit ID finds only that customer and names the ID it did not find (en + hy)", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const admin = await fixtures.createUser("admin");
  await pool.query("UPDATE customers SET erp_customer_id = NULL WHERE erp_customer_id IN ($1, $2, $3)", [ID, `${ID}2`, unusedId()]);
  await fixtures.createCustomer({ created_by: admin.id, name: `Exact Garage ${stamp}`, erp_customer_id: ID });
  await fixtures.createCustomer({ created_by: admin.id, name: `Longer Garage ${stamp}`, erp_customer_id: `${ID}2` });
  const phone = await fixtures.createCustomer({ created_by: admin.id, name: `Phone Garage ${stamp}` });
  await pool.query("UPDATE customers SET phone = $1 WHERE id = $2", [`+37499${ID}1`, phone.id]);
  await fixtures.createCustomer({ created_by: admin.id, name: `Shop ${ID} ${stamp}` });

  await loginViaUi(page, admin.email);
  await page.goto("/#/customers");
  const search = page.locator("#customer-search");
  const list = page.locator("#customer-list");
  await search.fill(ID);
  await expect(list).toContainText(`Exact Garage ${stamp}`, { timeout: 15000 });
  await expect(list).not.toContainText(`Longer Garage ${stamp}`);
  await expect(list).not.toContainText(`Phone Garage ${stamp}`);
  await expect(list).not.toContainText(`Shop ${ID} ${stamp}`);

  // 4 digits still search as before, a phone from 6 digits
  await search.fill(ID.slice(0, 4));
  await expect(list).toContainText(`Longer Garage ${stamp}`);
  await expect(list).toContainText(`Shop ${ID} ${stamp}`);
  await search.fill(`9${ID}`);
  await expect(list).toContainText(`Phone Garage ${stamp}`);
  await expect(list).not.toContainText(`Exact Garage ${stamp}`);

  await search.fill(unusedId());
  await expect(list.locator(".empty-state")).toHaveText(`No customer with ID ${unusedId()}.`);

  // Armenian
  await page.addInitScript(() => localStorage.setItem("fieldvisits_lang", "hy"));
  await page.reload();
  await page.locator("#customer-search").fill(unusedId());
  await expect(page.locator("#customer-list .empty-state")).toHaveText(`${unusedId()} ID-ով հաճախորդ չկա։`, { timeout: 15000 });
});

test("Orders search: a 5-digit ID shows that customer's orders, not an order code containing the digits", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const admin = await fixtures.createUser("admin");
  const oid = String(40000 + (stamp % 29000));
  await pool.query("UPDATE customers SET erp_customer_id = NULL WHERE erp_customer_id IN ($1, $2)", [oid, `${oid}2`]);
  const mine = await fixtures.createCustomer({ created_by: admin.id, name: `Order Exact ${stamp}`, erp_customer_id: oid });
  const other = await fixtures.createCustomer({ created_by: admin.id, name: `Order Other ${stamp}`, erp_customer_id: `${oid}2` });
  const tail = String(stamp % 1000).padStart(3, "0");
  await fixtures.createOrder({ customer_id: mine.id, user_id: admin.id, status: "submitted", order_code: `9${tail}${oid.slice(0, 4)}` });
  await fixtures.createOrder({ customer_id: other.id, user_id: admin.id, status: "submitted", order_code: `${oid}${tail}` });

  await loginViaUi(page, admin.email);
  await page.goto("/#/orders");
  const list = page.locator("#orders-list");
  await page.locator("#order-search").fill(oid);
  await expect(list).toContainText(`Order Exact ${stamp}`, { timeout: 15000 });
  await expect(list).not.toContainText(`Order Other ${stamp}`);
  // the 8-digit order code still finds its order
  await page.locator("#order-search").fill(`${oid}${tail}`);
  await expect(list).toContainText(`Order Other ${stamp}`, { timeout: 15000 });
  await expect(list).not.toContainText(`Order Exact ${stamp}`);
});

// Coordinator follow-up (2026-12-13): on the money screens a 5-digit query keeps amount search -- the ERP ID OR the amount, exactly.
test("Bank desk: 50000 finds the 50,000 payment and the ERP 50000 customer, not 150,000 or a note with 50000", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const accountant = await fixtures.createUser("accountant");
  const row = (id, customer, erp, amount, counterparty = "") => ({
    id, customer, erp, amount, method: "bank", account: "E2E Bank", day: "2026-12-10", books_state: "open", line: { counterparty },
  });
  await page.route("**/api/payments2/bank/payments*", (route) =>
    route.fulfill({
      json: {
        payments: [
          row(9001, "Amount Garage", "11111", 50000),
          row(9002, "Erp Garage", "50000", 7000),
          row(9003, "Bigger Garage", "22222", 150000),
          row(9004, "Note Garage", "33333", 3000, "ref 50000"),
        ],
      },
    })
  );
  await loginViaUi(page, accountant.email);
  await page.goto("/#/bank-desk?tab=bank");
  const list = page.locator("#bd-pays");
  await expect(list.locator(".bd-pay")).toHaveCount(4, { timeout: 15000 });
  await page.locator("#bd-q").fill("50000");
  await expect(list).toContainText("Amount Garage");
  await expect(list).toContainText("Erp Garage");
  await expect(list).not.toContainText("Bigger Garage");
  await expect(list).not.toContainText("Note Garage");
  await expect(list.locator(".bd-pay")).toHaveCount(2);
});
