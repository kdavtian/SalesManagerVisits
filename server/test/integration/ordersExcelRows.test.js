// Excel-only orders in the Orders list (owner 2026-12-01): GET /api/orders/excel-only lists the ERP orders no app order is linked to,
// with the app orders' visibility (a rep: his assigned customers only), the region and rep filters, the Orders search (product, customer,
// date) and a date window + offset paging. The internal stock account 10000 and a linked order never show.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, createCustomer, apiRequest, loginAs, trackOrder } from "./helpers.js";
import { pool } from "../../src/db/pool.js";

const stamp = Date.now();
const tag = `Xl${stamp}`; // every ERP order number starts with it
const pr = `Pz${stamp}`; // every product name starts with it
const region = `Reg${stamp}`;
let admin;
let rep;
let otherRep;
let adminCookie;
let repCookie;
let custA; // rep's customer, in `region`
let custB; // other rep's customer

async function line(erpCustomerId, orderId, date, product, qty, revenue, extra = {}) {
  await pool.query(
    `INSERT INTO erp_order_lines (erp_customer_id, order_id, order_date, brand, product_name, size_l, qty, unit_price_amd, revenue_amd, sales_rep)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [erpCustomerId, orderId, date, extra.brand ?? "Castrol", product, extra.size ?? "4", qty, revenue / qty, revenue, extra.rep ?? "SM YVN"]
  );
}

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  rep = await createUser("sales_manager");
  otherRep = await createUser("sales_manager");
  adminCookie = await loginAs(admin.email);
  repCookie = await loginAs(rep.email);
  custA = await createCustomer({ created_by: admin.id, assigned_manager_id: rep.id, name: `${tag} Alfa Garage`, erp_customer_id: `${tag}A` });
  custB = await createCustomer({ created_by: admin.id, assigned_manager_id: otherRep.id, name: `${tag} Bravo Shop`, erp_customer_id: `${tag}B` });
  await pool.query("UPDATE customers SET region = $1 WHERE id = $2", [region, custA.id]);

  await line(`${tag}A`, `${tag}-1`, "2033-03-10", `${pr}EDGE 5W-30 4L`, 6, 60000);
  await line(`${tag}A`, `${tag}-1`, "2033-03-10", `${pr}Oil filter`, 2, 4000, { brand: "Mann", size: "" });
  await line(`${tag}B`, `${tag}-2`, "2033-03-05", `${pr}Magnatec 10W-40 1L`, 3, 9000, { rep: "HoReCa CVO" });
  await line(`${tag}U`, `${tag}-3`, "2033-02-20", `${pr}GTX 4L`, 1, 5000); // an ERP customer the app does not know
  await line(`${tag}A`, `${tag}-4`, "2033-03-08", `${pr}Linked 4L`, 1, 7000); // an app order shows it
  await line("10000", `${tag}-5`, "2033-03-09", `${pr}Stock move`, 10, 1); // the internal stock account
  await line(`${tag}A`, `${tag}-6`, "2033-01-01", `${pr}Old 1`, 1, 1000);
  await line(`${tag}A`, `${tag}-7`, "2033-01-02", `${pr}Old 2`, 1, 1000);
  await line(`${tag}A`, `${tag}-8`, "2033-01-03", `${pr}Old 3`, 1, 1000);

  const { rows } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, order_code, payment_method, erp_matched_order_id)
     VALUES ($1, $2, 'recorded', 7000, $3, 'cash', $4) RETURNING id`,
    [custA.id, rep.id, `${tag}-APP`, `${tag}-4`]
  );
  trackOrder(rows[0].id);
});
test.after(async () => {
  await pool.query("DELETE FROM erp_order_lines WHERE order_id LIKE $1", [`${tag}-%`]);
  await cleanupAll();
  await stopTestServer();
});

const WINDOW = "from=2033-01-01&to=2034-01-01";
const list = async (query, cookie = adminCookie) => {
  const res = await apiRequest(`/api/orders/excel-only?${WINDOW}&${query}`, { cookie });
  assert.equal(res.status, 200);
  return res.data;
};
const ids = (data) => data.rows.map((r) => r.erp_order_id);

test("an Excel-only order shows, newest first; a linked one and the stock account 10000 do not", async () => {
  const data = await list("");
  assert.deepEqual(ids(data), [`${tag}-1`, `${tag}-2`, `${tag}-3`, `${tag}-8`, `${tag}-7`, `${tag}-6`]);
  assert.equal(data.has_more, false);
  const first = data.rows[0];
  assert.equal(first.kind, "excel");
  assert.equal(first.id, undefined, "no numeric id: never mistaken for an app order");
  assert.equal(first.customer_id, custA.id);
  assert.equal(first.customer_name, `${tag} Alfa Garage`);
  assert.equal(first.order_date, "2033-03-10");
  assert.equal(first.total_amd, 64000);
  assert.equal(first.total_liters, 24); // 6 x 4 L; the filter has no size
  assert.equal(first.line_count, 2);
  assert.equal(first.matched_products, null);
  // the unknown ERP customer: shown to the office with its ERP id as the name, not tappable (no customer)
  const unknown = data.rows.find((r) => r.erp_order_id === `${tag}-3`);
  assert.equal(unknown.customer_id, null);
  assert.equal(unknown.customer_name, `${tag}U`);
});

