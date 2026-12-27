// Excel "Balance" rows -> the app's cash handovers (owner, 2026-11-16).
//
// In the Excel Cashflow sheet, a rep's cash reaching the office is a pair of "Balance" rows: -X on the rep's cash box ("Cash DVT") and +X on
// the office box ("Cash"), on the same or the next day. After each Excel upload (and every few hours) every such pair is matched once:
//   1. the rep's handover of exactly X waiting for the accountant          -> confirmed (marked "from Excel")
//   2. else the rep's cash in hand up to that day adds up to exactly X     -> a handover to the accountant is created and confirmed
//      (all of it, or the oldest payments that add up to X)                    (owner: "if recorded in Excel > create handover")
//   1b. else the ONE handover of exactly X from the rep still waiting for a director -> confirmed, and handed on to the accountant (owner,
//      2026-12-27: "close the hand-over when the Excel Balance matches exactly"); both marked "from Excel", confirmed by the accountant, so it
//      stays visible that the director never confirmed the count. Two that fit = a task, nobody guesses.
//   (the rep already handed exactly X on through the usual chain, confirmed -> nothing to do: "already")
//   3. anything else (a different amount) -> a task for the accountant (owner: "Task")
// The app never invents money: a pair is acted on only when the app's own payments add up to the Excel amount exactly.
// Q1 (owner): the money in the office box is the ACCOUNTANT's (the end of the chain).
//
// Test mode first (app_settings.excel_balance_mode = 'shadow'): every pair is matched and written down with what WOULD happen, nothing is
// changed. 'live' acts. A pair is known by its content (the Excel rows are re-inserted on every upload), so it is acted on once per mode.
// Only pairs from the payments cut-over (and the last 30 days) count: older ones are the archive. Live acts on pairs from the day it was
// switched on, except 1b: a handover STILL waiting for a director is closed by an earlier pair too (declared by the pair's day). A pair that
// was only a task is looked at again on every run: the handover may have been declared, decided or sent on since.
import { pool } from "../db/pool.js";
import { CASH_IN_HAND_SQL } from "./cashCustody.js";
import { confirmHandoffInTx } from "./handoffConfirm.js";
import { usersWithRole, createOpsTask } from "../team/opsTasks.js";
import { notifyUser } from "../shared/notifications.js";

