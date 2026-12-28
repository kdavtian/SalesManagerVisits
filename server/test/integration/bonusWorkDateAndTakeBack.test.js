// Improvement plan 1.7 (owner, 2026-11-29): bonus rounds count by the WORK date and points are taken back.
// - a collection made inside the round and approved during its grace days counts for that round;
// - work dated after the round does not count, whenever it was approved;
// - an approved payment sent back to pending / deleted loses its point; approving it again earns it once more;
// - an order returned in full or cancelled loses its delivery point (a partial return keeps it);
// - product challenges count delivered pieces minus returns; an order cancelled after counting drops out;
// - the watermelon, badge and cash claim are issued only when the round is finalized after its grace days;
// - weekly personal bests count by the work date.
// Plan 1.10: the old "Monthly leaders" board is retired (empty fields for old phones, close-out answers 410, history stays readable).
import "dotenv/config";
import test from "node:test";
import assert from "node:assert/strict";
import { pool } from "../../src/db/pool.js";
import { createDraftTemplate, publishTemplate } from "../../src/bonus/bonusChallengeTemplates.js";
import { ensureOnceRound } from "../../src/bonus/bonusChallengeRounds.js";
import { recomputeRoundProgress, getProgress } from "../../src/bonus/bonusChallengeProgress.js";
import { processRound } from "../../src/bonus/bonusChallengeWorker.js";
import { syncProductSalesContributions } from "../../src/bonus/bonusProductContributions.js";
import { updatePersonalBestsForWeek, lastCompletedWeekBounds } from "../../src/bonus/bonusPersonalBests.js";
import { takeBackStalePoints } from "../../src/bonus/bonusReconciliation.js";
import {
  ingestCollectionContribution,
  ingestOrderDelivery,
  takeBackSourcePoints,
  takeBackOrderPointsIfNoLongerEarned,
} from "../../src/bonus/bonusSourceIngest.js";
import { yerevanToday, yerevanDayBounds } from "../../src/utils/yerevanDate.js";
import {
  startTestServer,
  stopTestServer,
  createUser,
  createCustomer,
  createProduct,
  trackOrder,
  trackPayment,
  trackCheckin,
  loginAs,
  apiRequest,
  cleanupAll,
} from "./helpers.js";

const userIds = [];
const templateIds = [];
let admin;
let adminCookie;

test.before(async () => {
  await startTestServer();
  admin = await createUser("admin");
  userIds.push(admin.id);
  adminCookie = await loginAs(admin.email);
});

test.after(async () => {
  if (templateIds.length) {
    const { rows } = await pool.query("SELECT id FROM bonus_challenge_rounds WHERE template_id = ANY($1)", [templateIds]);
    const roundIds = rows.map((r) => r.id);
    if (roundIds.length) {
      await pool.query("DELETE FROM bonus_reward_claims WHERE round_id = ANY($1)", [roundIds]);
      await pool.query("DELETE FROM bonus_badge_awards WHERE user_id = ANY($1)", [userIds]);
      await pool.query("DELETE FROM bonus_point_ledger WHERE user_id = ANY($1)", [userIds]);
      await pool.query("DELETE FROM bonus_challenge_awards WHERE round_id = ANY($1)", [roundIds]);
      await pool.query("DELETE FROM bonus_product_challenge_contributions WHERE round_id = ANY($1)", [roundIds]);
      await pool.query("DELETE FROM bonus_progress WHERE round_id = ANY($1)", [roundIds]);
      await pool.query("DELETE FROM bonus_round_participants WHERE round_id = ANY($1)", [roundIds]);
      await pool.query("DELETE FROM bonus_challenge_rounds WHERE id = ANY($1)", [roundIds]);
    }
    await pool.query("DELETE FROM bonus_challenge_product_targets WHERE template_id = ANY($1)", [templateIds]);
    await pool.query("DELETE FROM bonus_challenge_template_targets WHERE template_id = ANY($1)", [templateIds]);
    await pool.query("DELETE FROM bonus_challenge_templates WHERE id = ANY($1)", [templateIds]);
  }
  await pool.query("DELETE FROM bonus_badge_awards WHERE user_id = ANY($1)", [userIds]);
  await pool.query("DELETE FROM bonus_point_ledger WHERE user_id = ANY($1)", [userIds]);
  await pool.query("DELETE FROM bonus_source_contributions sc USING bonus_earning_units eu WHERE sc.earning_unit_id = eu.id AND eu.user_id = ANY($1)", [
    userIds,
  ]);
  await pool.query("DELETE FROM bonus_attendance_records WHERE user_id = ANY($1)", [userIds]);
  await pool.query("DELETE FROM bonus_earning_units WHERE user_id = ANY($1)", [userIds]);
  await pool.query("DELETE FROM order_returns WHERE requested_by = ANY($1)", [userIds]);
  await pool.query("DELETE FROM deleted_payments WHERE deleted_by = ANY($1)", [userIds]);
  await stopTestServer();
  await cleanupAll();
});

