// Payments Collection & Approval workflow. See migrations/046_payments.sql
// for the business definition: a Sales Manager submits an immutable record
// of money received; an Accountant (or CEO/admin) reviews it against the
// accounting books they maintain separately and APPROVEs (confirms
// receipt/reconciliation) or REJECTs it with a reason. APPROVED is the
// only status that represents confirmed, reconciled collection -- reports
// and Team Performance must never treat PENDING as collected.
import { exactIdOrAmountSql } from "../../shared/searchQuery.js";
import { ownerOn, repOfCustomer } from "../../customers/owner.js";
import { Router } from "express";
import { autoCompleteCollectionTasks } from "../../team/taskAutoComplete.js";
import { inTransaction, pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { canRecordPayments, canReviewPayments, canSubmitPaymentsForOthers, seesAllPayments, canDeletePayments, PAYMENT_NOTIFY_ROLES } from "../../shared/roles.js";
import { approvalBlock, approverTakesCash, getAccountantDirectApproval, cashDecisionBlock, mayRejectPayment, mayReopenPayment } from "../cashRoute.js";
import { CASH_PLACE_SELECT, CASH_PLACE_JOINS, CASH_PLACE_SQL, RECEIVED_TODAY_SQL, addCashPlace } from "../cashPlaceSql.js";
import { CASH_PLACES } from "../../shared/cashPlace.js";
import { CASH_IN_HAND_SQL, CASH_COUNTED_SQL } from "../cashCustody.js";
import { notifyUser } from "../../shared/notifications.js";
import { notifyApprovers, notifyDecisionOf, amdText } from "../../system/requests/notify.js";
import { IN_EXCEL_SQL, DAYS_OLD_SQL, EXCEL_MISSING_SQL } from "../paymentExcelMatch.js";
import fs from "node:fs";
import { photoUpload, uploadDirPath } from "../../shared/upload.js";
import { matchesDeclaredImageType } from "../../utils/imageSniff.js";
import { warmUploadCopies } from "../../utils/imageThumbs.js";
import { createPaymentSlip, saveOwnSignature } from "../../orders/signedActs.js";
import { takeBackSourcePoints } from "../../bonus/bonusSourceIngest.js";
import { ensurePaymentCashRow, dropPaymentCashRow, PaymentCheckError, takeBackInCashflow, waitingForCashflowSql } from "../paymentCashRow.js";
import { moveRecordedCash } from "../deskMoves.js";
import { EXPENSE_RECORDED_SQL } from "../expenseRecording.js";
import { RECORDED_SELECT, RECORDED_SQL, recordPayment, recordingOf, unrecordPayment, unrecordPreview } from "../paymentRecording.js";
import { afterLedgerChange } from "../ledgerIncome.js";
import { CorrectionError, correctOwnAmount, ownAmountBlock, OWN_AMOUNT_SELECT } from "../handoffCorrections.js";
import { cashDesk, HISTORY_MAX, HISTORY_PAGE, maySeeDesk } from "../cashDesk.js";
import { holderCondition, holderOrderBy, holderTotalsSql, ownPaymentsSql, wallets } from "../wallets.js";
import { CUSTOMER_NOT_ASSIGNED } from "../../customers/customerAccess.js";
import { plainId } from "../../shared/ids.js";
import { latePaymentFor, lateMoneyLine, repStanding, sendPushes, settleRefusal, takeOfficePayment, tellMoneyRefused } from "../lateMoney.js";
import { canSeeHandoff } from "./cashHandoffs.js";
import { hyName } from "../../team/peopleNames.js";

export const paymentsRouter = Router();
paymentsRouter.use(requireAuth);

const PAGE_SIZE = 30;

const MAX_AMOUNT = 100000000000; // matches the DB CHECK constraint

// The Add Payment form's manager picker (for roles that can submit on
// someone else's behalf) needs the list of sales managers, but GET
// /api/users is admin-only -- a Director/Accountant/CEO submitting for
// another manager still isn't an admin, so this is scoped narrowly to
// exactly the fields the picker needs, gated by the same permission as
// submitting itself.
paymentsRouter.get("/eligible-managers", async (req, res) => {
  if (!canSubmitPaymentsForOthers(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    "SELECT id, name, position FROM users WHERE role = 'sales_manager' AND status = 'active' ORDER BY name"
  );
  res.json(rows);
});

// The sales manager a customer's payment belongs to by default (owner, 2026-12-30: filled in by itself, can be changed): the rep of the
// customer (customers/owner.js), else the rep of its direction. { id: null } = nobody, or a login that is no active sales manager.
paymentsRouter.get("/manager-of/:customerId", async (req, res) => {
  if (!canSubmitPaymentsForOthers(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const customerId = Number(req.params.customerId);
  if (!Number.isInteger(customerId) || customerId <= 0 || customerId > 2147483647) return res.status(400).json({ error: "Invalid customer id" });
  const candidates = [await repOfCustomer(pool, customerId), await ownerOn(pool, customerId)].filter(Boolean);
  const { rows } = await pool.query("SELECT id FROM users WHERE id = ANY($1::int[]) AND role = 'sales_manager' AND status = 'active'", [candidates]);
  res.json({ id: candidates.find((id) => rows.some((r) => r.id === id)) ?? null });
});

async function loadPaymentRow(id) {
  const { rows } = await pool.query(
    `SELECT p.*, sm.name AS current_sales_manager_name, cb.name AS created_by_name,
            ab.name AS approved_by_name, rb.name AS rejected_by_name,
            ch.name AS current_holder_name,
            pending_to.name AS pending_handoff_to_name, ${CASH_PLACE_SELECT}, ${OWN_AMOUNT_SELECT}, ${RECORDED_SQL} AS recorded,
            COALESCE(c.name, p.customer_name_snapshot) AS customer_name_snapshot,
            ${IN_EXCEL_SQL} AS in_excel, ${DAYS_OLD_SQL}::int AS days_old, ${CASH_COUNTED_SQL} AS cash_counted,
            GREATEST(0, (p.created_at AT TIME ZONE 'Asia/Yerevan')::date - (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date)::int AS days_back
     FROM payments p
     JOIN users sm ON sm.id = p.sales_manager_id
     JOIN users cb ON cb.id = p.created_by
     LEFT JOIN users ab ON ab.id = p.approved_by
     LEFT JOIN users rb ON rb.id = p.rejected_by
     LEFT JOIN users ch ON ch.id = p.current_holder_id
     LEFT JOIN cash_handoffs h ON h.id = p.pending_handoff_id
     LEFT JOIN users pending_to ON pending_to.id = h.to_user_id
     LEFT JOIN customers c ON c.id = p.customer_id
     ${CASH_PLACE_JOINS}
     WHERE p.id = $1`,
    [id]
  );
  return rows[0] ? addCashPlace(rows[0]) : rows[0];
}

export function canSeePayment(user, payment) {
  if (seesAllPayments(user.role)) return true;
  return payment.sales_manager_id === user.id || payment.current_holder_id === user.id;
}

// Amount/customer/manager/day duplicate check -- a same-shape submission
// within a short window is flagged, not blocked (see task spec: "warn, do
// not automatically reject"). The client re-submits with confirm_duplicate
// to push it through anyway.
async function findLikelyDuplicate({ customerId, amount, salesManagerId, paymentDate, db = pool }) {
  const { rows } = await db.query(
    `SELECT id, amount_amd, payment_date, status
     FROM payments
     WHERE customer_id = $1
       AND sales_manager_id = $2
       AND amount_amd = $3
       AND status != 'rejected'
       AND payment_date BETWEEN $4::timestamptz - interval '20 hours' AND $4::timestamptz + interval '20 hours'
     ORDER BY created_at DESC
     LIMIT 1`,
    [customerId, salesManagerId, amount, paymentDate]
  );
  return rows[0] ?? null;
}

// Shared by the manual "Add Payment" submission below and by the checkin
// flow's "payment collected" outcome (see routes/checkins.js) -- both end
// up as an ordinary pending payment an accountant reviews the same way,
// so there's exactly one insert+history+notify path regardless of source.
// client_ref is what makes this idempotent: checkins.js passes a
// deterministic `checkin-<id>` ref, so a retried/duplicate checkin submit
// can never create a second payment for the same collection.
// `db` defaults to the shared pool but accepts a checked-out transaction
// client instead -- callers that need this insert plus a follow-up write
// (e.g. delivery.js's create-payment-from-pod, which also updates
// pod_records.payment_id) can pass their own BEGIN/COMMIT client so the two
// writes commit or roll back together.
// current_holder_id starts as salesManagerId (the $6 reused in the INSERT
// below): whoever the money came from/through is the first custodian in the
// cash chain (migrations/059), including a director who logged a collection
// themselves. Everything after that is moved only by routes/cashHandoffs.js.
// standing: lateMoney.js repStanding, when a rep records it himself (a customer that is not his now is marked for the approver).
// holderId: who physically has the notes when it is not the credited rep -- the driver for money paid at delivery (plan 1.5).
export async function insertPayment({ customer, amount, paymentDate, salesManagerId, manager, note, createdBy, clientRef, holderId = null, standing = null, db = pool }) {
  const salesChannel = manager.role === "sales_manager" ? manager.position || null : null;

  // NOTE: payments has no order_id column -- migrations/050 added one, then
  // 051 (v3 rebuild) explicitly dropped it (delivery-time collection is
  // informational-only on pod_records, never linked into this approval
  // table via a payments.order_id column -- see 051's section 9 and
  // migrations/056, which links the other direction instead: pod_records.
  // payment_id -> payments.id). This INSERT used to still reference the
  // dropped column and 500'd on every call; fixed here.
  const { rows } = await db.query(
    `INSERT INTO payments
       (customer_id, customer_name_snapshot, erp_customer_id_snapshot, amount_amd, payment_date,
        sales_manager_id, sales_manager_name_snapshot, sales_channel, note, status, created_by, client_ref,
        current_holder_id, late, late_rep_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $11, COALESCE($12::int, $6), $13, $14)
     ON CONFLICT (created_by, client_ref) WHERE client_ref IS NOT NULL DO NOTHING
     RETURNING id`,
    [
      customer.id,
      customer.name,
      customer.erp_customer_id || null,
      amount,
      paymentDate,
      salesManagerId,
      manager.name,
      salesChannel,
      note || null,
      createdBy,
      clientRef || null,
      holderId,
      Boolean(standing?.late),
      standing?.repName ?? null,
    ]
  );

  let paymentId = rows[0]?.id;
  if (!paymentId) {
    // ON CONFLICT DO NOTHING means this exact client_ref already exists
    // (an idempotent retry) -- return the existing payment's id, no new
    // history row or notification.
    const existing = await db.query("SELECT id FROM payments WHERE created_by = $1 AND client_ref = $2", [createdBy, clientRef]);
    return existing.rows[0]?.id ?? null;
  }

  await db.query(
    `INSERT INTO payment_status_history (payment_id, old_status, new_status, reason, changed_by)
     VALUES ($1, NULL, 'pending', 'Submitted', $2)`,
    [paymentId, createdBy]
  );

  // The payment's approvers get a push that opens its request card (owner, 2026-11-08) -- still only the accountant among them
  // (PAYMENT_NOTIFY_ROLES: "CEO should NOT receive automatic payment push notifications"); everyone who may approve it sees it in Requests.
  // The facts are passed in, not read back: this may run inside the caller's transaction (a check-in or a delivery), before it commits.
  notifyApprovers({
    kind: "payment",
    id: paymentId,
    type: "payment_submitted",
    requesterId: createdBy,
    onlyThese: (u) => PAYMENT_NOTIFY_ROLES.includes(u.role),
    lines: [
      `Հաճախորդ՝ ${customer.name}${customer.erp_customer_id ? ` · ID ${customer.erp_customer_id}` : ""}`,
      `Գումար՝ ${amdText(amount)}`,
      `Մենեջեր՝ ${await hyName(manager.name)}${salesChannel ? ` · ${salesChannel}` : ""}`,
      await lateMoneyLine(standing, db),
    ],
  });

  return paymentId;
}

// The "+" sheet can send the customer's proof with the payment (payments redesign, release 3b, owner 2026-11-02: "keep both, upgrade +"):
// a photo of the signed paper slip and / or the customer's signature on the phone, the same as at a check-in. It then arrives as
// multipart (also when it waited in the phone's queue without signal); without proof it stays the old JSON request.
const MAX_SLIP_PHOTOS = 6;
function proofUpload(req, res, next) {
  if (!req.is("multipart/form-data")) return next();
  photoUpload.fields([
    { name: "payment_slip_photos", maxCount: MAX_SLIP_PHOTOS },
    { name: "customer_signature", maxCount: 1 },
    { name: "rep_signature", maxCount: 1 },
  ])(req, res, (err) => (err ? res.status(400).json({ error: err.message }) : next()));
}

class NotHisCustomer extends Error {}

paymentsRouter.post("/", proofUpload, async (req, res) => {
  const { payment_date, note, sales_manager_id, client_ref } = req.body ?? {};
  const customer_id = plainId(req.body?.customer_id); // sent twice, an object, "1_2": no customer (400), not a database error
  // the phone's queued payment sends "amount" (offlineQueue.js paymentForm), the JSON request amount_amd
  const amount_amd = req.body?.amount_amd ?? req.body?.amount;
  // multipart sends every field as text
  const confirm_duplicate = req.body?.confirm_duplicate === true || req.body?.confirm_duplicate === "true";
  const slipFiles = req.files?.payment_slip_photos ?? [];
  const customerSignature = req.files?.customer_signature?.[0] ?? null;
  // the rep's own signature when it was not on his profile yet (signed without signal), as at a check-in
  const repSignature = req.files?.rep_signature?.[0] ?? null;
  const proofFiles = [...slipFiles, ...[customerSignature, repSignature].filter(Boolean)];
  const dropFiles = () => proofFiles.forEach((f) => fs.unlink(f.path, () => {}));
  if (proofFiles.some((f) => !matchesDeclaredImageType(f.path, f.mimetype))) {
    dropFiles();
    return res.status(400).json({ error: "One or more uploaded files are not valid images" });
  }
  // A rep's payment always says how the customer confirmed it (the check-in rule): signed, a photo of the slip, or none.
  const withProof = Boolean(proofFiles.length) || req.user.role === "sales_manager";
  const confirmation = customerSignature ? "signed" : slipFiles.length ? "photo" : "none";

  const amount = Number(amount_amd);
  if (!customer_id || !Number.isFinite(amount) || amount <= 0 || amount >= MAX_AMOUNT) {
    dropFiles();
    return res.status(400).json({ error: "A valid customer and a positive amount are required" });
  }
  const paymentDateObj = payment_date ? new Date(payment_date) : new Date();
  if (Number.isNaN(paymentDateObj.getTime())) {
    dropFiles();
    return res.status(400).json({ error: "Invalid payment date" });
  }
  // Money cannot be collected tomorrow: a date later than tomorrow (Yerevan; a day of slack for a phone in another time zone) is a typo
  // that would put the payment on the wrong day of the cash reports.
  if (paymentDateObj.getTime() > Date.now() + 2 * 86400000) {
    dropFiles();
    return res.status(400).json({ error: "The payment date cannot be in the future", code: "payment_date_future" });
  }

  let salesManagerId = req.user.id;
  if (req.user.role === "sales_manager") {
    // Never allow impersonating another manager, even if the client sends one.
    salesManagerId = req.user.id;
  } else if (sales_manager_id) {
    if (!canSubmitPaymentsForOthers(req.user.role)) {
      dropFiles();
      return res.status(403).json({ error: "Not allowed to submit a payment for another sales manager" });
    }
    salesManagerId = Number(sales_manager_id);
  } else if (!canSubmitPaymentsForOthers(req.user.role)) {
    dropFiles();
    return res.status(403).json({ error: "Not allowed to submit payments" });
  }

  const { rows: managerRows } = await pool.query("SELECT id, name, position, role FROM users WHERE id = $1", [salesManagerId]);
  const manager = managerRows[0];
  if (!manager) {
    dropFiles();
    return res.status(400).json({ error: "Sales manager not found" });
  }

  const { rows: customerRows } = await pool.query(
    "SELECT id, name, erp_customer_id, assigned_manager_id, sales_channel, checkin_for_all FROM customers WHERE id = $1",
    [customer_id]
  );
  const customer = customerRows[0];
  if (!customer) {
    dropFiles();
    return res.status(400).json({ error: "Customer not found" });
  }

  // A rep records money for a customer he reaches, or that was his on the payment's day (../lateMoney.js, the one rule).
  // Refused: the payment stays on the phone with the reason (offlineQueue.js) and the office is told once.
  const standing = await repStanding(req.user, customer, paymentDateObj);
  const item = { user: req.user, customer, amount, day: paymentDateObj, clientRef: client_ref };

  // findLikelyDuplicate() below is a plain SELECT -- on its own, two
  // near-simultaneous submissions of the same customer/manager/amount
  // (two reps' devices both regaining signal at once, say) would both run
  // it before either had committed an INSERT, so both would see "no
  // duplicate yet" and both would go through. An advisory lock keyed on
  // this exact (customer, manager, amount) shape serializes any concurrent
  // request matching it for the rest of this transaction -- the second one
  // blocks here until the first commits or rolls back, then re-runs the
  // check against a database that now actually reflects the first's
  // outcome. This is the database-level backstop behind the existing
  // app-level warn-not-block UX (see findLikelyDuplicate's own comment);
  // an unrelated payment (different customer/manager/amount) never
  // contends for this lock at all.
  const client = await pool.connect();
  let paymentId;
  let refused = false;
  let officeRecorded = false;
  let pushes = [];
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [
      `payment-dup:${customer.id}:${salesManagerId}:${amount}`,
    ]);

    if (client_ref) {
      const { rows: existing } = await client.query(
        "SELECT id FROM payments WHERE created_by = $1 AND client_ref = $2",
        [req.user.id, client_ref]
      );
      if (existing[0]) {
        // Same client retried (e.g. after a flaky connection) -- return
        // the already-created payment instead of creating a second one.
        await client.query("COMMIT");
        dropFiles();
        return res.status(201).json(latePaymentFor(seesAllPayments(req.user.role), await loadPaymentRow(existing[0].id)));
      }
    }

    // after the client_ref check: a resend of a payment that was saved still gets it back when the customer has moved since
    // refused earlier and told to the office: it may have recorded this money by hand since. Then that payment is the answer (the phone's item
    // is done), whether he may record now or not, and whatever confirm_duplicate says
    const office = await takeOfficePayment(client, item);
    if (office) {
      officeRecorded = true;
      paymentId = office.paymentId;
      pushes = office.sent;
    } else if (!standing) throw new NotHisCustomer();

    if (!officeRecorded && !confirm_duplicate) {
      const duplicate = await findLikelyDuplicate({
        customerId: customer.id,
        amount,
        salesManagerId,
        paymentDate: paymentDateObj.toISOString(),
        db: client,
      });
      if (duplicate) {
        await client.query("COMMIT");
        dropFiles();
        return res.status(409).json({
          error: "duplicate_warning",
          message: "Possible duplicate payment",
          similar_payment: duplicate,
        });
      }
    }

    paymentId ??= await insertPayment({
      customer,
      amount,
      paymentDate: paymentDateObj.toISOString(),
      salesManagerId,
      manager,
      note,
      createdBy: req.user.id,
      clientRef: client_ref,
      standing,
      db: client,
    });
    if (!officeRecorded) pushes = await settleRefusal(client, item, paymentId);
    // (the office's own payment gets the customer's proof the phone kept, never "none" over what it has)
    if (withProof && !(officeRecorded && confirmation === "none")) await client.query("UPDATE payments SET customer_confirmation = $2 WHERE id = $1", [paymentId, confirmation]);
    // the paper slip(s): customer documents of the payment (Files > Documents, the Payment slips filter), as at a check-in
    for (const file of slipFiles) {
      await client.query(
        "INSERT INTO customer_files (customer_id, kind, file_path, mime, size_bytes, payment_id, created_by) VALUES ($1, 'payment_slip', $2, $3, $4, $5, $6)",
        [customer.id, file.filename, file.mimetype, file.size, paymentId, req.user.id]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    dropFiles();
    if (!(err instanceof NotHisCustomer)) throw err;
    refused = true;
  } finally {
    client.release();
  }
  if (refused) {
    await tellMoneyRefused({ ...item, source: "payment" });
    return res.status(403).json(CUSTOMER_NOT_ASSIGNED);
  }
  sendPushes(pushes);
  for (const file of slipFiles) warmUploadCopies(uploadDirPath, file.filename, file.mimetype);
  if (repSignature) {
    const { rows: own } = await pool.query("SELECT signature_path FROM users WHERE id = $1", [req.user.id]);
    if (own[0]?.signature_path) fs.unlink(repSignature.path, () => {});
    else await saveOwnSignature(req.user.id, repSignature);
  }
  // signed on the phone: the payment slip PDF, signed by the customer (the same document as a check-in payment makes)
  if (customerSignature) {
    try {
      await createPaymentSlip({ paymentId, customerId: customer.id, amountAmd: amount, paidAt: paymentDateObj, customerSignaturePath: customerSignature.filename, signerId: req.user.id, hideBalance: standing?.late !== false });
    } catch (err) {
      console.error("Payment slip PDF failed:", err);
    }
  }

  // A payment the accountant or the admin records themselves needs nobody's approval (owner, 2026-11-20: yes, for those two only).
  // It goes through the same approveOnePayment as the Approve button: approved in their name, the cash lands in their hands, history
  // written. The CEO's own entry waits like anybody's (he may approve it with one tap): entered for a rep, the notes are still with
  // that rep, and approving at once would take them out of his hand-over. If it cannot be approved, the payment simply stays pending.
  if (req.user.role === "admin" || req.user.role === "accountant") {
    try {
      await approveOnePayment(paymentId, req.user, { loadRow: false });
    } catch (err) {
      console.error("Own payment approval failed (stays pending):", err.message);
    }
  }
  const payment = latePaymentFor(seesAllPayments(req.user.role), await loadPaymentRow(paymentId));
  res.status(201).json(officeRecorded ? { ...payment, office_recorded: true } : payment);

  // A recorded payment closes the customer's "collect the debt" task (taskAutoComplete.js).
  autoCompleteCollectionTasks({ customerId: customer.id, actorId: req.user.id, amountAmd: amount }).catch((err) => console.error("Task auto-complete failed:", err.message));
});

// What waits for review: how many, how much money, and how long the oldest has waited (the number that decides what to do first).
// Older clients read only `count`.
paymentsRouter.get("/pending-count", async (req, res) => {
  const own = !seesAllPayments(req.user.role);
  const { rows } = await pool.query(
    `SELECT count(*)::int AS count, COALESCE(sum(amount_amd), 0)::float8 AS total_amd,
            COALESCE(max((now() AT TIME ZONE 'Asia/Yerevan')::date - (payment_date AT TIME ZONE 'Asia/Yerevan')::date), 0)::int AS oldest_days
     FROM payments WHERE status = 'pending' ${own ? "AND sales_manager_id = $1" : ""}`,
    own ? [req.user.id] : []
  );
  res.json(rows[0]);
});

// The cards on top of the Payments screen: how much cash each person holds now, what is on its way to him, and the office (money/wallets.js)
paymentsRouter.get("/wallets", async (req, res) => res.json(await wallets(req.user)));
// ... and the hand-overs behind one card: what waits, what was returned, what was done (money/cashDesk.js). ?take= = how many finished ones
paymentsRouter.get("/wallets/:holder", async (req, res) => {
  const { holder } = req.params;
  const id = Number(holder);
  if (holder !== "office" && !(Number.isInteger(id) && id >= 0 && id <= 2147483647)) return res.status(400).json({ error: "Unknown holder" });
  if (!maySeeDesk(req.user, holder)) return res.status(403).json({ error: "Not allowed" });
  const take = Math.min(HISTORY_MAX, Math.max(HISTORY_PAGE, Math.trunc(Number(req.query.take)) || 0));
  res.json(await cashDesk(holder === "office" ? holder : id, { take }));
});

paymentsRouter.get("/", async (req, res) => {
  const { status, sales_channel, sales_manager_id, customer_id, month, from, to, q, sort, order, offset, excel, confirmation, place, received, waiting, recorded, holder, rejected } = req.query;

  const conditions = [];
  const params = [];

  if (!seesAllPayments(req.user.role)) {
    params.push(req.user.id);
    conditions.push(ownPaymentsSql(`$${params.length}`));
  } else if (sales_manager_id) {
    params.push(sales_manager_id);
    conditions.push(`p.sales_manager_id = $${params.length}`);
  }

  // place = where the cash is now (the Cash screen's tiles): the three "still on its way" places count what the hand-over lists count
  if (place) {
    if (!CASH_PLACES.includes(place)) return res.status(400).json({ error: "Unknown place" });
    params.push(place);
    conditions.push(`${CASH_PLACE_SQL} = $${params.length}${place === "office" || place === "rejected" ? "" : ` AND ${CASH_IN_HAND_SQL}`}`);
  }
  // holder = a card of the Payments screen: a person's cash (and what is on its way to him), or the office
  if (holder !== undefined) {
    const condition = holderCondition(holder, params, { ownPeriod: Boolean(month || from || to || q || excel) });
    if (!condition) return res.status(400).json({ error: "Unknown holder" });
    conditions.push(condition);
  }
  // rejected=0: without the refused ones (nobody holds that money)
  if (rejected === "0") conditions.push("p.status <> 'rejected'");
  if (status) {
    params.push(status);
    conditions.push(`p.status = $${params.length}`);
  }
  if (sales_channel) {
    params.push(sales_channel);
    conditions.push(`p.sales_channel = $${params.length}`);
  }
  // received=today: the payments whose cash a person received today (the Cash screen's "received at the office today")
  if (received === "today") conditions.push(RECEIVED_TODAY_SQL);
  // "Not in Excel": recorded in the app, older than the grace days, and the workbook still shows nothing like it.
  if (excel === "missing") {
    conditions.push(EXCEL_MISSING_SQL);
  }
  // "Not in Cashflow" (plan X5a, Home's tile while the Excel is stopped): waiting for approval, or approved and held on "Check with Cashflow"
  if (waiting === "1") conditions.push(waitingForCashflowSql("p"));
  // in Cashflow (or in the old Excel), or not yet: the "Not recorded" filter
  if (recorded === "no") conditions.push(`p.status <> 'rejected' AND NOT ${RECORDED_SQL}`);
  if (recorded === "yes") conditions.push(RECORDED_SQL);
  // How the customer confirmed money collected at a visit (migration 163): signed / photo / none (saved after the warning, unconfirmed).
  if (["signed", "photo", "none"].includes(confirmation)) {
    params.push(confirmation);
    conditions.push(`p.customer_confirmation = $${params.length}`);
  }
  if (customer_id) {
    params.push(customer_id);
    conditions.push(`p.customer_id = $${params.length}`);
  }
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    params.push(`${month}-01`);
    conditions.push(`date_trunc('month', p.payment_date AT TIME ZONE 'Asia/Yerevan') = $${params.length}::date`);
  }
  if (from) {
    params.push(from);
    conditions.push(`p.payment_date >= ($${params.length}::date::timestamp AT TIME ZONE 'Asia/Yerevan')`); // the day as people here count it, not UTC's
  }
  if (to) {
    params.push(to);
    // Not "<=" -- payment_date is a timestamptz, and $N is a bare date
    // (e.g. "2026-09-12"), so "<=" casts to that day's midnight and
    // excludes every payment from later the same day -- i.e. the "Today"
    // quick filter (from=to=today) matched nothing made after 00:00. Same
    // exclusive-upper-bound pattern already used for date ranges in
    // checkins.js/exports.js.
    conditions.push(`p.payment_date < (($${params.length}::date + 1)::timestamp AT TIME ZONE 'Asia/Yerevan')`);
  }
  // a 5-digit search is the customer's ERP ID or the amount, exactly (shared/searchQuery.js, owner 2026-12-13): never a payment number,
  // a bigger amount or a note that merely contains the digits
  const idOrAmount = exactIdOrAmountSql(q, params, {
    erpIdSql: "(btrim(p.erp_customer_id_snapshot) = ?ID OR p.customer_id IN (SELECT id FROM customers WHERE btrim(erp_customer_id) = ?ID))",
    amountSql: "p.amount_amd",
  });
  if (idOrAmount) {
    conditions.push(idOrAmount);
  } else if (q) {
    params.push(`%${q}%`);
    const qi = params.length;
    params.push(String(q));
    const qi2 = params.length;
    conditions.push(
      `(p.customer_name_snapshot ILIKE $${qi} OR p.erp_customer_id_snapshot ILIKE $${qi} OR p.sales_manager_name_snapshot ILIKE $${qi} OR p.note ILIKE $${qi} OR p.id::text = $${qi2})`
    );
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ") || "TRUE"}` : "";
  // Default: Sales Channel then newest-first within each channel (per spec).
  // A manager only ever sees their own single channel, so channel grouping
  // is a no-op for them -- date-only sort reads identically either way.
  // order=asc reverses the payment_date direction either way (oldest
  // first), same "tap the active sort option again" convention as every
  // other list's sort menu -- the channel grouping itself has no
  // direction of its own to reverse, so it's untouched by this.
  const dateDir = order === "asc" ? "ASC" : "DESC";
  const orderBy = sort === "date" ? `p.payment_date ${dateDir}` : sort === "holder" ? holderOrderBy(dateDir) : `p.sales_channel NULLS LAST, p.payment_date ${dateDir}`;
  const offsetNum = Math.max(0, Number(offset) || 0);

  // How many payments and how much money the WHOLE filtered list holds, by direction: the screen adds up only the rows it has loaded, so
  // its headings showed the first page's sum as if it were everything (owner, 2026-12-27). First page only; the next pages keep it.
  const totalsQuery = offsetNum
    ? null
    : sort === "holder"
    ? pool.query(holderTotalsSql(where), [...params])
    : pool.query(
        `SELECT p.sales_channel, count(*)::int AS count, COALESCE(sum(p.amount_amd), 0)::float8 AS amd
         FROM payments p LEFT JOIN customers c ON c.id = p.customer_id ${CASH_PLACE_JOINS} ${where} GROUP BY p.sales_channel`,
        [...params]
      );
  params.push(PAGE_SIZE + 1, offsetNum);
  const rowsQuery = pool.query(
    `SELECT p.*, ch.name AS current_holder_name, ${CASH_PLACE_SELECT}, COALESCE(c.name, p.customer_name_snapshot) AS customer_name_snapshot,
            ${IN_EXCEL_SQL} AS in_excel, ${RECORDED_SELECT}, ${DAYS_OLD_SQL}::int AS days_old,
            GREATEST(0, (p.created_at AT TIME ZONE 'Asia/Yerevan')::date - (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date)::int AS days_back
     FROM payments p
     LEFT JOIN customers c ON c.id = p.customer_id
     LEFT JOIN users ch ON ch.id = p.current_holder_id
     ${CASH_PLACE_JOINS}
     ${where}
     ORDER BY ${orderBy}
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const [{ rows }, totals] = await Promise.all([rowsQuery, totalsQuery]);
  // can_approve: the screen offers Approve only where the server would accept it (cashRoute.js)
  const accountantDirect = await getAccountantDirectApproval();
  for (const row of rows) {
    row.can_approve = !approvalBlock(row, req.user, { accountantDirect });
    addCashPlace(row); // where the cash is now: the one mark every screen draws
  }
  const seesAll = seesAllPayments(req.user.role);
  res.json({ rows: rows.slice(0, PAGE_SIZE).map((p) => latePaymentFor(seesAll, p)), has_more: rows.length > PAGE_SIZE, ...(totals ? { totals: totals.rows } : {}) });
});

// How many wait on each tab of the Recording page: delivered orders, payments and expenses not in the books yet.
paymentsRouter.get("/unrecorded-counts", async (req, res) => {
  if (!canRecordPayments(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const n = async (sql) => (await pool.query(`SELECT count(*)::int AS n FROM ${sql}`)).rows[0].n;
  const [orders, payments, expenses] = await Promise.all([n("orders WHERE status = 'delivered'"), n(`payments p WHERE p.status <> 'rejected' AND NOT ${RECORDED_SQL}`), n(`cash_expenses ce WHERE NOT ${EXPENSE_RECORDED_SQL}`)]);
  res.json({ orders, payments, expenses });
});

paymentsRouter.get("/:id", async (req, res) => {
  const payment = await loadPaymentRow(req.params.id);
  if (!payment) return res.status(404).json({ error: "Payment not found" });
  if (!canSeePayment(req.user, payment)) return res.status(403).json({ error: "Not allowed to view this payment" });

  const { rows: history } = await pool.query(
    `SELECT h.*, u.name AS changed_by_name
     FROM payment_status_history h
     LEFT JOIN users u ON u.id = h.changed_by
     WHERE h.payment_id = $1
     ORDER BY h.changed_at ASC`,
    [req.params.id]
  );
  const can_approve = !approvalBlock(payment, req.user, { accountantDirect: await getAccountantDirectApproval() });
  // "Open the hand-over" only for the people who may see it: a rep's cash going on from the director to the accountant is not his hand-over
  let can_open_handoff = false;
  if (payment.pending_handoff_id) {
    const { rows: [handoff] } = await pool.query("SELECT from_user_id, to_user_id, submitted_by FROM cash_handoffs WHERE id = $1", [payment.pending_handoff_id]);
    can_open_handoff = Boolean(handoff) && canSeeHandoff(req.user, handoff);
  }
  // Reject / Reopen are offered only where the server accepts them (cashRoute.js cashDecisionBlock: counted cash -> admin / CEO)
  const recording = await recordingOf(pool, payment, canRecordPayments(req.user.role));
  res.json({ ...latePaymentFor(seesAllPayments(req.user.role), payment), ...recording, history, can_open_handoff, can_approve, can_reject: mayRejectPayment(payment, req.user), can_reopen: mayReopenPayment(payment, req.user), can_correct_amount: !ownAmountBlock(payment, req.user) });
});

// --- The Approve button and the cash route ---
// A payment becomes 'approved' when its hand-over reaches the accountant (routes/cashHandoffs.js). Approving here is the other way in, and
// money/cashRoute.js approvalBlock is the one rule for it (owner, 2026-11-23, one route): never while a hand-over is waiting, admin and
// the CEO always, the accountant only her own entries (or all, when App configuration switches that back on), anybody who reviews
// payments once the cash is with an accountant.
async function holderRoleOf(payment, db = pool) {
  if (!payment.current_holder_id) return null;
  const { rows } = await db.query("SELECT role FROM users WHERE id = $1", [payment.current_holder_id]);
  return rows[0]?.role ?? null;
}

// Approves ONE pending payment, in its own transaction: the same checks for a single tap and for "approve the selected" (owner,
// 2026-11-13: approve one by one OR several at once). Returns { row } or { status, error }.
// `shown`: the amount on the approver's screen (an older app sends none). Its collector may correct it meanwhile: never approve a sum nobody saw.
async function approveOnePayment(id, user, { loadRow = true, shown = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // FOR UPDATE closes the race with a concurrent approve/reject/
    // return-to-pending on the same row: the loser blocks here, then finds
    // status already changed by the winner and bails out cleanly instead of
    // overwriting it (see the approve+reject race that corrupted payment
    // status and duplicated payment_status_history rows).
    const { rows } = await client.query("SELECT * FROM payments WHERE id = $1 FOR UPDATE", [id]);
    const payment = rows[0];
    if (!payment) {
      await client.query("ROLLBACK");
      return { status: 404, error: "Payment not found" };
    }
    if (Number.isFinite(shown) && Math.round(shown) !== Math.round(Number(payment.amount_amd))) {
      await client.query("ROLLBACK");
      return { status: 409, error: `The amount was corrected to ${amdText(payment.amount_amd)}: look at the payment again`, code: "changed" };
    }
    payment.holder_role = await holderRoleOf(payment, client);
    const blocked = approvalBlock(payment, user, { accountantDirect: await getAccountantDirectApproval(client) });
    if (blocked) {
      await client.query("ROLLBACK");
      return { status: 409, error: blocked };
    }

    // Approving cash that never reached an accountant means the approver received it (payments redesign, release 3): it lands in
    // their hands, instead of the rep keeping it on paper forever.
    await client.query(
      `UPDATE payments SET status = 'approved', approved_by = $1, approved_at = now(),
              rejected_by = NULL, rejected_at = NULL, rejection_reason = NULL,
              current_holder_id = CASE WHEN $3 THEN $1 ELSE current_holder_id END
       WHERE id = $2`,
      [user.id, id, approverTakesCash(payment, user)]
    );
    if (approverTakesCash(payment, user)) await moveRecordedCash(client, { paymentIds: [payment.id], toUserId: user.id, actorId: user.id }); // recorded already: its money changes desk with it
    await client.query(
      `INSERT INTO payment_status_history (payment_id, old_status, new_status, reason, changed_by)
       VALUES ($1, 'pending', 'approved', 'Approved', $2)`,
      [id, user.id]
    );
    // plan X2: the accountant's Cashflow row of the payment, in the same transaction, whoever approves (after the Excel stop only)
    await ensurePaymentCashRow(client, id, user.id);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  notifyDecisionOf("payment", Number(id), { deciderId: user.id, approved: true });
  afterLedgerChange(); // the books track sees the payment's Cashflow row at once (plan X2)
  return { row: loadRow ? await loadPaymentRow(id) : null };
}

paymentsRouter.post("/:id/approve", async (req, res) => {
  if (!canReviewPayments(req.user.role)) return res.status(403).json({ error: "Not allowed to approve payments" });
  const result = await approveOnePayment(Number(req.params.id), req.user, { shown: req.body?.amount });
  if (result.error) return res.status(result.status).json({ error: result.error, code: result.code });
  res.json(result.row);
});

// POST /approve-many { ids: [...], amounts: { id: shown amount } } -- the selected payments, each approved on its own (one that cannot be approved never blocks the
// others), in the order sent. Answers which were approved and why the others were not.
const APPROVE_MANY_MAX = 200;
paymentsRouter.post("/approve-many", async (req, res) => {
  if (!canReviewPayments(req.user.role)) return res.status(403).json({ error: "Not allowed to approve payments" });
  const raw = req.body?.ids;
  if (!Array.isArray(raw) || !raw.length) return res.status(400).json({ error: "Select at least one payment" });
  const ids = [...new Set(raw.map(Number))];
  if (ids.some((n) => !Number.isInteger(n) || n <= 0 || n > 2147483647)) return res.status(400).json({ error: "Invalid payment id" });
  if (ids.length > APPROVE_MANY_MAX) return res.status(400).json({ error: `At most ${APPROVE_MANY_MAX} payments at once` });
  const approved = [];
  const failed = [];
  for (const id of ids) {
    // an unexpected error on one payment (its own transaction is rolled back) is reported for it; the ones already approved stay
    // approved and the answer says so, instead of a bare 500 after half the batch
    try {
      const result = await approveOnePayment(id, req.user, { loadRow: false, shown: req.body?.amounts?.[id] });
      if (result.error) failed.push({ id, error: result.error });
      else approved.push(id);
    } catch (err) {
      console.error(`approve-many: payment ${id}:`, err.message);
      failed.push({ id, error: "Could not be approved, try again" });
    }
  }
  res.json({ approved, failed });
});

// One payment, locked, with cash_counted (cashCustody.js): the facts the reject / reopen rule needs. Inside the caller's transaction.
async function lockForDecision(client, id) {
  const { rows } = await client.query(
    `SELECT p.*, ${CASH_COUNTED_SQL} AS cash_counted, h.name AS holder_name FROM payments p LEFT JOIN users h ON h.id = p.current_holder_id
     WHERE p.id = $1 FOR UPDATE OF p`,
    [id]
  );
  return rows[0] ?? null;
}
// Counted cash rejected or reopened (improvement plan 0.16): the owner's side (admin, CEO) and whoever holds the cash hear it at once.
async function notifyCountedDecision(payment, user, { reopened, reason }) {
  try {
    const { rows } = await pool.query("SELECT id FROM users WHERE role IN ('admin', 'ceo') AND status = 'active'");
    const to = new Set(rows.map((r) => r.id));
    if (payment.current_holder_id) to.add(payment.current_holder_id);
    if (reopened) to.add(payment.sales_manager_id); // a reject already tells the collector (notifyDecisionOf); a reopen did not
    to.delete(user.id);
    if (!to.size) console.warn(`Counted-cash ${reopened ? "reopen" : "reject"} of payment ${payment.id}: nobody else to notify`);
    const { rows: [me] } = await pool.query("SELECT name FROM users WHERE id = $1", [user.id]);
    const title = `${reopened ? "Հաշված կանխիկը վերաբացվեց" : "Հաշված կանխիկը մերժվեց"}՝ ${amdText(payment.amount_amd)}`;
    const body = [payment.customer_name_snapshot, `${payment.sales_manager_name_snapshot}${payment.holder_name ? ` → ${payment.holder_name}` : ""}`, `${me?.name ?? ""}: ${reason}`].join("\n");
    for (const id of to) await notifyUser(id, "fraud_alert", { title, body, url: `/#/payments/${payment.id}` }).catch(() => {});
  } catch (err) {
    console.error("Counted-cash notification failed:", err.message);
  }
}

// ---- Record in Cashflow / take out of Cashflow (paymentRecording.js; owner, 2026-12-28) ----
const mayRecord = (req, res, next) => (canRecordPayments(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));
const paymentIdOf = (v) => (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) <= 2147483647 ? Number(v) : 0);
const refusal = (err) => {
  if (!(err instanceof PaymentCheckError)) throw err;
  return { status: err.status, error: err.message, code: err.code, ...(err.rows ? { rows: err.rows, excel: err.excel ?? [] } : {}) };
};

// Body { ids: [...] }: each on its own, one that cannot be recorded never stops the others. For ONE payment also { answer: 'add_row' |
// 'in_cashflow', row_ids } -- what the other rows of the customer around that day are (the answer to code "held").
paymentsRouter.post("/record", mayRecord, async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(paymentIdOf))].filter(Boolean).sort((a, b) => a - b);
  if (!ids.length || ids.length > APPROVE_MANY_MAX) return res.status(400).json({ error: `Choose 1 to ${APPROVE_MANY_MAX} payments` });
  const answer = ids.length === 1 && ["add_row", "in_cashflow"].includes(req.body?.answer) ? req.body.answer : null;
  const recorded = [];
  const failed = [];
  for (const id of ids) {
    try {
      const done = await inTransaction((db) => recordPayment(db, { paymentId: id, userId: req.user.id, answer, rowIds: req.body?.row_ids }));
      recorded.push({ id, ...done });
    } catch (err) {
      if (!(err instanceof PaymentCheckError)) console.error(`Recording payment ${id} failed:`, err.message);
      failed.push({ id, ...(err instanceof PaymentCheckError ? refusal(err) : { status: 500, error: "Could not be recorded, try again" }) });
    }
  }
  if (recorded.length) afterLedgerChange();
  if (ids.length === 1 && failed.length) return res.status(failed[0].status).json(failed[0]);
  res.json({ recorded, failed });
});

paymentsRouter.get("/:id/unrecord", mayRecord, async (req, res) => {
  try {
    res.json(await unrecordPreview(pool, paymentIdOf(req.params.id)));
  } catch (err) {
    const { status, ...body } = refusal(err);
    res.status(status).json(body);
  }
});

// Body { reason, amount: the amount the warning showed }
paymentsRouter.post("/:id/unrecord", mayRecord, async (req, res) => {
  try {
    const done = await inTransaction((db) => unrecordPayment(db, { paymentId: paymentIdOf(req.params.id), userId: req.user.id, reason: req.body?.reason, amount: req.body?.amount ?? null }));
    afterLedgerChange();
    res.json({ ok: true, ...done });
  } catch (err) {
    const { status, ...body } = refusal(err);
    res.status(status).json(body);
  }
});

// Body: { amount, reason } -- the real amount, while the cash is still with the person who collected it (handoffCorrections.js ownAmountBlock)
paymentsRouter.post("/:id/amount", async (req, res) => {
  const reason = String(req.body?.reason ?? "").trim().slice(0, 300);
  if (reason.length < 3) return res.status(400).json({ error: "Write why it is corrected", code: "reason_required" });
  const id = Number(req.params.id);
  const amount = Number(req.body?.amount);
  let done;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    done = await correctOwnAmount(client, { paymentId: Number.isSafeInteger(id) ? id : 0, amount, reason, user: req.user });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (err instanceof CorrectionError) return res.status(err.status).json({ error: err.message, code: err.code });
    throw err;
  } finally {
    client.release();
  }
  afterLedgerChange();
  res.json(await loadPaymentRow(id));
  tellAmountCorrected(req.user, done, amount, reason).catch((err) => console.error("Amount correction notice failed:", err.message));
});

