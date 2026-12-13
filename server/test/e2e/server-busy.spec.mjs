import { test, expect, loginViaUi } from "./fixtures.mjs";

// Owner, 2026-12-13: the server is up but cannot reach its database (server/src/db/dbOutage.js answers 503 "db_unavailable" at once).
// A read then shows its last saved copy under a "server busy" banner (not "no connection": the phone's internet works), and a read with
// no saved copy says "server busy" in the user's language instead of a bare English error.
test("@smoke server busy: a read answers with its saved copy, the banner says the server is busy, not that there is no connection", async ({ page, fixtures }) => {
  const admin = await fixtures.createUser("admin");
  const customer = await fixtures.createCustomer({ name: `Server Busy Garage ${Date.now()}`, created_by: admin.id });
  await page.setViewportSize({ width: 320, height: 700 });
  await loginViaUi(page, admin.email);
  const read = (id) => page.evaluate(async (cid) => (await import("/js/api.js")).api.getCustomer(cid).then((c) => c.name, (e) => `ERROR ${e.message}`), id);
  expect(await read(customer.id)).toBe(customer.name); // the server works: the copy is saved
  // the copy is written in the background: wait until it is there
  await expect.poll(() => page.evaluate(async (cid) => Boolean(await (await import("/js/listCache.js")).readOfflineCopy(`/customers/${cid}`)), customer.id)).toBe(true);
  await page.route("**/api/customers/**", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", headers: { "Retry-After": "10" }, body: JSON.stringify({ error: "The server cannot reach its database right now. Try again in a minute.", code: "db_unavailable" }) })
  );
  expect(await read(customer.id)).toBe(customer.name); // the saved copy
  const banner = page.locator("#sync-banner");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(/Server busy|Սերվերը զբաղված է/);
  await expect(banner).not.toContainText(/No connection|Կապ չկա/);
  await expect(banner).toContainText(/\d\d:\d\d/);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/server-busy-320.png` });
  const box = await banner.boundingBox();
  expect(box.x + box.width).toBeLessThanOrEqual(320); // the long Armenian line stays on a 320 px screen
  // a read never saved: the user's-language message, not the server's English sentence
  // the server answers again: the next read is live and the "server busy" note goes at once
  await page.unroute("**/api/customers/**");
  expect(await read(customer.id)).toBe(customer.name);
  await expect(banner).toBeHidden();
  await page.route("**/api/customers/**", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "x", code: "db_unavailable" }) })
  );
  expect(await read(987654321)).toMatch(/^ERROR (Server busy\. Try again in a minute\.|Սերվերը զբաղված է։ Փորձեք մեկ րոպեից։)$/);
});
