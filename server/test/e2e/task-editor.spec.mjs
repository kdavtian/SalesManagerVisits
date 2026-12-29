import { test, expect, loginViaUi, pool } from "./fixtures.mjs";

// Owner, 2026-10-27: "Specific date" opens the calendar at once; the date sits left-aligned in its box; checklist items one by one;
// the accountant / financial director sends a REQUEST (Խնդրանք) to the sales director.
test("new task: the device's date selector lies on both date buttons, checklist items one by one", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const director = await fixtures.createUser("sales_director");
  const rep = await fixtures.createUser("sales_manager");
  await loginViaUi(page, director.email);
  await page.goto("/#/tasks");
  await page.locator("#task-new-btn").click();
  await expect(page.locator(".task-editor")).toBeVisible();

  await page.locator('.task-editor .date-over:has([data-mode="date"]) input').click(); // the day on it stays: still a specific date
  await expect(page.locator('.task-editor [data-mode="date"]')).toHaveAttribute("aria-pressed", "true");
  // the tap on "Specific date" (or on the date) lands on a real date field: the phone's own selector opens
  for (const [button, day, shown] of [['[data-mode="date"]', "2027-02-03", "03-02-2027"], ["#task-due", "2027-02-04", "04-02-2027"]]) {
    const field = page.locator(`.task-editor .date-over:has(${button}) input[type=date]`);
    const onTop = await field.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el && r.height >= 40;
    });
    expect(onTop, button).toBe(true);
    await field.fill(day);
    await expect(page.locator("#task-due-text")).toHaveText(shown);
  }
  await expect(page.locator('.task-editor [data-mode="date"]')).toHaveAttribute("aria-pressed", "true");

  // checklist: + is off until the item has text
  const add = page.locator("#task-items [data-add]");
  await expect(add).toBeDisabled();
  await page.locator('#task-items input[data-idx="0"]').fill("First");
  await expect(add).toBeEnabled();
  await add.click();
  await expect(page.locator("#task-items input[data-idx]")).toHaveCount(2);
  await expect(page.locator("#task-items [data-add]")).toBeDisabled();
  await page.locator('#task-items input[data-idx="1"]').fill("Second");
  await page.locator('#task-items input[data-idx="1"]').press("Enter"); // Enter adds the next one
  await expect(page.locator("#task-items input[data-idx]")).toHaveCount(3);
  if (process.env.SIG_SHOTS) await page.screenshot({ path: `${process.env.SIG_SHOTS}/task-editor.png` });

  await page.locator("#task-title-input").fill("ITest one by one");
  await page.locator("#task-assignee").selectOption(String(rep.id));
  await page.locator("#task-save").click();
  await expect(page.locator(".task-editor")).toHaveCount(0, { timeout: 10000 });
  const { rows } = await pool.query("SELECT (SELECT count(*)::int FROM task_items i WHERE i.task_id = t.id) AS n FROM tasks t WHERE t.assignee_id = $1", [rep.id]);
  expect(rows[0].n).toBe(2); // the empty third row is not saved
  await pool.query("DELETE FROM tasks WHERE assignee_id = $1", [rep.id]);
});

test("the accountant sends a Request to the sales director", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const accountant = await fixtures.createUser("accountant");
  const director = await fixtures.createUser("sales_director");
  await loginViaUi(page, accountant.email);
  await page.goto("/#/tasks");
  await page.locator("#task-new-btn").click();
  await expect(page.locator(".task-editor h2")).toHaveText("New request");
  const people = await page.locator("#task-assignee option").evaluateAll((os) => os.map((o) => o.value).filter(Boolean));
  expect(people).toContain(String(director.id));
  await page.locator("#task-title-input").fill("ITest request");
  await page.locator("#task-assignee").selectOption(String(director.id));
  await page.locator("#task-save").click();
  await expect(page.locator(".task-editor")).toHaveCount(0, { timeout: 10000 });
  await expect(page.locator(".task-card", { hasText: "ITest request" }).locator(".badge-info")).toHaveText("Request");
  const { rows } = await pool.query("SELECT is_request FROM tasks WHERE assignee_id = $1", [director.id]);
  expect(rows[0].is_request).toBe(true);
  await pool.query("DELETE FROM tasks WHERE assignee_id = $1", [director.id]);
});