// Management always hears it (cash in somebody's pocket became another sum), the collector when it was not him, and the accountants when the
// Excel holds the old amount.
async function tellAmountCorrected(user, { payment, old, inExcel }, amount, reason) {
  const { rows } = await pool.query("SELECT id FROM users WHERE status = 'active' AND (role IN ('admin', 'ceo') OR ($1 AND role = 'accountant'))", [inExcel]);
  // whoever holds the notes too: a driver's cash in hand became another sum
  const to = new Set([...rows.map((r) => r.id), payment.sales_manager_id, payment.current_holder_id].filter(Boolean));
  to.delete(user.id);
  const { rows: [me] } = await pool.query("SELECT name FROM users WHERE id = $1", [user.id]);
  const signed = payment.customer_confirmation === "signed" || payment.customer_confirmation === "photo";
  const body = [payment.customer_name_snapshot, `${me?.name ?? ""}: ${reason}`, signed ? "Հաճախորդի հաստատած թղթում հին գումարն է" : null, inExcel ? "Excel-ում էլ է պետք ուղղել" : null].filter(Boolean).join("\n");
  for (const id of to) await notifyUser(id, "fraud_alert", { title: `Վճարման գումարը ուղղվեց՝ ${amdText(old)} → ${amdText(amount)}`, body, url: `/#/payments/${payment.id}` }).catch(() => {});
}

