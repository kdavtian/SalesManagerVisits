// ERP (Excel) codes of customers (plan step X3b, owner decision 2026-12-25: "keep requiring code. after submitting an order, app should
// suggest give a erp id to that customer and suggest next free id (user can accept, or type his own). order can't be approved without
// erp id."). One place for: the next free code, the check every code the app saves goes through, giving a code to a customer that has
// none, and the log of every code the app gives or changes (migration 268). Who may give a code is roles.js canAssignErpCustomerId
// (unchanged); the unique index of migration 069 decides a race between two people giving the same code.
//
// Review decisions (orchestrator, 2026-12-26):
// - M1: the app SUGGESTS a code only while the Excel is stopped (erp/excelStopped.js). While the Excel runs it numbers its own new
//   customers: the person types the Excel's code (or picks the Excel customer), no suggestion.
// - M2: codes are 5 digits. A code is accepted when it is 5 digits, or when the Excel already knows it (its customer list or its order
//   history: linking a known Excel customer). Anything else: 400 erp_id_format. "The highest code" counts only 5-digit codes.
import { canAssignErpCustomerId, givesAnyErpCode } from "../shared/roles.js";
import { excelStopped } from "../erp/excelStopped.js";

// The internal stock account of the Excel; never given to a customer (it belongs to "Castrol Office" / the inventory rows).
export const RESERVED_ERP_CODES = ["10000"];
export const ERP_CODE_RE = /^[0-9]{5}$/;
// The first code when nothing 5-digit exists yet (a fresh database).
const FIRST_CODE = 10001;
const FIVE_DIGITS_SQL = "'^[0-9]{5}$'";

// The highest 5-digit code in use or used before: customers' codes, the Excel's customer list, and the customers of the Excel's order
// history (a customer that left the Excel's list keeps its code: reusing it would merge two customers' history). Codes are trimmed.
// erp_order_lines holds hundreds of thousands of lines but a few thousand customers: its distinct codes are read with a loose index scan
// (one index probe per customer on idx_erp_order_lines_customer_order) instead of reading every line.
const HIGHEST_CODE_SQL = `
  WITH RECURSIVE line_codes AS (
    (SELECT erp_customer_id AS code FROM erp_order_lines ORDER BY erp_customer_id LIMIT 1)
    UNION ALL
    SELECT (SELECT l.erp_customer_id FROM erp_order_lines l WHERE l.erp_customer_id > lc.code ORDER BY l.erp_customer_id LIMIT 1)
      FROM line_codes lc WHERE lc.code IS NOT NULL
  )
  SELECT max(btrim(code)) AS code FROM (
    SELECT erp_customer_id AS code FROM customers WHERE btrim(erp_customer_id) ~ ${FIVE_DIGITS_SQL}
    UNION ALL SELECT erp_customer_id FROM erp_customer_data WHERE btrim(erp_customer_id) ~ ${FIVE_DIGITS_SQL}
    UNION ALL SELECT code FROM line_codes WHERE btrim(code) ~ ${FIVE_DIGITS_SQL}
  ) used`;

async function reservedCodes(db) {
  const { rows } = await db.query("SELECT bonus_office_erp_customer_id AS code FROM app_settings WHERE id = 1");
  return new Set([...RESERVED_ERP_CODES, ...rows.map((r) => String(r.code ?? "").trim()).filter(Boolean)]);
}

// The next 5-digit number after the highest code, skipping the reserved codes (10000, the office code) and any code already taken.
// (Five digits sort as numbers, so max() of the text is the numeric maximum.)
export async function nextFreeErpId(db) {
  const { rows } = await db.query(HIGHEST_CODE_SQL);
  let n = rows[0]?.code ? Number(rows[0].code) + 1 : FIRST_CODE;
  const reserved = await reservedCodes(db);
  for (let i = 0; i < 1000 && n <= 99999; i++, n++) {
    const code = String(n).padStart(5, "0");
    if (reserved.has(code)) continue;
    const { rows: taken } = await db.query("SELECT 1 FROM customers WHERE btrim(erp_customer_id) = $1 LIMIT 1", [code]);
    if (!taken.length) return code;
  }
  return null; // 99999 reached: no 5-digit code is left to suggest; typing one the Excel knows still works
}

