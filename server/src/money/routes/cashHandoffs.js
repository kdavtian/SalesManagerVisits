// Cash custody chain -- see migrations/059_cash_handoffs.sql for the
// business definition. Physical cash travels
//   sales_manager -> sales_director -> (ceo OR accountant) -> accountant
// and every hop is a `cash_handoffs` row: the sender declares it, the
// receiver counts the money and confirms (or rejects with a reason).
//
// Kept in its own router rather than bolted onto routes/payments.js: that
// file already owns the payment lifecycle and is long enough, and every
// route here hangs off /api/cash-handoffs. The two files are the only
// places that write payments.status / custody columns -- deliberately not
// three.
//
// Every multi-row state change below runs inside a single BEGIN/COMMIT,
// because a half-applied handoff would either lose custody of real cash or
// let the same payment be handed off twice.
import { Router } from "express";
import { pool } from "../../db/pool.js";
import { handoffRecipients } from "../handoffRecipients.js";
import { requireAuth } from "../../middleware/auth.js";
import {
  validHandoffRecipientRoles,
  canSubmitHandoffForOthers,
  decidesAnyHandoff,
  canVoidCountedPayment,
  closesCashShortfall,
  seesExcelBalance,
  setsExcelBalanceMode,
  correctsCashHandoffs,
  confirmsOwnDeclaredHandoff,
  seesAllPayments,
  collectsCashInField,
  rolesWhere,
} from "../../shared/roles.js";
import { excelBalanceOverview, setExcelBalanceMode } from "../excelBalanceHandoffs.js";
import { notifyUser } from "../../shared/notifications.js";
import { excelStopped } from "../../erp/excelStopped.js";
import { confirmHandoffInTx } from "../handoffConfirm.js";
import { ReviseError, addHandoffEvent, deleteHandoff, giveBack, handoffEvents, mayRevise, sendAgain, takeBack, takeCash } from "../handoffRevise.js";
import { oldHandoffs, oldHandoffView, closeOldHandoffs } from "../oldHandoffs.js";
import { correctPayment, returnPayments, undoConfirmation, CorrectionError } from "../handoffCorrections.js";
import { WORKBOOK_HAS_SQL } from "../paymentExcelMatch.js";
import { takeBackSourcePoints } from "../../bonus/bonusSourceIngest.js";
import { afterLedgerChange } from "../ledgerIncome.js";
import { CASH_IN_HAND_SQL } from "../cashCustody.js";
import { shortfallCloseBlock, mayCloseShortfall } from "../cashRoute.js";

export const cashHandoffsRouter = Router();
cashHandoffsRouter.use(requireAuth);

const PAGE_SIZE = 30;
const UNASSIGNED_CHANNEL = "—";

// A payment is available for `holderId` to hand off when they physically
// hold it, it is not already inside an in-flight handoff, and its journey
// has not already ended (received by a person) or been voided (rejected). cashCustody.js: a payment the Excel already shows is still
// cash in the rep's hands until it is handed over.
const AVAILABLE_SQL = `
  SELECT p.id, p.amount_amd, p.sales_channel, COALESCE(c.name, p.customer_name_snapshot) AS customer_name_snapshot,
         p.erp_customer_id_snapshot, p.sales_manager_name_snapshot, p.payment_date, p.late
  FROM payments p
  LEFT JOIN customers c ON c.id = p.customer_id
  WHERE p.current_holder_id = $1
    AND p.pending_handoff_id IS NULL
    AND ${CASH_IN_HAND_SQL}
  ORDER BY p.sales_channel NULLS LAST, p.payment_date DESC
`;

// Both the "available to hand off" screen and the receiver's "count the
// cash against this" screen need the same shape: per-channel subtotals so
// physical notes can be counted channel by channel, plus a grand total.
export function summarize(rows) {
  const byChannel = new Map();
  let total = 0;
  for (const row of rows) {
    const key = row.sales_channel || UNASSIGNED_CHANNEL;
    const amount = Number(row.amount_amd);
    total += amount;
    const entry = byChannel.get(key) ?? { sales_channel: key, count: 0, total_amd: 0 };
    entry.count += 1;
    entry.total_amd += amount;
    byChannel.set(key, entry);
  }
  return {
    by_channel: [...byChannel.values()].sort((a, b) => a.sales_channel.localeCompare(b.sales_channel)),
    total_amd: total,
    count: rows.length,
  };
}

async function getUser(id, db = pool) {
  const { rows } = await db.query("SELECT id, name, role, position FROM users WHERE id = $1", [id]);
  return rows[0] ?? null;
}

