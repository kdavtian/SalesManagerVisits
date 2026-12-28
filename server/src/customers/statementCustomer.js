// The customer row the debt statement PDF is printed from (GET /api/customers/:id/debt-statement): the customer, its Excel debt and the rep
// printed on the paper. The rep is the assigned one, or the rep by channel once owner_live is on (plan D1c; owner.js repJoinSql), so the
// paper names the same person as the card. assigned_manager_id carries that rep (the field name the access check reads). null = no such
// customer.
import { pool } from "../db/pool.js";
import { repJoinSql } from "./owner.js";

export async function statementCustomer(customerId, db = pool) {
  const params = [customerId];
  const rep = await repJoinSql("c", params, db);
  const { rows } = await db.query(
    `SELECT c.name, c.erp_customer_id, c.legal_name, c.tin, c.sales_channel, COALESCE(c.credit_term_days, 45) AS term_days,
            erp.debt_amd, to_char(erp.synced_at AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS synced_on,
            ${rep.idExpr} AS assigned_manager_id, am.name AS rep_name, am.name_hy AS rep_name_hy, am.phone AS rep_phone
     FROM customers c
     LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
     ${rep.join}
     WHERE c.id = $1`,
    params
  );
  return rows[0] ?? null;
}
