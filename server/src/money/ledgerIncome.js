// After the accountant saves a customer "money in" row in the app's cash ledger (Cashflow screen, or a bank statement line added as a
// row): it lowers the customer's live debt (liveDebt.js loadLedgerPayments), so it closes their "collect the debt" task the way a rep's
// collection or a bank payment does, and the books track runs at once (a rep's payment this row books stops counting as missing now, not
// in up to 10 minutes; until then liveDebt.js never takes the same money off twice). Never throws: the row is already saved.
import { pool } from "../db/pool.js";
import { autoCompleteCollectionTasks } from "../team/taskAutoComplete.js";
import { refreshBooksTrack } from "./payments2/books.js";
import { excelStopped } from "../erp/excelStopped.js";

// One books-track run at a time from here, and at most one more queued: ten rows saved in a minute must not take ten database connections
// waiting on the books lock (payments2/service.js withBooksLock). A save during a run asks for one more run after it.
let running = null;
let again = false;
function refreshSoon() {
  if (process.env.NODE_ENV === "test") return;
  if (running) {
    again = true;
    return;
  }
  running = refreshBooksTrack()
    .catch((e) => console.error("Books track run failed:", e.message))
    .finally(() => {
      running = null;
      if (again) {
        again = false;
        refreshSoon();
      }
    });
}

// An edited or deleted row: only the books track (a payment it booked is judged again at once); a debt task is closed by a new row only.
export function afterLedgerChange() {
  refreshSoon();
}

export async function afterLedgerIncome(entryId, actorId, db = pool) {
  try {
    // Excel stopped (plan X3): the row's own customer (cash_entries.customer_id, also one without an ERP id), else the customer of its ERP id;
    // while the Excel is live exactly as before (by the ERP id)
    const stopped = await excelStopped(db);
    const { rows: [row] } = await db.query(
      stopped
        ? `SELECT c.id AS customer_id, e.amount_amd::float8 AS amount
             FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND k.kind = 'income'
             JOIN customers c ON c.id = COALESCE(e.customer_id, (SELECT min(c2.id) FROM customers c2 WHERE c2.erp_customer_id = btrim(e.erp_customer_id)))
            WHERE e.id = $1 AND e.origin <> 'excel' AND e.amount_amd > 0
            LIMIT 1`
        : `SELECT c.id AS customer_id, e.amount_amd::float8 AS amount
         FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND k.kind = 'income'
         JOIN customers c ON c.erp_customer_id = btrim(e.erp_customer_id)
        WHERE e.id = $1 AND e.origin <> 'excel' AND e.amount_amd > 0
        ORDER BY c.id LIMIT 1`,
      [entryId]
    );
    if (!row) return;
    refreshSoon();
    await autoCompleteCollectionTasks({ customerId: row.customer_id, actorId, amountAmd: row.amount });
  } catch (err) {
    console.error("After a ledger income row failed:", err.message);
  }
}
