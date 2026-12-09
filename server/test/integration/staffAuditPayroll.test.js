// Improvement plan 1.8 (owner, 2026-11-29: "log only"): who may edit pay is unchanged, but every pay-setting change and every premium /
// bonus / deduction added or removed is logged (staff_audit); a removed item is kept (soft delete); approved / paid bonus-challenge claims
// show in the month's payroll, without counting a bonus twice when the same amount was also typed by hand.
import test from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, cleanupAll, createUser, apiRequest, loginAs } from "./helpers.js";
import { pool } from "../../src/db/pool.js";
import { computeMonthPay, markClaimDuplicates } from "../../src/money/payroll.js";
import { payDiff } from "../../src/team/staffAudit.js";
import { yerevanToday } from "../../src/utils/yerevanDate.js";

const MONTH = "2026-10";
let admin, ceo, accountant, director, repUser, cookies = {}, staffId, templateId, roundId;
const claimIds = [];

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin", { name: "ITest Audit Admin" });
  ceo = await createUser("ceo");
  accountant = await createUser("accountant", { name: "ITest Audit Accountant" });
  director = await createUser("sales_director");
  repUser = await createUser("sales_manager", { name: "ITest Audit Rep" });
  for (const [k, u] of Object.entries({ admin, ceo, accountant, director, rep: repUser })) cookies[k] = await loginAs(u.email);
  const { rows: [t] } = await pool.query(
    `INSERT INTO bonus_challenge_templates (title, type, audience_mode, audience_roles, recurrence, validation_grace_days) VALUES ('ITest audit challenge', 'single_metric', 'selected_roles', ARRAY['sales_manager'], 'once', 1) RETURNING id`
  );
  templateId = t.id;
  const { rows: [r] } = await pool.query(
    `INSERT INTO bonus_challenge_rounds (template_id, start_at, end_at, validation_deadline_at, snapshot_rules, status) VALUES ($1, '2026-09-01', '2026-09-30', '2026-10-01', '{}', 'ended') RETURNING id`,
    [templateId]
  );
  roundId = r.id;
});
test.after(async () => {
  await pool.query("DELETE FROM bonus_reward_claims WHERE round_id = $1", [roundId]);
  await pool.query("DELETE FROM bonus_challenge_rounds WHERE id = $1", [roundId]);
  await pool.query("DELETE FROM bonus_challenge_templates WHERE id = $1", [templateId]);
  await pool.query("DELETE FROM staff_audit WHERE staff_name LIKE 'ITest Audit%' OR (staff_id IS NULL AND actor_id = $1)", [ceo.id]);
  await pool.query("DELETE FROM staff_members WHERE position LIKE 'ITestAudit%'");
  await pool.query("UPDATE app_settings SET staff_settings = NULL WHERE id = 1");
  await cleanupAll();
  await stopTestServer();
});

const api = (who, path, method = "GET", body) => apiRequest(`/api/staff${path}`, { method, cookie: cookies[who], body });
const history = async (who = "admin") => (await api(who, `/people/${staffId}/history`)).data.entries;