paymentsRouter.post("/:id/reject", async (req, res) => {
  if (!canReviewPayments(req.user.role)) return res.status(403).json({ error: "Not allowed to reject payments" });
  const { reason } = req.body ?? {};
  if (!reason || !String(reason).trim()) return res.status(400).json({ error: "A rejection reason is required" });

  let payment;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    payment = await lockForDecision(client, req.params.id);
    if (!payment) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Payment not found" });
    }
    if (payment.status !== "pending") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Only a pending payment can be rejected" });
    }
    // Only the in-flight freeze applies here, not the "must have reached an
    // accountant" rule: rejecting a payment means "this collection record is
    // wrong", which a reviewer may need to do while the cash is still
    // travelling. Rejecting also takes it out of the chain -- it stops being
    // available to hand off, since only 'pending' rows are.
    if (payment.pending_handoff_id) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This payment is part of a cash handoff awaiting confirmation -- resolve that handoff first" });
    }
    const blocked = cashDecisionBlock(payment, req.user);
    if (blocked) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: blocked, code: "counted_needs_management" });
    }
    if (payment.cash_counted && String(reason).trim().length < 3) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Write why counted cash is rejected", code: "reason_required" });
    }

    await client.query(
      `UPDATE payments SET status = 'rejected', rejected_by = $1, rejected_at = now(), rejection_reason = $2
       WHERE id = $3`,
      [req.user.id, String(reason).trim(), req.params.id]
    );
    await client.query(
      `INSERT INTO payment_status_history (payment_id, old_status, new_status, reason, changed_by)
       VALUES ($1, 'pending', 'rejected', $2, $3)`,
      [req.params.id, String(reason).trim(), req.user.id]
    );
    // a pending payment has no Cashflow row; one left from an earlier approval goes with it (plan X2)
    await dropPaymentCashRow(client, payment.id, req.user.id, String(reason).trim());
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  res.json(await loadPaymentRow(req.params.id));
  notifyDecisionOf("payment", Number(req.params.id), { deciderId: req.user.id, approved: false, reason: String(reason).trim() });
  if (payment.cash_counted) notifyCountedDecision(payment, req.user, { reopened: false, reason: String(reason).trim() });
});

