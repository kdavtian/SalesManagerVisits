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
import { confirmHandoffInTx } from "../handoffConfirm.js";
import { oldHandoffs, oldHandoffView, closeOldHandoffs } from "../oldHandoffs.js";
import { correctPayment, returnPayments, undoConfirmation, CorrectionError } from "../handoffCorrections.js";
import { WORKBOOK_HAS_SQL } from "../paymentExcelMatch.js";
import { takeBackSourcePoints } from "../../bonus/bonusSourceIngest.js";
import { afterLedgerChange } from "../ledgerIncome.js";
import { reportDiscrepancy } from "../cashSheets.js";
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
         p.erp_customer_id_snapshot, p.sales_manager_name_snapshot, p.payment_date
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
  res.json(await excelBalanceOverview());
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
  res.json(await excelBalanceOverview());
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
  const { rows: recipients } = recipientRoles.length
    ? await pool.query(
        // The holder's own boss in Staff ("reports to") first, then the sales directors, then the rest -- the first one is what the
        // one-tap "Hand over today's cash" uses, so a rep's cash goes to his director, never straight past him (document flow 2026-10-28).
        `SELECT u.id, u.name, u.role, u.position FROM users u
         WHERE u.role = ANY($1) AND u.status = 'active'
         ORDER BY (u.id = (SELECT boss.user_id FROM staff_members me JOIN staff_members boss ON boss.id = me.reports_to WHERE me.user_id = $2 LIMIT 1)) DESC NULLS LAST,
                  (u.role = 'sales_director') DESC, u.role, u.name`,
        [recipientRoles, holderId]
      )
    : { rows: [] };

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

  const recipient = await getUser(Number(to_user_id));
  if (!recipient) return res.status(400).json({ error: "Recipient not found" });

  const senderId = on_behalf_of_user_id ? Number(on_behalf_of_user_id) : req.user.id;
  const sender = await getUser(senderId);
  if (!sender) return res.status(400).json({ error: "Sender not found" });
  if (sender.id === recipient.id) return res.status(400).json({ error: "Cannot hand cash to yourself" });

  const onBehalfError = checkOnBehalf(req.user, sender, recipient);
  if (onBehalfError) return res.status(403).json({ error: onBehalfError });

  // The receiver records the cash he is taking himself (owner, 2026-12-27: hand-overs piled up because the same person had to come back and
  // confirm them): what he counted comes with it and it is confirmed in the same step. An older app sends no count: it waits, as before.
  const receivedNow = recipient.id === req.user.id && sender.id !== req.user.id && req.body?.counted_amd !== undefined && req.body.counted_amd !== null && req.body.counted_amd !== "";
  const counted = receivedNow ? Number(req.body.counted_amd) : null;
  if (receivedNow && (!Number.isFinite(counted) || counted < 0 || counted >= 100000000000)) return res.status(400).json({ error: "counted_amd must be an amount" });
  const discrepancyNote = String(req.body?.discrepancy_note ?? "").trim().slice(0, 500) || null;

  const allowedRoles = validHandoffRecipientRoles(sender.role);
  if (!allowedRoles.length) {
    return res.status(403).json({ error: "This role cannot hand cash onward" });
  }
  if (!allowedRoles.includes(recipient.role)) {
    return res.status(400).json({ error: `Cash from a ${sender.role} can only go to: ${allowedRoles.join(", ")}` });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // FOR UPDATE on the payment rows is what makes two simultaneous
    // "Submit all" taps safe: the second one blocks, then re-reads the
    // rows with pending_handoff_id already set and finds nothing left.
    const selection = all
      ? await client.query(
          `SELECT p.id, p.amount_amd, p.sales_channel FROM payments p
           WHERE p.current_holder_id = $1 AND p.pending_handoff_id IS NULL AND ${CASH_IN_HAND_SQL}
           ORDER BY p.id FOR UPDATE OF p`,
          [sender.id]
        )
      : await client.query(
          `SELECT p.id, p.amount_amd, p.sales_channel FROM payments p
           WHERE p.id = ANY($1::int[]) AND p.current_holder_id = $2
             AND p.pending_handoff_id IS NULL AND ${CASH_IN_HAND_SQL}
           ORDER BY p.id FOR UPDATE OF p`,
          [payment_ids.map(Number), sender.id]
        );

    if (!selection.rows.length) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Nothing available to hand off" });
    }
    if (!all && selection.rows.length !== new Set(payment_ids.map(Number)).size) {
      // Some requested payment is not (or no longer) this sender's to give
      // -- refuse the whole batch rather than silently handing off a subset
      // of what the user saw on screen.
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Some of those payments are no longer available to hand off" });
    }

    const total = selection.rows.reduce((sum, r) => sum + Number(r.amount_amd), 0);
    const { rows: created } = await client.query(
      `INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by, note)
       VALUES ($1, $2, $3, 'pending', $4, $5)
       RETURNING *`,
      [sender.id, recipient.id, total, req.user.id, note?.trim() || null]
    );
    const handoffId = created[0].id;
    const ids = selection.rows.map((r) => r.id);

    await client.query(
      `INSERT INTO cash_handoff_items (handoff_id, payment_id)
       SELECT $1, unnest($2::int[])`,
      [handoffId, ids]
    );
    await client.query("UPDATE payments SET pending_handoff_id = $1 WHERE id = ANY($2::int[])", [handoffId, ids]);

    if (receivedNow) {
      const expected = Math.round(total);
      const discrepancy = Math.round(counted) !== expected;
      if (discrepancy && !discrepancyNote) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "The counted amount differs: write what happened", code: "discrepancy_note_required" });
      }
      const { shortBy } = await confirmHandoffInTx(client, created[0], { confirmerId: req.user.id, counted, discrepancyNote });
      await client.query("COMMIT");
      tellConfirmed(req.user, created[0], { recipient, sender, shortBy, expected, counted, discrepancy, discrepancyNote });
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
       AND NOT (h.to_user_id = $1 AND h.status = 'pending')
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
  res.json(handoff);
});