test("pure rules: only real pay changes are diffed; a claim equal to a manual bonus is a probable duplicate, one item covers one claim", () => {
  assert.equal(payDiff({ fixed_salary_amd: 100000, note: "A" }, { fixed_salary_amd: 100000, note: "B" }), null, "a note is not a pay change");
  // the name is logged since 2026-12-07 (a salary row can be matched by it; roadmap point 20: History shows every change, name included)
  assert.deepEqual(payDiff({ name: "A" }, { name: "B" }), { before: { name: "A" }, after: { name: "B" } });
  assert.deepEqual(payDiff({ fixed_salary_amd: 100000, commission_pct: 2 }, { fixed_salary_amd: 120000, commission_pct: 2 }), {
    before: { fixed_salary_amd: 100000 },
    after: { fixed_salary_amd: 120000 },
  });
  const items = [{ id: 7, kind: "bonus", amount_amd: 10000 }, { id: 8, kind: "premium", amount_amd: 5000 }];
  const claims = markClaimDuplicates(items, [
    { id: 1, amount_amd: 10000, status: "approved" },
    { id: 2, amount_amd: 10000, status: "paid" },
    { id: 3, amount_amd: 5000, status: "paid" },
  ]);
  assert.deepEqual(claims.map((c) => c.duplicate_of_item_id), [7, null, null], "a premium of the same amount is not a bonus");
  const pay = computeMonthPay({ fixed_salary_amd: 0, commission_basis: "none" }, MONTH, { today: "2026-10-31", items, claims: claims.map(({ duplicate_of_item_id, ...c }) => c), paid: 1000 });
  assert.equal(pay.claim_bonuses, 15000, "claims 2 and 3 count, claim 1 is held by the manual bonus");
  assert.equal(pay.total, 10000 + 5000 + 15000);
  assert.equal(pay.paid_cashflow, 1000);
  assert.equal(pay.paid_claims, 15000);
  assert.equal(pay.paid, 16000);
  assert.equal(pay.balance, pay.total - 16000);
  // "not a duplicate": the marked claim counts but still holds its item, so the flag never moves onto an equal claim (review)
  const marked = markClaimDuplicates([{ id: 7, kind: "bonus", amount_amd: 10000 }], [
    { id: 1, amount_amd: 10000, payroll_not_duplicate: true },
    { id: 2, amount_amd: 10000 },
  ]);
  assert.deepEqual(marked.map((c) => [c.duplicate_of_item_id, c.reserved_item_id ?? null]), [[null, 7], [null, null]]);
});

test("who may edit pay is unchanged; every pay change is logged with who, before, after and the reason", async () => {
  const created = await api("accountant", "/people", "POST", { name: "ITest Audit Rep", position: "ITestAudit SM", user_id: repUser.id, fixed_salary_amd: 200000, commission_basis: "none" });
  assert.equal(created.status, 201);
  staffId = created.data.id;
  // the director still cannot edit pay; admin, CEO and accountant still can
  assert.equal((await api("director", `/people/${staffId}`, "PUT", { fixed_salary_amd: 1 })).status, 403);
  assert.equal((await api("accountant", `/people/${staffId}`, "PUT", { fixed_salary_amd: 250000, commission_basis: "collected", commission_pct: 1.5, commission_all_channels: true, reason: "Raise from November" })).status, 200);
  assert.equal((await api("ceo", `/people/${staffId}`, "PUT", { note: "not pay" })).status, 200);

  const entries = await history();
  const change = entries.find((e) => e.action === "pay_settings_changed");
  assert.ok(change, "the salary change is logged");
  assert.deepEqual(change.before, { fixed_salary_amd: 200000, commission_basis: "none", commission_pct: 0, commission_all_channels: false });
  // a salary / commission % change applies from the month it was made (owner, 2026-12-02): the log says from when
  assert.deepEqual(change.after, { fixed_salary_amd: 250000, commission_basis: "collected", commission_pct: 1.5, commission_all_channels: true, effective_from: `${yerevanToday().slice(0, 7)}-01` });
  assert.equal(change.reason, "Raise from November");
  assert.equal(change.actor_name, "ITest Audit Accountant");
  assert.equal(entries.filter((e) => e.action === "pay_settings_changed").length, 1, "a note change is not logged as pay");
  assert.ok(entries.some((e) => e.action === "person_created" && e.after.fixed_salary_amd === 200000));
});

test("the history is for admin and the CEO only", async () => {
  assert.equal((await api("admin", `/people/${staffId}/history`)).status, 200);
  assert.equal((await api("ceo", `/people/${staffId}/history`)).status, 200);
  for (const who of ["accountant", "director", "rep"]) assert.equal((await api(who, `/people/${staffId}/history`)).status, 403, who);
  assert.equal((await api("admin", `/people/${staffId}/pay?month=${MONTH}`)).data.can_see_history, true);
  assert.equal((await api("accountant", `/people/${staffId}/pay?month=${MONTH}`)).data.can_see_history, false);
});