// Reversal is deliberately not reachable from the list row -- see task
// spec item 26/41: an already-resolved payment can only be reopened from
// its own detail view, with a mandatory reason, so it's never a one-tap
// accident.
paymentsRouter.post("/:id/return-to-pending", async (req, res) => {
  if (!canReviewPayments(req.user.role)) return res.status(403).json({ error: "Not allowed to reverse payment status" });
  const { reason } = req.body ?? {};
  if (!reason || !String(reason).trim()) return res.status(400).json({ error: "A reason is required" });

  let payment;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    payment = await lockForDecision(client, req.params.id);
    if (!payment) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Payment not found" });
    }
    if (payment.status === "pending") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Payment is already pending" });
    }
    // reopening counted / received / approved cash is the first step of taking it out of the chain: admin / CEO only (plan 0.16)
    const blocked = cashDecisionBlock(payment, req.user);
    if (blocked) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: blocked, code: "counted_needs_management" });
    }
    if (payment.cash_counted && String(reason).trim().length < 3) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Write why counted cash is reopened", code: "reason_required" });
    }
    // Custody is deliberately left alone -- whoever physically holds the cash
    // still holds it; only the reconciliation status is reopened. If the
    // holder is the accountant, re-approving afterwards passes the gate above.

    const oldStatus = payment.status;
    await client.query(
      `UPDATE payments SET status = 'pending', approved_by = NULL, approved_at = NULL,
              rejected_by = NULL, rejected_at = NULL, rejection_reason = NULL
       WHERE id = $1`,
      [req.params.id]
    );
    await client.query(
      `INSERT INTO payment_status_history (payment_id, old_status, new_status, reason, changed_by)
       VALUES ($1, $2, 'pending', $3, $4)`,
      [req.params.id, oldStatus, String(reason).trim(), req.user.id]
    );
    // plan X2: the Cashflow row the approval made goes (a row the accountant typed herself is only unlinked); re-approving makes it again.
    // One recorded by hand stays: the money was collected, only its approval is open again
    if (oldStatus === "approved") await takeBackInCashflow(client, payment.id, req.user.id, String(reason).trim(), { wasApproved: true, keepInExcel: false });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  // an approved payment reopened: its bonus point is taken back (plan 1.7); re-approving earns it again (never fails this request)
  await takeBackSourcePoints("payment", req.params.id, { reason: `Payment returned to pending: ${reason.trim()}`.slice(0, 300), actorId: req.user.id });
  afterLedgerChange();
  res.json(await loadPaymentRow(req.params.id));
  if (payment.cash_counted) notifyCountedDecision(payment, req.user, { reopened: true, reason: String(reason).trim() });
});