async function newRep() {
  const rep = await createUser("sales_manager");
  userIds.push(rep.id);
  const customer = await createCustomer({ created_by: rep.id });
  return { rep, customer };
}

// Yesterday's Yerevan date and an instant at its noon.
function yesterday() {
  const todayStart = yerevanDayBounds(new Date()).startAt;
  const noon = new Date(todayStart.getTime() - 12 * 60 * 60 * 1000);
  return { date: yerevanToday(noon), noon };
}

// A one-off round covering yesterday only, with 3 grace days (so its deadline is still ahead).
async function yesterdayRound(rep, { targets, watermelonPointValue = null, rewardAmd = null, type = "single_metric" }) {
  const { date, noon } = yesterday();
  const template = await publishTemplate(
    (
      await createDraftTemplate(
        {
          title: `plan 1.7 ${Math.random().toString(36).slice(2)}`,
          type,
          audienceMode: "selected_users",
          audienceUserIds: [rep.id],
          recurrence: "once",
          firstRoundPolicy: "historical_explicit",
          customStartDate: date,
          customEndDate: date,
          validationGraceDays: 3,
          watermelonPointValue,
          rewardAmd,
          targets,
        },
        admin.id
      )
    ).id,
    admin.id
  );
  templateIds.push(template.id);
  const { round } = await ensureOnceRound(template, noon);
  return round;
}

async function seedApprovedPayment({ customerId, repId, paymentDate }) {
  const { rows } = await pool.query(
    `INSERT INTO payments (customer_id, customer_name_snapshot, amount_amd, payment_date, sales_manager_id, sales_manager_name_snapshot,
                           status, created_by, approved_by, approved_at)
     VALUES ($1, 'Fixture Customer', 5000, $2, $3, 'Fixture Rep', 'approved', $3, $3, now()) RETURNING *`,
    [customerId, paymentDate, repId]
  );
  trackPayment(rows[0].id);
  return rows[0];
}

async function seedOrder({ customerId, repId, status, quantity = 2, productId = null, productName = "Fixture oil" }) {
  const { rows } = await pool.query(
    `INSERT INTO orders (customer_id, user_id, status, total_amd, discount_pct, discount_amd, approval_status, order_code, payment_method)
     VALUES ($1, $2, $3, 1000, 0, 0, 'not_required', $4, 'cash') RETURNING *`,
    [customerId, repId, status, `ITEST-P17-${Date.now()}-${Math.random().toString(36).slice(2)}`]
  );
  trackOrder(rows[0].id);
  const { rows: items } = await pool.query(
    "INSERT INTO order_items (order_id, product_id, product_name, unit_price_amd, quantity, line_total_amd) VALUES ($1, $2, $3, 500, $4, $5) RETURNING *",
    [rows[0].id, productId, productName, quantity, 500 * quantity]
  );
  if (status === "delivered" || status === "recorded") {
    await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'packed_stock_out', 'delivered', now())", [
      rows[0].id,
    ]);
  }
  return { order: rows[0], item: items[0] };
}

