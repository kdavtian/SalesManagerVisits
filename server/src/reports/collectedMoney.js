// Collected money, one meaning everywhere (owner, 2026-12-28): the Cashflow's "Oil order" rows of the days, by the direction of each row -- the
// very rows payroll and the team results count (money/paySales.js). A rep's payment is collected once the Cashflow holds it, not when it is
// approved. Used by the weekly results (scorecard.js), the payments report and Ask KAD.
import { pool } from "../db/pool.js";
import { excelStopped } from "../erp/excelStopped.js";
import { paySourceSql } from "../money/paySales.js";
import { channelCodesForUser } from "./channelsOfUser.js";
import { channelKey } from "./teamActuals.js";

/** { total, count, byChannel: Map(channelKey -> amount) } of the days from..to (YYYY-MM-DD, both included). */
export async function collectedMoney({ from, to }, db = pool) {
  const { rows } = await db.query(
    `SELECT lower(btrim(COALESCE(s.rep, ''))) AS channel, count(*)::int AS n, COALESCE(sum(s.amount), 0)::float8 AS amount
       FROM ${paySourceSql("collected", !!(await excelStopped(db)))} s GROUP BY 1`,
    [from, to]
  );
  return {
    total: rows.reduce((n, r) => n + r.amount, 0),
    count: rows.reduce((n, r) => n + r.n, 0),
    byChannel: new Map(rows.map((r) => [r.channel, r.amount])),
  };
}

/** Map(user id -> what the directions of each sales manager collected). users: [{ id, role, position }]; money = collectedMoney(). */
export async function collectedOfUsers(users, money) {
  const codes = await Promise.all(users.map((u) => channelCodesForUser(u)));
  return new Map(users.map((u, i) => [u.id, codes[i].reduce((n, c) => n + (money.byChannel.get(channelKey(c)) ?? 0), 0)]));
}