// The suggestion the app offers: the next free code while the Excel is stopped, none while it runs (M1).
export async function suggestErpId(db) {
  return (await excelStopped(db)) ? nextFreeErpId(db) : null;
}

const fail = (status, body) => ({ ok: false, status, body });

// The check every code the app saves goes through (give, the customer edit, a new customer). -> { ok: true, value } or a refusal.
// Not for a code the customer already has (re-saving it unchanged is no change).
export async function checkErpCode(db, code) {
  const value = String(code ?? "").trim();
  if (!value) return fail(400, { error: "Type an ERP customer ID", code: "erp_id_empty" });
  if ((await reservedCodes(db)).has(value)) {
    return fail(409, { error: `${value} is the company's own account in the Excel`, code: "erp_id_reserved", suggestion: await suggestErpId(db) });
  }
  if (!ERP_CODE_RE.test(value) && !(await excelKnows(db, value))) {
    return fail(400, { error: "An ERP customer ID is 5 digits (or a code the Excel already has)", code: "erp_id_format", suggestion: await suggestErpId(db) });
  }
  return { ok: true, value };
}

async function excelKnows(db, value) {
  const { rows } = await db.query(
    `SELECT 1 FROM erp_customer_data WHERE btrim(erp_customer_id) = $1
     UNION ALL (SELECT 1 FROM erp_order_lines WHERE erp_customer_id = $1 LIMIT 1) LIMIT 1`,
    [value]
  );
  return rows.length > 0;
}

