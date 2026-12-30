import { Router } from "express";
import { pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { EDITABLE_FIELDS, isWithinArmenia } from "./customers.js";
import { haversineMeters } from "../../utils/geo.js";
import { normalizePhoneForStorage } from "../../shared/phoneFormat.js";
import { normalizeIncomingPlaces, recordPlaceReviews } from "../placeReviews.js";
import { movesAnyPinAtOnce, canReviewCustomerEdits } from "../../shared/roles.js";
import { notifyApproversOf, notifyDecisionOf } from "../../system/requests/notify.js";
import { cleanReason } from "../../system/requests/rules.js";
import { changedOnly } from "../editChanges.js";
import { supersedePending } from "../pendingEdits.js";
import { excelLockedBody, excelLockedChanges, getExcelSwitches } from "../../erp/excelSwitches.js";
import { checkErpCode, logErpCodeChange } from "../erpCode.js";
import { submitWaitingDrafts } from "../../orders/draftSubmit.js";
import { CUSTOMER_NOT_ASSIGNED, customerAccess, mayReachCustomerRow, ownsCustomerRow } from "../customerAccess.js";
import { channelStartAsked, assignedRepProblem } from "../channelChangeRequest.js";
import { planCustomerChange } from "../../team/channelMovePlans.js";

// A proposed ERP code that fails the check every code the app saves goes through (customers/erpCode.js: 5 digits or known to the Excel,
// never 10000): the approval is refused with that answer and nothing is saved (plan X3b, review X3b-final 2).
class ChangeRefused extends Error {
  constructor(result) {
    super(result.body.error);
    this.result = result;
  }
}

export const editRequestsRouter = Router();

editRequestsRouter.use(requireAuth);

// Pin corrections (lat + lng only) are applied at once -- nobody should have to wait for approval to fix
// a wrong pin, and with the check-in allowance a wrong pin blocks a rep from checking in. A sales manager
// may correct the pin of their OWN customers (customerAccess.js: the assigned rep, by channel once owner_live is on); management roles any
// customer. Everything else still waits for review. A rep's request for someone else's customer is refused (POST / below, plan D1c (d)),
// also when he once created it: its card does not open for him either.
async function canAutoApprovePin(user, customer, filtered) {
  const keys = Object.keys(filtered);
  if (keys.length !== 2 || filtered.lat === undefined || filtered.lng === undefined) return false;
  if (typeof filtered.lat !== "number" || typeof filtered.lng !== "number" || !isWithinArmenia(filtered.lat, filtered.lng)) return false;
  if (customer.checkin_for_all) return false; // the office pin is not a rep's to move
  if (movesAnyPinAtOnce(user.role)) return true;
  if (user.role !== "sales_manager") return false;
  return ownsCustomerRow(user, customer);
}

// An approved request's changes written to the customer (the reviewer's Approve, and a reviewer's own change): the same fields and
// rules as before, in the caller's transaction.
// Another sales channel starts tomorrow when somebody holds the present one today, as on the card (channelWhen "today" = at once): it is
// planned (channelMove), with the assigned rep proposed next to it, and the rest is written now.
// -> { newErpLink, channelMove } (newErpLink: the customer had no ERP code and now has one: its waiting drafts are submitted after the commit). Throws ChangeRefused.
async function applyRequestChanges(client, request, reviewerId, channelWhen) {
  const updates = [];
  const params = [];
  const changedFields = [];
  // the ERP code: trimmed, an emptied one is no code, a new one checked; every change logged in this transaction
  let erpBefore = null;
  let erpAfter;
  if (request.changes.erp_customer_id !== undefined && EDITABLE_FIELDS.includes("erp_customer_id")) {
    const { rows: [cur] } = await client.query("SELECT erp_customer_id FROM customers WHERE id = $1", [request.customer_id]);
    erpBefore = cur?.erp_customer_id ?? null;
    erpAfter = String(request.changes.erp_customer_id ?? "").trim() || null;
    if (erpAfter && erpAfter !== String(erpBefore ?? "").trim()) {
      const checked = await checkErpCode(client, erpAfter);
      if (!checked.ok) throw new ChangeRefused(checked);
    }
    request = { ...request, changes: { ...request.changes, erp_customer_id: erpAfter } };
  }
  // a proposed region / subregion is matched against the Armenian places like a direct edit (places.js)
  const { rows: currentPlaces } = await client.query("SELECT region, subregion FROM customers WHERE id = $1", [request.customer_id]);
  const placeOutcome = normalizeIncomingPlaces({ region: request.changes.region, subregion: request.changes.subregion }, currentPlaces[0] ?? {});
  if (request.changes.assigned_manager_id !== undefined) {
    // proposed days ago: the person may have left since
    const { rows: [cur] } = await client.query("SELECT assigned_manager_id FROM customers WHERE id = $1", [request.customer_id]);
    const problem = await assignedRepProblem(client, request.changes.assigned_manager_id, cur?.assigned_manager_id);
    if (problem) throw new ChangeRefused({ status: 400, body: { error: problem } });
  }
  let channelMove = null;
  if (request.changes.sales_channel !== undefined) {
    ({ planned: channelMove } = await planCustomerChange(client, {
      customerId: request.customer_id, code: request.changes.sales_channel, managerId: request.changes.assigned_manager_id, when: channelWhen, source: "edit_request", actor: { id: reviewerId }, exceptRequest: request.id,
    }));
  }
  for (const [field, value] of Object.entries(request.changes)) {
    if (!EDITABLE_FIELDS.includes(field) || (channelMove && (field === "sales_channel" || field === "assigned_manager_id"))) continue;
    // an emptied frequency = back to the default of the customer's type (migration 162)
    if (field === "visit_frequency_days" && (value === null || value === "" || value === 0)) {
      updates.push("visit_frequency_manual = false");
      changedFields.push(field);
      continue;
    }
    const next = field in placeOutcome.values ? placeOutcome.values[field] : value;
    params.push(field === "phone" ? normalizePhoneForStorage(next) : next);
    updates.push(`${field} = $${params.length}`);
    changedFields.push(field);
  }
  if (updates.length) {
    params.push(request.customer_id);
    // the approver is the actor of a channel change in the history (migration 264); local to this transaction
    await client.query("SELECT set_config('app.actor_id', $1, true)", [String(reviewerId)]);
    await client.query(`UPDATE customers SET ${updates.join(", ")} WHERE id = $${params.length}`, params);
    await recordPlaceReviews(client, request.customer_id, reviewerId, placeOutcome);
    await supersedePending(client, request.customer_id, request.id, changedFields, reviewerId);
  }
  const erpChanged = erpAfter !== undefined && erpAfter !== (erpBefore || null);
  if (erpChanged) await logErpCodeChange(client, { customerId: request.customer_id, oldCode: erpBefore, newCode: erpAfter, source: "customer_edit", userId: reviewerId });
  return { newErpLink: erpChanged && !String(erpBefore ?? "").trim() && Boolean(erpAfter), channelMove };
}

// The "from Excel" lock (erp/excelSwitches.js): the proposed fields the Excel sync is in charge of and that differ from the card.
// Asked when a request is made (it is refused whole: approving it later would be overwritten by the next sync) and again when one is
// approved (a request made before the switch was turned on).
async function lockedByExcel(db, customerId, changes) {
  const { rows: [row] } = await db.query("SELECT erp_customer_id, erp_tier, customer_tier FROM customers WHERE id = $1", [customerId]);
  return row ? excelLockedChanges("customer", row, changes, await getExcelSwitches(db)) : [];
}

// The card's current values of the proposed fields (field names come from EDITABLE_FIELDS only).
async function cardNow(customerId, changes) {
  const cols = Object.keys(changes).map((f) => `"${f}"`).join(", ");
  const { rows: [current] } = await pool.query(`SELECT ${cols}, visit_frequency_manual FROM customers WHERE id = $1`, [customerId]);
  return current;
}

editRequestsRouter.post("/", async (req, res) => {
  const { customer_id, changes, note } = req.body ?? {};
  const { when: channelWhen, error: whenProblem } = channelStartAsked(req);
  if (whenProblem) return res.status(400).json({ error: whenProblem });
  const customerId = Number(customer_id);

  if (!customerId || !changes || typeof changes !== "object" || Array.isArray(changes)) {
    return res.status(400).json({ error: "customer_id and changes are required" });
  }

  const filtered = {};
  for (const field of EDITABLE_FIELDS) {
    if (field === "checkin_for_all") continue; // making a place an office is the admin's direct edit, never a request
    if (changes[field] !== undefined) filtered[field] = field === "phone" ? normalizePhoneForStorage(changes[field]) : changes[field];
  }
  if (!Object.keys(filtered).length) {
    return res.status(400).json({ error: "No editable fields in changes" });
  }

  const { rows: customerRows } = await pool.query(
    "SELECT id, lat, lng, assigned_manager_id, sales_channel, checkin_for_all FROM customers WHERE id = $1",
    [customerId]
  );
  if (!customerRows[0]) return res.status(404).json({ error: "Customer not found" });
  if (!(await mayReachCustomerRow(req.user, customerRows[0]))) return res.status(403).json(CUSTOMER_NOT_ASSIGNED);
  const repProblem = await assignedRepProblem(pool, filtered.assigned_manager_id, customerRows[0].assigned_manager_id);
  if (repProblem) return res.status(400).json({ error: repProblem });

  const lockedChanges = await lockedByExcel(pool, customerId, filtered);
  if (lockedChanges.length) return res.status(409).json(excelLockedBody(lockedChanges));
  // a proposed ERP code is checked when it is proposed too, so the person learns at once (not only when it is approved)
  if (filtered.erp_customer_id !== undefined && String(filtered.erp_customer_id ?? "").trim()) {
    const { rows: [cur] } = await pool.query("SELECT erp_customer_id FROM customers WHERE id = $1", [customerId]);
    if (String(filtered.erp_customer_id).trim() !== String(cur?.erp_customer_id ?? "").trim()) {
      const checked = await checkErpCode(pool, filtered.erp_customer_id);
      if (!checked.ok) return res.status(checked.status).json(checked.body);
    }
  }

  if (await canAutoApprovePin(req.user, customerRows[0], filtered)) {
    const client = await pool.connect();
    let releaseErr;
    try {
      await client.query("BEGIN");
      await client.query("UPDATE customers SET lat = $1, lng = $2 WHERE id = $3", [filtered.lat, filtered.lng, customerId]);
      const moved = Math.round(haversineMeters(customerRows[0].lat, customerRows[0].lng, filtered.lat, filtered.lng));
      const { rows } = await client.query(
        `INSERT INTO customer_edit_requests (customer_id, requested_by, changes, note, status, reviewed_at)
         VALUES ($1, $2, $3, $4, 'approved', now())
         RETURNING *`,
        [customerId, req.user.id, JSON.stringify(filtered), `${note ? `${note} — ` : ""}Auto-approved pin correction (moved ${moved} m)`]
      );
      await supersedePending(client, customerId, rows[0].id, ["lat", "lng"], req.user.id);
      await client.query("COMMIT");
      return res.status(201).json(rows[0]);
    } catch (err) {
      releaseErr = err;
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release(releaseErr);
    }
  }

  // A reviewer's own change needs nobody's approval (owner, 2026-11-19: "no need to request approval if he can approve as well"):
  // saved at once and kept in the history as a request they approved themselves.
  if (canReviewCustomerEdits(req.user.role)) {
    // The edit sheet sends every field. Only what differs from the card is written, so a director fixing the phone does not overwrite
    // (and supersede) a rep's waiting request for the tier or the address (review, 2026-11-19).
    const changed = changedOnly(await cardNow(customerId, filtered), filtered);
    for (const field of Object.keys(filtered)) if (!(field in changed)) delete filtered[field];
    if (!Object.keys(filtered).length) return res.status(200).json({ status: "approved", self_approved: true, unchanged: true, changes: {} });

    const client = await pool.connect();
    let releaseErr;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO customer_edit_requests (customer_id, requested_by, changes, note, status, reviewed_by, reviewed_at)
         VALUES ($1, $2, $3, $4, 'approved', $2, now())
         RETURNING *`,
        [customerId, req.user.id, JSON.stringify(filtered), note ?? null]
      );
      const { newErpLink, channelMove } = await applyRequestChanges(client, rows[0], req.user.id, channelWhen);
      await client.query("COMMIT");
      const submitted_drafts = newErpLink ? await submitWaitingDrafts(customerId, req.user) : undefined;
      return res.status(201).json({ ...rows[0], self_approved: true, ...(channelMove ? { channel_move: channelMove } : {}), ...(submitted_drafts ? { submitted_drafts } : {}) });
    } catch (err) {
      await client.query("ROLLBACK");
      if (err instanceof ChangeRefused) return res.status(err.result.status).json(err.result.body);
      releaseErr = err;
      throw err;
    } finally {
      client.release(releaseErr);
    }
  }

  // Only what differs from the card is asked for (owner, 2026-12-05): the reviewer sees exactly what he approves, and an approval no longer
  // rewrites untouched fields with the values they had when the request was made.
  const asked = changedOnly(await cardNow(customerId, filtered), filtered);
  if (!Object.keys(asked).length) return res.status(200).json({ status: "unchanged", unchanged: true, changes: {} });
  const { rows } = await pool.query(
    `INSERT INTO customer_edit_requests (customer_id, requested_by, changes, note)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [customerId, req.user.id, JSON.stringify(asked), note ?? null]
  );
  res.status(201).json(rows[0]);
  // every person who may review it gets a push that opens the request card (owner, 2026-11-08)
  notifyApproversOf("customer_edit", rows[0].id);
});

editRequestsRouter.get("/", async (req, res) => {
  const { customer_id } = req.query;
  let { status } = req.query;

  // Anyone else can only look up requests for a specific customer (to show
  // a "pending edit" banner), and only the pending one — past approved/
  // rejected requests can reveal another user's proposed changes, so the
  // full review queue and history are for the reviewers (canReviewCustomerEdits).
  if (!canReviewCustomerEdits(req.user.role)) {
    if (!customer_id) {
      return res.status(403).json({ error: "customer_id is required" });
    }
    if ((await customerAccess(req.user, customer_id)) !== "ok") return res.status(404).json({ error: "Customer not found" });
    status = "pending";
  }

  const conditions = [];
  const params = [];
  if (customer_id) {
    params.push(customer_id);
    conditions.push(`er.customer_id = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`er.status = $${params.length}`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ") || "TRUE"}` : "";
  const { rows } = await pool.query(
    `SELECT er.*, u.name AS requested_by_name, c.name AS customer_name
     FROM customer_edit_requests er
     JOIN users u ON u.id = er.requested_by
     JOIN customers c ON c.id = er.customer_id
     ${where}
     ORDER BY er.created_at DESC`,
    params
  );
  // For the reviewers: what each field holds NOW, next to the proposed value ("Silver -> Gold"), read once per customer.
  if (canReviewCustomerEdits(req.user.role) && rows.length) {
    const wanted = [...new Set(rows.flatMap((r) => Object.keys(r.changes ?? {})))].filter((f) => EDITABLE_FIELDS.includes(f));
    if (wanted.length) {
      const cols = wanted.map((f) => `"${f}"`).join(", ");
      const { rows: now } = await pool.query(`SELECT id, visit_frequency_manual, ${cols} FROM customers WHERE id = ANY($1)`, [[...new Set(rows.map((r) => r.customer_id))]]);
      const byId = new Map(now.map((c) => [c.id, c]));
      for (const r of rows) {
        const c = byId.get(r.customer_id);
        // a waiting request made before 1.630.0 holds every field of the edit sheet: the reviewer is shown only what differs from the card
        if (c && r.status === "pending") {
          r.changes = changedOnly(c, r.changes ?? {}); // nothing differs = an empty list, not every field
          r.nothing_changes = !Object.keys(r.changes).length;
        }
        r.current = c ? Object.fromEntries(Object.keys(r.changes ?? {}).filter((f) => wanted.includes(f)).map((f) => [f, c[f] ?? null])) : {};
      }
    }
  }
  res.json(rows);
});

editRequestsRouter.patch("/:id", async (req, res) => {
  if (!canReviewCustomerEdits(req.user.role)) return res.status(403).json({ error: "Only the sales director, the CEO or an admin can review customer edits" });
  const { action, note } = req.body ?? {};
  const { when: channelWhen, error: whenProblem } = channelStartAsked(req);
  if (whenProblem) return res.status(400).json({ error: whenProblem });
  if (!["approve", "reject"].includes(action)) {
    return res.status(400).json({ error: "action must be 'approve' or 'reject'" });
  }
  // A denial always says why (owner, 2026-11-08): the person who asked reads it in their push. `note` is accepted for it too (the
  // field this endpoint always took); an app from before 1.536.0 sent neither and gets "Write why it is rejected" until it updates.
  const reason = action === "reject" ? cleanReason(req.body?.reason ?? note) : "";
  if (action === "reject" && !reason) return res.status(400).json({ error: "Write why it is rejected" });

  const client = await pool.connect();
  let releaseErr;
  try {
    await client.query("BEGIN");

    // Lock the row inside the transaction so two concurrent approvals (or
    // a double-tapped button) can't both read status='pending' and both
    // apply — the loser blocks on the lock, then sees the now-reviewed row.
    const { rows } = await client.query(
      "SELECT * FROM customer_edit_requests WHERE id = $1 FOR UPDATE",
      [req.params.id]
    );
    const request = rows[0];
    if (!request) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Edit request not found" });
    }
    if (request.status !== "pending") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This request was already reviewed" });
    }

    // A request made before the Excel switch was turned on (old whole-form requests carry the tier): the fields the Excel sync is in
    // charge of are LEFT OUT and the rest is applied; the answer and the request's note say which. Only when nothing else is asked the
    // approval is refused (the request stays pending: reject it, or turn the switch off).
    let leftOut = [];
    let newErpLink = false;
    let channelMove = null;
    if (action === "approve") {
      leftOut = await lockedByExcel(client, request.customer_id, request.changes ?? {});
      const rest = Object.keys(request.changes ?? {}).filter((f) => EDITABLE_FIELDS.includes(f) && !leftOut.includes(f));
      if (leftOut.length && !rest.length) {
        await client.query("ROLLBACK");
        return res.status(409).json(excelLockedBody(leftOut));
      }
      const applied = { ...request.changes };
      for (const f of leftOut) delete applied[f];
      ({ newErpLink, channelMove } = await applyRequestChanges(client, { ...request, changes: applied }, req.user.id, channelWhen));
    }
    const leftOutNote = leftOut.length ? `Not applied, comes from Excel: ${leftOut.join(", ")}` : null;

    const { rows: updated } = await client.query(
      `UPDATE customer_edit_requests
       SET status = $1, reviewed_by = $2, reviewed_at = now(), note = CASE WHEN $6::text IS NULL THEN COALESCE($3, note) ELSE concat_ws(' — ', COALESCE($3, note), $6::text) END, review_reason = $5
       WHERE id = $4
       RETURNING *`,
      [action === "approve" ? "approved" : "rejected", req.user.id, action === "approve" ? note ?? null : null, req.params.id, reason || null, leftOutNote]
    );

    await client.query("COMMIT");
    // a first ERP code: the customer's waiting drafts go now, under the approver's normal submit rights (draftSubmit.js)
    const submitted_drafts = newErpLink ? await submitWaitingDrafts(request.customer_id, req.user) : undefined;
    const body = { ...updated[0], ...(leftOut.length ? { excel_left_out: leftOut } : {}), ...(channelMove ? { channel_move: channelMove } : {}) };
    res.json(submitted_drafts ? { ...body, submitted_drafts } : body);
    notifyDecisionOf("customer_edit", updated[0].id, { deciderId: req.user.id, approved: action === "approve", reason });
  } catch (err) {
    await client.query("ROLLBACK");
    if (err instanceof ChangeRefused) return res.status(err.result.status).json(err.result.body);
    releaseErr = err;
    throw err;
  } finally {
    client.release(releaseErr);
  }
});