async function returnPieces({ order, item, quantity, requestedBy }) {
  const { rows } = await pool.query(
    `INSERT INTO order_returns (order_id, customer_id, kind, status, reason, order_status_at_request, requested_by)
     VALUES ($1, $2, 'return', 'approved', 'damaged', $3, $4) RETURNING id`,
    [order.id, order.customer_id, order.status, requestedBy]
  );
  await pool.query("INSERT INTO order_return_items (return_id, order_item_id, product_name, quantity) VALUES ($1, $2, $3, $4)", [
    rows[0].id,
    item.id,
    item.product_name,
    quantity,
  ]);
}

const carrotTotal = async (userId) =>
  Number((await pool.query("SELECT COALESCE(SUM(collectible_delta_scaled), 0) AS n FROM bonus_point_ledger WHERE user_id = $1 AND activity = 'carrot'", [userId])).rows[0].n);

test("collected inside the round, approved during its grace days: counts for that round (work date, not posting date)", async () => {
  const { rep, customer } = await newRep();
  const round = await yesterdayRound(rep, { targets: [{ metric: "carrot", targetScaled: 1 }] });

  // dated today (after the round): approved now, never counts for yesterday's round
  const late = await seedApprovedPayment({ customerId: customer.id, repId: rep.id, paymentDate: new Date() });
  await ingestCollectionContribution(late.id);
  let progress = (await recomputeRoundProgress(round))[0];
  assert.equal(progress.overall_status, "in_progress");
  assert.equal(progress.component_progress.carrot.confirmed_scaled, 0);

  // collected yesterday, approved today (inside the grace days): counts
  const payment = await seedApprovedPayment({ customerId: customer.id, repId: rep.id, paymentDate: yesterday().noon });
  const { ledger } = await ingestCollectionContribution(payment.id);
  assert.equal(new Date(ledger.activity_at).getTime(), yesterday().noon.getTime(), "the ledger row carries the collection time");
  progress = (await recomputeRoundProgress(round))[0];
  assert.equal(progress.overall_status, "target_reached");
  assert.equal(progress.component_progress.carrot.confirmed_scaled, 1);
});