// Who the caller is allowed to hand cash on behalf of. Acting for yourself
// is always allowed; acting for someone else is the first-hop case only
// (a director declaring "I received rep X's collections"), and the actor
// must be the RECEIVER of that hop -- you can only declare a handoff into
// your own hands, never move cash between two other people. Admin is the
// usual backstop exception (see roles.js: admin is a full-authority
// superset throughout this app) so a stuck chain can always be unblocked.
export function checkOnBehalf(actor, sender, recipient) {
  if (sender.id === actor.id) return null;
  if (!canSubmitHandoffForOthers(actor.role)) {
    return "Not allowed to submit a handoff for another user";
  }
  if (!collectsCashInField(sender.role)) {
    return "A handoff can only be submitted on behalf of a sales manager or a driver";
  }
  if (recipient.id !== actor.id && !decidesAnyHandoff(actor.role)) {
    return "You can only declare a handoff into your own custody";
  }
  return null;
}

// GET /available -- what the caller (or, with ?as_user_id=, the manager
// they are declaring for) currently holds and could hand off next.
// Excel "Balance" rows -> handovers (money/excelBalanceHandoffs.js): the mode and the last pairs with what was (or would be) done.
cashHandoffsRouter.get("/excel-balance", async (req, res) => {
  if (!seesExcelBalance(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  res.json({ ...(await excelBalanceOverview()), excel_stopped: Boolean(await excelStopped()) });
});

// Old hand-overs nobody confirmed (money/oldHandoffs.js; owner, 2026-12-27): admin sees them with what the Excel holds, and closes the
// complete ones together with one note. Body: { handoff_ids, reason }
cashHandoffsRouter.get("/old", async (req, res) => {
  if (!correctsCashHandoffs(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  res.json({ handoffs: (await oldHandoffs(pool, { userId: req.user.id })).map(oldHandoffView) });
});
cashHandoffsRouter.post("/old/close", async (req, res) => {
  if (!correctsCashHandoffs(req.user.role)) return res.status(403).json({ error: "Only an admin can close old hand-overs" });
  const reason = String(req.body?.reason ?? "").trim().slice(0, 300);
  if (reason.length < 3) return res.status(400).json({ error: "Write why they are closed", code: "reason_required" });
  let done;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    done = await closeOldHandoffs(client, { handoffIds: req.body?.handoff_ids, reason, userId: req.user.id });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (err instanceof CorrectionError) return res.status(err.status).json({ error: err.message, code: err.code });
    throw err;
  } finally {
    client.release();
  }
  afterLedgerChange();
  // one notice per person, not one per hand-over
  const people = new Map();
  for (const h of done.closed) for (const id of new Set([h.from_user_id, h.to_user_id, done.accountantId])) if (id && id !== req.user.id) people.set(id, [...(people.get(id) ?? []), h]);
  for (const [id, list] of people) {
    notifyHandoff(id, "cash_handoff_reviewed", {
      title: "Հին կանխիկի հանձնումները փակվեցին",
      body: `${list.length} հանձնում · ${Math.round(list.reduce((s, h) => s + Number(h.amount_amd), 0)).toLocaleString("en-US")} AMD\n${reason}`,
      url: "/#/cash-handoffs",
    });
  }
  res.json({ closed: done.closed.map((h) => h.id) });
});
cashHandoffsRouter.put("/excel-balance/mode", async (req, res) => {
  if (!setsExcelBalanceMode(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  try {
    await setExcelBalanceMode(req.body?.mode);
  } catch (err) {
    return res.status(err.status ?? 500).json({ error: err.message });
  }
  res.json({ ...(await excelBalanceOverview()), excel_stopped: Boolean(await excelStopped()) });
});

cashHandoffsRouter.get("/available", async (req, res) => {
  let holderId = req.user.id;
  if (req.query.as_user_id && Number(req.query.as_user_id) !== req.user.id) {
    if (!canSubmitHandoffForOthers(req.user.role)) {
      return res.status(403).json({ error: "Not allowed to view another user's cash" });
    }
    holderId = Number(req.query.as_user_id);
    if (!Number.isInteger(holderId)) return res.status(400).json({ error: "Invalid as_user_id" });
  }

  const holder = await getUser(holderId);
  if (!holder) return res.status(404).json({ error: "User not found" });

  const { rows } = await pool.query(AVAILABLE_SQL, [holderId]);
  const recipientRoles = validHandoffRecipientRoles(holder.role);
  const recipients = await handoffRecipients(holder);

  const { rows: [short] } = await pool.query("SELECT COALESCE(sum(amount_amd), 0)::float8 AS amd, count(*)::int AS n FROM cash_shortfalls WHERE user_id = $1 AND status = 'open'", [holderId]);
  res.json({
    holder: { id: holder.id, name: holder.name, role: holder.role },
    shortfall_amd: short.amd,
    shortfall_count: short.n,
    payments: rows,
    ...summarize(rows),
    recipient_roles: recipientRoles,
    recipients,
  });
});

// GET /senders -- the managers a director/CEO/accountant/admin can declare
// a first-hop handoff for, each with how much of their cash is still
// waiting to be declared. Scoped narrowly (GET /api/users is admin-only)
// exactly like payments.js's /eligible-managers.
cashHandoffsRouter.get("/senders", async (req, res) => {
  if (!canSubmitHandoffForOthers(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.position,
            COALESCE(SUM(p.amount_amd), 0)::float8 AS available_amd,
            COUNT(p.id)::int AS available_count
     FROM users u
     LEFT JOIN payments p
       ON p.current_holder_id = u.id AND p.pending_handoff_id IS NULL AND ${CASH_IN_HAND_SQL}
     WHERE u.role = ANY($1)
     GROUP BY u.id, u.name, u.position, u.role
     HAVING u.role = 'sales_manager' OR COUNT(p.id) > 0
     ORDER BY u.name`,
    // the reps, and a driver while he holds delivery cash (plan 1.5)
    [rolesWhere(collectsCashInField)]
  );
  res.json(rows);
});

// No approving with a difference (owner, 2026-12-27): what is on the table is what the hand-over says, or it goes back and is corrected.
const COUNT_DIFFERS = { error: "The counted amount differs: return the hand-over so it can be corrected", code: "count_differs" };

// Who hands to whom, checked the same way for a new hand-over and one sent again. -> { sender, recipient } or { error: { status, message } }
// revising: admin may change anybody's returned hand-over (handoffRevise.js mayRevise), not only a rep's.
async function parties(actor, senderId, recipientId, { revising = false } = {}) {
  const no = (status, message) => ({ error: { status, message } });
  const recipient = await getUser(recipientId);
  if (!recipient) return no(400, "Recipient not found");
  const { rows: [{ status }] } = await pool.query("SELECT status FROM users WHERE id = $1", [recipient.id]);
  if (status !== "active") return no(400, `${recipient.name} no longer works here: choose another receiver`);
  const sender = await getUser(senderId);
  if (!sender) return no(400, "Sender not found");
  if (sender.id === recipient.id) return no(400, "Cannot hand cash to yourself");
  const onBehalfError = revising && actor.role === "admin" ? null : checkOnBehalf(actor, sender, recipient);
  if (onBehalfError) return no(403, onBehalfError);
  const allowedRoles = validHandoffRecipientRoles(sender.role);
  if (!allowedRoles.length) return no(403, "This role cannot hand cash onward");
  if (!allowedRoles.includes(recipient.role)) return no(400, `Cash from a ${sender.role} can only go to: ${allowedRoles.join(", ")}`);
  return { sender, recipient };
}

// POST / -- submit a handoff.
// Body: { to_user_id, payment_ids: [...] } or { to_user_id, all: true },
// plus optional on_behalf_of_user_id (first hop) and note.
// "all" is resolved server-side from the same availability rule, never from
// a client-supplied list, and amount_amd is always re-summed from the rows
// actually locked -- a client-supplied total is never trusted.
cashHandoffsRouter.post("/", async (req, res) => {
  const { to_user_id, payment_ids, all, on_behalf_of_user_id, note } = req.body ?? {};
  if (!to_user_id) return res.status(400).json({ error: "A recipient is required" });
  if (!all && (!Array.isArray(payment_ids) || payment_ids.length === 0)) {
    return res.status(400).json({ error: "Select at least one payment, or pass all: true" });
  }

  const { error, sender, recipient } = await parties(req.user, on_behalf_of_user_id ? Number(on_behalf_of_user_id) : req.user.id, Number(to_user_id));
  if (error) return res.status(error.status).json({ error: error.message });

  // The receiver records the cash he is taking himself (owner, 2026-12-27: hand-overs piled up because the same person had to come back and
  // confirm them): what he counted comes with it and it is confirmed in the same step. An older app sends no count: it waits, as before.
  const receivedNow = recipient.id === req.user.id && sender.id !== req.user.id && req.body?.counted_amd !== undefined && req.body.counted_amd !== null && req.body.counted_amd !== "";
  const counted = receivedNow ? Number(req.body.counted_amd) : null;
  if (receivedNow && (!Number.isFinite(counted) || counted < 0 || counted >= 100000000000)) return res.status(400).json({ error: "counted_amd must be an amount" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // FOR UPDATE on the payment rows is what makes two simultaneous "Submit all" taps safe: the second one blocks, then finds nothing left.
    const cash = await takeCash(client, sender.id, all ? null : payment_ids.map(Number));
    const total = cash.reduce((sum, r) => sum + Number(r.amount_amd), 0);
    if (receivedNow && Math.round(counted) !== Math.round(total)) {
      await client.query("ROLLBACK");
      return res.status(409).json(COUNT_DIFFERS);
    }
    const { rows: created } = await client.query(
      `INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by, note)
       VALUES ($1, $2, $3, 'pending', $4, $5)
       RETURNING *`,
      [sender.id, recipient.id, total, req.user.id, note?.trim() || null]
    );
    const handoffId = created[0].id;
    const ids = cash.map((r) => r.id);

    await client.query(
      `INSERT INTO cash_handoff_items (handoff_id, payment_id)
       SELECT $1, unnest($2::int[])`,
      [handoffId, ids]
    );
    await client.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = ANY($2::int[])", [handoffId, ids]);
    await addHandoffEvent(client, created[0], "sent", req.user.id, note?.trim());

    if (receivedNow) {
      await confirmHandoffInTx(client, created[0], { confirmerId: req.user.id, counted });
      await client.query("COMMIT");
      tellConfirmed(req.user, created[0], { recipient, sender });
      return res.status(201).json(await loadHandoff(handoffId));
    }

    await client.query("COMMIT");

    notifyHandoff(recipient.id, "cash_handoff_submitted", {
      title: "Կանխիկի հանձնում",
      body: `${sender.name} → ${Number(total).toLocaleString()} AMD (${ids.length})`,
      url: `/#/cash-handoffs/${handoffId}`,
    });

    res.status(201).json(await loadHandoff(handoffId));
  } catch (err) {
    await client.query("ROLLBACK");
    if (err instanceof ReviseError) return res.status(err.status).json({ error: err.message, code: err.code });
    throw err;
  } finally {
    client.release();
  }
});

// GET / -- the caller's inbox (handoffs awaiting THEIR confirmation) plus a
// paginated history of everything they sent or received. Paginated with the
// same LIMIT n+1 / has_more convention as GET /api/payments and /api/orders.
cashHandoffsRouter.get("/", async (req, res) => {
  const offset = Math.max(0, Number(req.query.offset) || 0);

  const { rows: incoming } = await pool.query(
    `${HANDOFF_SELECT}
     WHERE h.to_user_id = $1 AND h.status = 'pending'
     ORDER BY h.submitted_at ASC`,
    [req.user.id]
  );
  const { rows: history } = await pool.query(
    `${HANDOFF_SELECT}
     WHERE (h.from_user_id = $1 OR h.to_user_id = $1 OR h.submitted_by = $1)
       AND NOT (h.to_user_id = $1 AND h.status = 'pending') AND h.deleted_at IS NULL
     ORDER BY h.submitted_at DESC
     LIMIT $2 OFFSET $3`,
    [req.user.id, PAGE_SIZE + 1, offset]
  );

  res.json({
    incoming,
    rows: history.slice(0, PAGE_SIZE),
    has_more: history.length > PAGE_SIZE,
  });
});

// ---- Shortfalls (owner's answer 6, release 3): counted less than handed over -> on the sender's line until closed ----------------------
//   GET  /shortfalls                 open ones (a rep: his own) + the last 30 closed
//   POST /shortfalls/:id/close       { how: 'paid' | 'written_off', note } -- paid in: the person who counted the hand-over, admin or the
//                                    CEO, with a note; written off: admin / CEO only, with a reason; never your own (cashRoute.js, plan 0.15)
const SHORTFALL_SQL = `SELECT s.id, s.handoff_id, s.user_id, u.name AS user_name, s.amount_amd::float8 AS amount_amd, s.note, s.status,
         s.created_at, s.closed_at, s.close_note, cu.name AS closed_by_name, h.confirmed_at, tu.name AS counted_by_name,
         h.to_user_id, h.confirmed_by AS counted_by
  FROM cash_shortfalls s JOIN users u ON u.id = s.user_id JOIN cash_handoffs h ON h.id = s.handoff_id JOIN users tu ON tu.id = h.to_user_id
  LEFT JOIN users cu ON cu.id = s.closed_by`;

cashHandoffsRouter.get("/shortfalls", async (req, res) => {
  const own = !seesAllPayments(req.user.role); // a rep, a driver, the warehouse: only their own (roles.js)
  const [{ rows: open }, { rows: closed }] = await Promise.all([
    pool.query(`${SHORTFALL_SQL} WHERE s.status = 'open' ${own ? "AND s.user_id = $1" : ""} ORDER BY s.created_at`, own ? [req.user.id] : []),
    pool.query(`${SHORTFALL_SQL} WHERE s.status <> 'open' ${own ? "AND s.user_id = $1" : ""} ORDER BY s.closed_at DESC LIMIT 30`, own ? [req.user.id] : []),
  ]);
  // per card: who may close THIS one (never their own; paid in = the counter or admin / CEO). The top-level flags stay for older phones.
  for (const s of open) {
    s.can_close = mayCloseShortfall(s, req.user, "paid");
    s.can_write_off = mayCloseShortfall(s, req.user, "written_off");
  }
  res.json({ open, closed, can_close: closesCashShortfall(req.user.role), can_write_off: canVoidCountedPayment(req.user.role) });
});

cashHandoffsRouter.post("/shortfalls/:id/close", async (req, res) => {
  const how = req.body?.how;
  const note = String(req.body?.note ?? "").trim().slice(0, 300) || null;
  const id = Number(req.params.id);
  const { rows: [sf] } = await pool.query(
    "SELECT s.id, s.user_id, s.status, h.to_user_id, h.confirmed_by AS counted_by FROM cash_shortfalls s JOIN cash_handoffs h ON h.id = s.handoff_id WHERE s.id = $1",
    [Number.isSafeInteger(id) ? id : 0]
  );
  if (!sf || sf.status !== "open") return res.status(409).json({ error: "This shortfall is already closed (or does not exist)" });
  const blocked = shortfallCloseBlock(sf, req.user, how, note);
  if (blocked) return res.status(blocked.status).json({ error: blocked.error });
  const { rows } = await pool.query(
    `UPDATE cash_shortfalls SET status = $2, closed_by = $3, closed_at = now(), close_note = $4 WHERE id = $1 AND status = 'open' RETURNING id, user_id, amount_amd`,
    [sf.id, how, req.user.id, note]
  );
  if (!rows[0]) return res.status(409).json({ error: "This shortfall is already closed (or does not exist)" });
  res.json({ ok: true });
  // after the answer: a failing notification never turns a closed shortfall into an error the user retries
  try {
    const closer = await getUser(req.user.id);
    const owed = await getUser(rows[0].user_id);
    const payload = {
      title: how === "paid" ? "Պակասորդը փակվեց" : "Պակասորդը դուրս գրվեց",
      body: `${Number(rows[0].amount_amd).toLocaleString()} AMD · ${owed?.name ?? ""} · ${closer?.name ?? ""}: ${note}`,
      url: "/#/cash-handoffs",
    };
    // the person who owed it, the person who counted it and the owner's side (admin, CEO) all hear it -- not only the debtor (plan 0.15)
    const to = new Set([rows[0].user_id, sf.counted_by ?? sf.to_user_id]);
    const { rows: mgmt } = await pool.query("SELECT id FROM users WHERE role IN ('admin', 'ceo') AND status = 'active'");
    for (const m of mgmt) to.add(m.id);
    to.delete(req.user.id);
    for (const uid of to) if (uid) notifyHandoff(uid, "cash_handoff_reviewed", payload);
  } catch (err) {
    console.error("Shortfall notification failed:", err.message);
  }
});

cashHandoffsRouter.get("/:id", async (req, res) => {
  const handoff = await loadHandoff(Number(req.params.id));
  if (!handoff) return res.status(404).json({ error: "Handoff not found" });
  if (!canSeeHandoff(req.user, handoff)) return res.status(403).json({ error: "Not allowed to view this handoff" });
  // what its sender may do with it now, as the server will accept it
  const mine = mayRevise(req.user, handoff) && !handoff.deleted_at;
  res.json({ ...handoff, can_take_back: mine && handoff.status === "pending", can_change: mine && handoff.status === "rejected" });
});

// After a confirmation is saved: the books track looks again, and everybody it concerns is told (the confirm button and the receiver who
// records and counts in one step, POST /).
function tellConfirmed(user, handoff, { recipient, sender, ownNote = null }) {
  afterLedgerChange(); // plan X2: the books track sees the payments' Cashflow rows at once

  notifyHandoff(handoff.from_user_id, "cash_handoff_reviewed", {
    title: "Կանխիկի հանձնումը հաստատվեց",
    body: `${recipient.name} · ${Number(handoff.amount_amd).toLocaleString()} AMD`,
    url: `/#/cash-handoffs/${handoff.id}`,
  });
  // somebody else said "received" in the receiver's name: they are told, the cash now stands on them
  if (handoff.to_user_id !== user.id) {
    notifyHandoff(handoff.to_user_id, "cash_handoff_reviewed", {
      title: "Քո փոխարեն հաստատվեց կանխիկի ստացումը",
      body: [`${sender?.name ?? "—"} · ${Number(handoff.amount_amd).toLocaleString()} AMD`, ownNote].filter(Boolean).join("\n"),
      url: `/#/cash-handoffs/${handoff.id}`,
    });
  }
  if (handoff.submitted_by !== handoff.from_user_id && handoff.submitted_by !== user.id) {
    notifyHandoff(handoff.submitted_by, "cash_handoff_reviewed", {
      title: "Կանխիկի հանձնումը հաստատվեց",
      body: `${recipient.name} · ${Number(handoff.amount_amd).toLocaleString()} AMD`,
      url: `/#/cash-handoffs/${handoff.id}`,
    });
  }
}

// Body (optional): counted_amd = what the receiver counted on the table; an amount different from the hand-over's is refused (return it).
cashHandoffsRouter.post("/:id/confirm", async (req, res) => {
  const countedRaw = req.body?.counted_amd;
  const counted = countedRaw === undefined || countedRaw === null || countedRaw === "" ? null : Number(countedRaw);
  if (counted !== null && (!Number.isFinite(counted) || counted < 0 || counted >= 100000000000)) {
    return res.status(400).json({ error: "counted_amd must be an amount" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT * FROM cash_handoffs WHERE id = $1 FOR UPDATE", [req.params.id]);
    const handoff = rows[0];
    if (!handoff) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Handoff not found" });
    }
    // Admin and the CEO as backstop (roles.js decidesAnyHandoff: the owner's side may confirm or refuse any hand-over).
    if (handoff.to_user_id !== req.user.id && !decidesAnyHandoff(req.user.role)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Only the recipient can confirm this handoff" });
    }
    // Nobody confirms a receipt for somebody else that they set up themselves (independent review, 2026-11-23): not the sender, and not
    // the person who declared it into another person's hands. Confirming means "the receiver counted it", and one person cannot say
    // both sides. Refusing it is still open to them (the cash only goes back to the sender).
    // Admin's way out (owner, 2026-12-27): a hand-over he declared for somebody else, with a note that stays on it.
    const bothSides = handoff.to_user_id !== req.user.id && (handoff.from_user_id === req.user.id || handoff.submitted_by === req.user.id);
    if (bothSides && !confirmsOwnDeclaredHandoff(req.user, handoff)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "You sent this hand-over: its receiver confirms it" });
    }
    if (handoff.status !== "pending") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This handoff has already been resolved" });
    }

    const confirmNote = String(req.body?.confirm_note ?? "").trim().slice(0, 500);
    if (bothSides && confirmNote.length < 3) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "You declared this hand-over yourself: write why you also confirm it", code: "confirm_note_required" });
    }

    // changed and sent again while it was open on the receiver's screen: he approves only what he saw (the same sum of other payments too)
    if (req.body?.seen_at && new Date(req.body.seen_at).getTime() !== new Date(handoff.submitted_at).getTime()) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This hand-over was changed meanwhile: look at it again", code: "changed" });
    }

    const expected = Math.round(Number(handoff.amount_amd));
    if (counted !== null && Math.round(counted) !== expected) {
      await client.query("ROLLBACK");
      return res.status(409).json(COUNT_DIFFERS);
    }

    const { recipient, sender } = await confirmHandoffInTx(client, handoff, { confirmerId: req.user.id, counted });
    if (bothSides) await client.query("UPDATE cash_handoffs SET confirm_note = $2 WHERE id = $1", [handoff.id, confirmNote]);

    await client.query("COMMIT");
    tellConfirmed(req.user, handoff, { recipient, sender, ownNote: bothSides ? confirmNote : null });

    res.json(await loadHandoff(handoff.id));
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