// After a confirmation is saved: the books track looks again, and everybody it concerns is told (the confirm button and the receiver who
// records and counts in one step, POST /).
function tellConfirmed(user, handoff, { recipient, sender, shortBy, expected, counted, discrepancy, discrepancyNote, ownNote = null }) {
  afterLedgerChange(); // plan X2: the books track sees the payments' Cashflow rows at once

  if (shortBy > 0) {
    notifyHandoff(handoff.from_user_id, "cash_handoff_reviewed", {
      title: "Կանխիկի պակասորդ",
      body: `${Number(shortBy).toLocaleString()} AMD · ${recipient.name}`,
      url: "/#/cash-handoffs",
    });
  }
  if (discrepancy) {
    reportDiscrepancy({ handoffId: handoff.id, repName: sender?.name ?? "—", directorName: recipient.name, expected, counted, note: discrepancyNote }).catch((err) =>
      console.error("Discrepancy report failed:", err.message)
    );
  }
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

// Body (optional): counted_amd = what the receiver counted on the table; a different amount than the hand-off is a DISCREPANCY and needs a
// note (document flow 2026-10-28). The custody still moves (the money is in the receiver's hands); the owner's side is told at once.
cashHandoffsRouter.post("/:id/confirm", async (req, res) => {
  const countedRaw = req.body?.counted_amd;
  const counted = countedRaw === undefined || countedRaw === null || countedRaw === "" ? null : Number(countedRaw);
  if (counted !== null && (!Number.isFinite(counted) || counted < 0 || counted >= 100000000000)) {
    return res.status(400).json({ error: "counted_amd must be an amount" });
  }
  const discrepancyNote = String(req.body?.note ?? "").trim().slice(0, 500) || null;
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

    const expected = Math.round(Number(handoff.amount_amd));
    const discrepancy = counted !== null && Math.round(counted) !== expected;
    if (discrepancy && !discrepancyNote) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "The counted amount differs: write what happened", code: "discrepancy_note_required" });
    }

    const { recipient, sender, shortBy } = await confirmHandoffInTx(client, handoff, { confirmerId: req.user.id, counted, discrepancyNote });
    if (bothSides) await client.query("UPDATE cash_handoffs SET confirm_note = $2 WHERE id = $1", [handoff.id, confirmNote]);

    await client.query("COMMIT");
    tellConfirmed(req.user, handoff, { recipient, sender, shortBy, expected, counted, discrepancy, discrepancyNote, ownNote: bothSides ? confirmNote : null });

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
  if (!reason) return res.status(400).json({ error: "A rejection reason is required" });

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

    await client.query(
      `UPDATE cash_handoffs SET status = 'rejected', rejected_by = $1, rejected_at = now(), rejection_reason = $2
       WHERE id = $3`,
      [req.user.id, reason, handoff.id]
    );
    // The receiver refused the cash, so it never left the sender's hands:
    // current_holder_id deliberately stays put and only the in-flight lock
    // clears, making these payments available for the sender to re-declare.
    await client.query(
      `UPDATE payments SET pending_handoff_id = NULL
       WHERE id IN (SELECT payment_id FROM cash_handoff_items WHERE handoff_id = $1)`,
      [handoff.id]
    );
    await client.query("COMMIT");

    const rejector = await getUser(req.user.id);
    for (const target of new Set([handoff.from_user_id, handoff.submitted_by])) {
      notifyHandoff(target, "cash_handoff_reviewed", {
        title: "Կանխիկի հանձնումը մերժվեց",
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
  res.json(await loadHandoff(handoffId));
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
            p.erp_customer_id_snapshot, p.sales_manager_name_snapshot, p.payment_date, p.status, ${WORKBOOK_HAS_SQL} AS in_excel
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
