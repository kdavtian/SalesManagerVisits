// "Is this payment in the Excel?" -- ONE answer for the "In Excel" chip, the "Not in Excel" filter and number, the anti-fraud watch, the
// dashboards, the live debt and therefore the credit check (owner, 2026-11-29, plan item 1.6: "the books-track rule decides everywhere").
//
// The decision, in this order:
//   1. "From ERP": the Excel sync itself approved the payment                                   -> in the Excel
//   2. the BOOKS TRACK (payments v2, payments2/books.js + matching.js) has a result for it       -> booked = in the Excel, open = not yet
//      A result exists when the payment's copy in customer_payments (bridge.js) is live (not voided), dated on or after the payments v2
//      cutover (app_settings.payments_cutover) and either booked, or still open while the Excel Cash table (cash_entries, origin 'excel')
//      is loaded up to the payment's day or later -- so an empty or stale Cash table never turns every payment into "Not in Excel".
//      The books track accepts sums: one Excel row = several payments (30,000 + 20,000 booked as one 50,000 row) or the reverse.
//   3. otherwise (payments before the cutover, a payment the bridge has not copied yet, a copy voided by a person, a stale Cash table):
//      the OLD rule -- the workbook's cashflow (erp_cashflow_lines) has a row for the same customer, the same amount, within 5 days.
// The SQL below (`p` = the alias of payments) and excelStateOf() in JS are the same rule.
// MONEY (live debt, the credit check, KAD OS "unrecorded", the card's "Payments received"): excelStateOf(..., { forMoney: true }) counts a
// payment as in the Excel when EITHER copy of the workbook holds it (books track booked OR the old rule). The Excel debt comes with the
// cashflow lines in one sync, while the books track reads the Cash table (another push) and re-runs after it, so for a few minutes, or
// while the Cash push is late, it can still say "open" for money the debt already holds: subtracting it then would subtract it twice
// (owner: "nothing double-subtracts"). The grouped case still counts once: 30,000 + 20,000 booked as one 50,000 row is booked.
// A payment younger than 3 days is not called missing yet.
export const EXCEL_GRACE_DAYS = 3;
export const EXCEL_MATCH_DAYS = 5;
export const PAYMENT_DAY = "((p.payment_date AT TIME ZONE 'Asia/Yerevan')::date)";
// The old rule alone (step 3): kept for payments the books track does not judge, and for the admin's "old rule vs books track" list.
export const OLD_RULE_IN_EXCEL_SQL = `(p.erp_customer_id_snapshot IS NOT NULL AND EXISTS (
    SELECT 1 FROM erp_cashflow_lines cf WHERE cf.erp_customer_id = p.erp_customer_id_snapshot AND cf.amount_amd > 0
      AND ROUND(cf.amount_amd) = ROUND(p.amount_amd) AND cf.cashflow_date BETWEEN ${PAYMENT_DAY} - ${EXCEL_MATCH_DAYS} AND ${PAYMENT_DAY} + ${EXCEL_MATCH_DAYS}))`;
const CUTOVER_SQL = "COALESCE((SELECT s.payments_cutover FROM app_settings s WHERE s.id = 1), DATE '2026-11-01')";
// Step 2: true = booked, false = open, NULL = the books track has no result for this payment (then step 3 decides).
export const BOOKS_BOOKED_SQL = `(SELECT bk.books_state <> 'open' FROM customer_payments bk
    WHERE bk.legacy_payment_id = p.id AND bk.voided_at IS NULL AND bk.pay_day >= ${CUTOVER_SQL}
      AND (bk.books_state <> 'open' OR (SELECT MAX(ce.entry_date) FROM cash_entries ce WHERE ce.origin = 'excel' AND ce.entry_date <= (now() AT TIME ZONE 'Asia/Yerevan')::date) >= bk.pay_day))`;
export const IN_EXCEL_SQL = `(COALESCE(p.approved_from_erp, false) OR COALESCE(${BOOKS_BOOKED_SQL}, ${OLD_RULE_IN_EXCEL_SQL}))`;
export const DAYS_OLD_SQL = `((now() AT TIME ZONE 'Asia/Yerevan')::date - ${PAYMENT_DAY})`;
// "Not in Excel": recorded in the app, older than the grace days, and the workbook still shows nothing like it. ONE condition for the
// Payments list's filter and the Cash screen's number, so the number and the list a tap opens are the same payments.
export const EXCEL_MISSING_SQL = `(p.status <> 'rejected' AND p.erp_customer_id_snapshot IS NOT NULL AND ${DAYS_OLD_SQL} >= ${EXCEL_GRACE_DAYS} AND NOT ${IN_EXCEL_SQL})`;

/**
 * The same decision in JS, for code that already holds the facts:
 *   fromErp     payments.approved_from_erp
 *   booksBooked BOOKS_BOOKED_SQL's value (true / false / null)
 *   oldRule     () => boolean, the old one-line-per-payment match, only asked when the books track has no result
 *   forMoney    true for the live debt and anything that adds money up: the old rule is also asked when the books track says open, and
 *               either "in the Excel" wins (never subtract or list twice what the Excel debt already holds; see above)
 * Returns { inExcel, by: 'erp' | 'books' | 'old_rule' }.
 */
export function excelStateOf({ fromErp = false, booksBooked = null, oldRule }, { forMoney = false } = {}) {
  if (fromErp) return { inExcel: true, by: "erp" };
  if (booksBooked === true) return { inExcel: true, by: "books" };
  if (booksBooked === false && !forMoney) return { inExcel: false, by: "books" };
  if (booksBooked === false) return Boolean(oldRule?.()) ? { inExcel: true, by: "old_rule" } : { inExcel: false, by: "books" };
  return { inExcel: Boolean(oldRule?.()), by: "old_rule" };
}
