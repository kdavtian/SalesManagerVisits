#!/usr/bin/env node
// Which customer payments typed on the Cashflow screen lower the live debt, and by how much (owner, 2026-12-21: "accountant records debt
// collections through app, but the debt balance doesn't change at all"). Read-only: the same rule the live debt uses (money/liveDebt.js
// loadLedgerPayments), printed per customer, so the owner sees what the fix changed and any row that looks typed in the Excel as well.
//
// Usage (on the droplet, after the deploy):
//   docker compose exec -T app node scripts/ledger-debt-report.mjs
import { pool } from "../src/db/pool.js";
import { loadLedgerPayments } from "../src/money/liveDebt.js";

const amd = (v) => Math.round(Number(v) || 0).toLocaleString("en-US");
try {
  const { rows: customers } = await pool.query(
    `SELECT DISTINCT c.id AS internal_customer_id, c.erp_customer_id AS customer_id, erp.debt_amd::float8 AS excel
       FROM cash_entries e JOIN cash_categories k ON k.id = e.category_id AND k.kind = 'income'
       JOIN customers c ON c.erp_customer_id = btrim(e.erp_customer_id)
       LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
      WHERE e.origin <> 'excel' AND e.amount_amd > 0`
  );
  const taken = await loadLedgerPayments(pool, customers);
  let total = 0;
  let n = 0;
  console.log("Customer ID | Excel debt | taken off by Cashflow rows | pieces (kind #id date amount)");
  for (const c of customers.sort((a, b) => (taken.get(b.internal_customer_id)?.amount ?? 0) - (taken.get(a.internal_customer_id)?.amount ?? 0))) {
    const t = taken.get(c.internal_customer_id);
    if (!t) continue;
    total += t.amount;
    n += 1;
    console.log(`${c.customer_id} | ${c.excel == null ? "-" : amd(c.excel)} | ${amd(t.amount)} | ${t.items.map((x) => `${x.kind} #${x.id} ${x.date} ${amd(x.amount)}`).join(", ")}`);
  }
  console.log(`\n${n} customers, ${amd(total)} AMD taken off in all. ${customers.length - n} customers have Cashflow rows the Excel already holds.`);
  console.log("A row the Excel also holds but on another day (more than 5 days apart) or another amount still counts here: fix that row's date or amount.");
} finally {
  await pool.end();
}
