// Whose hands is the cash in right now (owner, 2026-12-27: "people are the ones who can hold cash, including the driver ... only people and
// office"): the cards on top of the Payments screen, the list a card opens, and the groups of that list, all from the same conditions.
//   a person   what he holds and did not hand over yet
//   incoming   handed over to him, not approved yet: a line of its own on the receiver's card, in nobody's amount
//   the office what an accountant or the CEO received this month (all time would only grow); their incoming stands there too
// Somebody who sees only his own payments gets his own card, with what he handed over and is still waiting (`outgoing`).
import { pool } from "../db/pool.js";
import { CASH_IN_HAND_SQL } from "./cashCustody.js";
import { CASH_PLACE_JOINS, CASH_PLACE_SQL } from "./cashPlaceSql.js";
import { seesAllPayments } from "../shared/roles.js";

const OFFICE = "cpt.role IN ('accountant', 'ceo', 'admin')"; // roles.js isTerminalHandoffRole
// the day the office received it, not the day the customer paid: November's cash handed in on 2 December is December's
// (its hand-over to the office was approved; the Excel's own approval may be weeks older, the notes were still with the rep). An old hand-over
// closed in the clean-up is no receipt of this month: its payment keeps its own approval day (oldHandoffs.js).
const MONTH_OF = (at) => `date_trunc('month', ${at} AT TIME ZONE 'Asia/Yerevan') = date_trunc('month', now() AT TIME ZONE 'Asia/Yerevan')`;
// whole lists, each read once, not a look-up per payment (80,000 payments: 0.45 s that way)
const HANDED_IN = `SELECT ri.payment_id FROM cash_handoff_items ri JOIN cash_handoffs rh ON rh.id = ri.handoff_id JOIN users ru ON ru.id = rh.to_user_id
  WHERE rh.status = 'confirmed' AND NOT rh.closed_old AND ru.role IN ('accountant', 'ceo', 'admin')`;
const THIS_MONTH = `(p.id IN (${HANDED_IN} AND ${MONTH_OF("rh.confirmed_at")}) OR (${MONTH_OF("COALESCE(p.approved_at, p.payment_date)")} AND p.id NOT IN (${HANDED_IN})))`;
const HELD = `(${CASH_PLACE_SQL} IN ('with_rep', 'with_director') AND ${CASH_IN_HAND_SQL})`;
const ON_THE_WAY = `(${CASH_PLACE_SQL} = 'on_the_way' AND ${CASH_IN_HAND_SQL})`;

/** The list behind a card. holder: a user id, 0 (its holder was deleted) or "office"; `ownPeriod`: the list is narrowed by a period, a
 *  search or "not in the Excel" of its own, so the office is not cut to this month. */
export function holderCondition(holder, params, { ownPeriod = false } = {}) {
  if (holder === "office") return `((${CASH_PLACE_SQL} = 'office'${ownPeriod ? "" : ` AND ${THIS_MONTH}`}) OR (${ON_THE_WAY} AND ${OFFICE}))`;
  const id = Number(holder);
  if (!Number.isInteger(id) || id < 0 || id > 2147483647) return null;
  if (id === 0) return `(${HELD} AND p.current_holder_id IS NULL)`;
  params.push(id);
  return `((${HELD} AND p.current_holder_id = $${params.length}) OR (${ON_THE_WAY} AND cpo.to_user_id = $${params.length} AND NOT ${OFFICE}))`;
}

// The list's groups: a person, "sender -> receiver" for what is on the way, the office last. Newest payments first inside each.
const GROUP_PLACE = `CASE ${CASH_PLACE_SQL} WHEN 'with_director' THEN 'with_rep' ELSE ${CASH_PLACE_SQL} END`;
const GROUP_NAME = `CASE WHEN ${CASH_PLACE_SQL} IN ('office', 'rejected') THEN NULL ELSE COALESCE(cph.name, '') END`;
const GROUP_TO = `CASE WHEN ${CASH_PLACE_SQL} = 'on_the_way' THEN cpt.name END`;
// two people of one name are two groups
const GROUP_ID = `CASE WHEN ${CASH_PLACE_SQL} IN ('office', 'rejected') THEN NULL ELSE p.current_holder_id END`;
export const holderOrderBy = (dateDir) => `(${CASH_PLACE_SQL} IN ('office', 'rejected')), ${GROUP_NAME}, ${GROUP_ID}, ${GROUP_TO} NULLS FIRST, ${GROUP_PLACE}, p.payment_date ${dateDir}, p.id DESC`;
export const holderTotalsSql = (where) =>
  `SELECT ${GROUP_PLACE} AS place, ${GROUP_NAME} AS name, ${GROUP_TO} AS "to", ${GROUP_ID} AS holder_id, count(*)::int AS count, COALESCE(sum(p.amount_amd), 0)::float8 AS amd
   FROM payments p LEFT JOIN customers c ON c.id = p.customer_id ${CASH_PLACE_JOINS} ${where} GROUP BY 1, 2, 3, 4`;

/** What somebody who does not see everybody's payments sees: what he collected, and what he holds (a driver: money paid at the delivery). */
export const ownPaymentsSql = (idSql) => `(p.sales_manager_id = ${idSql} OR p.current_holder_id = ${idSql})`;

export async function wallets(user, db = pool) {
  const all = seesAllPayments(user.role);
  const scope = all ? "TRUE" : ownPaymentsSql("$1");
  const args = all ? [] : [user.id];
  const [{ rows }, { rows: [office] }] = await Promise.all([
    db.query(
      `SELECT (${CASH_PLACE_SQL} = 'on_the_way') AS moving, p.current_holder_id AS id, cph.name, cpo.to_user_id AS to_id, cpt.name AS to_name, COALESCE(${OFFICE}, false) AS to_office,
              SUM(p.amount_amd)::float8 AS amd, count(*)::int AS n
       FROM payments p ${CASH_PLACE_JOINS} WHERE ${scope} AND (${HELD} OR ${ON_THE_WAY}) GROUP BY 1, 2, 3, 4, 5, 6`,
      args
    ),
    db.query(`SELECT COALESCE(SUM(p.amount_amd), 0)::float8 AS amd, count(*)::int AS n FROM payments p ${CASH_PLACE_JOINS} WHERE ${scope} AND ${CASH_PLACE_SQL} = 'office' AND ${THIS_MONTH}`, args),
  ]);
  const card = (id, name) => ({ id, name, amd: 0, n: 0, incoming: [], outgoing: [] });
  const people = new Map();
  const of = (id, name) => people.get(id) ?? people.set(id, card(id, name)).get(id);
  const desk = { amd: Math.round(office.amd), n: office.n, incoming: [] };
  const add = (list, name, r) => {
    const line = list.find((x) => x.name === name) ?? list[list.push({ name, amd: 0, n: 0 }) - 1];
    line.amd += Math.round(r.amd);
    line.n += r.n;
  };
  if (!all) of(user.id, user.name);
  for (const r of rows) {
    if (!all && r.id !== user.id) continue; // his director sending the money on to the accountant is not his hand-over
    if (!r.moving) {
      const c = of(r.id ?? 0, r.name ?? "—");
      c.amd += Math.round(r.amd);
      c.n += r.n;
    } else if (!all) add(of(user.id, user.name).outgoing, r.to_name ?? "—", r);
    else add(r.to_office ? desk.incoming : of(r.to_id, r.to_name ?? "—").incoming, r.name ?? "—", r);
  }
  const list = [...people.values()].filter((c) => all || c.id === user.id).sort((a, b) => b.amd - a.amd || a.name.localeCompare(b.name));
  return { people: list, office: all ? desk : null };
}