// otherChannel: the Excel customer's channel when the person confirmed linking a customer of another channel (review L6 / X3b-final 4)
export async function logErpCodeChange(db, { customerId, oldCode, newCode, source, orderId = null, suggested = null, userId, otherChannel = null }) {
  await db.query(
    `INSERT INTO customer_erp_code_log (customer_id, old_code, new_code, source, order_id, suggested, changed_by, other_channel)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [customerId, oldCode ?? null, newCode ?? null, source, orderId, suggested, userId, otherChannel]
  );
}

// L6: the Excel customer behind a typed code belongs to another channel than this customer's (its Sales_Rep column). Null when it does not.
export async function otherChannelOf(db, value, customerChannel) {
  if (!customerChannel) return null;
  const { rows } = await db.query("SELECT btrim(assigned_sales_rep) AS channel FROM erp_customer_data WHERE btrim(erp_customer_id) = $1 LIMIT 1", [value]);
  const channel = rows[0]?.channel;
  return channel && channel.toUpperCase() !== String(customerChannel).trim().toUpperCase() ? channel : null;
}

// Gives a code to a customer that has none. `db` is a connected client (the caller's transaction) or the pool: the update, the Bronze
// step-up and the log line are one transaction either way. Answers { ok: true, customer } or { ok: false, status, body }:
//   403 not allowed (canAssignErpCustomerId), 400 erp_id_empty / erp_id_format, 409 erp_id_reserved (10000), 409 erp_id_already_set
//   (someone gave it a code meanwhile), 409 erp_id_taken (another customer has it; body.suggestion = the next free code while the Excel is
//   stopped, else null), 409 erp_id_other_channel (the Excel customer is another channel's: sent again with confirmOtherChannel to link).
export async function giveErpCode(db, { customerId, code, user, source, orderId = null, suggested = null, confirmOtherChannel = false }) {
  const ownTx = typeof db.release !== "function";
  const client = ownTx ? await db.connect() : db;
  try {
    if (ownTx) await client.query("BEGIN");
    const { rows: [customer] } = await client.query("SELECT id, erp_customer_id, created_by, customer_tier, sales_channel FROM customers WHERE id = $1 FOR UPDATE", [customerId]);
    if (!customer) return await rollback(client, ownTx, fail(404, { error: "Customer not found" }));
    if (!canAssignErpCustomerId(user.role, customer.created_by, user.id)) {
      return await rollback(client, ownTx, fail(403, { error: "Not allowed to give this customer an ERP customer ID", code: "erp_id_not_allowed" }));
    }
    if (customer.erp_customer_id && String(customer.erp_customer_id).trim()) {
      return await rollback(client, ownTx, fail(409, { error: "This customer already has an ERP customer ID", code: "erp_id_already_set", erp_customer_id: customer.erp_customer_id }));
    }
    const checked = await checkErpCode(client, code);
    if (!checked.ok) return await rollback(client, ownTx, checked);
    const value = checked.value;
    const { rows: [other] } = await client.query("SELECT id FROM customers WHERE btrim(erp_customer_id) = $1 AND id <> $2 LIMIT 1", [value, customerId]);
    if (other) return await rollback(client, ownTx, await takenBody(client, value));
    const otherChannel = await otherChannelOf(client, value, customer.sales_channel);
    if (otherChannel && !confirmOtherChannel) return await rollback(client, ownTx, otherChannelBody(otherChannel));

    await client.query("SAVEPOINT give_erp_code");
    let updated;
    try {
      // ERP code means at least Bronze (the same step-up as the customer edit, customers.js PATCH): only from Potential, logged
      ({ rows: [updated] } = await client.query(
        `UPDATE customers SET erp_customer_id = $1, customer_tier = CASE WHEN customer_tier = 'potential' THEN 'bronze' ELSE customer_tier END
          FROM (SELECT set_config('app.actor_id', $3, true)) AS actor
          WHERE customers.id = $2 RETURNING customers.*`,
        [value, customerId, String(user.id)]
      ));
    } catch (err) {
      if (err.code !== "23505") throw err;
      await client.query("ROLLBACK TO SAVEPOINT give_erp_code");
      return await rollback(client, ownTx, await takenBody(client, value));
    }
    if (customer.customer_tier === "potential") {
      await client.query(
        `INSERT INTO customer_level_audit (customer_id, old_tier, new_tier, reason, changed_by) VALUES ($1, 'potential', 'bronze', 'ERP ID assigned', $2)`,
        [customerId, user.id]
      );
    }
    await logErpCodeChange(client, { customerId, oldCode: null, newCode: value, source, orderId, suggested, userId: user.id, otherChannel });
    if (ownTx) await client.query("COMMIT");
    return { ok: true, customer: updated };
  } catch (err) {
    if (ownTx) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    if (ownTx) client.release();
  }
}

export const otherChannelBody = (channel) => fail(409, { error: `This Excel customer belongs to ${channel}; link anyway?`, code: "erp_id_other_channel", channel });

async function rollback(client, ownTx, result) {
  if (ownTx) await client.query("ROLLBACK");
  return result;
}

async function takenBody(db, value) {
  return fail(409, { error: `ERP customer ID ${value} is already taken`, code: "erp_id_taken", suggestion: await suggestErpId(db) });
}

// Review L3: an order saved as a draft by someone who may not give this customer a code ("the office will give it one"): the active people
// whose role may give any customer a code (roles.js givesAnyErpCode, the one source) are told, once per customer per Yerevan day.
export async function notifyErpCodeNeeded(db, { customerId, customerName, notify }) {
  const url = `/#/customers/${customerId}`;
  // (the created_at bound keeps the dedupe on the newest rows of the notifications table)
  const { rows: already } = await db.query(
    `SELECT 1 FROM notifications WHERE type = 'erp_code_needed' AND url = $1 AND created_at > now() - interval '2 days'
       AND (created_at AT TIME ZONE 'Asia/Yerevan')::date = (now() AT TIME ZONE 'Asia/Yerevan')::date LIMIT 1`,
    [url]
  );
  if (already.length) return 0;
  const { rows: people } = await db.query("SELECT id, role FROM users WHERE status = 'active'");
  const recipients = people.filter((u) => givesAnyErpCode(u.role));
  for (const r of recipients) {
    await notify(r.id, "erp_code_needed", {
      title: "Excel կոդ է պետք",
      body: `${customerName}-ի պատվերը սևագիր է, քանի որ հաճախորդը Excel կոդ չունի։ Տվեք կոդը հաճախորդի քարտում։`,
      url,
    });
  }
  return recipients.length;
}