const LOOKBACK_DAYS = 30;
const amd = (n) => Math.round(Number(n)).toLocaleString("en-US");
// money compared in luma (1/100 AMD) as whole numbers: payments may carry fractions, and "exactly equal" must mean exactly
export const toLuma = (n) => Math.round(Number(n) * 100);
const dayOf = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const addDays = (day, n) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// The Balance pairs (pure, unit-tested): an outflow and an inflow of the same amount on another box, the same or the next day; each row is
// used once, in date order. `prefer(out, inflow)`: an inflow it accepts is taken before any other (a rep's box -> the office box first, so a
// bank transfer of the same amount the same day never steals the rep's hand-over). Key: date | amount | from box id | to box id | n-th
// identical pair (box ids, not names: renaming a box must not make an acted-on pair look new).
export function pairBalanceRows(rows, { prefer = () => false } = {}) {
  const sorted = [...rows].sort((a, b) => dayOf(a.entry_date).localeCompare(dayOf(b.entry_date)) || a.id - b.id);
  const ins = sorted.filter((r) => Number(r.amount_amd) > 0);
  const outs = sorted.filter((r) => Number(r.amount_amd) < 0);
  const used = new Set();
  const matched = new Map(); // outflow id -> inflow
  const fits = (out, r) =>
    !used.has(r.id) && toLuma(r.amount_amd) === -toLuma(out.amount_amd) && r.account_id !== out.account_id &&
    dayOf(r.entry_date) >= dayOf(out.entry_date) && dayOf(r.entry_date) <= addDays(dayOf(out.entry_date), 1);
  // two passes: every preferred pair (a rep's box -> the office box) over all rows first, then the rest -- an unrelated row earlier in the
  // day can never take the office inflow a rep's hand-over needs
  for (const pass of [true, false]) {
    for (const out of outs) {
      if (matched.has(out.id)) continue;
      const inflow = ins.find((r) => fits(out, r) && (!pass || prefer(out, r)));
      if (!inflow) continue;
      used.add(inflow.id);
      matched.set(out.id, inflow);
    }
  }
  const seen = new Map();
  const pairs = [];
  for (const out of outs) {
    const inflow = matched.get(out.id);
    if (!inflow) continue;
    const day = dayOf(out.entry_date);
    const luma = -toLuma(out.amount_amd);
    const base = `${day}|${luma}|${out.account_id}|${inflow.account_id}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    pairs.push({ key: `${base}|${n}`, day, luma, amount: luma / 100, from: out, to: inflow });
  }
  return pairs;
}

// Which sales manager a cash box belongs to (its only sales-manager holder, else the sales direction whose cash source it is), and which
// boxes are the office's (held by an accountant, or the box called "Cash"), with the accountant who receives.
async function loadBoxes(db) {
  const [{ rows: holders }, { rows: channels }, { rows: accounts }, accountants] = await Promise.all([
    db.query("SELECT h.account_id, u.id AS user_id, u.role FROM cash_desk_holders h JOIN users u ON u.id = h.user_id"),
    db.query(
      `SELECT lower(sc.cash_source) AS source, sc.manager_user_id FROM sales_channels sc JOIN users u ON u.id = sc.manager_user_id
       WHERE sc.active AND sc.cash_source IS NOT NULL AND u.role = 'sales_manager'`
    ),
    db.query("SELECT id, name, COALESCE(excel_aliases, '{}') AS aliases FROM cash_accounts"),
    usersWithRole("accountant", db),
  ]);
  const repOf = new Map();
  const officeOf = new Map(); // account id -> the accountant receiving
  for (const a of accounts) {
    const reps = holders.filter((h) => h.account_id === a.id && h.role === "sales_manager").map((h) => h.user_id);
    if (reps.length === 1) repOf.set(a.id, reps[0]);
    else if (!reps.length) {
      const names = [a.name, ...a.aliases].map((x) => String(x).toLowerCase());
      const owners = [...new Set(channels.filter((c) => names.includes(c.source)).map((c) => c.manager_user_id))];
      if (owners.length === 1) repOf.set(a.id, owners[0]);
    }
    const acc = holders.filter((h) => h.account_id === a.id && h.role === "accountant").map((h) => h.user_id);
    if (acc.length) officeOf.set(a.id, acc[0]);
    else if (String(a.name).trim().toLowerCase() === "cash" && accountants.length) officeOf.set(a.id, accountants[0]);
  }
  return { repOf, officeOf };
}

// What to do with one pair (inside the caller's transaction; `lock` adds FOR UPDATE).
async function decide(client, pair, repId, accountantId, { lock, mode, early = false }) {
  // the rep's waiting hand-overs of this amount are locked before anything is read: a person confirming one at this moment is waited for, and
  // the queries below then see it as confirmed -- never as gone, which made another hand-over of the same amount look like the only one
  if (lock) await client.query("SELECT id FROM cash_handoffs WHERE from_user_id = $1 AND status = 'pending' AND round(amount_amd * 100) = $2 ORDER BY id FOR UPDATE", [repId, pair.luma]);
  // a pair of the same rep and amount already acted on a day around (an Excel date corrected, a row re-typed): never act twice -- the
  // accountant looks
  const { rows: [twin] } = await client.query(
    `SELECT 1 FROM excel_balance_links WHERE mode = $1 AND pair_key <> $2 AND rep_id = $3 AND round(amount_amd * 100) = $4
       AND entry_date BETWEEN $5::date - 1 AND $5::date + 1 AND outcome IN ('confirmed_existing', 'created', 'already') LIMIT 1`,
    [mode, pair.key, repId, pair.luma, pair.day]
  );
  if (twin) return { outcome: "task", inHand: null, twin: true };
  const forUpdate = lock ? "FOR UPDATE OF h" : "";
  // hand-overs another Excel pair already used are never used again
  const notUsed = "NOT EXISTS (SELECT 1 FROM excel_balance_links l WHERE l.handoff_id = h.id AND l.mode = 'live')";
  const { rows: [waiting] } = await client.query(
    `SELECT h.* FROM cash_handoffs h JOIN users u ON u.id = h.to_user_id
     WHERE h.from_user_id = $1 AND h.status = 'pending' AND u.role = 'accountant' AND round(h.amount_amd * 100) = $2
       AND (h.submitted_at AT TIME ZONE 'Asia/Yerevan')::date BETWEEN $3::date - 7 AND $3::date + 1 AND ${notUsed}
     ORDER BY h.submitted_at LIMIT 1 ${forUpdate}`,
    [repId, pair.luma, pair.day]
  );
  if (waiting) return { outcome: "confirmed_existing", handoff: waiting };
  // the usual chain: the rep already handed exactly this amount on (to a director, confirmed) -- the Excel only records it; nothing to do
  const { rows: [handled] } = await client.query(
    `SELECT h.id FROM cash_handoffs h
     WHERE h.from_user_id = $1 AND h.status = 'confirmed' AND round(h.amount_amd * 100) = $2
       AND (h.submitted_at AT TIME ZONE 'Asia/Yerevan')::date BETWEEN $3::date - 7 AND $3::date + $4::int AND ${notUsed}
     ORDER BY h.submitted_at LIMIT 1`,
    [repId, pair.luma, pair.day, early ? 0 : 1]
  );
  if (handled) return { outcome: "already", handoff: handled };
  // Waiting for a director (or the CEO: he did not confirm it, and the money is in the accountant's box) while the Excel already shows exactly this money in the office: acted on only when ONE hand-over fits and its
  // payments really add up to it.
  const { rows: atDirectors } = await client.query(
    `SELECT h.*, COALESCE(u.name_hy, u.name) AS to_name FROM cash_handoffs h JOIN users u ON u.id = h.to_user_id
     WHERE h.from_user_id = $1 AND h.status = 'pending' AND u.role <> 'accountant' AND round(h.amount_amd * 100) = $2
       AND (h.submitted_at AT TIME ZONE 'Asia/Yerevan')::date BETWEEN $3::date - 7 AND $3::date + $4::int AND ${notUsed}
       AND (SELECT round(SUM(p.amount_amd) * 100) FROM cash_handoff_items i JOIN payments p ON p.id = i.payment_id WHERE i.handoff_id = h.id) = $2
     ORDER BY h.submitted_at ${forUpdate}`,
    // a pair from before the switch is never matched with a hand-over declared after it: that is probably other money
    [repId, pair.luma, pair.day, early ? 0 : 1]
  );
  if (atDirectors.length === 1) return { outcome: "confirmed_existing", handoff: atDirectors[0], director: atDirectors[0].to_name };
  const { rows: cash } = await client.query(
    `SELECT p.id, p.amount_amd FROM payments p
     WHERE p.current_holder_id = $1 AND p.pending_handoff_id IS NULL AND p.payment_date <= $2::date AND ${CASH_IN_HAND_SQL}
     ORDER BY p.payment_date, p.id ${lock ? "FOR UPDATE OF p" : ""}`,
    [repId, pair.day]
  );
  // the oldest payments that add up to exactly the Excel amount (all of them is the usual case), in luma: never rounded per payment
  let sum = 0;
  const take = [];
  // two or more hand-overs fit: a task, whatever cash is also in hand
  for (const p of atDirectors.length ? [] : cash) {
    sum += toLuma(p.amount_amd);
    take.push(p.id);
    if (sum === pair.luma) return { outcome: "created", paymentIds: take };
    if (sum > pair.luma) break;
  }
  const inHand = cash.reduce((s, p) => s + toLuma(p.amount_amd), 0) / 100;
  const { rows: [atDirector] } = await client.query(
    "SELECT 1 FROM cash_handoffs WHERE from_user_id = $1 AND status = 'pending' AND round(amount_amd * 100) = $2 LIMIT 1",
    [repId, pair.luma]
  );
  return { outcome: "task", inHand, atDirector: Boolean(atDirector) };
}

// The Excel shows the money in the office box: the hand-over to the director is closed and the same payments go on to the accountant. The
// accountant (whose Excel it is) stands as the one who confirmed, never the director, who did not.
async function confirmThroughDirector(client, handoff, accountantId, note) {
  await confirmHandoffInTx(client, handoff, { confirmerId: accountantId, fromExcel: true });
  const { rows: [onward] } = await client.query(
    `INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by, note, from_excel)
     VALUES ($1, $2, $3, 'pending', $2, $4, true) RETURNING *`,
    [handoff.to_user_id, accountantId, handoff.amount_amd, note]
  );
  await client.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) SELECT $1, payment_id FROM cash_handoff_items WHERE handoff_id = $2", [onward.id, handoff.id]);
  await confirmHandoffInTx(client, onward, { confirmerId: accountantId, fromExcel: true });
}

export async function syncExcelBalance({ db = pool, now = new Date() } = {}) {
  const { rows: [st] } = await db.query("SELECT excel_balance_mode AS mode, payments_cutover, excel_balance_live_since FROM app_settings WHERE id = 1");
  const mode = st?.mode ?? "off";
  if (mode === "off") return { mode, pairs: 0 };
  const lockClient = await db.connect();
  try {
    const { rows: [got] } = await lockClient.query("SELECT pg_try_advisory_lock(hashtext('excel_balance_sync')) AS ok");
    if (!got.ok) return { mode, skipped: "busy" };
    try {
      return await runSync(db, mode, st.payments_cutover, st.excel_balance_live_since, now);
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock(hashtext('excel_balance_sync'))");
    }
  } finally {
    lockClient.release();
  }
}

async function runSync(db, mode, cutover, liveSince, now) {
  const today = now.toISOString().slice(0, 10);
  const since = [addDays(today, -LOOKBACK_DAYS), cutover ? dayOf(cutover) : null].filter(Boolean).sort().at(-1);
  // live acts only on pairs from the day it was switched on (the weeks before went through the normal chain); an earlier pair only closes a
  // hand-over still waiting for a director, or is noted as "already" so that hand-over is not used for another pair
  const actsFrom = mode === "live" && liveSince ? dayOf(liveSince) : since;
  const { rows } = await db.query(
    `SELECT e.id, e.entry_date, e.amount_amd, e.account_id, a.name AS account_name
     FROM cash_entries e JOIN cash_categories c ON c.id = e.category_id JOIN cash_accounts a ON a.id = e.account_id
     WHERE e.origin = 'excel' AND lower(c.name) = 'balance' AND e.entry_date >= $1::date - 1`,
    [since]
  );
  const { repOf, officeOf } = await loadBoxes(db);
  const prefer = (out, inflow) => repOf.has(out.account_id) && officeOf.has(inflow.account_id);
  const pairs = pairBalanceRows(rows, { prefer }).filter((p) => p.day >= since && repOf.has(p.from.account_id) && officeOf.has(p.to.account_id));
  const { rows: done } = await db.query("SELECT pair_key, outcome, detail FROM excel_balance_links WHERE mode = $1 AND pair_key = ANY($2::text[])", [mode, pairs.map((p) => p.key)]);
  // a mismatch is looked at again (the rep declared his hand-over after the upload, one of two equal ones was decided, a refused one was sent
  // to the accountant): only a suspected repeat ("twin") stays the accountant's question
  const looksAgain = (r) => r.outcome === "task" && !/"twin":true/.test(r.detail ?? "");
  const doneKeys = new Set(done.filter((r) => !looksAgain(r)).map((r) => r.pair_key));
  const retryKeys = new Set(done.filter(looksAgain).map((r) => r.pair_key));
  const result = { mode, pairs: pairs.length, confirmed_existing: 0, created: 0, already: 0, task: 0 };
  const notices = [];
  for (const pair of pairs.filter((p) => !doneKeys.has(p.key))) {
    const repId = repOf.get(pair.from.account_id);
    const accountantId = officeOf.get(pair.to.account_id);
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      // the pair is claimed first: a second run (or server) finds it taken and does nothing
      const retry = retryKeys.has(pair.key);
      const { rowCount } = retry
        ? await client.query("SELECT 1 FROM excel_balance_links WHERE pair_key = $1 AND mode = $2 AND outcome = 'task' FOR UPDATE", [pair.key, mode])
        : await client.query(
        `INSERT INTO excel_balance_links (pair_key, mode, entry_date, amount_amd, from_account, to_account, rep_id, outcome)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'task') ON CONFLICT (pair_key, mode) DO NOTHING`,
        [pair.key, mode, pair.day, pair.amount, pair.from.account_name, pair.to.account_name, repId]
      );
      if (!rowCount) {
        await client.query("ROLLBACK");
        continue;
      }
      const live = mode === "live";
      const d = await decide(client, pair, repId, accountantId, { lock: live, mode, early: pair.day < actsFrom });
      const early = pair.day < actsFrom;
      // the accountant settled this mismatch by hand (ticked its line, closed the task): the pair is final, it never takes other money later
      if (retry && live && !(await lineStillOpen(client, pair, repId))) {
        await client.query("ROLLBACK");
        continue;
      }
      if ((retry || early) && !d.director && d.outcome !== "already" && (early || d.outcome !== "confirmed_existing")) {
        await client.query("ROLLBACK");
        continue;
      }
      let handoffId = d.handoff?.id ?? null;
      let detail = null;
      if (d.director) detail = JSON.stringify({ director: d.director });
      if (d.director && live) {
        await confirmThroughDirector(client, d.handoff, accountantId, excelNote(pair));
        const people = new Set([repId, d.handoff.submitted_by, d.handoff.to_user_id].filter(Boolean));
        for (const id of people) notices.push({ repId: id, handoffId, amount: pair.amount });
      } else if (d.outcome === "confirmed_existing" && live) {
        await confirmHandoffInTx(client, d.handoff, { confirmerId: d.handoff.to_user_id, fromExcel: true });
        notices.push({ repId, handoffId, amount: pair.amount });
        // the person who declared it for the rep (a director) is told too, as on a person's confirm
        if (d.handoff.submitted_by && d.handoff.submitted_by !== repId) notices.push({ repId: d.handoff.submitted_by, handoffId, amount: pair.amount });
      } else if (d.outcome === "created" && live) {
        const { rows: [h] } = await client.query(
          `INSERT INTO cash_handoffs (from_user_id, to_user_id, amount_amd, status, submitted_by, note, from_excel)
           VALUES ($1, $2, (SELECT SUM(amount_amd) FROM payments WHERE id = ANY($3::int[])), 'pending', $2, $4, true) RETURNING *`,
          // the hand-over is exactly what its payments add up to (equal to the Excel amount, compared in luma)
          [repId, accountantId, d.paymentIds, excelNote(pair)]
        );
        await client.query("INSERT INTO cash_handoff_items (handoff_id, payment_id) SELECT $1, unnest($2::int[])", [h.id, d.paymentIds]);
        await confirmHandoffInTx(client, h, { confirmerId: accountantId, fromExcel: true });
        handoffId = h.id;
        notices.push({ repId, handoffId, amount: pair.amount });
      } else if (d.outcome === "created") {
        detail = JSON.stringify({ payments: d.paymentIds.length });
      }
      if (d.outcome === "task") {
        // numbers only: the screen writes them in the reader's language
        detail = JSON.stringify(d.twin ? { twin: true } : { in_hand: d.inHand, at_director: d.atDirector });
        // inside the pair's transaction: the line is never lost after the pair is marked done
        if (live) await taskForAccountants(client, [{ pair, repId, inHand: d.inHand, atDirector: d.atDirector, twin: d.twin }]);
      }
      await client.query("UPDATE excel_balance_links SET outcome = $3, handoff_id = $4, detail = $5 WHERE pair_key = $1 AND mode = $2", [pair.key, mode, d.outcome, handoffId, detail]);
      if (retry && live) await tickTaskLine(client, pair, repId);
      await client.query("COMMIT");
      result[d.outcome]++;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Excel Balance pair failed:", err.message);
    } finally {
      client.release();
    }
  }
  if (mode === "live") {
    for (const n of notices) {
      notifyUser(n.repId, "cash_handoff_reviewed", { title: "Կանխիկի հանձնումը գրանցվեց Excel-ից", body: `${amd(n.amount)} AMD`, url: `/#/cash-handoffs/${n.handoffId}` }).catch(() => {});
    }
  }
  return result;
}