// Admin only (owner, 2026-10-24). The payment and its history are copied to deleted_payments first, so nothing is ever lost.
// A payment inside a cash handoff cannot be deleted until the handoff is settled (the handoff list points at it).
paymentsRouter.delete("/:id", async (req, res) => {
  if (!canDeletePayments(req.user.role)) return res.status(403).json({ error: "Only an admin can delete a payment" });
  const reason = String(req.body?.reason ?? "").trim().slice(0, 300);
  // a payment is deleted for good (archived, but gone from every list): the audit trail says WHY (owner, 2026-11-05)
  if (reason.length < 3) return res.status(400).json({ error: "A reason is required to delete a payment", code: "reason_required" });
  let deletedId = null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT * FROM payments WHERE id = $1 FOR UPDATE", [req.params.id]);
    const payment = rows[0];
    if (!payment) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Payment not found" });
    }
    const { rows: inHandoff } = await client.query("SELECT handoff_id FROM cash_handoff_items WHERE payment_id = $1 LIMIT 1", [payment.id]);
    if (inHandoff.length || payment.pending_handoff_id) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This payment is part of a cash handoff -- settle or reject that handoff first" });
    }
    const { rows: history } = await client.query("SELECT * FROM payment_status_history WHERE payment_id = $1 ORDER BY changed_at", [payment.id]);
    await client.query(
      `INSERT INTO deleted_payments (payment_id, payment, history, reason, deleted_by, deleted_by_name) VALUES ($1, $2, $3, $4, $5, $6)`,
      [payment.id, JSON.stringify(payment), JSON.stringify(history), reason || null, req.user.id, req.user.name ?? null]
    );
    // plan X2: the Cashflow row the app made for it goes with it (a row the accountant typed herself is only unlinked)
    await dropPaymentCashRow(client, payment.id, req.user.id, reason);
    await client.query("DELETE FROM payments WHERE id = $1", [payment.id]);
    await client.query("COMMIT");
    deletedId = payment.id;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  if (deletedId === null) return;
  // a deleted payment keeps no bonus point (plan 1.7; after the connection is released; never fails this request)
  await takeBackSourcePoints("payment", deletedId, { reason: `Payment deleted: ${reason}`.slice(0, 300), actorId: req.user.id });
  afterLedgerChange();
  res.json({ ok: true });
});

// What was deleted, newest first (admin / CEO / accountant).
paymentsRouter.get("/deleted/list", async (req, res) => {
  if (!["admin", "ceo", "accountant"].includes(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `SELECT id, payment_id, payment->>'customer_name_snapshot' AS customer_name, (payment->>'amount_amd')::numeric AS amount_amd,
            payment->>'payment_date' AS payment_date, payment->>'status' AS status, payment->>'sales_manager_name_snapshot' AS manager_name,
            reason, deleted_by_name, deleted_at
     FROM deleted_payments ORDER BY deleted_at DESC LIMIT 100`
  );
  res.json(rows);
});
