// Cashflow rows "possibly entered twice": made in the app (by hand or from a bank line) while the Excel sheet holds the same movement.
// Owner, 2026-12-05: one 63,500 payment typed in the app and later in Excel was counted twice. Owner, 2026-12-06: the warning must be
// simple, and the person must be able to say "checked, both are right".
// The same movement = the same day, amount, currency, customer and category. A row without a customer (fuel, salary ...) must also be on
// the same account: two equal expenses on one day from two accounts are two expenses.
import { pool } from "../db/pool.js";

// `m` = the app row, `x` = the Excel row
const SAME = `x.origin = 'excel' AND x.entry_date = m.entry_date AND x.amount = m.amount AND x.currency = m.currency
  AND x.erp_customer_id IS NOT DISTINCT FROM m.erp_customer_id AND x.category_id IS NOT DISTINCT FROM m.category_id
  AND (m.erp_customer_id IS NOT NULL OR x.account_id IS NOT DISTINCT FROM m.account_id)`;

// The app rows still to check (newest first, at most 50) and how many there are in all. A row marked "both are right" is left out --
// until Excel gets one more matching row than it had then (the second payment was typed into Excel too: three rows for two payments).
export async function excelTwins(db = pool) {
  const { rows } = await db.query(
    `SELECT m.id, m.entry_date::text AS date, m.amount::float8 AS amount, m.currency, m.erp_customer_id, cu.name AS customer_name, c.name AS category,
            a.name AS account, m.origin, COUNT(*) OVER ()::int AS total
       FROM cash_entries m
       LEFT JOIN cash_categories c ON c.id = m.category_id
       LEFT JOIN cash_accounts a ON a.id = m.account_id
       LEFT JOIN customers cu ON cu.erp_customer_id = m.erp_customer_id
      WHERE m.origin <> 'excel'
        AND (SELECT count(*) FROM cash_entries x WHERE ${SAME}) > COALESCE(CASE WHEN m.twin_checked_at IS NOT NULL THEN m.twin_checked_n END, 0)
      ORDER BY m.entry_date DESC, m.id DESC LIMIT 50`
  );
  return { n: rows[0]?.total ?? 0, rows: rows.map(({ total, ...r }) => r) };
}

// Does Excel already hold the movement about to be added in the app? `v` = the cleaned entry (cashflow.js cleanEntry).
export async function excelHasSame(v, db = pool) {
  const { rows } = await db.query(
    `SELECT 1 FROM cash_entries x,
            (SELECT $1::date AS entry_date, $2::numeric AS amount, $3::text AS currency, $4::text AS erp_customer_id, $5::int AS category_id, $6::int AS account_id) m
      WHERE ${SAME} LIMIT 1`,
    [v.entry_date, v.amount, v.currency, v.erp_customer_id || null, v.category_id, v.account_id]
  );
  return rows.length > 0;
}

// "Both are right": the row stays and is not listed again while Excel holds no more matching rows than now. false = no such app row.
export async function markTwinChecked(db, id, userId) {
  const { rowCount } = await db.query(
    `UPDATE cash_entries m SET twin_checked_at = now(), twin_checked_by = $2, twin_checked_n = (SELECT count(*) FROM cash_entries x WHERE ${SAME})
      WHERE m.id = $1 AND m.origin <> 'excel'`,
    [id, userId]
  );
  return rowCount > 0;
}

// Plan X2: an "Oil order" row about to be added or changed while an app payment of the same customer and amount, within 5 days, is
// already recorded in Cashflow (its own row, or her row linked to it: payment_cash_links). The same money typed again out of habit would
// count twice; she can still save it when it really is a second payment. `v` = the cleaned entry, `exceptId` = the row being edited.
// -> the payment's id, or null.
export async function paymentTwinOf(v, exceptId = null, db = pool) {
  if (!(Number(v.amount_amd) > 0) || !v.category_id) return null;
  const { rows } = await db.query(
    `SELECT p.id FROM payments p JOIN customers cu ON cu.id = p.customer_id
      WHERE EXISTS (SELECT 1 FROM cash_categories k WHERE k.id = $1 AND lower(k.name) = 'oil order')
        AND NULLIF(btrim($2::text), '') IS NOT NULL AND btrim(cu.erp_customer_id) = btrim($2::text)
        AND round(p.amount_amd) = round($3::numeric)
        AND (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date BETWEEN $4::date - 5 AND $4::date + 5
        AND EXISTS (SELECT 1 FROM payment_cash_links l WHERE l.payment_id = p.id AND l.cash_entry_id IS DISTINCT FROM $5::int)
      ORDER BY p.id LIMIT 1`,
    [v.category_id, v.erp_customer_id ?? null, v.amount_amd, v.entry_date, exceptId]
  );
  return rows[0]?.id ?? null;
}
export const paymentTwinRefusal = (paymentId) => ({ error: `This payment is already in Cashflow (from payment ${paymentId})`, code: "twin_of_payment", payment_id: paymentId });