test("a sales rep sees only the Excel orders of his own customers", async () => {
  assert.deepEqual(ids(await list("", repCookie)), [`${tag}-1`, `${tag}-8`, `${tag}-7`, `${tag}-6`]);
  // asking for another rep's customers changes nothing for him
  assert.deepEqual(ids(await list(`user_id=${otherRep.id}`, repCookie)), []);
});

test("the region and the desktop rep filter narrow the list", async () => {
  assert.deepEqual(ids(await list(`region=${region}`)), [`${tag}-1`, `${tag}-8`, `${tag}-7`, `${tag}-6`]);
  const other = await list(`user_id=${otherRep.id}`);
  assert.deepEqual(ids(other), [`${tag}-2`]);
  assert.equal(other.rows[0].customer_id, custB.id);
});

test("the search finds an Excel order by product, customer, ERP number, channel and date, with the matching lines", async () => {
  const byProduct = await list(`q=${encodeURIComponent(`${pr}edge`)}`);
  assert.deepEqual(ids(byProduct), [`${tag}-1`]);
  assert.deepEqual(byProduct.rows[0].matched_products, [{ name: `${pr}EDGE 5W-30 4L`, qty: 6 }]);
  assert.deepEqual(ids(await list(`q=${encodeURIComponent(`${tag} bravo`)}`)), [`${tag}-2`]);
  assert.deepEqual(ids(await list(`q=${encodeURIComponent(`${tag}-7`)}`)), [`${tag}-7`]);
  assert.deepEqual(ids(await list(`q=${encodeURIComponent(`${tag} horeca`)}`)), [`${tag}-2`]);
  assert.deepEqual(ids(await list(`q=${encodeURIComponent(`${tag} 05.03.2033`)}`)), [`${tag}-2`]);
  assert.deepEqual(ids(await list(`q=${encodeURIComponent(`${tag} 2033-01-02`)}`)), [`${tag}-7`]);
  // every word must match the same order
  assert.deepEqual(ids(await list(`q=${encodeURIComponent(`${pr}edge bravo`)}`)), []);
  // a rep's search stays inside his customers
  assert.deepEqual(ids(await list(`q=${encodeURIComponent(`${pr}magnatec`)}`, repCookie)), []);
});

test("a date window (from inclusive, to exclusive) and offset paging", async () => {
  const page1 = await list("limit=2");
  assert.deepEqual(ids(page1), [`${tag}-1`, `${tag}-2`]);
  assert.equal(page1.has_more, true);
  const page2 = await list("limit=2&offset=2");
  assert.deepEqual(ids(page2), [`${tag}-3`, `${tag}-8`]);
  assert.equal(page2.has_more, true);
  const page3 = await list("limit=2&offset=4");
  assert.deepEqual(ids(page3), [`${tag}-7`, `${tag}-6`]);
  assert.equal(page3.has_more, false);

  const res = await apiRequest("/api/orders/excel-only?from=2033-03-05&to=2033-03-10", { cookie: adminCookie });
  assert.deepEqual(ids(res.data), [`${tag}-2`]);
  // a bad date is ignored, a huge limit is capped
  const loose = await apiRequest(`/api/orders/excel-only?from=2033-03-05&to=nonsense&limit=99999&q=${tag}`, { cookie: adminCookie });
  assert.equal(loose.status, 200);
  assert.deepEqual(ids(loose.data), [`${tag}-1`, `${tag}-2`]);
});

test("the route needs a login", async () => {
  const res = await apiRequest("/api/orders/excel-only");
  assert.equal(res.status, 401);
});

test("an odd Excel size (\"1.5.2\", \"0.5/1.0\") counts no liters instead of breaking the list", async () => {
  await line(`${tag}A`, `${tag}-9`, "2033-04-01", `${pr}Odd size`, 2, 2000, { size: "1.5.2" });
  await line(`${tag}A`, `${tag}-9`, "2033-04-01", `${pr}Odd size 2`, 1, 1000, { size: "0.5/1.0" });
  await line(`${tag}A`, `${tag}-9`, "2033-04-01", `${pr}Good size`, 3, 3000, { size: "4" });
  const data = await list(`q=${encodeURIComponent(`${tag}-9`)}`);
  assert.deepEqual(ids(data), [`${tag}-9`]);
  assert.equal(data.rows[0].total_liters, 12);
});