test("a removed item is kept (hidden from pay, logged with the reason); a second remove is 404", async () => {
  const add = await api("accountant", `/people/${staffId}/items`, "POST", { month: MONTH, kind: "premium", amount_amd: 30000, note: "Q3" });
  assert.equal(add.status, 201);
  assert.equal((await api("admin", `/people/${staffId}/pay?month=${MONTH}`)).data.premiums, 30000);
  assert.equal((await api("director", `/items/${add.data.id}?reason=x`, "DELETE")).status, 403);
  assert.equal((await api("accountant", `/items/${add.data.id}`, "DELETE", { reason: "typed twice" })).status, 200);
  assert.equal((await api("accountant", `/items/${add.data.id}`, "DELETE")).status, 404, "already removed");
  assert.equal((await api("admin", `/people/${staffId}/pay?month=${MONTH}`)).data.premiums, 0, "hidden from the month");
  const { rows } = await pool.query("SELECT deleted_at IS NOT NULL AS gone, delete_reason, deleted_by FROM staff_pay_items WHERE id = $1", [add.data.id]);
  assert.deepEqual(rows[0], { gone: true, delete_reason: "typed twice", deleted_by: accountant.id }, "the row is kept");
  const entries = await history("ceo");
  const added = entries.find((e) => e.action === "item_added" && e.item_id === add.data.id);
  const removed = entries.find((e) => e.action === "item_deleted" && e.item_id === add.data.id);
  assert.deepEqual(added.after, { kind: "premium", amount_amd: 30000, month: MONTH, note: "Q3" });
  assert.equal(removed.before.amount_amd, 30000);
  assert.equal(removed.reason, "typed twice");
  // an older phone deletes with no reason at all: still allowed, still logged
  const add2 = await api("admin", `/people/${staffId}/items`, "POST", { month: MONTH, kind: "deduction", amount_amd: 1000 });
  assert.equal((await api("admin", `/items/${add2.data.id}`, "DELETE")).status, 200);
  assert.ok((await history()).some((e) => e.action === "item_deleted" && e.item_id === add2.data.id && e.reason === null));
});

test("a company rule change is logged too", async () => {
  assert.equal((await api("ceo", "/settings", "PUT", { min_visit_pct: 70 })).status, 200);
  const rule = (await history()).find((e) => e.action === "rules_changed");
  assert.deepEqual([rule.before.min_visit_pct, rule.after.min_visit_pct], [75, 70]);
});