test("rewards wait for finalization: no watermelon or claim mid-round, issued once after the grace days", async () => {
  const { rep, customer } = await newRep();
  const round = await yesterdayRound(rep, { targets: [{ metric: "carrot", targetScaled: 1 }], watermelonPointValue: 10, rewardAmd: 5000 });
  const payment = await seedApprovedPayment({ customerId: customer.id, repId: rep.id, paymentDate: yesterday().noon });
  await ingestCollectionContribution(payment.id);

  const mid = await processRound(round, new Date());
  assert.equal(mid.finalized, false);
  assert.equal(mid.awardsIssued, 0);
  assert.equal((await getProgress(round.id, rep.id)).overall_status, "target_reached", "target reached is still shown as information");
  assert.equal((await pool.query("SELECT 1 FROM bonus_challenge_awards WHERE round_id = $1", [round.id])).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM bonus_reward_claims WHERE round_id = $1", [round.id])).rowCount, 0);

  const afterGrace = new Date(new Date(round.validation_deadline_at).getTime() + 1000);
  const final = await processRound(round, afterGrace);
  assert.equal(final.finalized, true);
  assert.equal(final.awardsIssued, 1);
  assert.equal(final.claimsCreated, 1);
  const { rows: wm } = await pool.query(
    "SELECT l.activity_at FROM bonus_point_ledger l JOIN bonus_challenge_awards a ON a.id = l.challenge_award_id WHERE a.round_id = $1",
    [round.id]
  );
  assert.equal(wm.length, 1);
  assert.ok(new Date(wm[0].activity_at) < new Date(round.end_at), "the watermelon is dated inside its round");
  assert.equal((await pool.query("SELECT status FROM bonus_challenge_rounds WHERE id = $1", [round.id])).rows[0].status, "ended");
});

test("a payment sent back before the deadline takes the target away: no reward at finalization", async () => {
  const { rep, customer } = await newRep();
  const round = await yesterdayRound(rep, { targets: [{ metric: "carrot", targetScaled: 1 }], watermelonPointValue: 10, rewardAmd: 5000 });
  const payment = await seedApprovedPayment({ customerId: customer.id, repId: rep.id, paymentDate: yesterday().noon });
  await ingestCollectionContribution(payment.id);
  assert.equal((await recomputeRoundProgress(round))[0].overall_status, "target_reached");

  const res = await apiRequest(`/api/payments/${payment.id}/return-to-pending`, { method: "POST", body: { reason: "wrong customer" }, cookie: adminCookie });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(await carrotTotal(rep.id), 0, "the carrot is taken back at once");
  const { rows: rev } = await pool.query(
    "SELECT activity_at FROM bonus_point_ledger WHERE user_id = $1 AND reversal_of_id IS NOT NULL",
    [rep.id]
  );
  assert.equal(new Date(rev[0].activity_at).getTime(), yesterday().noon.getTime(), "the reversal lowers the same period");

  const final = await processRound(round, new Date(new Date(round.validation_deadline_at).getTime() + 1000));
  assert.equal(final.awardsIssued, 0);
  assert.equal(final.claimsCreated, 0);
  assert.equal((await getProgress(round.id, rep.id)).overall_status, "not_achieved");
});

test("approved again after being sent back: earns once more, and only once", async () => {
  const { rep, customer } = await newRep();
  const payment = await seedApprovedPayment({ customerId: customer.id, repId: rep.id, paymentDate: new Date() });
  await ingestCollectionContribution(payment.id);
  assert.equal(await carrotTotal(rep.id), 1);

  await pool.query("UPDATE payments SET status = 'pending', approved_at = NULL WHERE id = $1", [payment.id]);
  await takeBackSourcePoints("payment", payment.id, { reason: "test" });
  assert.equal(await carrotTotal(rep.id), 0);

  await pool.query("UPDATE payments SET status = 'approved', approved_at = now() WHERE id = $1", [payment.id]);
  const again = await ingestCollectionContribution(payment.id);
  assert.ok(again.ledger, "re-approval earns again");
  await ingestCollectionContribution(payment.id); // a retry posts nothing new
  assert.equal(await carrotTotal(rep.id), 1);

  // and a second take-back reverses the new row, not the old one
  await pool.query("UPDATE payments SET status = 'pending' WHERE id = $1", [payment.id]);
  const second = await takeBackSourcePoints("payment", payment.id, { reason: "test 2" });
  assert.equal(second.alreadyReversed, false);
  assert.equal(await carrotTotal(rep.id), 0);
});

test("a deleted approved payment loses its point (route), and the sweep catches one that was missed", async () => {
  const { rep, customer } = await newRep();
  const viaRoute = await seedApprovedPayment({ customerId: customer.id, repId: rep.id, paymentDate: new Date() });
  await ingestCollectionContribution(viaRoute.id);
  const res = await apiRequest(`/api/payments/${viaRoute.id}`, { method: "DELETE", body: { reason: "duplicate entry" }, cookie: adminCookie });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(await carrotTotal(rep.id), 0);

  // a payment set back to pending outside the route: the hourly sweep takes it back
  const missed = await seedApprovedPayment({ customerId: customer.id, repId: rep.id, paymentDate: new Date(Date.now() - 2 * 86400000) });
  await ingestCollectionContribution(missed.id);
  assert.equal(await carrotTotal(rep.id), 1);
  await pool.query("UPDATE payments SET status = 'pending' WHERE id = $1", [missed.id]);
  assert.equal(await takeBackStalePoints({ userIds: [rep.id] }), 1);
  assert.equal(await carrotTotal(rep.id), 0);
  assert.equal(await takeBackStalePoints({ userIds: [rep.id] }), 0, "nothing left to take back");
});

test("an order returned in full loses its delivery point; a partial return keeps it; a cancelled one is caught by the sweep", async () => {
  const { rep, customer } = await newRep();
  const appleTotal = async () =>
    Number((await pool.query("SELECT COALESCE(SUM(collectible_delta_scaled), 0) AS n FROM bonus_point_ledger WHERE user_id = $1 AND activity = 'apple'", [rep.id])).rows[0].n);

  const { order, item } = await seedOrder({ customerId: customer.id, repId: rep.id, status: "recorded", quantity: 2 });
  await ingestOrderDelivery(order.id);
  assert.equal(await appleTotal(), 2);

  await returnPieces({ order, item, quantity: 1, requestedBy: rep.id });
  assert.equal(await takeBackOrderPointsIfNoLongerEarned(order.id, { reason: "test" }), null, "a partial return keeps the point");
  assert.equal(await appleTotal(), 2);

  await returnPieces({ order, item, quantity: 1, requestedBy: rep.id });
  await takeBackOrderPointsIfNoLongerEarned(order.id, { reason: "test" });
  assert.equal(await appleTotal(), 0, "every piece back: the point is taken back");
  const redo = await ingestOrderDelivery(order.id);
  assert.equal(redo.reason, "order_not_earning", "a later sweep never re-earns a fully returned order");

  // a second order on another day goes back to draft (cancelled) outside the return flow: the sweep takes its point back
  const other = await createCustomer({ created_by: rep.id });
  const { order: order2 } = await seedOrder({ customerId: other.id, repId: rep.id, status: "recorded", quantity: 1 });
  await ingestOrderDelivery(order2.id);
  assert.equal(await appleTotal(), 2);
  await pool.query("UPDATE orders SET status = 'draft' WHERE id = $1", [order2.id]);
  assert.equal(await takeBackStalePoints({ userIds: [rep.id] }), 1);
  assert.equal(await appleTotal(), 0);
});

test("product challenge: only recorded pieces count, minus returns; an order cancelled after counting drops out", async () => {
  const { rep, customer } = await newRep();
  const product = await createProduct();
  const template = await publishTemplate(
    (
      await createDraftTemplate(
        {
          title: `plan 1.7 product ${Date.now()}`,
          type: "product_sales",
          audienceMode: "selected_users",
          audienceUserIds: [rep.id],
          recurrence: "once",
          validationGraceDays: 3,
          firstRoundPolicy: "publish_forward",
          watermelonPointValue: 5,
          productTargets: [{ productId: product.id, productNameSnapshot: product.name, targetPieces: 5 }],
        },
        admin.id
      )
    ).id,
    admin.id
  );
  templateIds.push(template.id);
  const { round } = await ensureOnceRound(template);
  const pieces = async () => {
    await syncProductSalesContributions(round);
    const p = (await recomputeRoundProgress(round))[0];
    return p.component_progress[Object.keys(p.component_progress)[0]].confirmed_scaled;
  };

  const confirmed = await seedOrder({ customerId: customer.id, repId: rep.id, status: "confirmed", quantity: 4, productId: product.id, productName: product.name });
  const submitted = await seedOrder({ customerId: customer.id, repId: rep.id, status: "submitted", quantity: 9, productId: product.id, productName: product.name });
  assert.equal(await pieces(), 0, "confirmed / submitted orders are not counted yet");

  await pool.query("UPDATE orders SET status = 'delivered' WHERE id = $1", [confirmed.order.id]);
  assert.equal(await pieces(), 0, "delivered, not recorded by the accountant yet");
  await pool.query("UPDATE orders SET status = 'recorded' WHERE id = $1", [confirmed.order.id]);
  assert.equal(await pieces(), 4);

  await returnPieces({ order: confirmed.order, item: confirmed.item, quantity: 1, requestedBy: rep.id });
  assert.equal(await pieces(), 3, "returned pieces are subtracted");

  await pool.query("UPDATE orders SET status = 'recorded' WHERE id = $1", [submitted.order.id]);
  assert.equal(await pieces(), 12);
  assert.equal((await getProgress(round.id, rep.id)).overall_status, "target_reached");

  // delivered only after the round's grace deadline: never counts for it
  const late = await seedOrder({ customerId: customer.id, repId: rep.id, status: "recorded", quantity: 7, productId: product.id, productName: product.name });
  await pool.query("DELETE FROM order_status_history WHERE order_id = $1", [late.order.id]);
  await pool.query("INSERT INTO order_status_history (order_id, old_status, new_status, changed_at) VALUES ($1, 'packed_stock_out', 'delivered', $2)", [
    late.order.id,
    new Date(new Date(round.validation_deadline_at).getTime() + 3600000),
  ]);
  assert.equal(await pieces(), 12, "a delivery after the deadline is not counted");

  // cancelled after it was counted (cancelling sends the order back to draft)
  await pool.query("UPDATE orders SET status = 'draft' WHERE id = $1", [submitted.order.id]);
  assert.equal(await pieces(), 3);
  assert.equal((await getProgress(round.id, rep.id)).overall_status, "in_progress");
  const { rows } = await pool.query("SELECT status, net_pieces FROM bonus_product_challenge_contributions WHERE round_id = $1 AND order_id = $2", [
    round.id,
    submitted.order.id,
  ]);
  assert.deepEqual(rows[0], { status: "cancelled", net_pieces: 0 });
});

test("weekly personal best counts by the work date, not the posting date", async () => {
  const { rep } = await newRep();
  const lastWeek = lastCompletedWeekBounds(new Date());
  const inLastWeek = new Date(lastWeek.startAt.getTime() + 36 * 3600 * 1000);
  const twoWeeksAgo = new Date(lastWeek.startAt.getTime() - 3 * 86400000);
  const post = async (activityAt, createdAt, key) => {
    const { rows } = await pool.query(
      "INSERT INTO bonus_attendance_records (user_id, local_date, occurrence_at, qualifies) VALUES ($1, $2::date, $2, true) RETURNING id",
      [rep.id, activityAt]
    );
    await pool.query(
      `INSERT INTO bonus_point_ledger (user_id, activity, collectible_delta_scaled, points_delta_scaled, attendance_id, operation_key, activity_at, created_at)
       VALUES ($1, 'cherry', 2, 6, $2, $3, $4, $5)`,
      [rep.id, rows[0].id, `test:p17:${rep.id}:${key}`, activityAt, createdAt]
    );
  };
  await post(inLastWeek, new Date(), "late-approved"); // done last week, posted today: counts for last week
  await post(twoWeeksAgo, inLastWeek, "old-work"); // posted last week, done the week before: does not
  await updatePersonalBestsForWeek(lastWeek.startAt, lastWeek.endAt);
  const { rows } = await pool.query("SELECT best_value_scaled FROM bonus_personal_bests WHERE user_id = $1 AND metric = 'points'", [rep.id]);
  assert.equal(rows[0].best_value_scaled, 6);
  await pool.query("DELETE FROM bonus_personal_bests WHERE user_id = $1", [rep.id]);
});

test("plan 1.10: the old Monthly leaders board is retired; past close-outs stay readable", async () => {
  const { rep } = await newRep();
  const repCookie = await loginAs(rep.email);
  const summary = await apiRequest("/api/dashboard/summary", { cookie: repCookie });
  assert.equal(summary.status, 200);
  assert.deepEqual(summary.data.points_leaderboard, [], "no live board");
  assert.equal(summary.data.my_points.total_points, 0, "the empty field stays for phones on the previous app");

  const closeOut = await apiRequest("/api/dashboard/points/close-out", { method: "POST", body: { month: "2026-10-01" }, cookie: adminCookie });
  assert.equal(closeOut.status, 410);
  assert.equal(closeOut.data.code, "closeout_retired");

  const history = await apiRequest("/api/dashboard/points/closeouts", { cookie: adminCookie });
  assert.equal(history.status, 200);
  assert.ok(Array.isArray(history.data));
});

test("review: deleting the payment that earned the day's carrot lets a valid same-day payment earn it", async () => {
  const { rep, customer } = await newRep();
  const first = await seedApprovedPayment({ customerId: customer.id, repId: rep.id, paymentDate: new Date() });
  const second = await seedApprovedPayment({ customerId: customer.id, repId: rep.id, paymentDate: new Date() });
  const third = await seedApprovedPayment({ customerId: customer.id, repId: rep.id, paymentDate: new Date() });
  await ingestCollectionContribution(first.id); // half a carrot (no GPS visit)
  await ingestCollectionContribution(second.id); // the other half: the day is full
  const { contribution } = await ingestCollectionContribution(third.id);
  assert.equal(contribution.contributes_scaled, 0, "the day's credit was already taken");
  assert.equal(await carrotTotal(rep.id), 2);

  const res = await apiRequest(`/api/payments/${first.id}`, { method: "DELETE", body: { reason: "duplicate entry" }, cookie: adminCookie });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(await carrotTotal(rep.id), 2, "the third approved payment now holds the freed half");
  const { rows } = await pool.query("SELECT status, contributes_scaled FROM bonus_source_contributions WHERE source_table = 'payment' AND source_id = $1", [third.id]);
  assert.deepEqual(rows[0], { status: "confirmed", contributes_scaled: 1 });
});

test("review: an old mid-round watermelon never counts toward its own round, and is withdrawn when the round ends short", async () => {
  const { rep } = await newRep();
  const round = await yesterdayRound(rep, { targets: [{ metric: "points", targetScaled: 2 }], watermelonPointValue: 50, rewardAmd: 5000 });
  // the rep's own points row, dated inside the round (not tied to the shared earning-rule settings other files change)
  const { rows: ar } = await pool.query(
    "INSERT INTO bonus_attendance_records (user_id, local_date, occurrence_at, qualifies) VALUES ($1, $2::date, $2, true) RETURNING id",
    [rep.id, yesterday().noon]
  );
  const { rows: earned } = await pool.query(
    `INSERT INTO bonus_point_ledger (user_id, activity, collectible_delta_scaled, points_delta_scaled, attendance_id, operation_key, activity_at)
     VALUES ($1, 'cherry', 2, 2, $2, $3, $4) RETURNING id`,
    [rep.id, ar[0].id, `test:p17:wm:${rep.id}`, yesterday().noon]
  );
  assert.equal((await recomputeRoundProgress(round))[0].overall_status, "target_reached");
  // what the old code did: a watermelon issued mid-round, dated inside the round
  const { issueWatermelonAward } = await import("../../src/bonus/bonusChallengeAwards.js");
  await issueWatermelonAward(round, rep.id);

  // the earning row is taken back before the deadline
  const { reverseLedgerEntry } = await import("../../src/bonus/bonusLedger.js");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await reverseLedgerEntry(client, earned[0].id, { reason: "test" });
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  const final = await processRound(round, new Date(new Date(round.validation_deadline_at).getTime() + 1000));
  assert.equal((await getProgress(round.id, rep.id)).overall_status, "not_achieved", "the watermelon does not hold the rep above target");
  assert.equal(final.claimsCreated, 0);
  const { rows } = await pool.query("SELECT COALESCE(SUM(points_delta_scaled), 0)::int AS n FROM bonus_point_ledger WHERE user_id = $1 AND activity = 'watermelon'", [
    rep.id,
  ]);
  assert.equal(rows[0].n, 0, "withdrawn");
});

test("review: work approved before the deadline counts even if the ledger row is written after it", async () => {
  const { rep, customer } = await newRep();
  const round = await yesterdayRound(rep, { targets: [{ metric: "carrot", targetScaled: 1 }] });
  const payment = await seedApprovedPayment({ customerId: customer.id, repId: rep.id, paymentDate: yesterday().noon });
  await ingestCollectionContribution(payment.id);
  // the approval happened before the deadline; the sweep wrote the earning row after it (simulated: the first row is taken back
  // now, and the late row is posted with a created_at past the deadline)
  const deadline = new Date(round.validation_deadline_at);
  await pool.query("UPDATE payments SET approved_at = $2 WHERE id = $1", [payment.id, new Date(deadline.getTime() - 60000)]);
  await pool.query("UPDATE payments SET status = 'pending' WHERE id = $1", [payment.id]);
  const { contribution } = await takeBackSourcePoints("payment", payment.id, { reason: "test" });
  await pool.query("UPDATE payments SET status = 'approved' WHERE id = $1", [payment.id]);
  await pool.query(
    `INSERT INTO bonus_point_ledger (user_id, activity, collectible_delta_scaled, points_delta_scaled, source_contribution_id, operation_key, activity_at, created_at)
     VALUES ($1, 'carrot', 1, 1, $2, $3, $4, $5)`,
    [rep.id, contribution.id, `test:p17:late:${payment.id}`, yesterday().noon, new Date(deadline.getTime() + 600000)]
  );
  assert.equal((await recomputeRoundProgress(round))[0].overall_status, "target_reached");

  // approved after the deadline: does not count
  await pool.query("UPDATE payments SET approved_at = $2 WHERE id = $1", [payment.id, new Date(deadline.getTime() + 60000)]);
  assert.equal((await recomputeRoundProgress(round))[0].overall_status, "in_progress");
});

test("codex review: a late-synced office arrival counts by when its check-in reached the server, not when the sweep posted it", async () => {
  const { rep, customer } = await newRep();
  const round = await yesterdayRound(rep, { targets: [{ metric: "cherry", targetScaled: 2 }] });
  const deadline = new Date(round.validation_deadline_at);
  const { rows: ch } = await pool.query(
    `INSERT INTO checkins (customer_id, user_id, lat, lng, distance_meters, within_range, outcomes, "timestamp", created_at)
     VALUES ($1, $2, 40.18, 44.51, 10, true, ARRAY['no_order'], $3, $4) RETURNING id`,
    [customer.id, rep.id, yesterday().noon, new Date(deadline.getTime() - 60000)]
  );
  trackCheckin(ch[0].id);
  const { rows: ar } = await pool.query(
    "INSERT INTO bonus_attendance_records (user_id, local_date, checkin_id, occurrence_at, qualifies) VALUES ($1, $2::date, $3, $2, true) RETURNING id",
    [rep.id, yesterday().noon, ch[0].id]
  );
  await pool.query(
    `INSERT INTO bonus_point_ledger (user_id, activity, collectible_delta_scaled, points_delta_scaled, attendance_id, operation_key, activity_at, created_at)
     VALUES ($1, 'cherry', 2, 2, $2, $3, $4, $5)`,
    [rep.id, ar[0].id, `test:p17:cherry-late:${rep.id}`, yesterday().noon, new Date(deadline.getTime() + 600000)]
  );
  assert.equal((await recomputeRoundProgress(round))[0].overall_status, "target_reached");

  // reached the server only after the deadline: does not count
  await pool.query("UPDATE checkins SET created_at = $2 WHERE id = $1", [ch[0].id, new Date(deadline.getTime() + 60000)]);
  assert.equal((await recomputeRoundProgress(round))[0].overall_status, "in_progress");
});
