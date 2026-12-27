import { recordOrder } from "../orders/orderRecord.js";
import { EXCEL_MATCH_DAYS } from "../money/paymentExcelMatch.js";
// After every ERP sync: anything the workbook already shows is settled in KAD
// too (owner's rule).
//  - A confirmed / packed order that matches an ERP order (same ERP customer, same total, dated within 1 day of the order's creation;
//    or, second pass, up to 14 days after the order was last confirmed or packed: see autoDeliverOrdersFromErp) is moved to Delivered, marked "from ERP",
//    and taken out of the warehouse and delivery queues.
//  - A pending cash payment that matches an ERP payment (same ERP customer,
//    same amount, date within EXCEL_MATCH_DAYS -- the same window as the "In Excel" chip) is approved, marked "from ERP".
// Orders act only on a UNIQUE match. Payments: closest date first within 3 days, a unique pairing only at 4-5 days; never twice on the
// same ERP row, and never again on a payment a person sent back to Pending.

// Yerevan calendar date of a timestamptz.
const YEREVAN_DAY = "((%s AT TIME ZONE 'Asia/Yerevan')::date)";

// App orders delivered (or recorded) that no Excel order is linked to yet, with the days and totals an Excel order is paired on
// (markAppRowsInExcel below; autoDeliverOrdersFromErp reads the same rows to leave an Excel order that may be one of THESE alone).
const UNMATCHED_DELIVERED_SQL = `SELECT o.id, c.erp_customer_id, ROUND(o.total_amd) AS total, ${YEREVAN_DAY.replace("%s", "o.created_at")} AS created_d,
              ROUND(o.total_amd - (SELECT COALESCE(SUM(r.credit_amd), 0) FROM order_returns r WHERE r.order_id = o.id AND r.kind = 'return' AND r.status IN ('approved', 'done'))) AS net,
              ${YEREVAN_DAY.replace("%s", `COALESCE((SELECT MAX(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status = 'delivered' AND h.old_status IS DISTINCT FROM 'recorded'), o.updated_at)`)} AS delivered_d
       FROM orders o JOIN customers c ON c.id = o.customer_id
       WHERE o.status IN ('delivered', 'recorded') AND o.erp_matched_order_id IS NULL AND c.erp_customer_id IS NOT NULL`;

// The pairs each side has exactly once: an order with two possible Excel orders, or an Excel order with two possible orders, is nobody's.
function uniquePairs(pairs) {
  const count = (key) => pairs.reduce((m, p) => m.set(p[key], (m.get(p[key]) ?? 0) + 1), new Map());
  const byOrder = count("order_id");
  const byErp = count("erp_order_id");
  return pairs.filter((p) => byOrder.get(p.order_id) === 1 && byErp.get(p.erp_order_id) === 1);
}

// Two passes over the same pairs (same ERP customer, same total within 1 AMD, both sides unique):
//  1. NEAR: the Excel order is dated within 1 day of the day the app order was created. The rule since 1.284.0, unchanged.
//  2. LATE (owner, 2026-12-21: order 26102012, created 20.10, packed and entered in the Excel on 07.12, 48 days later; it never matched, stayed
//     Packed and its 29 products were taken off the stock a second time): the Excel order is dated any day from the day before the order was
//     created. Only among the orders and Excel orders pass 1 left, and never an Excel order that may as well be a DELIVERED app order still
//     waiting for its Excel link (the same weekly basket: one delivered, the next one confirmed) -- that one is markAppRowsInExcel's to pair.
//     "Any day" ends LATE_MATCH_DAYS after the order last moved (confirmed or packed): the accountant enters the sale when the goods leave,
//     the same "from the day before it was created to 14 days after it was delivered" a delivered order is paired on below. Without that end
//     an order left Confirmed for months would be closed by any later sale of the same amount to that customer.
//     A history row that keeps the status (a credit or price decision on a confirmed order) is not a move: it does not restart the days.
const LATE_MATCH_DAYS = 14;
export async function autoDeliverOrdersFromErp(client) {
  // ERP orders (one per order id): customer, date, total.
  const { rows: pairs } = await client.query(
    `WITH erp AS (
       SELECT erp_customer_id, order_id, MIN(order_date) AS d, ROUND(SUM(revenue_amd)) AS total, BOOL_OR(revenue_amd < 0) AS has_return
       FROM erp_order_lines
       WHERE NOT EXISTS (SELECT 1 FROM orders x WHERE x.erp_matched_order_id = erp_order_lines.order_id)
       GROUP BY erp_customer_id, order_id
     ), cand AS (
       SELECT o.id, c.erp_customer_id, ${YEREVAN_DAY.replace("%s", "o.created_at")} AS d, ROUND(o.total_amd) AS total,
              ${YEREVAN_DAY.replace("%s", "COALESCE((SELECT MAX(h.changed_at) FROM order_status_history h WHERE h.order_id = o.id AND h.new_status IN ('confirmed', 'packed_stock_out') AND h.old_status IS DISTINCT FROM h.new_status), o.created_at)")} AS moved_d
       FROM orders o JOIN customers c ON c.id = o.customer_id
       WHERE o.status IN ('confirmed', 'packed_stock_out') AND c.erp_customer_id IS NOT NULL
     ), done AS (
       ${UNMATCHED_DELIVERED_SQL}
     )
     SELECT cand.id AS order_id, erp.order_id AS erp_order_id, erp.d <= cand.d + 1 AS near,
            EXISTS (SELECT 1 FROM done WHERE done.erp_customer_id = erp.erp_customer_id
                      -- its total, or its total less the returns in an Excel order with return lines: exactly what markAppRowsInExcel pairs on
                      AND (ABS(erp.total - done.total) <= 1 OR (done.net <> done.total AND erp.has_return AND ABS(erp.total - done.net) <= 1))
                      AND erp.d BETWEEN done.created_d - 1 AND done.delivered_d + 14) AS contested
     FROM cand JOIN erp ON erp.erp_customer_id = cand.erp_customer_id
      AND ABS(erp.total - cand.total) <= 1
      AND erp.d BETWEEN cand.d - 1 AND GREATEST(cand.d + 1, cand.moved_d + ${LATE_MATCH_DAYS})
     ORDER BY cand.id, erp.order_id`
  );
  const near = uniquePairs(pairs.filter((p) => p.near));
  const usedOrders = new Set(near.map((p) => p.order_id));
  const usedErp = new Set(near.map((p) => p.erp_order_id));
  // every pair pass 1 left counts here, the ambiguous near ones too: an order that had two Excel orders to choose from still has them
  const late = uniquePairs(pairs.filter((p) => !usedOrders.has(p.order_id) && !usedErp.has(p.erp_order_id))).filter((p) => !p.near && !p.contested);
  const rows = [...near, ...late];
  const delivered = [];
  for (const m of rows) {
    const { rows: before } = await client.query("SELECT status FROM orders WHERE id = $1 FOR UPDATE", [m.order_id]);
    const old = before[0]?.status;
    if (old !== "confirmed" && old !== "packed_stock_out") continue;
    // Out of the delivery queue: close any route stop the order was on.
    await client.query("UPDATE route_stops SET completed_at = now() WHERE order_id = $1 AND completed_at IS NULL", [m.order_id]);
    await client.query(
      "UPDATE orders SET status = 'delivered', delivered_from_erp = true, erp_matched_order_id = $2, updated_at = now() WHERE id = $1",
      [m.order_id, m.erp_order_id]
    );
    await client.query(
      `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by)
       VALUES ($1, $2, 'delivered', $3, NULL)`,
      [m.order_id, old, `From ERP (order ${m.erp_order_id} in the workbook)`]
    );
    // the Excel proves it: delivered AND recorded (owner, 2026-11-11)
    await recordOrder(client, m.order_id, { reason: `Recorded: found in the Excel (order ${m.erp_order_id})` });
    delivered.push(m.order_id);
  }
  return delivered;
}

// Owner, 2026-11-14: "if a payment is already in the Excel, approve it automatically, like the orders". Two gaps left payments pending
// with the green "In Excel" chip: (1) a payment inside a handover waiting to be confirmed was skipped, and in the same sync
// markAppRowsInExcel linked it to its Excel row -- so every later sync saw that row as used (by the payment itself) and never approved it;
// (2) this matched within 3 days, the chip within EXCEL_MATCH_DAYS. Now: the chip's window, payments in a handover too (approving does not
// move the cash: it is still in hand until a person receives it -- cashCustody.js CASH_IN_HAND_SQL, and the handover's confirm records who
// received it), and a pending payment already linked to its row is approved with that row.
// Never automatic again (review 2026-11-14): a payment a person sent back from Approved to Pending (it was matched to the wrong Excel row), so
// the sync cannot undo the reversal; and, while it is inside a handover, a payment from before the cash cut-over (approving it would take
// it out of the cash-in-hand tracking while the notes are still travelling, cashCustody.js).
const AUTO_APPROVE_OK_SQL = `p.status = 'pending'
  AND NOT EXISTS (SELECT 1 FROM payment_status_history r WHERE r.payment_id = p.id AND r.old_status = 'approved' AND r.new_status = 'pending')
  AND NOT (p.pending_handoff_id IS NOT NULL AND p.payment_date < (SELECT payments_cutover FROM app_settings WHERE id = 1))`;
const CF_KEY_SQL = "cf.erp_customer_id || '|' || cf.cashflow_date::text || '|' || ROUND(cf.amount_amd)::text";

export async function autoApprovePaymentsFromErp(client) {
  const approved = [];
  // `amount`: what the row was matched by. Corrected in the app at this very moment = not this row's payment any more: a person looks
  async function approve(paymentId, key, amount) {
    const { rowCount } = await client.query(
      `UPDATE payments SET status = 'approved', approved_at = now(), approved_by = NULL, approved_from_erp = true, erp_match_key = $2,
              rejected_by = NULL, rejected_at = NULL, rejection_reason = NULL
       WHERE id = $1 AND status = 'pending' AND amount_amd = $3`,
      [paymentId, key, amount]
    );
    if (!rowCount) return false;
    await client.query(
      `INSERT INTO payment_status_history (payment_id, old_status, new_status, reason, changed_by)
       VALUES ($1, 'pending', 'approved', 'From ERP (payment found in the workbook)', NULL)`,
      [paymentId]
    );
    approved.push(paymentId);
    return true;
  }

  // A payment whose amount was corrected in a hand-over (money/handoffCorrections.js) still names the row of its OLD amount. When
  // that row is gone (the accountant corrected it), the payment takes the row of its new amount, before anything else could.
  await client.query(
    `UPDATE payments p SET erp_match_key = (
       SELECT ${CF_KEY_SQL} FROM erp_cashflow_lines cf
        WHERE cf.erp_customer_id = p.erp_customer_id_snapshot AND cf.amount_amd > 0 AND ROUND(cf.amount_amd) = ROUND(p.amount_amd)
          AND cf.cashflow_date BETWEEN ${YEREVAN_DAY.replace("%s", "p.payment_date")} - ${EXCEL_MATCH_DAYS} AND ${YEREVAN_DAY.replace("%s", "p.payment_date")} + ${EXCEL_MATCH_DAYS}
          AND NOT EXISTS (SELECT 1 FROM payments u WHERE u.id <> p.id AND u.erp_match_key = ${CF_KEY_SQL})
        ORDER BY ABS(cf.cashflow_date - ${YEREVAN_DAY.replace("%s", "p.payment_date")}) LIMIT 1)
     WHERE p.status <> 'rejected' AND p.approved_from_erp AND split_part(COALESCE(p.erp_match_key, ''), '|', 3) <> ROUND(p.amount_amd)::text
       AND EXISTS (SELECT 1 FROM cash_handoff_corrections k WHERE k.payment_id = p.id AND k.action = 'amount')
       AND NOT EXISTS (SELECT 1 FROM erp_cashflow_lines cf WHERE cf.amount_amd > 0 AND ${CF_KEY_SQL} = p.erp_match_key)`
  );

  // (a) pending payments an earlier sync already linked to an Excel row. A link whose row is gone from the workbook (edited or deleted) is
  // dropped, so (b) can match the payment again. A row still there approves at most as many payments as it has copies left (two copies
  // linked two payments, one copy deleted: only one is approved).
  await client.query(
    `UPDATE payments p SET erp_match_key = NULL
     WHERE ${AUTO_APPROVE_OK_SQL} AND p.erp_match_key IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM erp_cashflow_lines cf WHERE cf.amount_amd > 0 AND ${CF_KEY_SQL} = p.erp_match_key)`
  );
  const { rows: linked } = await client.query(
    `WITH cand AS (
       SELECT p.id, p.amount_amd, p.erp_match_key, ROW_NUMBER() OVER (PARTITION BY p.erp_match_key ORDER BY p.payment_date, p.id) AS rn
       FROM payments p WHERE ${AUTO_APPROVE_OK_SQL} AND p.erp_match_key IS NOT NULL
     )
     SELECT cand.id, cand.amount_amd, cand.erp_match_key FROM cand
     WHERE cand.rn + (SELECT COUNT(*) FROM payments u WHERE u.erp_match_key = cand.erp_match_key AND u.status = 'approved')
           <= (SELECT COUNT(*) FROM erp_cashflow_lines cf WHERE cf.amount_amd > 0 AND ${CF_KEY_SQL} = cand.erp_match_key)
     ORDER BY cand.id`
  );
  for (const r of linked) await approve(r.id, r.erp_match_key, r.amount_amd);

  // (b) ERP payment rows still unused: how many rows per key, minus those already used by a payment matched to them earlier.
  const { rows } = await client.query(
    `WITH erp AS (
       SELECT erp_customer_id, cashflow_date AS d, ROUND(amount_amd) AS amount,
              erp_customer_id || '|' || cashflow_date::text || '|' || ROUND(amount_amd)::text AS key, COUNT(*)::int AS n
       FROM erp_cashflow_lines WHERE amount_amd > 0
       GROUP BY erp_customer_id, cashflow_date, ROUND(amount_amd)
     ), free AS (
       SELECT erp.*, erp.n - (SELECT COUNT(*) FROM payments u WHERE u.erp_match_key = erp.key)::int AS left_n FROM erp
     )
     SELECT p.id AS payment_id, p.amount_amd, f.key, ABS(f.d - ${YEREVAN_DAY.replace("%s", "p.payment_date")}) AS gap, f.left_n
     FROM payments p
     JOIN free f ON f.erp_customer_id = p.erp_customer_id_snapshot
      AND f.amount = ROUND(p.amount_amd)
      AND f.d BETWEEN ${YEREVAN_DAY.replace("%s", "p.payment_date")} - ${EXCEL_MATCH_DAYS} AND ${YEREVAN_DAY.replace("%s", "p.payment_date")} + ${EXCEL_MATCH_DAYS}
     WHERE ${AUTO_APPROVE_OK_SQL} AND p.erp_match_key IS NULL AND f.left_n > 0
     ORDER BY gap, p.id`
  );
  // Within 3 days: closest dates first, each ERP row (key) approves only as many payments as it has rows left (as before). 4-5 days apart
  // only when the pairing is unique -- that payment has no other Excel row and that Excel row no other payment -- so a second payment of the
  // same amount a few days later is never taken for this one.
  const perPayment = new Map();
  const perKey = new Map();
  for (const m of rows) {
    perPayment.set(m.payment_id, (perPayment.get(m.payment_id) ?? 0) + 1);
    perKey.set(m.key, (perKey.get(m.key) ?? 0) + 1);
  }
  const left = new Map();
  const done = new Set();
  for (const m of rows) {
    if (done.has(m.payment_id)) continue;
    if (m.gap > 3 && (perPayment.get(m.payment_id) > 1 || perKey.get(m.key) > 1)) continue;
    const remaining = left.has(m.key) ? left.get(m.key) : m.left_n;
    if (remaining <= 0) continue;
    if (!(await approve(m.payment_id, m.key, m.amount_amd))) continue;
    left.set(m.key, remaining - 1);
    done.add(m.payment_id);
  }
  return approved;
}

// Which app rows Excel already holds (owner, 2026-10-27: "Excel includes only ALREADY DELIVERED orders ... if the order is included,
// included, if no - no. Same for collected payments"). The two functions above only look at orders still on their way and payments still
// pending; an order the app itself marked delivered, or a payment the accountant already approved, was never checked against Excel. This
// marks those too -- only the "found in Excel" link, never the status -- with the same unique-match rule, so the previous debt on a blank
// (signedActs.balanceBeforeVisit) adds exactly the app rows Excel does not have yet.
export async function markAppRowsInExcel(client) {
  const { rows: orders } = await client.query(
    `WITH erp AS (
       SELECT erp_customer_id, order_id, MIN(order_date) AS d, ROUND(SUM(revenue_amd)) AS total, BOOL_OR(revenue_amd < 0) AS has_return
       FROM erp_order_lines
       WHERE NOT EXISTS (SELECT 1 FROM orders x WHERE x.erp_matched_order_id = erp_order_lines.order_id)
       GROUP BY erp_customer_id, order_id
     ), cand AS (
       ${UNMATCHED_DELIVERED_SQL}
     ), pairs AS (
       SELECT cand.id AS order_id, erp.order_id AS erp_order_id, ABS(erp.total - cand.total) > 1 AS by_net
       FROM cand JOIN erp ON erp.erp_customer_id = cand.erp_customer_id
        -- the order's total, or (returned order) its total less the returns in an Excel order that holds return (negative) lines: the Excel
        -- books a sale and its return under one order id (owner, 2026-12-08: a fully returned 780,500 order is a 0 order in the Excel)
        AND (ABS(erp.total - cand.total) <= 1 OR (cand.net <> cand.total AND erp.has_return AND ABS(erp.total - cand.net) <= 1))
        AND erp.d BETWEEN cand.created_d - 1 AND cand.delivered_d + 14
     )
     SELECT p.order_id, p.erp_order_id, p.by_net FROM pairs p
     WHERE (SELECT COUNT(*) FROM pairs q WHERE q.order_id = p.order_id) = 1
       AND (SELECT COUNT(*) FROM pairs q WHERE q.erp_order_id = p.erp_order_id) = 1`
  );
  for (const m of orders) {
    const { rowCount } = await client.query("UPDATE orders SET erp_matched_order_id = $2 WHERE id = $1 AND erp_matched_order_id IS NULL", [m.order_id, m.erp_order_id]);
    // matched by its net total: that Excel order holds the returns too, so they are booked (no second credit on the card, no stock back twice)
    if (rowCount && m.by_net) {
      await client.query(
        "UPDATE order_returns SET recorded_at = now(), recorded_via = 'erp', updated_at = now() WHERE order_id = $1 AND kind = 'return' AND status IN ('approved', 'done') AND recorded_at IS NULL",
        [m.order_id]
      );
    }
    // found in the Excel: a delivered order becomes Recorded by itself (one already recorded by the accountant stays as it is)
    if (rowCount) await recordOrder(client, m.order_id, { reason: `Recorded: found in the Excel (order ${m.erp_order_id})` });
  }

  const { rows: pays } = await client.query(
    `WITH erp AS (
       SELECT erp_customer_id, cashflow_date AS d, ROUND(amount_amd) AS amount,
              erp_customer_id || '|' || cashflow_date::text || '|' || ROUND(amount_amd)::text AS key, COUNT(*)::int AS n
       FROM erp_cashflow_lines WHERE amount_amd > 0
       GROUP BY erp_customer_id, cashflow_date, ROUND(amount_amd)
     ), free AS (
       SELECT erp.*, erp.n - (SELECT COUNT(*) FROM payments u WHERE u.erp_match_key = erp.key)::int AS left_n FROM erp
     )
     SELECT p.id AS payment_id, f.key, ABS(f.d - ${YEREVAN_DAY.replace("%s", "p.payment_date")}) AS gap, f.left_n
     FROM payments p
     JOIN free f ON f.erp_customer_id = p.erp_customer_id_snapshot
      AND f.amount = ROUND(p.amount_amd)
      AND f.d BETWEEN ${YEREVAN_DAY.replace("%s", "p.payment_date")} - ${EXCEL_MATCH_DAYS} AND ${YEREVAN_DAY.replace("%s", "p.payment_date")} + ${EXCEL_MATCH_DAYS}
     -- approved ones only: a pending payment is matched (and approved) by autoApprovePaymentsFromErp with its own rules (2026-11-14)
     WHERE p.status = 'approved' AND p.erp_match_key IS NULL AND f.left_n > 0
     ORDER BY gap, p.id`
  );
  const left = new Map();
  const done = new Set();
  let paymentsMarked = 0;
  for (const m of pays) {
    if (done.has(m.payment_id)) continue;
    const remaining = left.has(m.key) ? left.get(m.key) : m.left_n;
    if (remaining <= 0) continue;
    const { rowCount } = await client.query("UPDATE payments SET erp_match_key = $2 WHERE id = $1 AND erp_match_key IS NULL", [m.payment_id, m.key]);
    if (!rowCount) continue;
    left.set(m.key, remaining - 1);
    done.add(m.payment_id);
    paymentsMarked += 1;
  }
  return { orders: orders.length, payments: paymentsMarked };
}
