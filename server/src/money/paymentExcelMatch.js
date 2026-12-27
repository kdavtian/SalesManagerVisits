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
import { PAYMENT_AFTER_EXCEL_STOP_SQL } from "../erp/excelStopped.js";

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
// In the Excel by definition (step 1): the Excel sync approved it, or -- plan X2 -- the accountant answered "Already in Excel" for a payment
// approved before the Excel stopped (payment_cash_checks decision in_excel, money/paymentCashRow.js): the Excel's balance holds it.
export const EXCEL_DECIDED_SQL = "EXISTS (SELECT 1 FROM payment_cash_checks xk WHERE xk.payment_id = p.id AND xk.decision = 'in_excel')";
export const FROM_EXCEL_SQL = `(COALESCE(p.approved_from_erp, false) OR ${EXCEL_DECIDED_SQL})`;
export const IN_EXCEL_SQL = `(${FROM_EXCEL_SQL} OR COALESCE(${BOOKS_BOOKED_SQL}, ${OLD_RULE_IN_EXCEL_SQL}))`;
// The books track booked the payment with a row of the workbook (alone or in a sum).
export const WORKBOOK_ROW_LINK_SQL = `EXISTS (SELECT 1 FROM customer_payments wk JOIN payment_book_links wl ON wl.payment_id = wk.id
    WHERE wk.legacy_payment_id = p.id AND wk.voided_at IS NULL AND wl.excel_row IS NOT NULL)`;
// The WORKBOOK itself holds this payment -- unlike IN_EXCEL_SQL never true for a payment the books track found in the app's own Cashflow row
// (the normal state after the Excel stopped), and the one-line rule only while the books track has no answer (a row it gave to another payment
// proves nothing here) and never for money made after the stop. For corrections: "correct it in the Excel too" (money/handoffCorrections.js).
export const WORKBOOK_HAS_SQL = `(${FROM_EXCEL_SQL} OR (${BOOKS_BOOKED_SQL} IS NULL AND ${OLD_RULE_IN_EXCEL_SQL} AND NOT ${PAYMENT_AFTER_EXCEL_STOP_SQL}) OR ${WORKBOOK_ROW_LINK_SQL})`;
// Its amount was corrected in the app and the workbook does not show the new one yet: erp_match_key still names the row of the old amount (or
// no row of the new one was found). Until then the cash sheet stays open, so somebody corrects the workbook.
export const WORKBOOK_OLD_AMOUNT_SQL = `(COALESCE(p.approved_from_erp, false) AND split_part(COALESCE(p.erp_match_key, ''), '|', 3) <> ROUND(p.amount_amd)::text
    AND EXISTS (SELECT 1 FROM cash_handoff_corrections wc WHERE wc.payment_id = p.id AND wc.action = 'amount'))`;
export const DAYS_OLD_SQL = `((now() AT TIME ZONE 'Asia/Yerevan')::date - ${PAYMENT_DAY})`;
// "Not in Excel": recorded in the app, older than the grace days, and the workbook still shows nothing like it. ONE condition for the
// Payments list's filter and the Cash screen's number, so the number and the list a tap opens are the same payments. A payment made after
// the Excel stopped (plan X1, erp/excelStopped.js) is not missing: Excel will never hold it, the app is the source.
export const EXCEL_MISSING_SQL = `(p.status <> 'rejected' AND p.erp_customer_id_snapshot IS NOT NULL AND ${DAYS_OLD_SQL} >= ${EXCEL_GRACE_DAYS} AND NOT ${IN_EXCEL_SQL} AND NOT ${PAYMENT_AFTER_EXCEL_STOP_SQL})`;

/**
 * The same decision in JS, for code that already holds the facts:
 *   fromErp     FROM_EXCEL_SQL: the Excel sync approved it, or the accountant answered "Already in Excel" (plan X2)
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

// The rows of the workbook's cashflow (erp_cashflow_lines) that the BOOKS TRACK used for a payment, as a json list [{ key, amount, day }]
// (payment_book_links: one Excel row may book several payments, so the same key can come with several payments). `p` = payments.
export const BOOKS_LINKS_SQL = `(SELECT json_agg(json_build_object('key', l.entry_key, 'amount', round(l.entry_amount_amd), 'day', to_char(l.entry_date, 'YYYY-MM-DD')))
    FROM payment_book_links l JOIN customer_payments bk ON bk.id = l.payment_id WHERE bk.legacy_payment_id = p.id AND bk.voided_at IS NULL)`;

/**
 * Which app payments the Excel holds, for code that adds money up (live debt, "Payments received"): excelStateOf in its money form, with
 * the customer's cashflow lines used up one by one so the same Excel money never "records" two payments.
 *   payments: [{ id, amount, ts, fromErp, booksBooked, links }] in the order they should claim lines (oldest first)
 *   lines:    [{ amount, ts, used }] the customer's cashflow lines (changed in place: used = true)
 * First the rows the books track booked are reserved (each Excel row once, whatever it books: 30,000 + 20,000 rows for one 50,000 payment,
 * or one 50,000 row for two payments), so a later payment of 30,000 cannot borrow a row that already books someone else's money.
 * Returns the Set of ids the Excel holds.
 */
export function settleWithCashflow(payments, lines) {
  const window = EXCEL_MATCH_DAYS * 86400000;
  const find = (amount, ts) => lines.find((l) => !l.used && l.amount === amount && Math.abs(l.ts - ts) <= window);
  const take = (amount, ts) => {
    const l = find(amount, ts);
    if (l) l.used = true;
  };
  const reserved = new Set();
  for (const p of payments) {
    if (p.booksBooked !== true) continue;
    for (const k of p.links ?? []) {
      if (reserved.has(k.key)) continue;
      reserved.add(k.key);
      take(Number(k.amount), new Date(k.day).getTime());
    }
  }
  const recorded = new Set();
  for (const p of payments) {
    const state = excelStateOf({ fromErp: p.fromErp, booksBooked: p.booksBooked, oldRule: () => Boolean(find(p.amount, p.ts)) }, { forMoney: true });
    if (!state.inExcel) continue;
    recorded.add(p.id);
    // a payment booked through its links has its rows reserved above; any other "in the Excel" uses up a line of its own amount
    if (!(state.by === "books" && p.links?.length)) take(p.amount, p.ts);
  }
  return recorded;
}
