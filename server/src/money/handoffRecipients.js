// Whom somebody hands his cash to, the first one chosen for him (the one-tap "Hand over"): a rep's or a driver's own boss in Staff, then the
// sales directors, then the rest -- never straight past the director (document flow 2026-10-28). A director's cash goes to the accountant
// first; the CEO can be chosen, but is never the default only because the director reports to him (review 2026-12-27).
import { pool } from "../db/pool.js";
import { collectsCashInField, validHandoffRecipientRoles } from "../shared/roles.js";

export async function handoffRecipients(sender, db = pool) {
  const roles = validHandoffRecipientRoles(sender.role);
  if (!roles.length) return [];
  const { rows } = await db.query(
    `SELECT u.id, u.name, u.role, u.position FROM users u WHERE u.role = ANY($1) AND u.status = 'active'
     ORDER BY (NOT $3 AND u.role = 'accountant') DESC,
              (u.id = (SELECT boss.user_id FROM staff_members me JOIN staff_members boss ON boss.id = me.reports_to WHERE me.user_id = $2 LIMIT 1)) DESC NULLS LAST,
              (u.role = 'sales_director') DESC, u.role, u.name`,
    [roles, sender.id, collectsCashInField(sender.role)]
  );
  return rows;
}