cashHandoffsRouter.post("/:id/reject", async (req, res) => {
  const reason = (req.body?.reason ?? "").trim();
  if (!reason) return res.status(400).json({ error: "Write why it is returned", code: "reason_required" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT * FROM cash_handoffs WHERE id = $1 FOR UPDATE", [req.params.id]);
    const handoff = rows[0];
    if (!handoff) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Handoff not found" });
    }
    if (handoff.to_user_id !== req.user.id && !decidesAnyHandoff(req.user.role)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Only the recipient can reject this handoff" });
    }
    if (handoff.status !== "pending") {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This handoff has already been resolved" });
    }

    // Returned to its sender (owner, 2026-12-27: not refused for good): the cash never left the sender's hands, and he changes the hand-over
    // and sends it again, or deletes it (PUT / DELETE below).
    await giveBack(client, handoff, { kind: "returned", note: reason, userId: req.user.id });
    await client.query("COMMIT");

    const rejector = await getUser(req.user.id);
    for (const target of new Set([handoff.from_user_id, handoff.submitted_by])) {
      notifyHandoff(target, "cash_handoff_reviewed", {
        title: "Կանխիկի հանձնումը վերադարձվեց",
        body: `${rejector.name} · ${reason}`,
        url: `/#/cash-handoffs/${handoff.id}`,
      });
    }

    res.json(await loadHandoff(handoff.id));
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

// ---- Not approved yet: its sender takes it back, changes it and sends it again, or deletes it (money/handoffRevise.js) ----
async function revise(req, res, step, tell) {
  const note = String(req.body?.note ?? "").trim().slice(0, 500);
  let h;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    h = await step(client, { id: Number(req.params.id), user: req.user, note });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (err instanceof ReviseError) return res.status(err.status).json({ error: err.message, code: err.code });
    throw err;
  } finally {
    client.release();
  }
  const told = tell(h);
  if (!told) return res.json(await loadHandoff(h.id)); // the caller tells it another way
  const { title, to } = told;
  const actor = await getUser(req.user.id);
  for (const id of new Set(to)) {
    if (id !== req.user.id) notifyHandoff(id, "cash_handoff_submitted", { title, body: [`${actor?.name ?? ""} · ${Math.round(Number(h.amount_amd)).toLocaleString("en-US")} AMD`, note].filter(Boolean).join("\n"), url: `/#/cash-handoffs/${h.id}` });
  }
  res.json(await loadHandoff(h.id));
}
cashHandoffsRouter.post("/:id/take-back", (req, res) => revise(req, res, takeBack, (h) => ({ title: "Կանխիկի հանձնումը հետ է վերցվել", to: [h.to_user_id, h.from_user_id] })));
cashHandoffsRouter.delete("/:id", (req, res) => revise(req, res, deleteHandoff, (h) => ({ title: "Կանխիկի հանձնումը ջնջվել է", to: [h.from_user_id] })));
// Body: { to_user_id, payment_ids, note, counted_amd? }
cashHandoffsRouter.put("/:id", async (req, res) => {
  const ids = Array.isArray(req.body?.payment_ids) ? req.body.payment_ids.map(Number) : [];
  if (!ids.length || ids.some((id) => !Number.isInteger(id))) return res.status(400).json({ error: "Select at least one payment" });
  const { rows: [h] } = await pool.query("SELECT * FROM cash_handoffs WHERE id = $1 AND deleted_at IS NULL", [Number(req.params.id)]);
  if (!h) return res.status(404).json({ error: "Handoff not found" });
  if (!mayRevise(req.user, h)) return res.status(403).json({ error: "Only its sender can change this hand-over" });
  const { error, sender, recipient } = await parties(req.user, h.from_user_id, Number(req.body?.to_user_id), { revising: true });
  if (error) return res.status(error.status).json({ error: error.message });
  // the receiver who recorded it for a rep changes it and takes the cash now: counted and approved in the same step, as in POST /
  const counted = recipient.id === req.user.id && sender.id !== req.user.id && Number.isFinite(req.body?.counted_amd) ? Math.round(req.body.counted_amd) : null;
  if (counted !== null) {
    return revise(
      req,
      res,
      async (client, base) => {
        const now = await sendAgain(client, { ...base, recipientId: recipient.id, paymentIds: ids });
        if (counted !== Math.round(Number(now.amount_amd))) throw new ReviseError(409, COUNT_DIFFERS.error, COUNT_DIFFERS.code);
        await confirmHandoffInTx(client, now, { confirmerId: req.user.id, counted });
        return now;
      },
      (now) => void tellConfirmed(req.user, now, { recipient, sender })
    );
  }
  await revise(req, res, (client, base) => sendAgain(client, { ...base, recipientId: recipient.id, paymentIds: ids }), (now) => ({ title: "Կանխիկի հանձնում (ուղղված)", to: [now.to_user_id, now.from_user_id] }));
});

// ---- Corrections after a mistake (owner, 2026-12-27): admin only, always with a note (money/handoffCorrections.js) ----
async function runCorrection(req, res, fix) {
  if (!correctsCashHandoffs(req.user.role)) return res.status(403).json({ error: "Only an admin can correct a hand-over" });
  const reason = String(req.body?.reason ?? "").trim().slice(0, 300);
  if (reason.length < 3) return res.status(400).json({ error: "Write why it is corrected", code: "reason_required" });
  const handoffId = Number(req.params.id);
  let done;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    done = await fix(client, { handoffId, reason, userId: req.user.id });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (err instanceof CorrectionError) return res.status(err.status).json({ error: err.message, code: err.code, ...err.extra });
    throw err;
  } finally {
    client.release();
  }
  // payments no longer approved keep no bonus point (never fails the request)
  for (const id of done.leftApproved) await takeBackSourcePoints("payment", id, { reason: `Hand-over #${handoffId} corrected: ${reason}`.slice(0, 300), actorId: req.user.id });
  afterLedgerChange();
  await tellCorrection(req.user, handoffId, reason, done).catch((err) => console.error("Correction notice failed:", err.message));
  res.json({ ...(await loadHandoff(handoffId)), ...(done.recordAgain ? { record_again: true } : {}) });
}

// Everybody whose numbers changed: both ends of every hand-over touched, the collector, and the accountants when the Excel holds the old one.
async function tellCorrection(user, handoffId, reason, { payment, handoffs, inExcel, returned = 0, returnedAmd = 0, collectors = [] }) {
  const to = new Set(handoffs.flatMap((h) => [h.from_user_id, h.to_user_id]));
  for (const id of [payment?.sales_manager_id, ...collectors]) if (id) to.add(id);
  if (inExcel) for (const r of (await pool.query("SELECT id FROM users WHERE role = 'accountant' AND status = 'active'")).rows) to.add(r.id);
  to.delete(user.id);
  const body = [payment?.customer_name_snapshot ?? (returned ? `Վերադարձվել է ${returned} վճարում · ${Math.round(returnedAmd).toLocaleString("en-US")} AMD` : null), reason, inExcel ? "Excel-ում էլ է պետք ուղղել" : null].filter(Boolean).join("\n");
  for (const id of to) notifyHandoff(id, "cash_handoff_reviewed", { title: "Կանխիկի հանձնումը ուղղվեց", body, url: `/#/cash-handoffs/${handoffId}` });
}

// Body: { action: 'amount' | 'not_collected' | 'not_handed', amount?, reason }
cashHandoffsRouter.post("/:id/payments/:paymentId/correct", (req, res) =>
  runCorrection(req, res, (client, base) => correctPayment(client, { ...base, paymentId: Number(req.params.paymentId), action: req.body?.action, amount: Number(req.body?.amount) }))
);
// Body: { payment_ids, reason } -- these payments are not of this hand-over: back with its sender, to be handed over in the right group
cashHandoffsRouter.post("/:id/return-payments", (req, res) => runCorrection(req, res, (client, base) => returnPayments(client, { ...base, paymentIds: req.body?.payment_ids })));
// Body: { reason } -- confirmed by mistake: it waits for its receiver again
cashHandoffsRouter.post("/:id/undo-confirm", (req, res) => runCorrection(req, res, undoConfirmation));

const HANDOFF_SELECT = `
  SELECT h.*, fu.name AS from_user_name, COALESCE(fu.role_title, fu.role) AS from_user_role,
         tu.name AS to_user_name, COALESCE(tu.role_title, tu.role) AS to_user_role,
         sb.name AS submitted_by_name, cb.name AS confirmed_by_name, rb.name AS rejected_by_name,
         (SELECT count(*)::int FROM cash_handoff_items i WHERE i.handoff_id = h.id) AS item_count
  FROM cash_handoffs h
  JOIN users fu ON fu.id = h.from_user_id
  JOIN users tu ON tu.id = h.to_user_id
  JOIN users sb ON sb.id = h.submitted_by
  LEFT JOIN users cb ON cb.id = h.confirmed_by
  LEFT JOIN users rb ON rb.id = h.rejected_by
`;

async function loadHandoff(id) {
  const { rows } = await pool.query(`${HANDOFF_SELECT} WHERE h.id = $1`, [id]);
  const handoff = rows[0];
  if (!handoff) return null;
  const { rows: items } = await pool.query(
    `SELECT p.id, p.amount_amd, p.sales_channel, c.id AS customer_id, COALESCE(c.name, p.customer_name_snapshot) AS customer_name_snapshot,
            p.erp_customer_id_snapshot, p.sales_manager_name_snapshot, p.payment_date, p.status, p.late, ${WORKBOOK_HAS_SQL} AS in_excel
     FROM cash_handoff_items i
     JOIN payments p ON p.id = i.payment_id
     LEFT JOIN customers c ON c.id = p.customer_id
     WHERE i.handoff_id = $1
     ORDER BY p.sales_channel NULLS LAST, p.payment_date DESC`,
    [id]
  );
  const { rows: corrections } = await pool.query(
    `SELECT k.id, k.payment_id, k.action, k.old_amd::float8 AS old_amd, k.new_amd::float8 AS new_amd, k.customer_name, k.reason, k.created_at, u.name AS by_name
     FROM cash_handoff_corrections k LEFT JOIN users u ON u.id = k.created_by WHERE k.handoff_id = $1 ORDER BY k.id`,
    [id]
  );
  const { rows: sheet } = await pool.query("SELECT id, posted_at, recorded_at FROM cash_sheets WHERE handoff_id = $1", [id]);
  return {
    ...handoff,
    amount_amd: Number(handoff.amount_amd),
    counted_amd: handoff.counted_amd === null ? null : Number(handoff.counted_amd),
    cash_sheet: sheet[0] ?? null,
    corrections,
    events: await handoffEvents(pool, id),
    payments: items,
    ...summarize(items),
  };
}

// Anyone on either end of the handoff, whoever declared it, or a role that
// already sees every payment company-wide (see seesAllPayments) -- a
// handoff exposes nothing a payment row doesn't.
export function canSeeHandoff(user, handoff) {
  if (seesAllPayments(user.role)) return true;
  return handoff.from_user_id === user.id || handoff.to_user_id === user.id || handoff.submitted_by === user.id;
}

// Notifications are best-effort: a failed push must never roll back or
// 500 a committed cash movement (same fire-and-forget shape as
// insertPayment's notify block in routes/payments.js).
function notifyHandoff(userId, type, payload) {
  Promise.resolve()
    .then(() => notifyUser(userId, type, payload))
    .catch((err) => console.error("Cash handoff notification failed:", err));
}