test("approved / paid bonus claims show in payroll in the month they were approved; a manual bonus of the same amount is not counted twice", async () => {
  const claim = async (amount, status, approvedAt) => {
    const { rows } = await pool.query(
      `INSERT INTO bonus_reward_claims (round_id, user_id, amount_amd, status, approved_by, approved_at, paid_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $4 = 'paid' THEN $6::timestamptz ELSE NULL END) RETURNING id`,
      [roundId, repUser.id, amount, status, admin.id, approvedAt]
    );
    claimIds.push(rows[0].id);
    return rows[0].id;
  };
  const before = (await api("admin", `/people/${staffId}/pay?month=${MONTH}`)).data;
  // UNIQUE (round_id, user_id): one claim per round, so the second and third claims sit on rounds of their own
  const c1 = await claim(20000, "paid", "2026-10-05T10:00:00+04:00");
  let pay = (await api("admin", `/people/${staffId}/pay?month=${MONTH}`)).data;
  assert.equal(pay.bonus_claims.length, 1);
  assert.equal(pay.bonus_claims[0].id, c1);
  assert.equal(pay.claim_bonuses, 20000);
  assert.equal(pay.total, before.total + 20000, "the claim is in the month's total");
  assert.equal(pay.paid_claims, 20000, "a paid claim is also paid");
  assert.equal(pay.balance, before.balance, "so a paid claim leaves the balance where it was");

  // someone also typed the same bonus by hand: flagged, counted once
  const manual = await api("accountant", `/people/${staffId}/items`, "POST", { month: MONTH, kind: "bonus", amount_amd: 20000, note: "challenge" });
  pay = (await api("admin", `/people/${staffId}/pay?month=${MONTH}`)).data;
  assert.equal(pay.bonus_claims[0].duplicate_of_item_id, manual.data.id);
  assert.equal(pay.claim_bonuses, 0);
  assert.equal(pay.bonuses, 20000);
  assert.equal(pay.total, before.total + 20000, "not 40,000");
  assert.equal(pay.paid_claims, 20000, "the recorded payout still counts as paid (Codex review)");
  assert.equal(pay.balance, before.balance, "a paid duplicate is not shown as owed again");

  // "Not a duplicate" (owner, 2026-11-29): admin / CEO only; the claim then counts on top of the manual bonus; logged; can be undone
  const mark = (who, value, reason) => api(who, `/claims/${c1}/not-duplicate`, "PUT", { not_duplicate: value, reason });
  for (const who of ["accountant", "director", "rep"]) assert.equal((await mark(who, true)).status, 403, who);
  assert.equal((await api("admin", "/claims/999999999/not-duplicate", "PUT", { not_duplicate: true })).status, 404);
  assert.equal((await api("admin", `/claims/${c1}/not-duplicate`, "PUT", { not_duplicate: "yes" })).status, 400);
  // a claim payroll does not count (pending) cannot be marked
  const { rows: [r3] } = await pool.query(
    `INSERT INTO bonus_challenge_rounds (template_id, start_at, end_at, validation_deadline_at, snapshot_rules, status) VALUES ($1, '2026-08-01', '2026-08-31', '2026-09-01', '{}', 'ended') RETURNING id`,
    [templateId]
  );
  const { rows: [pending] } = await pool.query("INSERT INTO bonus_reward_claims (round_id, user_id, amount_amd) VALUES ($1, $2, 5000) RETURNING id", [r3.id, repUser.id]);
  assert.equal((await api("admin", `/claims/${pending.id}/not-duplicate`, "PUT", { not_duplicate: true })).status, 409);
  // a claim of a login that is on nobody's staff row: 404 (its log line would otherwise show on everyone's History)
  const { rows: [orphan] } = await pool.query("INSERT INTO bonus_reward_claims (round_id, user_id, amount_amd, status, approved_at) VALUES ($1, $2, 5000, 'approved', now()) RETURNING id", [r3.id, director.id]);
  assert.equal((await api("admin", `/claims/${orphan.id}/not-duplicate`, "PUT", { not_duplicate: true })).status, 404);
  await pool.query("DELETE FROM bonus_reward_claims WHERE round_id = $1", [r3.id]);
  await pool.query("DELETE FROM bonus_challenge_rounds WHERE id = $1", [r3.id]);
  assert.equal((await api("admin", `/people/${staffId}/pay?month=${MONTH}`)).data.can_mark_claims, true);
  assert.equal((await api("accountant", `/people/${staffId}/pay?month=${MONTH}`)).data.can_mark_claims, false);
  assert.equal((await mark("ceo", true, "Q3 bonus and the challenge are two bonuses")).status, 200);
  let marked = (await api("admin", `/people/${staffId}/pay?month=${MONTH}`)).data;
  assert.equal(marked.bonus_claims[0].duplicate_of_item_id, null);
  assert.equal(marked.bonus_claims[0].payroll_not_duplicate, true);
  assert.equal(marked.claim_bonuses, 20000);
  assert.equal(marked.total, before.total + 40000, "the manual bonus and the claim both count");
  const logged = (await history()).find((e) => e.action === "claim_not_duplicate");
  assert.deepEqual([logged.after.claim_id, logged.after.not_duplicate, logged.reason], [c1, true, "Q3 bonus and the challenge are two bonuses"]);
  assert.equal((await mark("admin", false)).status, 200);
  marked = (await api("admin", `/people/${staffId}/pay?month=${MONTH}`)).data;
  assert.equal(marked.bonus_claims[0].duplicate_of_item_id, manual.data.id, "undone: a duplicate again");
  assert.equal(marked.total, before.total + 20000);
  assert.ok((await history()).some((e) => e.action === "claim_duplicate_again"));

  // the payroll list carries the same numbers
  const list = (await api("admin", `/payroll?month=${MONTH}`)).data;
  const row = list.rows.find((r) => r.id === staffId);
  assert.equal(row.total, pay.total);
  assert.equal(row.balance, pay.balance);

  // a claim approved on 1 November (Yerevan) belongs to November; an awaiting / rejected claim is not pay
  await pool.query("UPDATE bonus_reward_claims SET approved_at = '2026-10-31T21:30:00Z' WHERE id = $1", [c1]); // 01:30 on 1 Nov in Yerevan
  assert.equal((await api("admin", `/people/${staffId}/pay?month=${MONTH}`)).data.bonus_claims.length, 0);
  assert.equal((await api("admin", `/people/${staffId}/pay?month=2026-11`)).data.bonus_claims.length, 1);
  // November's claim and October's hand-typed bonus of the same amount: the challenge month typed before the approval -- not twice
  let nov = (await api("admin", `/people/${staffId}/pay?month=2026-11`)).data;
  assert.equal(nov.bonus_claims[0].duplicate_of_item_id, manual.data.id);
  assert.equal(nov.claim_bonuses, 0);
  // a second, real October claim of the same amount takes October's manual bonus; November's claim then counts (Codex review: one item
  // must not cancel claims in two months)
  const { rows: [r2] } = await pool.query(
    `INSERT INTO bonus_challenge_rounds (template_id, start_at, end_at, validation_deadline_at, snapshot_rules, status) VALUES ($1, '2026-09-02', '2026-09-30', '2026-10-01', '{}', 'ended') RETURNING id`,
    [templateId]
  );
  await pool.query("INSERT INTO bonus_reward_claims (round_id, user_id, amount_amd, status, approved_by, approved_at) VALUES ($1, $2, 20000, 'approved', $3, '2026-10-10T10:00:00+04:00')", [r2.id, repUser.id, admin.id]);
  const oct = (await api("admin", `/people/${staffId}/pay?month=${MONTH}`)).data;
  assert.equal(oct.bonus_claims[0].duplicate_of_item_id, manual.data.id);
  nov = (await api("admin", `/people/${staffId}/pay?month=2026-11`)).data;
  assert.equal(nov.bonus_claims[0].duplicate_of_item_id, null);
  assert.equal(nov.claim_bonuses, 20000);
  await pool.query("DELETE FROM bonus_reward_claims WHERE round_id = $1", [r2.id]);
  await pool.query("DELETE FROM bonus_challenge_rounds WHERE id = $1", [r2.id]);
  nov = (await api("admin", `/people/${staffId}/pay?month=2026-11`)).data;
  await pool.query("UPDATE bonus_reward_claims SET status = 'awaiting_validation' WHERE id = $1", [c1]);
  nov = (await api("admin", `/people/${staffId}/pay?month=2026-11`)).data;
  assert.equal(nov.bonus_claims.length, 0);
});

