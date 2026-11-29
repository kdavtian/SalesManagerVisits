import { test, expect, loginViaUi, pool } from "./fixtures.mjs";
import { notificationGroupsFor } from "../../../client/public/js/shared/notificationTypes.js";

// Settings > Notifications offers every kind of notification the person's role can receive, in groups (owner, 2026-10-28: "1A";
// client/public/js/shared/notificationTypes.js): a rep sees no warehouse kinds, the admin sees all four groups, a switch is saved.
async function openSwitches(page) {
  await page.goto("/#/settings?section=p-notifications");
  await page.locator("#notification-prefs-expand-btn").click();
  await expect(page.locator("#notification-prefs-list .settings-list-group-title").first()).toBeVisible({ timeout: 15000 });
}

test("a rep gets the kinds of their role, grouped; a switch is saved", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const rep = await fixtures.createUser("sales_manager");
  await loginViaUi(page, rep.email);
  await openSwitches(page);
  const list = page.locator("#notification-prefs-list");
  await expect(list.locator("#notif-pref-fraud_alert")).toHaveCount(1); // "hand over your cash" reminder
  await expect(list.locator("#notif-pref-cash_handoff_reviewed")).toHaveCount(1);
  await expect(list.locator("#notif-pref-order_warehouse_review")).toHaveCount(0);
  await expect(list.locator("#notif-pref-erp_sync_stale")).toHaveCount(0);
  await page.screenshot({ path: `${process.env.GB_SHOTS ?? "/tmp"}/notif-switches-rep.png`, fullPage: true });
  // plan 1.9 (owner, 2026-11-29): the cash / fraud / approval / task kinds are locked on, with the reason; the rest still switch (push only)
  for (const kind of ["fraud_alert", "task_assigned"]) {
    await expect(list.locator(`#notif-pref-${kind}`)).toBeDisabled();
    await expect(list.locator(`#notif-pref-${kind}`)).toHaveAttribute("aria-checked", "true");
    await expect(list.locator(`#notif-pref-${kind}-note`)).toBeVisible();
  }
  // the outcome of my hand-over stays switchable (owner, 2026-11-29)
  await expect(list.locator("#notif-pref-cash_handoff_reviewed")).toBeEnabled();
  await expect(list.locator("#notif-push-only-help")).toBeVisible();
  await list.locator("#notif-pref-order_status_changed").click();
  await expect(list.locator("#notif-pref-order_status_changed")).toHaveAttribute("aria-checked", "false");
  const { rows } = await pool.query("SELECT enabled FROM notification_settings WHERE scope_type = 'user' AND scope_value = $1 AND notification_type = 'order_status_changed'", [String(rep.id)]);
  expect(rows[0]?.enabled).toBe(false);
  const { rowCount } = await pool.query("SELECT 1 FROM notification_settings WHERE scope_type = 'user' AND scope_value = $1 AND notification_type = 'fraud_alert'", [String(rep.id)]);
  expect(rowCount).toBe(0);
  await pool.query("DELETE FROM notification_settings WHERE scope_type = 'user' AND scope_value = $1", [String(rep.id)]);
});

test("the admin sees every kind, in its groups", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const admin = await fixtures.createUser("admin");
  await loginViaUi(page, admin.email);
  await openSwitches(page);
  // one heading per group the admin has (a hard-coded 4 went stale when the Requests group came, #613)
  await expect(page.locator("#notification-prefs-list .settings-list-group-title")).toHaveCount(notificationGroupsFor("admin").filter((g) => g.types.length).length);
  // every kind the admin can receive, counted from the shared list (a hard-coded number went stale when kinds were added)
  const kinds = notificationGroupsFor("admin").reduce((n, g) => n + g.types.length, 0);
  await expect(page.locator("#notification-prefs-list .toggle-switch[id^='notif-pref-']")).toHaveCount(kinds);
  await page.screenshot({ path: `${process.env.GB_SHOTS ?? "/tmp"}/notif-switches-admin.png`, fullPage: true });
});

test("the locked kinds in Armenian at 390 and 320 px: no sideways scroll, the reason readable", async ({ page, fixtures }) => {
  const rep = await fixtures.createUser("sales_manager");
  await loginViaUi(page, rep.email);
  await page.evaluate(() => localStorage.setItem("fieldvisits_lang", "hy"));
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/#/dashboard");
    await openSwitches(page);
    const list = page.locator("#notification-prefs-list");
    await expect(list.locator("#notif-pref-fraud_alert-note")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    if (process.env.GB_SHOTS) {
      await list.locator(".settings-list-group-title").nth(2).scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${process.env.GB_SHOTS}/notif-locked-hy-${width}.png` });
      await list.locator("#notif-push-only-help").scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${process.env.GB_SHOTS}/notif-help-hy-${width}.png` });
    }
  }
});
