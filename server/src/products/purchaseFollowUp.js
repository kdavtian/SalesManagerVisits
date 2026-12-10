// Purchases follow-up (owner, 2026-11-26, roadmap PR 4).
//
// 1. LATE PURCHASES: an Ordered / On the way purchase whose expected date has passed gives a task to the person who entered it (when that
//    person still handles purchases), else to every accountant: "Supplier X is late: ask for the new date and change it in the purchase".
//    Once per expected date (purchase_invoices.late_task_for): when the new date passes too, a new task. (A date moved away and back to the
//    one already told about gives no second task for it.) No accountant: the CEO / admin. Hourly, in working time only
//    (Mon-Sat 09:00-18:00 Yerevan), so nobody gets a task at night.
//    (A receiving DIFFERENCE already gives the accountants a task with every line: purchases.js receivePurchase.)
//
// (The supplier scorecard that was here is products/supplierScorecard.js since 2026-12-10.)
import { pool } from "../db/pool.js";
import { notifyUser } from "../shared/notifications.js";
import { canManagePurchases } from "../shared/roles.js";
import { isWarehouseWorkingTime } from "../orders/stalePackedReminder.js";

const fmtDay = (day) => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;

/** Gives every late purchase its task (once per expected date). Returns the number of tasks made. `force` skips the working-time check. */
export async function checkLatePurchases(now = new Date(), { db = pool, force = false } = {}) {
  if (!force && !isWarehouseWorkingTime(now)) return 0;
  const { rows: late } = await db.query(
    `SELECT i.id, i.invoice_no, to_char(i.expected_date, 'YYYY-MM-DD') AS expected, i.status, s.name AS supplier, i.created_by, u.role AS creator_role, u.status AS creator_status
       FROM purchase_invoices i JOIN suppliers s ON s.id = i.supplier_id LEFT JOIN users u ON u.id = i.created_by
      WHERE i.status IN ('ordered', 'in_transit') AND i.expected_date IS NOT NULL
        AND i.expected_date < (now() AT TIME ZONE 'Asia/Yerevan')::date
        AND i.late_task_for IS DISTINCT FROM i.expected_date
      ORDER BY i.expected_date, i.id LIMIT 100`
  );
  let made = 0;
  for (const inv of late) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      // claim it first: two servers (or two runs) never make the same task twice; still late at this moment (the date may just have been
      // moved to a later day), and the task names the date claimed
      const { rows: claimed } = await client.query(
        `UPDATE purchase_invoices SET late_task_for = expected_date
          WHERE id = $1 AND late_task_for IS DISTINCT FROM expected_date AND status IN ('ordered', 'in_transit')
            AND expected_date < (now() AT TIME ZONE 'Asia/Yerevan')::date
          RETURNING to_char(expected_date, 'YYYY-MM-DD') AS expected`,
        [inv.id]
      );
      if (!claimed.length) {
        await client.query("ROLLBACK");
        continue;
      }
      inv.expected = claimed[0].expected;
      const creatorOk = inv.created_by && inv.creator_status === "active" && canManagePurchases(inv.creator_role);
      let assignees = creatorOk
        ? [inv.created_by]
        : (await client.query("SELECT id FROM users WHERE role = 'accountant' AND status = 'active' ORDER BY id")).rows.map((r) => r.id);
      // no accountant: the CEO / admin -- a late purchase is never marked done with nobody told (review 2026-11-26)
      if (!assignees.length) {
        assignees = (await client.query("SELECT id FROM users WHERE role IN ('ceo', 'admin') AND status = 'active' ORDER BY CASE role WHEN 'ceo' THEN 0 ELSE 1 END, id LIMIT 1")).rows.map((r) => r.id);
      }
      if (!assignees.length) {
        await client.query("ROLLBACK"); // nobody to give it to: try again next hour
        continue;
      }
      const { rows: lines } = await client.query(
        "SELECT product_name, brand, qty::float8 AS qty FROM purchase_lines WHERE invoice_id = $1 ORDER BY id LIMIT 6",
        [inv.id]
      );
      const title = `Գնումը ուշանում է՝ ${inv.supplier}${inv.invoice_no ? ` № ${inv.invoice_no}` : ""} (սպասվում էր ${fmtDay(inv.expected)})`.slice(0, 120);
      const items = [
        "Զանգել մատակարարին, ճշտել նոր ամսաթիվը և փոխել այն գնման մեջ",
        ...lines.slice(0, 5).map((l) => `${[l.brand, l.product_name].filter(Boolean).join(" ")}: ${l.qty} հատ`),
      ];
      const created = [];
      for (const a of assignees) {
        const { rows: [t] } = await client.query(
          "INSERT INTO tasks (title, creator_id, assignee_id, due_date, auto_kind) VALUES ($1, $2, $2, (now() AT TIME ZONE 'Asia/Yerevan')::date, 'purchase_late') RETURNING id",
          [title, a]
        );
        for (const [k, text] of items.entries()) await client.query("INSERT INTO task_items (task_id, text, sort_order) VALUES ($1, $2, $3)", [t.id, text.slice(0, 300), k]);
        created.push([a, t.id]);
      }
      await client.query("COMMIT");
      made += created.length;
      for (const [a, id] of created) {
        notifyUser(a, "task_assigned", { title: `Նոր առաջադրանք՝ ${title}`.slice(0, 120), body: items[0], url: `/#/tasks?open=${id}` }).catch((err) =>
          console.error("Late purchase notification failed:", err.message)
        );
      }
    } catch (err) {
      // one purchase that fails (its claim is rolled back) never stops the others: it is tried again next hour
      await client.query("ROLLBACK").catch(() => {});
      console.error(`Late purchase ${inv.id} failed:`, err.message);
    } finally {
      client.release();
    }
  }
  return made;
}