test("deleting a person keeps their pay history", async () => {
  assert.equal((await api("admin", `/people/${staffId}`, "DELETE")).status, 200);
  const { rows } = await pool.query("SELECT action FROM staff_audit WHERE staff_id = $1 ORDER BY id", [staffId]);
  assert.ok(rows.length >= 4);
  assert.equal(rows.at(-1).action, "person_deleted");
  // the person's items (removed ones too) go with the person's row, so they are written into the log first
  const { rows: [last] } = await pool.query("SELECT before FROM staff_audit WHERE staff_id = $1 AND action = 'person_deleted'", [staffId]);
  assert.ok(last.before.items.some((i) => i.kind === "premium" && i.amount_amd === 30000 && i.removed === true));
  assert.ok(last.before.items.some((i) => i.kind === "bonus" && i.amount_amd === 20000 && i.removed === false));
});

test("a login or position change is logged as a pay change (it decides which visits, claims and salary rows count)", async () => {
  const created = await api("admin", "/people", "POST", { name: "ITest Audit Two", position: "ITestAudit P1", fixed_salary_amd: 100000 });
  const id = created.data.id;
  assert.equal((await api("admin", `/people/${id}`, "PUT", { position: "ITestAudit P2", user_id: director.id })).status, 200);
  const e = (await api("admin", `/people/${id}/history`)).data.entries.find((x) => x.action === "pay_settings_changed");
  // the linked login brings its name (typed once, in Admin), and the History says so
  assert.deepEqual(e.after, { name: director.name, user_id: director.id, position: "ITestAudit P2" });
  await api("admin", `/people/${id}`, "DELETE");
});