const excelNote = (pair) => `Excel Balance ${pair.day}: ${pair.from.account_name} → ${pair.to.account_name}`;
// how a pair's line starts in the accountant's task: also finds it again when the pair is settled later
const linePrefix = (pair, name) => `${pair.day.split("-").reverse().join("-")} · ${name} · Excel՝ ${amd(pair.amount)} AMD (${pair.from.account_name} → ${pair.to.account_name})`;

const LINES_SQL = `FROM task_items i JOIN tasks t ON t.id = i.task_id WHERE t.auto_kind = 'cash_balance_check' AND starts_with(i.text, $1)`;
async function lineStillOpen(client, pair, repId) {
  const { rows: [rep] } = await client.query("SELECT COALESCE(name_hy, name) AS name FROM users WHERE id = $1", [repId]);
  const { rows: [l] } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE t.status = 'open' AND NOT i.done)::int AS open, COUNT(*) FILTER (WHERE t.status <> 'open' OR i.done)::int AS settled ${LINES_SQL}`,
    [linePrefix(pair, rep?.name ?? "—").slice(0, 300)]
  );
  return l.open > 0 && l.settled === 0;
}

// The pair is settled: its line in the accountants' open task is ticked, and a task with nothing left is done.
async function tickTaskLine(client, pair, repId) {
  const { rows: [rep] } = await client.query("SELECT COALESCE(name_hy, name) AS name FROM users WHERE id = $1", [repId]);
  const { rows } = await client.query(
    `UPDATE task_items i SET done = true, done_at = now() FROM tasks t
     WHERE t.id = i.task_id AND i.id IN (
       -- ONE line per task: two identical pairs of a day have identical lines
       SELECT DISTINCT ON (x.task_id) x.id FROM task_items x JOIN tasks xt ON xt.id = x.task_id
        WHERE xt.auto_kind = 'cash_balance_check' AND xt.status = 'open' AND NOT x.done AND starts_with(x.text, $1) ORDER BY x.task_id, x.id)
     RETURNING t.id`,
    [linePrefix(pair, rep?.name ?? "—").slice(0, 300)]
  );
  await client.query(
    `UPDATE tasks t SET status = 'done', completed_at = now(), updated_at = now()
     WHERE t.id = ANY($1::int[]) AND NOT EXISTS (SELECT 1 FROM task_items i WHERE i.task_id = t.id AND NOT i.done)`,
    [rows.map((r) => r.id)]
  );
}

// One open task per accountant: new mismatches are added to it as lines.
async function taskForAccountants(db, lines) {
  const { rows: names } = await db.query("SELECT id, COALESCE(name_hy, name) AS name FROM users WHERE id = ANY($1::int[])", [lines.map((l) => l.repId)]);
  const nameOf = new Map(names.map((r) => [r.id, r.name]));
  const items = lines.map(
    (l) =>
      `${linePrefix(l.pair, nameOf.get(l.repId) ?? "—")}, ${
        l.twin ? "նույն գումարը արդեն գրանցվել է մոտակա օրը․ ստուգիր, կրկնություն չէ՞" : `հավելվածում ձեռքին՝ ${amd(l.inHand)} AMD${l.atDirector ? " · հանձնումը սպասում է տնօրենի մոտ" : ""}`
      }`
  );
  let assignees = await usersWithRole("accountant", db);
  if (!assignees.length) assignees = await usersWithRole("admin", db);
  for (const assigneeId of assignees) {
    const { rows: [open] } = await db.query("SELECT id FROM tasks WHERE auto_kind = 'cash_balance_check' AND assignee_id = $1 AND status = 'open' LIMIT 1", [assigneeId]);
    if (open) {
      const { rows: [m] } = await db.query("SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM task_items WHERE task_id = $1", [open.id]);
      for (const [i, text] of items.entries()) await db.query("INSERT INTO task_items (task_id, text, sort_order) VALUES ($1, $2, $3)", [open.id, text.slice(0, 300), m.next + i]);
    } else {
      await createOpsTask({ kind: "cash_balance_check", title: "Excel-ի Balance-ը չի համընկնում հավելվածի կանխիկի հետ", assigneeId, items, db });
    }
  }
}

// The screen (Cash handovers, accountant / admin / CEO): the mode and the last pairs with what was (or would be) done.
export async function excelBalanceOverview(db = pool) {
  const [{ rows: [st] }, { rows: links }] = await Promise.all([
    db.query("SELECT excel_balance_mode AS mode FROM app_settings WHERE id = 1"),
    db.query(
      `SELECT l.id, l.mode, l.entry_date::text AS entry_date, l.amount_amd::float8 AS amount_amd, l.from_account, l.to_account, l.outcome, l.handoff_id, l.detail,
              l.created_at, COALESCE(u.name_hy, u.name) AS rep_name
       FROM excel_balance_links l LEFT JOIN users u ON u.id = l.rep_id
       WHERE l.mode = (SELECT CASE WHEN excel_balance_mode = 'live' THEN 'live' ELSE 'shadow' END FROM app_settings WHERE id = 1)
       ORDER BY l.entry_date DESC, l.id DESC LIMIT 60`
    ),
  ]);
  return { mode: st?.mode ?? "off", links };
}

export async function setExcelBalanceMode(mode, db = pool) {
  if (!["off", "shadow", "live"].includes(mode)) throw Object.assign(new Error("mode must be off, shadow or live"), { status: 400 });
  // switching to live starts the clock: only Balance pairs from today on are acted on
  await db.query(
    `UPDATE app_settings SET excel_balance_live_since = CASE WHEN $1 = 'live' AND excel_balance_mode <> 'live' THEN (now() AT TIME ZONE 'Asia/Yerevan')::date ELSE excel_balance_live_since END,
       excel_balance_mode = $1 WHERE id = 1`,
    [mode]
  );
}
