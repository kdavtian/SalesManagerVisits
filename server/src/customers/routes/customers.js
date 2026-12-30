import { noVisitSql, isNoVisitChannel, rulesOf, RESERVED_CODES } from "../../shared/salesChannelRules.js";
import { CASH_PLACE_SELECT, CASH_PLACE_JOINS } from "../../money/cashPlaceSql.js";
import { cashPlace } from "../../shared/cashPlace.js";
import { VOICE_NOTES_JSON_SQL } from "../../field/voiceNotes.js";
import { Router } from "express";
import { customerIdsMatching } from "../customerSearch.js";
import { customerAccess, reachableCustomersSql, accessScope, ownsCustomerRow, ownCustomersSql, mineCustomersSql } from "../customerAccess.js";
import { ownsRow } from "../ownerRules.js";
import { repFilterSql, repJoinSql, ownerLive, myChannelKeys, myChannelCodes } from "../owner.js";
import { statementCustomer } from "../statementCustomer.js";
import { sameChannelKey } from "../channelHistoryRules.js";
import { channelStartAsked, assignedRepProblem } from "../channelChangeRequest.js";
import { planCustomerChange, planOfCustomer, defaultCustomerDay, cancelCustomerPlan } from "../../team/channelMovePlans.js";
import { pool, inTransaction } from "../../db/pool.js";
import { placeNewCustomer } from "../../field/autoRoutePlan.js";
import { CHECKIN_ORDER_LINKS_SQL, DELIVERY_DUE_SQL } from "../../field/checkinDelivery.js";
import { yerevanToday, yerevanDateOf } from "../../utils/yerevanDate.js";
import { shelfRecordedSql } from "../../field/shelfData.js";
import { requireAuth, requireAdmin } from "../../middleware/auth.js";
import { canManagePotentialAll, canResolveCounterfeit, canConfirmOrders, seesAllActivity, canReassignCustomers, canDeleteOrEditDirectly, canAssignErpCustomerId, canEditOwnSalesChannel, seesFinancialExports, seesCustomerErpData, canSetCreditTerms, canCloseCustomers, seesAmountPapers, seesOnlyRecentAccountingDocs, ACCOUNTING_DOCS_RECENT_DAYS, seesAllPayments, mayGiveErpCodes } from "../../shared/roles.js";
import { suggestErpId, giveErpCode, logErpCodeChange, checkErpCode, otherChannelOf, otherChannelBody } from "../erpCode.js";
import { submitWaitingDrafts } from "../../orders/draftSubmit.js";
import { creditSnapshot } from "../../orders/creditLimit.js";
import { saveSpecialPrices } from "../specialPrices.js";
import { debtHoldInfo } from "../../money/debtAge.js";
import { visitPriorities } from "../../field/visitPriorities.js";
import { buildReorderProfile, recentOrdersFor } from "../customerReorder.js";
import { REORDER_COLUMNS, REORDER_JOIN, withReorderState } from "../../orders/orderRhythm.js";
import { loadOrdersNewestFirst } from "../../money/debtAging.js";
import { LIVE_DEBT_CANDIDATE_SQL, liveAdjustments, liveDebtForStatement, liveDebtMap, liveDebtOf, liveSummary } from "../../money/liveDebt.js";
import { BOOKS_BOOKED_SQL, BOOKS_LINKS_SQL, FROM_EXCEL_SQL, settleWithCashflow } from "../../money/paymentExcelMatch.js";
import { buildDebtStatementPdf } from "../../money/debtStatementPdf.js";
import { cashflowByCustomer, lastPayment } from "../../money/cashflowCopy.js";
import { getDefaultVisitFrequencyDays, getCheckinRadiusMeters } from "../../shared/settings.js";
import { haversineMeters } from "../../utils/geo.js";
import { normalizePhoneForStorage } from "../../shared/phoneFormat.js";
import { lookupCompanyByTin, isValidTin } from "../registryLookup.js";
import { computeVisitDue, ruleWeekdaysFor } from "../../utils/visitDue.js";
import { repVisitSql } from "../../field/visitCount.js";
import { skippedForRecentVisit, getPlanSkipRecentVisitDays } from "../../utils/planSkipRecent.js";
import { nextNameNumber } from "../customerNameSuggest.js";
import { customerDeleteBlockers, removeFromPlans, closeCustomer, reopenCustomer } from "../customerLifecycle.js";
import { pendingCreditFor } from "../../orders/orderReturns.js";
import { PotentialError, cleanPotentialInput, setPotential, resolveCounterfeit, potentialHistory, getReasonMemory } from "../potential.js";
import { normalizeIncomingPlaces, recordPlaceReviews, placeNotice } from "../placeReviews.js";
import { balanceBeforeVisit } from "../../orders/signedActs.js";
import { getDocumentTexts, signStatement } from "../../shared/documentTexts.js";
import { closeFrozenDebtTasks } from "../../money/debtCollectionTasks.js";
import { canonicalSpelling, displayNames, nameKey } from "../../shared/nameKey.js";
import { excelLockedBody, excelLockedChanges, excelLockedFields, getExcelSwitches } from "../../erp/excelSwitches.js";
import { EXCEL_STOPPED_AT_SQL, excelStopped } from "../../erp/excelStopped.js";
import { lastPayments, paymentHistory } from "../../money/customerPayments.js";
import { customerAppSales, appSaleHistoryRows, usualOrderAmd, listsAppSalesFor } from "../customerAppSales.js";

export const customersRouter = Router();

customersRouter.use(requireAuth);

// A sales manager reaches ONLY the customers assigned to him (owner, 2026-11-04: "rep should see only customers assigned to him"), on every
// /:id route -- the card, its documents, check-ins, orders, debt statement ... -- not just in the list. The offices every rep may check in at
// (checkin_for_all) stay open. Someone else's customer answers 404, so its existence is not revealed.
// The rule itself is customers/customerAccess.js, shared with check-ins, social profiles and order documents.
customersRouter.param("id", async (req, res, next, id) => {
  if ((await customerAccess(req.user, id)) === "ok") return next(); // never "not denied": an id only Postgres can read ("1_2") is no id
  return res.status(404).json({ error: "Customer not found" });
});

// Directions served without field visits (key accounts / distributor-managed / OEM contracts: KF, CAS, CVO, PCO, OEM today) never show up
// as "overdue" or "not visited", however long since their last check-in. Which ones they are is the direction's own setting
// (sales_channels.visit_mode, admin panel; shared/salesChannelRules.js).
// The Castrol Office (customers.checkin_for_all) is a check-in place for every rep, not a sales visit:
// it is exempt exactly like the no-visit channels.
// A customer's direction is empty, or an ACTIVE direction of the admin panel (sales_channels): before 2026-11-12 any text was stored, so a typo
// or a direction the rules do not know silently got the default rules.
async function isKnownChannel(code) {
  if (code === null || code === undefined || String(code).trim() === "") return true;
  const { rows } = await pool.query("SELECT 1 FROM sales_channels WHERE code = $1 AND active", [String(code)]);
  return rows.length > 0;
}

// A closed customer (customerLifecycle.js) needs no visit either: it leaves every plan, overdue list and coverage count that reads this.
export const NOT_NO_VISIT_CHANNEL_SQL = `(NOT ${noVisitSql("c.sales_channel")} AND NOT COALESCE(c.checkin_for_all, false) AND c.closed_at IS NULL)`;

// Derived visit status — no assignment/planning data exists yet, so
// "overdue" is approximated from each customer's own visit_frequency_days
// against their actual last check-in, not a fabricated schedule.
//
// The per-customer check-in facts come from ONE lateral aggregate (alias v)
// instead of six correlated subqueries: PostgreSQL planned each
// `max(timestamp)` subquery as a walk down the global timestamp index,
// skipping every other customer's rows, so the list took ~1 s per 3,000
// customers (and grew with the check-in history). Joined once per customer
// through the customer_id index it is a few ms.
const VISIT_STATUS_JOIN = `
  LEFT JOIN LATERAL (
    SELECT max(ch.timestamp) AS last_visit_at,
           COALESCE(bool_or(ch.timestamp >= date_trunc('day', now())), false) AS visited_today,
           COALESCE(bool_or(ch.timestamp >= now() - interval '7 days'), false) AS visited_this_week
    FROM checkins ch WHERE ch.customer_id = c.id AND ${repVisitSql("ch")}
  ) v ON true`;
// Overdue and never visited are two different things (owner, 2026-11-03: "split overdue everywhere"): overdue = visited before, but longer
// ago than its visit rhythm allows; never visited = no field visit at all yet.
const OVERDUE_SQL = `(
    ${NOT_NO_VISIT_CHANNEL_SQL}
    AND NOT v.visited_today
    AND v.last_visit_at IS NOT NULL AND v.last_visit_at < now() - (c.visit_frequency_days || ' days')::interval
  )`;
const NEVER_VISITED_SQL = `(${NOT_NO_VISIT_CHANNEL_SQL} AND v.last_visit_at IS NULL)`;
const STATUS_COLUMNS = `
  v.last_visit_at AS last_visit_at,
  v.visited_today AS visited_today,
  v.visited_this_week AS visited_this_week,
  ${OVERDUE_SQL} AS overdue,
  ${NEVER_VISITED_SQL} AS never_visited,
  -- Whether this customer is on a channel that is visited in the field at
  -- all. Exposed as its own flag (rather than the client re-deriving it
  -- from sales_channel) so the exemption list lives in exactly one place;
  -- the Customers list uses it to suppress "Overdue"/"Not visited" labels
  -- for channels that are never supposed to carry them.
  ${NOT_NO_VISIT_CHANNEL_SQL} AS requires_visit
`;

// Plan-aware "overdue" (see utils/visitDue.js): replaces the plain
// last-visit + N days SQL approximation once the active Route Plans rules
// are known. No-visit channels and customers visited today are never overdue.
async function applyPlannedOverdue(rows) {
  const { rows: ruleRows } = await pool.query(`SELECT day_of_week, customer_ids, areas FROM visit_plan_rules WHERE active`);
  const rules = ruleRows.map((r) => ({ ...r, customer_id_set: new Set(r.customer_ids ?? []) }));
  const today = yerevanToday();
  for (const row of rows) {
    const due = computeVisitDue({
      lastVisitAt: row.last_visit_at,
      frequencyDays: row.visit_frequency_days,
      ruleWeekdays: ruleWeekdaysFor(row, rules),
      today,
    });
    row.overdue = Boolean(row.requires_visit) && !row.visited_today && due.overdue && !due.never_visited; // a never-visited customer is "never visited", not overdue
    // The desktop Customers table shows it as its "Next visit" column (null: never visited or not visited in the field).
    row.next_visit_date = row.requires_visit ? (due.planned_date ?? null) : null;
  }
}

// Pages of the customer list (a page is MAX_PAGE rows at most). Without `limit` the whole list comes back, as before,
// because the Map and route planning need every customer; the Customers screen asks for pages of 500 so the first
// 500 paint at once, and the pickers that only show 8-30 matches ask for just those.
const MAX_PAGE = 1000;
function pageParams(query) {
  const limit = Number.parseInt(query.limit, 10);
  if (!Number.isInteger(limit) || limit < 1) return null;
  const offset = Number.parseInt(query.offset, 10);
  const afterId = Number.parseInt(query.after_id, 10);
  // after_name + after_id continue a list after the last customer of the previous page (a page deep into the list
  // then costs the same as the first one); offset is kept for callers that only want "skip N".
  const after = typeof query.after_name === "string" && Number.isInteger(afterId) ? { name: query.after_name, id: afterId } : null;
  return { limit: Math.min(limit, MAX_PAGE), offset: Number.isInteger(offset) && offset > 0 ? offset : 0, after };
}

customersRouter.get("/", async (req, res) => {
  const { search, visited, region, subregion, include_debt, include_payment, only_erp, min_lat, max_lat, min_lng, max_lng } = req.query;
  const page = pageParams(req.query);
  // A sales_manager's own book only -- always, not just when the client
  // happens to pass this filter. Every other route scoping a plain
  // manager to their own data (orders.js's GET /, checkins.js, this same
  // file's GET /:id/checkins) already does this the same way; this list
  // endpoint was the one gap left wide open, returning every customer in
  // the company to any authenticated role with no filter at all.
  // Since plan D1c the rule is customerAccess.js (own customers + offices; "own" = by channel once owner_live is on). Someone who sees
  // everyone may still filter by a rep (?assigned_manager_id): that rep's customers by the same rule, plus the offices.
  const scope = await accessScope(req.user);
  const conditions = [];
  const params = [];

  // Optional viewport/region payload limit (improvement list 7.4) -- not
  // used by the map's own default fetch yet (that still needs the full
  // list for its filters, route planning, and "nearby" search, all of
  // which read from the complete customer set), but available for any
  // consumer that only cares about what's on screen right now, e.g. a
  // future paginated/viewport-only map mode.
  if (min_lat && max_lat) {
    params.push(min_lat, max_lat);
    conditions.push(`c.lat BETWEEN $${params.length - 1} AND $${params.length}`);
  }
  if (min_lng && max_lng) {
    params.push(min_lng, max_lng);
    conditions.push(`c.lng BETWEEN $${params.length - 1} AND $${params.length}`);
  }
  // Search in both scripts with one typo allowed in words of 5+ letters (shared/searchKey.js; owner, 2026-10-29): "jrvej" finds
  // "Ջրվեժ". Every word must match the name, ERP id, TIN, legal name, address, region/district, social profiles, email or website, or
  // the phone by its digits ("091 101370" finds "+37491101370"). A 5-digit search is an ERP ID and finds only that customer
  // (shared/searchQuery.js). The matching ids, best match first, then go through the other filters.
  let searchOrder = null;
  if (search) {
    searchOrder = await customerIdsMatching(String(search));
    params.push(searchOrder);
    conditions.push(`c.id = ANY($${params.length}::int[])`);
  }
  if (region) {
    params.push(region);
    conditions.push(`c.region = $${params.length}`);
  }
  if (subregion) {
    params.push(subregion);
    conditions.push(`c.subregion = $${params.length}`);
  }
  // The office-style "check in for everyone" customers stay visible to every rep.
  if (!scope.all) conditions.push(await reachableCustomersSql(req.user, "c", params));
  else if (req.query.assigned_manager_id && Number.isInteger(Number(req.query.assigned_manager_id))) {
    conditions.push(`(${await repFilterSql(req.query.assigned_manager_id, "c", params)} OR c.checkin_for_all)`);
  }
  // "Only our customers" (owner, 2026-11-03): the ones that exist in the Excel -- bronze / silver / gold, which all have an ERP customer ID
  // the offices (Settings -> Offices, owner 2026-11-07)
  if (req.query.offices) conditions.push(`c.checkin_for_all`);
  // Closed customers (customerLifecycle.js) are left out of every list, picker and the map; closed=only lists just them (Customers ->
  // Closed), closed=1 adds them (a payment can still be recorded on a closed customer that owes money).
  if (req.query.closed === "only") conditions.push(`c.closed_at IS NOT NULL`);
  else if (!["1", "true"].includes(String(req.query.closed ?? ""))) conditions.push(`c.closed_at IS NULL`);
  if (only_erp) conditions.push(`NULLIF(btrim(c.erp_customer_id), '') IS NOT NULL`);
  if (visited === "visited") {
    conditions.push(`v.visited_this_week`);
  } else if (visited === "not_visited") {
    conditions.push(`${NOT_NO_VISIT_CHANNEL_SQL} AND NOT v.visited_this_week`);
  } else if (visited === "overdue") {
    conditions.push(OVERDUE_SQL);
  } else if (visited === "never") {
    conditions.push(NEVER_VISITED_SQL);
  }

  if (page?.after) {
    params.push(page.after.name, page.after.id);
    conditions.push(`(c.name, c.id) > ($${params.length - 1}, $${params.length})`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ") || "TRUE"}` : "";
  // Outstanding debt is opt-in (see task spec: "off by default, to make
  // app run faster") -- the LEFT JOIN and its per-row lookup only happen
  // when the Customers list toggle actually asks for it.
  const debtJoin = include_debt ? "LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id" : "";
  const debtColumn = include_debt ? "erp.debt_amd AS debt_amd," : "";
  // the rep shown per customer (name / colour on the map): assigned_manager_id, or the rep by channel once owner_live is on (same fields)
  const repJoin = await repJoinSql("c", params);
  const { rows } = await pool.query(
    `SELECT c.*, ${debtColumn} ${repJoin.idExpr} AS owner_rep_id, am.name AS assigned_manager_name, am.map_color AS assigned_manager_color, ${STATUS_COLUMNS}, ${REORDER_COLUMNS}
     FROM customers c
     ${repJoin.join}
     ${VISIT_STATUS_JOIN}
     ${REORDER_JOIN}
     ${debtJoin}
     ${where}
     ORDER BY ${searchOrder && !page?.after ? `array_position($${params.indexOf(searchOrder) + 1}::int[], c.id), ` : ""}c.name, c.id${page ? ` LIMIT ${page.limit} OFFSET ${page.offset}` : ""}`,
    params
  );
  for (const row of rows) {
    row.assigned_manager_id = row.owner_rep_id;
    delete row.owner_rep_id;
  }
  // debt_amd is ERP commercial data -- a sales_manager only sees it for
  // his own customers (see seesCustomerErpData); everyone else's
  // rows still come back, just without that one field.
  if (include_debt && req.user.role === "sales_manager") {
    for (const row of rows) {
      if (!seesCustomerErpData(req.user.role, ownsRow(scope, row))) row.debt_amd = null;
    }
  }
  // Excel stopped (plan X3): the debt column and the last payment both come from the live debt's own rows: computed ONCE for the rows this
  // user may see (the slow part of a long list), then read by both
  const listStopped = (include_debt || include_payment) && (await excelStopped(pool));
  const moneyRows = rows.filter((r) => seesCustomerErpData(req.user.role, ownsRow(scope, r)));
  const listAdj = listStopped ? await liveAdjustments(pool, moneyRows.map((r) => r.id)) : null;
  // the list shows the same live debt as the card (not the Excel figure alone)
  if (include_debt) {
    // only the rows this user may see the debt of (third review M1: with Excel stopped every row is computed, a null Excel figure included)
    const live = await liveDebtById(moneyRows, { adj: listAdj });
    for (const row of rows) if (live.has(row.id)) row.debt_amd = live.get(row.id);
  }
  // The last payment (date and amount) is opt-in too, for the desktop table's columns: read from the server's copy of the Excel cashflow,
  // so a thousand customers cost one map lookup each; a rep only gets it for their own customers (like the debt).
  if (include_payment) {
    // Excel stopped (plan X3): the newest payment of the one history (money/customerPayments.js), customers without an ERP id too
    const stoppedLast = listStopped ? await lastPayments(pool, moneyRows.map((r) => r.id), { adj: listAdj }) : null;
    const lines = stoppedLast ? null : await cashflowByCustomer(pool);
    for (const row of rows) {
      const last = stoppedLast
        ? (stoppedLast.get(row.id) ?? null)
        : seesCustomerErpData(req.user.role, ownsRow(scope, row)) && lines ? lastPayment(lines.get(row.erp_customer_id)) : null;
      row.last_payment_date = last?.date ?? null;
      row.last_payment_amd = last?.amount ?? null;
    }
  }
  await applyPlannedOverdue(rows);
  rows.forEach(withReorderState);
  res.json(rows);
});

// Bronze / Silver / Gold are tiers of customers that exist in Excel: the ERP customer ID is mandatory (owner, 2026-10-24; POST: customerChannelPolicy.js).
const ERP_TIERS = new Set(["bronze", "silver", "gold"]);
const CUSTOMER_TIERS = new Set(["potential", "bronze", "silver", "gold", "competitor"]);

// A generous bounding box around Armenia (not a precise border polygon --
// this only needs to catch "the pin landed in the wrong country," e.g. a
// slipped tap on the map or a stale GPS fix from a phone that was abroad
// last, not to be a strict customs-grade boundary).
const ARMENIA_BOUNDS = { minLat: 38.8, maxLat: 41.35, minLng: 43.4, maxLng: 46.65 };

export function isWithinArmenia(lat, lng) {
  return (
    lat >= ARMENIA_BOUNDS.minLat &&
    lat <= ARMENIA_BOUNDS.maxLat &&
    lng >= ARMENIA_BOUNDS.minLng &&
    lng <= ARMENIA_BOUNDS.maxLng
  );
}

// Two different app customer records linking to the same real-world ERP
// customer (a plausible data-entry mistake -- e.g. the same shop visited
// and separately entered by two reps, each later linking their own record
// to the same ERP ID) used to be silently allowed, with nothing enforcing
// erp_customer_id was actually unique. debtBalances.js's own
// JOIN customers c ON c.erp_customer_id = ecd.erp_customer_id would then
// match more than one customer per ERP debt record, each potentially
// carrying a different (or missing) assigned_manager_id -- reported as
// "missing/incorrect assignment data in debt balances". Checked before
// every create/link below, on top of the DB-level uniqueness constraint
// itself (migration 069) that's the actual backstop against a race.
// When that customer is assigned to a (different) sales manager, the person trying to add/link it is
// told whose it is and to contact management (code erp_id_assigned; the app shows it in the user's language).
async function findErpCustomerIdConflict(erpCustomerId, excludeId, requesterId) {
  const params = [erpCustomerId];
  let where = "c.erp_customer_id = $1";
  if (excludeId) {
    params.push(excludeId);
    where += ` AND c.id != $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.assigned_manager_id, u.name AS manager_name
     FROM customers c LEFT JOIN users u ON u.id = c.assigned_manager_id WHERE ${where}`,
    params
  );
  const found = rows[0];
  if (!found) return null;
  if (found.assigned_manager_id && found.assigned_manager_id !== requesterId && found.manager_name) {
    return {
      error: `This customer is already assigned to ${found.manager_name} (sales manager). Please contact management.`,
      code: "erp_id_assigned",
      assigned_manager_name: found.manager_name,
    };
  }
  return { error: `ERP customer ID "${erpCustomerId}" is already linked to another customer (${found.name})` };
}

export function normalizeCustomerName(name) {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

// Same name within a tight radius is a near-certain sign the same physical
// shop got entered twice (two reps visiting the same place independently,
// or one rep re-adding a customer they couldn't find in search) rather
// than two different businesses that happen to share a name -- a real
// coincidence needs to be much farther apart than this to both be real.
// Deliberately NOT a DB-level constraint (unlike erp_customer_id): a name
// isn't a stable enough identity for a hard block, so this is a soft
// pre-check the caller can override with confirm_duplicate: true after
// being shown the match, not an unconditional 409 the way an ERP-id clash
// is.
export const DUPLICATE_CUSTOMER_RADIUS_METERS = 30;

async function findDuplicateCustomer(name, lat, lng, excludeId) {
  const normalized = normalizeCustomerName(name);
  // Bounding-box pre-filter in SQL (cheap, index-friendly-enough at this
  // scale) -- exact haversine distance is only computed in JS against the
  // handful of candidates it returns, not the whole table.
  const latDelta = DUPLICATE_CUSTOMER_RADIUS_METERS / 111000; // ~111km per degree of latitude
  const lngDelta = latDelta / Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
  const params = [lat - latDelta, lat + latDelta, lng - lngDelta, lng + lngDelta];
  let where = "lat BETWEEN $1 AND $2 AND lng BETWEEN $3 AND $4";
  if (excludeId) {
    params.push(excludeId);
    where += ` AND id != $${params.length}`;
  }
  const { rows } = await pool.query(`SELECT id, name, lat, lng FROM customers WHERE ${where}`, params);
  for (const row of rows) {
    if (
      normalizeCustomerName(row.name) === normalized &&
      haversineMeters(lat, lng, row.lat, row.lng) <= DUPLICATE_CUSTOMER_RADIUS_METERS
    ) {
      return row;
    }
  }
  return null;
}

customersRouter.post("/", async (req, res) => {
  const {
    name,
    category,
    phone,
    address,
    notes,
    lat,
    lng,
    visit_frequency_days,
    erp_customer_id,
    tin,
    region,
    subregion,
    customer_tier,
    sales_channel,
    assigned_manager_id,
    credit_term_days,
    payment_method,
  } = req.body ?? {};

  if (!name || lat === undefined || lng === undefined) {
    return res.status(400).json({ error: "name, lat and lng are required" });
  }
  if (!RESERVED_CODES.includes(String(sales_channel ?? "").toUpperCase()) && !(await isKnownChannel(sales_channel))) {
    return res.status(400).json({ error: "Unknown sales direction", code: "unknown_sales_channel" });
  }
  // Owner by channel (plan D1c, owner 2026-12-24): once it is on, a rep's new customer must be in a channel he holds, or it would belong
  // to nobody (or someone else) and leave his list at once. The phone preselects his channel when he holds one.
  if (req.user.role === "sales_manager" && (await ownerLive())) {
    const mine = await myChannelKeys(pool, req.user.id);
    // holding no channel at all, choosing cannot help: say so plainly (review of D1c1, 5)
    if (!mine.length) {
      return res.status(400).json({ error: "You hold no sales channel. Ask your director to give you one.", code: "no_channel_held", channels: [] });
    }
    if (!mine.includes(sameChannelKey(sales_channel))) {
      return res.status(400).json({ error: "Choose one of your own sales channels", code: "channel_required", channels: await myChannelCodes(pool, req.user.id) });
    }
  }
  if (typeof lat !== "number" || typeof lng !== "number") {
    return res.status(400).json({ error: "lat and lng must be numbers" });
  }
  if (!isWithinArmenia(lat, lng)) {
    return res.status(400).json({ error: "This location is outside Armenia. Double-check the pin placement." });
  }
  if (customer_tier !== undefined && !CUSTOMER_TIERS.has(customer_tier)) {
    return res.status(400).json({ error: "Invalid customer_tier" });
  }
  if (payment_method !== undefined && payment_method !== "cash" && payment_method !== "invoice") {
    return res.status(400).json({ error: "payment_method must be 'cash' or 'invoice'" });
  }
  if (credit_term_days !== undefined && !(Number.isInteger(Number(credit_term_days)) && Number(credit_term_days) > 0)) {
    return res.status(400).json({ error: "credit_term_days must be a positive whole number" });
  }
  // the same check as every code the app saves (customers/erpCode.js: 5 digits or known to the Excel, never 10000; trimmed)
  let erpCode = null;
  if (erp_customer_id !== undefined && erp_customer_id !== null && String(erp_customer_id).trim()) {
    const checked = await checkErpCode(pool, erp_customer_id);
    if (!checked.ok) return res.status(checked.status).json(checked.body);
    erpCode = checked.value;
    const conflict = await findErpCustomerIdConflict(erpCode, undefined, req.user.id);
    if (conflict) return res.status(409).json(conflict);
  }
  if (!req.body?.confirm_duplicate) {
    const duplicate = await findDuplicateCustomer(name, lat, lng);
    if (duplicate) {
      // Same "duplicate_warning" + confirm_duplicate override shape
      // payments.js's own findLikelyDuplicate check already established --
      // one convention for "this looks like a repeat, are you sure" across
      // the app instead of a bespoke one per resource.
      return res.status(409).json({
        error: "duplicate_warning",
        message: `A customer named "${duplicate.name}" already exists within ${DUPLICATE_CUSTOMER_RADIUS_METERS}m of this location -- likely the same shop entered twice`,
        similar_customer: duplicate,
      });
    }
  }

  // Same ERP-ID-implies-at-least-Bronze rule as the PATCH handler below,
  // applied at creation time: a brand-new customer entered with an ERP ID
  // already in hand starts at Bronze instead of Potential, unless whoever
  // is creating it explicitly picked a tier themselves (manual selection
  // always wins -- see canAssignErpCustomerId's PATCH counterpart).
  const initialTier = customer_tier || (erpCode ? "bronze" : "potential");
  // A new potential customer can be created with its level (the form asks for it); validated before anything is saved.
  const wantsPotential = initialTier === "potential" && req.body?.potential_level !== undefined;
  if (wantsPotential) {
    try {
      cleanPotentialInput({ level: req.body.potential_level, reasons: req.body.potential_reasons, reason_other: req.body.potential_reason_other });
    } catch (err) {
      if (potentialFail(res, err)) return;
      throw err;
    }
  }

  // Defaults to whoever is creating the customer, same as before this field
  // existed. A caller allowed to reassign customers (e.g. the Routes
  // Distribution auto-suggested manager on the new-customer form) can point
  // it at someone else instead; anyone without that permission has the
  // field silently ignored rather than erroring, since submitting the
  // default suggestion back is the common case.
  const resolvedManagerId = assigned_manager_id && canReassignCustomers(req.user.role) ? assigned_manager_id : req.user.id;

  // region / subregion text -> the right place names (places.js); what cannot be placed stays as typed and is queued for review
  const placeOutcome = normalizeIncomingPlaces({ region: region ?? "", subregion: subregion ?? "" });

  let rows;
  try {
    ({ rows } = await pool.query(
      `INSERT INTO customers (name, category, phone, address, notes, lat, lng, created_by, assigned_manager_id, visit_frequency_days, erp_customer_id, tin, region, subregion, customer_tier, sales_channel, credit_term_days, payment_method, visit_frequency_manual)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $16, $9, $10, $11, $12, $13, $14, $15, $17, $18, $19)
       RETURNING *`,
      [
        name,
        category ?? null,
        normalizePhoneForStorage(phone),
        address ?? null,
        notes ?? null,
        lat,
        lng,
        req.user.id,
        Number(visit_frequency_days) || (await getDefaultVisitFrequencyDays()),
        erpCode,
        tin || null,
        placeOutcome.values.region || null,
        placeOutcome.values.subregion || null,
        initialTier,
        RESERVED_CODES.includes(String(sales_channel ?? "").toUpperCase()) ? null : sales_channel || null, // display-only values are no direction
        resolvedManagerId,
        Number(credit_term_days) || 45,
        payment_method || "invoice",
        // a frequency given here is this customer's own; otherwise the default of its type applies (migration 162's trigger)
        Number(visit_frequency_days) > 0,
      ]
    ));
  } catch (err) {
    // The pre-check above closes the common case; this catches the rare
    // race of two requests linking the same erp_customer_id at once (see
    // customers_erp_customer_id_unique_idx, migration 069).
    if (err.code === "23505" && erpCode) {
      const conflict = await findErpCustomerIdConflict(erpCode, undefined, req.user.id);
      if (conflict) return res.status(409).json(conflict);
    }
    throw err;
  }
  if (erpCode) await logErpCodeChange(pool, { customerId: rows[0].id, oldCode: null, newCode: erpCode, source: "create", userId: req.user.id });
  await recordPlaceReviews(pool, rows[0].id, req.user.id, placeOutcome);
  const place_notice = placeNotice(placeOutcome);
  let created = rows[0];
  if (wantsPotential) {
    await setPotential(rows[0].id, req.user.id, { level: req.body.potential_level, reasons: req.body.potential_reasons, reason_other: req.body.potential_reason_other, note: req.body.potential_note });
    const { rows: fresh } = await pool.query("SELECT * FROM customers WHERE id = $1", [rows[0].id]);
    created = fresh[0];
  }
  // the rep's route plan takes the new customer on the day that already holds its area (owner, 2026-11-03; field/autoRoutePlan.js)
  const route_plan = await placeNewCustomer(created.id, req.user.id);
  res.status(201).json({ ...created, place_notice, route_plan });
});

// Distinct region/subregion values already in use, for the Customers page
// filter dropdowns -- avoids hardcoding a region list that would drift from
// what's actually been entered or synced from the ERP file.
customersRouter.get("/regions", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT DISTINCT region, subregion FROM customers WHERE region IS NOT NULL ORDER BY region, subregion`
  );
  res.json(rows);
});

// Latest recorded brand-availability tags per customer (from checkins'
// assortment-check brand grid), for the map's "Brands" filter -- e.g. so a
// director can see how Mobil is actually distributed across Yerevan, not
// just our own brands. DISTINCT ON picks each customer's single most
// recent checkin that actually recorded brand data; a customer never
// checked this way just doesn't appear.
// A sales manager gets only the customers he reaches (customerAccess.js): his own and the offices.
customersRouter.get("/brand-status", async (req, res) => {
  const params = [];
  const scope = await reachableCustomersSql(req.user, "c", params);
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (ch.customer_id) ch.customer_id, ch.brand_status, ch.timestamp
     FROM checkins ch ${scope ? `JOIN customers c ON c.id = ch.customer_id AND ${scope}` : ""}
     WHERE ch.brand_status IS NOT NULL
     ORDER BY ch.customer_id, ch.timestamp DESC`,
    params
  );
  res.json(rows);
});

// Products-at-the-shop summary, built from what check-ins recorded in
// brand_status ({castrol|lotos|royal|competitors: [values]}). Two views per
// customer:
//   current -- for each brand group, the values from the MOST RECENT visit
//              that recorded that group. A visit that skips a group leaves
//              that group's earlier answer in place (chips only change when a
//              new visit records the group again).
//   ever    -- every value any visit ever recorded, with the latest date it
//              was recorded (powers the Customers search/filter: "which shops
//              ever had fake Castrol").
// A sales manager only gets their own customers (customerAccess.js; the offices not included, as before).
const BRAND_GROUPS = ["castrol", "lotos", "royal", "competitors"];
customersRouter.get("/brand-summary", async (req, res) => {
  const params = [BRAND_GROUPS];
  let join = "";
  let where = "";
  if (req.user.role === "sales_manager") {
    join = `JOIN customers c ON c.id = ch.customer_id AND ${await ownCustomersSql(req.user, "c", params)}`;
  }
  const customerId = Number(req.query.customer_id);
  if (Number.isInteger(customerId) && customerId > 0) {
    params.push(customerId);
    where = `AND ch.customer_id = $${params.length}`;
  }
  const base = `
    FROM checkins ch
    ${join}
    CROSS JOIN unnest($1::text[]) AS g(grp)
    WHERE ch.brand_status IS NOT NULL
      AND ((jsonb_typeof(ch.brand_status -> g.grp) = 'array' AND jsonb_array_length(ch.brand_status -> g.grp) > 0)
           -- a visit that marked competitors bottles / drum / not available recorded the group even when none is present (2026-11-19)
           OR (g.grp = 'competitors' AND jsonb_typeof(ch.brand_status -> 'competitor_packs') = 'object'))
      ${where}`;
  const [{ rows: currentRows }, { rows: everRows }] = await Promise.all([
    pool.query(
      `SELECT DISTINCT ON (ch.customer_id, g.grp) ch.customer_id, g.grp AS grp, COALESCE(ch.brand_status -> g.grp, '[]'::jsonb) AS vals, ch.timestamp AS as_of
       ${base}
       ORDER BY ch.customer_id, g.grp, ch.timestamp DESC`,
      params
    ),
    pool.query(
      `SELECT ch.customer_id, g.grp AS grp, v.value AS value, max(ch.timestamp) AS last_at
       ${base.replace("CROSS JOIN unnest($1::text[]) AS g(grp)", "CROSS JOIN unnest($1::text[]) AS g(grp) CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(ch.brand_status -> g.grp) = 'array' THEN ch.brand_status -> g.grp ELSE '[]'::jsonb END) AS v(value)")}
       GROUP BY ch.customer_id, g.grp, v.value`,
      params
    ),
  ]);
  const byCustomer = new Map();
  const entry = (id) => {
    if (!byCustomer.has(id)) byCustomer.set(id, { customer_id: id, current: {}, ever: [] });
    return byCustomer.get(id);
  };
  for (const r of currentRows) entry(r.customer_id).current[r.grp] = { values: r.vals, as_of: r.as_of };
  for (const r of everRows) entry(r.customer_id).ever.push({ group: r.grp, value: r.value, last_at: r.last_at });
  res.json([...byCustomer.values()]);
});

// The LIVE net debt of customers (owner, 2026-11-02 "everywhere, show the gap" and 2026-11-07: the map said 251,400 where the card said
// 211,400): the Excel debt + the app's delivered orders - the app's payments the Excel does not have yet - the frozen credit. Every screen that
// shows a customer's debt reads it through here, so the map, the list and the card can never disagree. rows: { id, erp_customer_id, debt_amd (Excel),
// credit_term_days }; returns Map(id -> live debt as a whole number).
async function liveDebtById(rows, { adj = null } = {}) {
  const live = await liveDebtMap(pool, (await excelStopped(pool)) ? rows : rows.filter((r) => r.debt_amd != null), yerevanToday(), { adj });
  return new Map([...live].map(([id, l]) => [id, l.debt_amd]));
}

// Map "debt coin" (optional pin overlay, off by default): which customers owe money, so the pin can carry a small coin. Ids and amounts only
// (no names); same RBAC as every other debt figure -- a sales_manager gets their own customers only.
customersRouter.get("/debt-flags", async (req, res) => {
  // Excel stopped (plan X1, third review L2): customers without an ERP code owe on the live debt too
  const stopped = await excelStopped(pool);
  const scope = await accessScope(req.user);
  const { rows } = await pool.query(
    `SELECT c.id, c.erp_customer_id, c.assigned_manager_id, c.sales_channel, COALESCE(c.credit_term_days, 45) AS credit_term_days, COALESCE(erp.debt_amd, 0)::float8 AS debt_amd
     FROM customers c LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
     WHERE ${stopped ? "" : "c.erp_customer_id IS NOT NULL AND "}${LIVE_DEBT_CANDIDATE_SQL}`
  );
  const visible = rows.filter((r) => seesCustomerErpData(req.user.role, ownsRow(scope, r)));
  const live = await liveDebtById(visible);
  res.json(visible.filter((r) => live.get(r.id) > 0).map((r) => ({ customer_id: r.id, debt_amd: live.get(r.id) })));
});

// The map popup's "last order": the Excel's newest order day -- and once the Excel has stopped (plan X3) the newest app order (not a draft,
// not cancelled) when that is newer, so an order made in the app shows. Alias c = customers.
const LAST_ORDER_DATE_SQL = `(GREATEST((SELECT max(eol.order_date) FROM erp_order_lines eol WHERE eol.erp_customer_id = c.erp_customer_id),
    CASE WHEN ${EXCEL_STOPPED_AT_SQL} IS NOT NULL THEN (SELECT max((o.created_at AT TIME ZONE 'Asia/Yerevan')::date) FROM orders o
                                                       WHERE o.customer_id = c.id AND o.status <> 'draft' AND o.cancelled_at IS NULL) END)::text)`;

// Map pins: the popup facts (last visit, debt, planned date) for many
// customers in ONE request so the Map can warm the popups of the pins on
// screen. Same shape per customer as GET /:id/map-facts; unknown ids are
// simply absent from the result.
const MAP_FACTS_BATCH_MAX = 60;
customersRouter.get("/map-facts", async (req, res) => {
  const ids = [...new Set(String(req.query.ids ?? "").split(",").map(Number).filter(Number.isInteger))].slice(0, MAP_FACTS_BATCH_MAX);
  if (!ids.length) return res.json({});
  const scope = await accessScope(req.user);
  const params = [ids];
  const reach = await reachableCustomersSql(req.user, "c", params); // a rep: his own customers and the offices only
  const [ctx, { rows }] = await Promise.all([
    loadScheduleContext(req),
    pool.query(
      `SELECT c.id, c.region, c.subregion, c.sales_channel, c.checkin_for_all, c.visit_frequency_days, c.closed_at, c.assigned_manager_id, c.erp_customer_id, c.credit_term_days, erp.debt_amd, ${REORDER_COLUMNS},
              (SELECT max(ch.timestamp) FROM checkins ch WHERE ch.customer_id = c.id AND ${repVisitSql("ch")}) AS last_visit_at,
              ${LAST_ORDER_DATE_SQL} AS last_order_date
       FROM customers c LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id ${REORDER_JOIN}
       WHERE c.id = ANY($1) ${reach ? `AND ${reach}` : ""}`,
      params
    ),
  ]);
  const out = {};
  const liveDebt = await liveDebtById(rows.filter((r) => seesCustomerErpData(req.user.role, ownsRow(scope, r))));
  for (const row of rows) {
    const schedule = scheduleForCustomer(row, ctx);
    const sees = seesCustomerErpData(req.user.role, ownsRow(scope, row));
    withReorderState(row);
    out[row.id] = {
      ...schedule,
      last_visit_at: schedule.cadence.last_visit_at,
      erp_debt_amd: sees ? (liveDebt.get(row.id) ?? row.debt_amd) : null, // the live debt, as on the card
      // the card's "Last order" (the workbook's latest order date), same rule as the debt
      erp_last_order_date: sees ? row.last_order_date : null,
      reorder_state: row.reorder_state,
      reorder_gap_days: row.reorder_gap_days,
      reorder_days_since: row.reorder_days_since,
    };
  }
  res.json(out);
});

// Legal name + legal address from the state register, by TIN. Best-effort:
// { found: false, reason } means "enter it manually" (never an HTTP error).
// "Visit first": the caller's own customers ranked by debt / overdue visit / gone quiet (visitPriorities.js).
// Registered before "/:id" so it is not read as a customer id.
// The reasons the signed-in user last used per level (pre-ticked when a level is picked). Registered before "/:id".
customersRouter.get("/potential-reason-memory", async (req, res) => {
  res.json(await getReasonMemory(req.user.id));
});

// Prospects by Potential Level (owner, 2026-10-24): how many potential customers sit in each category, plus the counterfeit restrictions and
// follow-ups that are due. Management sees the whole company and a breakdown by sales manager; a sales manager their own customers.
customersRouter.get("/potential-summary", async (req, res) => {
  const all = canManagePotentialAll(req.user.role) || req.user.role === "accountant";
  const params = [yerevanToday()];
  // a rep: his own customers (customerAccess.js); the breakdown by rep follows the same owner rule (by channel once owner_live is on)
  const own = all ? "" : await mineCustomersSql(req.user, "c", params);
  const scope = own ? `AND ${own}` : "";
  const repJoin = await repJoinSql("c", params);
  const { rows } = await pool.query(
    `SELECT ${repJoin.idExpr} AS manager_id, am.name AS manager_name, COALESCE(c.potential_level, 0) AS level,
            COUNT(*)::int AS n,
            COUNT(*) FILTER (WHERE c.counterfeit_flag)::int AS counterfeit,
            COUNT(*) FILTER (WHERE c.next_followup_date IS NOT NULL AND c.next_followup_date <= $1::date)::int AS followup_due
     FROM customers c ${repJoin.join}
     WHERE c.customer_tier = 'potential' ${scope}
     GROUP BY 1, 2, 3`,
    params
  );
  const levels = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
  let counterfeit = 0;
  let followupDue = 0;
  const byManager = new Map();
  for (const r of rows) {
    levels[r.level] += r.n;
    counterfeit += r.counterfeit;
    followupDue += r.followup_due;
    if (!byManager.has(r.manager_id)) byManager.set(r.manager_id, { manager_id: r.manager_id, name: r.manager_name ?? null, levels: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 }, total: 0 });
    const m = byManager.get(r.manager_id);
    m.levels[r.level] += r.n;
    m.total += r.n;
  }
  res.json({
    total: Object.values(levels).reduce((s, n) => s + n, 0),
    levels,
    counterfeit,
    followup_due: followupDue,
    by_manager: all ? [...byManager.values()].sort((a, b) => b.total - a.total) : [],
  });
});

customersRouter.get("/visit-priorities", async (req, res) => {
  if (req.user.role !== "sales_manager") return res.json([]);
  res.json(await visitPriorities(req.user.id));
});

// Registered before "/:id" so "tin-lookup" isn't read as a customer id.
const tinLookupCache = new Map();
customersRouter.get("/tin-lookup", async (req, res) => {
  const tin = String(req.query.tin ?? "").trim();
  if (!isValidTin(tin)) return res.json({ found: false, reason: "invalid_tin" });
  const hit = tinLookupCache.get(tin);
  if (hit && Date.now() - hit.at < 6 * 3600 * 1000) return res.json(hit.data);
  const data = await lookupCompanyByTin(tin);
  if (data.found) tinLookupCache.set(tin, { at: Date.now(), data });
  res.json(data);
});

// The next free ERP (Excel) code (plan X3b): the 5-digit number after the highest code in use in the app or ever in the Excel, never
// 10000 -- only while the Excel is stopped (review M1: while it runs the Excel numbers its own customers; erp_customer_id is then null).
// Only a suggestion: the code is taken when it is saved (POST /:id/erp-code), where the unique index decides a race. Before "/:id".
customersRouter.get("/next-erp-id", async (req, res) => {
  if (!mayGiveErpCodes(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const stopped = Boolean(await excelStopped(pool));
  res.json({ erp_customer_id: stopped ? await suggestErpId(pool) : null, excel_stopped: stopped });
});

// The new-customer form (plan D1c): is "owner by channel" on, and which channels the signed-in person holds today (the form preselects
// the one when there is exactly one; once it is on, a rep must pick one of them). Registered before "/:id".
customersRouter.get("/my-channels", async (req, res) => {
  const [live, channels] = await Promise.all([ownerLive(), myChannelCodes(pool, req.user.id)]);
  res.json({ live, channels });
});

// Next free running number for a suggested new-customer name ("Ajapnyak / Yuxman ket" -> 3). Counts every customer, not
// only the ones the rep can see, so two reps do not both get "1". Registered before "/:id".
customersRouter.get("/name-suggestion", async (req, res) => {
  const base = String(req.query.base ?? "").trim().slice(0, 120);
  if (!base) return res.status(400).json({ error: "base is required" });
  const like = `${base.replace(/[\\%_]/g, "\\$&")}%`;
  const { rows } = await pool.query("SELECT name FROM customers WHERE name ILIKE $1", [like]);
  res.json({ next: nextNameNumber(base, rows.map((r) => r.name)) });
});

// Signed accounting documents (from Lily) of all this customer's orders.
// ---- Potential Customer classification (see ../potential.js) ----------------------------------------------------------------------
// Management: any customer. A sales manager: only his own customers (customerAccess.js).
async function potentialAccess(req, res) {
  const id = Number(req.params.id);
  const { rows: [c] } = Number.isInteger(id) ? await pool.query("SELECT id, assigned_manager_id, sales_channel FROM customers WHERE id = $1", [id]) : { rows: [] };
  if (!c) return res.status(404).json({ error: "Customer not found" }), null;
  if (canManagePotentialAll(req.user.role) || (req.user.role === "sales_manager" && ownsRow(await accessScope(req.user), c))) return c;
  return res.status(403).json({ error: "Not allowed" }), null;
}
const potentialFail = (res, err) => (err instanceof PotentialError ? res.status(err.status).json({ error: err.message }) : null);

customersRouter.put("/:id/potential", async (req, res) => {
  const c = await potentialAccess(req, res);
  if (!c) return;
  try {
    res.json(await setPotential(c.id, req.user.id, req.body ?? {}));
  } catch (err) {
    if (!potentialFail(res, err)) throw err;
  }
});

customersRouter.get("/:id/potential-history", async (req, res) => {
  const c = await potentialAccess(req, res);
  if (!c) return;
  res.json(await potentialHistory(c.id));
});

customersRouter.post("/:id/counterfeit-resolve", async (req, res) => {
  if (!canResolveCounterfeit(req.user.role)) return res.status(403).json({ error: "Only management can mark the counterfeit-product issue as solved" });
  const id = Number(req.params.id);
  try {
    await resolveCounterfeit(id, req.user.id, req.body?.comment);
    res.json({ ok: true });
  } catch (err) {
    if (!potentialFail(res, err)) throw err;
  }
});

// What the customer reads on the signature page before signing (owner, 2026-10-27): "I received order X [and paid Y]; my debt is Z".
// ?order_ids=1,2 (the orders handed over at this visit) & payment=45000. Z = the debt before this visit (signedActs.balanceBeforeVisit,
// the same figure the signed blank prints) + these orders - this payment. The texts come back too, so the phone can still show the
// sentence (without the debt) when it is offline next time.
customersRouter.get("/:id/sign-statement", async (req, res) => {
  const customerId = Number(req.params.id);
  const orderIds = String(req.query.order_ids ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 50);
  const payment = Math.max(0, Math.round(Number(req.query.payment) || 0));
  const { rows: orders } = orderIds.length
    ? await pool.query("SELECT id, order_code, total_amd::float8 AS total_amd FROM orders WHERE customer_id = $1 AND id = ANY($2::int[]) ORDER BY id", [customerId, orderIds])
    : { rows: [] };
  const [before, texts] = await Promise.all([balanceBeforeVisit(pool, customerId, { excludeOrderIds: orders.map((o) => o.id) }), getDocumentTexts()]);
  const after = before === null ? null : before + orders.reduce((s, o) => s + o.total_amd, 0) - payment;
  res.json({
    balance_before_amd: before,
    balance_after_amd: after,
    statement: signStatement(texts, { orderCodes: orders.map((o) => o.order_code || `#${o.id}`), paymentAmd: payment, balanceAfterAmd: after }),
    texts,
  });
});

customersRouter.get("/:id/documents", async (req, res) => {
  if (!seesAmountPapers(req.user.role)) return res.json([]); // the warehouse manager sees no paper that carries amounts (roles.js)
  // the warehouse and drivers see the documents of the last two weeks' orders only (roles.js)
  const recentOnly = seesOnlyRecentAccountingDocs(req.user.role);
  const { rows } = await pool.query(
    `SELECT d.id, d.order_id, d.hc_doc_number, d.filename, d.size_bytes, d.created_at, o.order_code, o.accounting_doc_type
     FROM order_documents d JOIN orders o ON o.id = d.order_id
     WHERE o.customer_id = $1 ${recentOnly ? `AND o.created_at >= now() - interval '${ACCOUNTING_DOCS_RECENT_DAYS} days'` : ""} ORDER BY d.created_at DESC`,
    [req.params.id]
  );
  res.json(rows);
});

customersRouter.get("/:id", async (req, res) => {
  // the rep shown (assigned_manager_id / assigned_manager_name keep their names): the assigned rep, or the rep by channel once owner_live
  // is on (customers/owner.js) -- the card's Manager line, its potential and the task form's default assignee follow it
  const cardParams = [req.params.id];
  const rep = await repJoinSql("c", cardParams);
  const { rows } = await pool.query(
    `SELECT c.*, ${STATUS_COLUMNS}, (SELECT u.name FROM users u WHERE u.id = c.closed_by) AS closed_by_name,
       ${rep.idExpr} AS owner_rep_id, am.name AS assigned_manager_name,
       erp.assigned_sales_rep AS erp_assigned_sales_rep,
       erp.debt_amd AS erp_debt_amd,
       erp.balance0_amd AS erp_balance0_amd,
       erp.last_payment_date AS erp_last_payment_date,
       erp.days_since_payment AS erp_days_since_payment,
       erp.aging_bucket AS erp_aging_bucket,
       erp.recent_orders AS erp_recent_orders,
       erp.synced_at AS erp_synced_at,
       EXISTS (SELECT 1 FROM place_reviews pr WHERE pr.customer_id = c.id AND pr.status = 'pending') AS place_review_pending,
       -- the Sales Expert funnel stage (team/vaghinak/funnel.js, recorded every 3 hours) and since when: the card's stage chip
       (SELECT json_build_object('stage', s.stage, 'since', s.since) FROM customer_funnel_stage s WHERE s.customer_id = c.id) AS funnel_stage,
       -- when the volume potential was last saved (the card's "update it" badge without loading the section)
       (SELECT cp.updated_at FROM volume_potential_profiles cp WHERE cp.customer_id = c.id) AS volume_potential_at,
       -- the shelf (owner, 2026-11-20): the last visit that recorded it, and the visits so far (field/shelfData.js)
       (SELECT max(ch.timestamp) FROM checkins ch WHERE ch.customer_id = c.id AND ${shelfRecordedSql("ch")}) AS shelf_last_at,
       (SELECT count(*)::int FROM checkins ch WHERE ch.customer_id = c.id) AS checkins_count,
       -- an order to hand over at this visit (field/checkinDelivery.js): the check-in highlights "Products delivered"
       ${DELIVERY_DUE_SQL} AS delivery_due,
       (SELECT COALESCE(SUM(ch.amount_collected_amd), 0)
          FROM checkins ch
          WHERE ch.customer_id = c.id
            AND ch.amount_collected_amd IS NOT NULL
            AND (erp.synced_at IS NULL OR ch.timestamp > erp.synced_at)
       ) AS collected_since_sync_amd,
       -- Unbounded, unlike GET /:id/erp-orders?scope=recent (which windows
       -- to the last 3 months for the "Sales this month" tile's purposes)
       -- -- a customer whose last order is older than that window was
       -- showing "-" here even though they do have order history, just
       -- not within that window.
       (SELECT MAX(eol.order_date) FROM erp_order_lines eol WHERE eol.erp_customer_id = c.erp_customer_id) AS erp_last_order_date,
       -- The customer's newest payment, the same row that tops their "Payments received" sheet (owner, 2026-12-11: the card said
       -- 1,000,000 while the sheet said 500,000 because the card summed the Cashflow module's ledger, where a hand-typed or bank row can
       -- repeat an Excel one): the newest Excel "Oil order" line (erp_cashflow_lines), or a payment recorded in the app after it.
       (SELECT json_build_object('date', x.d, 'amount_amd', x.amt) FROM (
          SELECT u.d, u.amt FROM (
            SELECT l.cashflow_date AS k, to_char(l.cashflow_date, 'YYYY-MM-DD') AS d, l.amount_amd::float8 AS amt, 1 AS src, l.cashflow_date::timestamptz AS ts, l.id
            FROM erp_cashflow_lines l WHERE l.erp_customer_id = c.erp_customer_id AND l.amount_amd > 0
            UNION ALL
            SELECT (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date, to_char(p.payment_date AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD'), p.amount_amd::float8, 0, p.payment_date, p.id
            FROM payments p WHERE p.customer_id = c.id AND p.status IN ('pending', 'approved')
              AND (p.payment_date AT TIME ZONE 'Asia/Yerevan')::date > COALESCE((SELECT MAX(l2.cashflow_date) FROM erp_cashflow_lines l2 WHERE l2.erp_customer_id = c.erp_customer_id), '-infinity'::date)
          ) u ORDER BY u.k DESC, u.src DESC, u.ts DESC, u.id DESC LIMIT 1) x) AS last_payment, -- two app payments on one day: the later one, as the sheet orders them
       -- the card's "Today" line (owner, 2026-12-07, plan G): the usual gap between orders and the days since the last one
       -- (customer_order_rhythm, rebuilt by every ERP sync), and the usual size of an order day over the last year (4+ order days = the
       -- rhythm's 3 gaps; never the company's own stock account 10000, which the rhythm skips too)
       ${REORDER_COLUMNS},
       (SELECT CASE WHEN count(*) >= 4 AND c.erp_customer_id <> '10000' THEN round(percentile_cont(0.5) WITHIN GROUP (ORDER BY d.amd))::float8 END FROM (
          SELECT sum(eol.revenue_amd) AS amd FROM erp_order_lines eol
          WHERE eol.erp_customer_id = c.erp_customer_id AND eol.order_date >= (now() AT TIME ZONE 'Asia/Yerevan')::date - 365
          GROUP BY eol.order_date HAVING sum(eol.revenue_amd) > 0) d) AS usual_order_amd
     FROM customers c
     ${VISIT_STATUS_JOIN}
     LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
     ${rep.join}
     ${REORDER_JOIN}
     WHERE c.id = $1`,
    cardParams
  );
  const customer = rows[0];
  if (!customer) return res.status(404).json({ error: "Customer not found" });
  customer.assigned_manager_id = customer.owner_rep_id ?? null;
  delete customer.owner_rep_id;
  withReorderState(customer);
  // Excel stopped (plan X5c): the usual order counts the delivered app sales too (customers/customerAppSales.js, read for this customer
  // alone); live: the Excel's figure above. Only for a person who sees the customer's sales (the figures are withheld below otherwise).
  // ?app=1 (the client that lists the app's sales in GET /:id/erp-orders?app=1): the "Last order" tile is the newest sale of that list
  // and app_orders_not_in_excel holds only the orders on their way; an older client keeps the old shape (it lists the app orders itself).
  const listsAppSales = listsAppSalesFor(req);
  const cardAppSales = seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, customer)) ? await customerAppSales(customer.id) : null;
  if (cardAppSales) {
    customer.usual_order_amd = await usualOrderAmd(customer, pool, { sales: cardAppSales });
    const newestApp = cardAppSales[0]?.date ?? null;
    const d = customer.erp_last_order_date;
    const excelLast = d instanceof Date ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : d ? String(d).slice(0, 10) : null;
    if (listsAppSales && newestApp && (!excelLast || newestApp > excelLast)) customer.erp_last_order_date = newestApp;
  }
  // the fields the Excel sync is in charge of (the edit sheet shows the tier as "from Excel"; erp/excelSwitches.js)
  customer.excel_locked = excelLockedFields("customer", customer, await getExcelSwitches());
  // how this direction's debt is collected (sales_channels.debt_mode): "visit", "call" (OEM, CVO, PCO, SM B2B) or "none" (KF, CAS: never chased)
  customer.debt_mode = rulesOf(customer.sales_channel).debt_mode;
  // a channel change that waits for its day, and whether a change made now would wait (team/channelMovePlans.js)
  const [channelMove, channelDay] = await Promise.all([planOfCustomer(pool, customer.id), defaultCustomerDay(pool, customer.id)]);
  customer.channel_move = channelMove;
  customer.channel_change_starts = channelDay && channelDay.day > channelDay.today ? "tomorrow" : "today";

  // Estimated, not authoritative: the real debt figure only ever comes from
  // the next ERP sync. This just reflects payments the app already knows
  // about that the last sync predates, so the number on screen isn't stale
  // between syncs.
  if (customer.erp_debt_amd != null) {
    customer.estimated_debt_amd = Math.max(0, Number(customer.erp_debt_amd) - Number(customer.collected_since_sync_amd));
  }

  if (customer.erp_balance0_amd != null) customer.erp_balance0_amd = Number(customer.erp_balance0_amd);
  // Opening balance and how overdue the unpaid invoices are (FIFO, see debtAge.js) for the debt
  // chip on the customer card.
  // Excel stopped (plan X1, erp/excelStopped.js): a customer with no Excel figure has an Excel debt of 0, the app's orders and payments make it
  const excelStop = await excelStopped(pool);
  if ((excelStop || (customer.erp_customer_id && customer.erp_debt_amd != null)) && seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, customer))) {
    // The live debt (payments redesign, release 3c, owner 2026-11-02: "everywhere, show the gap"): the Excel debt + the app's delivered
    // orders - the app's payments the Excel does not have yet; the oldest orders are paid first; the gap is shown under the number.
    const [orders, adj] = await Promise.all([loadOrdersNewestFirst(pool, [customer.erp_customer_id]), liveAdjustments(pool, [customer.id])]);
    const live = liveDebtOf({
      excelDebt: customer.erp_debt_amd ?? 0,
      excelOrders: orders.get(customer.erp_customer_id) ?? [],
      adj: adj.get(customer.id),
      today: yerevanToday(),
      termDays: customer.credit_term_days ?? 45,
      frozenAmd: customer.frozen_credit_amd, // net of the frozen credit (owner, 2026-11-03); the card shows it as its own line
    });
    customer.debt_summary = liveSummary(live);
    const { aging, ...rest } = live;
    customer.live_debt = rest;
    // Excel stopped (plan X3): the card labels the gap "since Excel stopped", and the Excel's last aging bucket (a "Data error - review"
    // of the last workbook) no longer says anything about the debt: the live debt above is the number
    if (excelStop) {
      customer.live_debt.excel_stopped_day = excelStop.day;
      customer.erp_aging_bucket = null;
      // the newest payment from the one history (money/customerPayments.js): the top row of the "Payments received" sheet
      const last = (await lastPayments(pool, [customer.id], { adj })).get(customer.id); // confirmed only
      customer.last_payment = last ? { date: last.date, amount_amd: last.amount } : null;
    }
  }

  // ERP commercial data (debt, payment/order history) is withheld from a
  // sales_manager for a customer that isn't theirs -- everything else on
  // the card (name, address, category, ...) still comes back.
  if (!seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, customer))) {
    customer.erp_assigned_sales_rep = null;
    customer.erp_debt_amd = null;
    customer.erp_balance0_amd = null;
    customer.erp_last_payment_date = null;
    customer.erp_days_since_payment = null;
    customer.erp_aging_bucket = null;
    customer.erp_recent_orders = [];
    customer.erp_last_order_date = null;
    customer.last_payment = null;
    customer.collected_since_sync_amd = 0;
    customer.estimated_debt_amd = null;
    customer.reorder_state = null;
    customer.reorder_gap_days = null;
    customer.reorder_days_since = null;
    customer.usual_order_amd = null;
  }

  // Credit from approved returns that Excel does not show yet (see orderReturns.js): provisional, like estimated_debt_amd.
  // Orders placed in the app that the Excel does not have yet (owner, 2026-12-11: "everything related to a customer is visible on his
  // card"): the card's "Last order" and "Sales this month" tiles count them until the ERP sync links them to their Excel order. Not a
  // draft, a cancelled one, one created from the Excel, or a "recorded" one (recorded means the accountant has it in the Excel already).
  customer.app_orders_not_in_excel = seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, customer))
    ? (
        await pool.query(
          `SELECT id, order_code, status, total_amd::float8 AS total_amd, to_char(created_at AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS order_date
           FROM orders
           WHERE customer_id = $1 AND erp_matched_order_id IS NULL AND cancelled_at IS NULL AND NOT COALESCE(delivered_from_erp, false)
             AND status IN ('submitted', 'confirmed', 'packed_stock_out'${excelStop && listsAppSales ? "" : `, 'delivered', ${excelStop ? "'recorded'" : "'delivered'"}`})
           ORDER BY created_at DESC`, // no cap: the tiles sum these (a capped list under-counted a busy month)
          // Excel stopped (plan X3): "recorded" no longer means "in the Excel": a recorded order is the newest order the card shows.
          // Plan X5c, a client that lists the app's sales (?app=1): those delivered / recorded orders are in its order list itself (GET
          // /:id/erp-orders?app=1), so only the orders still on their way are added here (the tiles never count a sale twice)
          [customer.id]
        )
      ).rows
    : [];

  // plan X3b: a customer without an ERP code that has an app order shows "No Excel code" on the card (with "Give a code" for those who may)
  customer.needs_erp_code = !String(customer.erp_customer_id ?? "").trim()
    && (await pool.query("SELECT 1 FROM orders WHERE customer_id = $1 AND cancelled_at IS NULL LIMIT 1", [customer.id])).rows.length > 0;
  customer.pending_return_credit = seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, customer)) ? await pendingCreditFor(customer.id) : null;

  await applyPlannedOverdue([customer]);
  res.json(customer);
});

export const EDITABLE_FIELDS = [
  "name",
  "category",
  "phone",
  "address",
  "notes",
  "lat",
  "lng",
  "visit_frequency_days",
  "erp_customer_id",
  "tin",
  "legal_name",
  "legal_address",
  "region",
  "subregion",
  "customer_tier",
  "assigned_manager_id",
  "sales_channel",
  "credit_term_days",
  "payment_method",
  "checkin_for_all", // an office: every rep can check in there (owner, 2026-11-03); admin only, see the PATCH guard
];

// A director/ceo (not just admin) can fix these four directly -- everything
// else on EDITABLE_FIELDS still needs canDeleteOrEditDirectly (admin), same
// as before, or goes through the edit-request approval flow.
const REASSIGNMENT_FIELDS = new Set(["region", "subregion", "assigned_manager_id", "sales_channel"]);

// credit_term_days/payment_method are collections/finance settings -- same
// visibility line as the financial CSV exports (director/admin/ceo/
// accountant), not the admin-only default every other EDITABLE_FIELDS entry
// falls back to. Mirrors the pre-v3 FINANCE_FIELDS/seesPaymentAging gate
// that migration 051 removed along with credit_term_days itself.
const FINANCE_FIELDS = new Set(["credit_term_days", "payment_method"]);

// Give an ERP code to a customer that has none (plan X3b): the sheet after an order (source "order", with order_id) and the card's
// "Give a code" (source "card"). Who may: canAssignErpCustomerId, as for the customer edit. A taken code answers 409 erp_id_taken with a
// fresh suggestion. Changing a code a customer already has stays the customer edit (PATCH below).
customersRouter.post("/:id/erp-code", async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId) || customerId <= 0) return res.status(400).json({ error: "Invalid customer" });
  const source = req.body?.source === "order" ? "order" : "card";
  const orderId = Number(req.body?.order_id) || null;
  if (orderId) {
    const { rows } = await pool.query("SELECT 1 FROM orders WHERE id = $1 AND customer_id = $2", [orderId, customerId]);
    if (!rows.length) return res.status(400).json({ error: "order_id is not an order of this customer" });
  }
  const result = await giveErpCode(pool, {
    customerId,
    code: req.body?.erp_customer_id,
    user: req.user,
    source,
    orderId,
    suggested: req.body?.suggested ? String(req.body.suggested).slice(0, 32) : null,
    confirmOtherChannel: req.body?.confirm_other_channel === true,
  });
  if (!result.ok) return res.status(result.status).json(result.body);
  // the customer's drafts that waited only for this code are submitted now, by the person who gave it (review L3); one that still cannot
  // go (out of stock, ...) stays a draft and says why
  const submitted_drafts = await submitWaitingDrafts(customerId, req.user);
  res.json({ ...result.customer, submitted_drafts });
});

customersRouter.patch("/:id", async (req, res) => {
  const fieldsPresent = EDITABLE_FIELDS.filter((f) => req.body?.[f] !== undefined);
  const onlyErpField = fieldsPresent.length === 1 && fieldsPresent[0] === "erp_customer_id";
  const onlyChannelField = fieldsPresent.length === 1 && fieldsPresent[0] === "sales_channel";

  const { rows: currentRows } = await pool.query(
    "SELECT created_by, erp_customer_id, erp_tier, customer_tier, name, lat, lng, region, subregion, sales_channel, assigned_manager_id FROM customers WHERE id = $1",
    [req.params.id]
  );
  const current = currentRows[0];
  if (!current) return res.status(404).json({ error: "Customer not found" });
  // the client's display-only values (normalizeCustomer) are no direction: "no change"
  if (RESERVED_CODES.includes(String(req.body?.sales_channel ?? "").toUpperCase())) delete req.body.sales_channel;
  // a direction must be one the admin panel knows (keeping the customer's current one is always fine)
  if (req.body?.sales_channel !== undefined && req.body.sales_channel !== current.sales_channel && !(await isKnownChannel(req.body.sales_channel))) {
    return res.status(400).json({ error: "Unknown sales direction", code: "unknown_sales_channel" });
  }

  const { when: channelWhen, error: whenProblem } = channelStartAsked(req);
  const askedProblem = whenProblem ?? (await assignedRepProblem(pool, req.body?.assigned_manager_id, current.assigned_manager_id));
  if (askedProblem) return res.status(400).json({ error: askedProblem });

  if (onlyErpField) {
    // Linking to ERP has its own ownership-based rule (see
    // canAssignErpCustomerId) instead of the blanket admin-or-request-review
    // rule below -- it's a lookup/link action, not a factual change.
    if (!canAssignErpCustomerId(req.user.role, current.created_by, req.user.id)) {
      return res.status(403).json({ error: "Not allowed to link this customer to an ERP record" });
    }
  } else if (onlyChannelField) {
    // Sales channel alone gets the same ownership-based carve-out as ERP
    // linking above, rather than the canReassignCustomers-only rule the rest
    // of REASSIGNMENT_FIELDS uses -- a sales_manager can fix their own
    // customer's channel without being handed region/subregion/manager
    // reassignment too. See canEditOwnSalesChannel.
    if (!canEditOwnSalesChannel(req.user.role, current.created_by, req.user.id)) {
      return res.status(403).json({ error: "Not allowed to change this customer's sales channel" });
    }
  } else {
    const onlyReassignmentFields = fieldsPresent.length > 0 && fieldsPresent.every((f) => REASSIGNMENT_FIELDS.has(f));
    const onlyFinanceFields = fieldsPresent.length > 0 && fieldsPresent.every((f) => FINANCE_FIELDS.has(f));
    const allowed = onlyReassignmentFields
      ? canReassignCustomers(req.user.role)
      : onlyFinanceFields
        ? seesFinancialExports(req.user.role)
        : canDeleteOrEditDirectly(req.user.role);
    if (!allowed) {
      return res.status(403).json({ error: "Only admins can apply this directly" });
    }
  }

  if (req.body?.checkin_for_all !== undefined && typeof req.body.checkin_for_all !== "boolean") {
    return res.status(400).json({ error: "checkin_for_all must be true or false" });
  }
  if (req.body?.customer_tier !== undefined && !CUSTOMER_TIERS.has(req.body.customer_tier)) {
    return res.status(400).json({ error: "Invalid customer_tier" });
  }
  // The "from Excel" lock (erp/excelSwitches.js): while the Excel sync is in charge of this customer's tier it cannot be changed here,
  // and nothing of the request is saved. The edit sheet always sends the current tier back: that is no change.
  if (req.body?.customer_tier !== undefined) {
    // (judged by the Excel link AFTER this request: unlinking and changing the tier in one request is allowed)
    const lockedChanges = excelLockedChanges("customer", current, { customer_tier: req.body.customer_tier, erp_customer_id: req.body.erp_customer_id }, await getExcelSwitches());
    if (lockedChanges.length) return res.status(409).json(excelLockedBody(lockedChanges));
  }
  // (only when the tier actually changes: the edit sheet always sends the current tier back, and legacy customers must stay editable)
  if (ERP_TIERS.has(req.body?.customer_tier) && req.body.customer_tier !== current.customer_tier && !String((req.body.erp_customer_id !== undefined ? req.body.erp_customer_id : current.erp_customer_id) ?? "").trim()) {
    return res.status(400).json({ error: "ERP customer ID is required for Bronze, Silver and Gold customers" });
  }
  if (
    req.body?.payment_method !== undefined &&
    req.body.payment_method !== "cash" &&
    req.body.payment_method !== "invoice"
  ) {
    return res.status(400).json({ error: "payment_method must be 'cash' or 'invoice'" });
  }
  if (
    req.body?.credit_term_days !== undefined &&
    !(Number.isInteger(Number(req.body.credit_term_days)) && Number(req.body.credit_term_days) > 0)
  ) {
    return res.status(400).json({ error: "credit_term_days must be a positive whole number" });
  }
  if (req.body?.lat !== undefined || req.body?.lng !== undefined) {
    const nextLat = req.body.lat;
    const nextLng = req.body.lng;
    if (typeof nextLat !== "number" || typeof nextLng !== "number" || !isWithinArmenia(nextLat, nextLng)) {
      return res.status(400).json({ error: "This location is outside Armenia. Double-check the pin placement." });
    }
  }

  // ERP-ID-implies-at-least-Bronze: a customer only ever gets *pulled up*
  // to Bronze the moment they're first linked to a real ERP record, and
  // only from Potential -- Silver/Gold (assigned by a human) are never
  // touched, and re-linking/changing an already-set ERP ID later doesn't
  // re-trigger this (see task spec: "do not repeatedly modify level when
  // ERP ID changes later"). A caller setting customer_tier explicitly in
  // the same request always wins over this automatic bump.
  // the code is trimmed, an emptied one is no code (null), and a new code passes the same check as every code the app saves
  // (customers/erpCode.js: 5 digits or known to the Excel, never 10000). The right to change or remove a code is unchanged.
  if (req.body?.erp_customer_id !== undefined) {
    const trimmed = String(req.body.erp_customer_id ?? "").trim();
    req.body.erp_customer_id = trimmed || null;
    if (trimmed && trimmed !== String(current.erp_customer_id ?? "").trim()) {
      const checked = await checkErpCode(pool, trimmed);
      if (!checked.ok) return res.status(checked.status).json(checked.body);
    }
  }
  const newErpId = req.body?.erp_customer_id;
  const isNewErpLink = newErpId && !current.erp_customer_id;
  const autoUpgradeToBronze = isNewErpLink && req.body?.customer_tier === undefined && current.customer_tier === "potential";
  // a first code goes the same way as "Give a code" (POST /:id/erp-code; review X3b-final 2): an Excel customer of another channel needs
  // a confirmed "link anyway" (logged), and the customer's waiting drafts are submitted after the save
  let otherChannel = null;
  if (isNewErpLink) {
    otherChannel = await otherChannelOf(pool, newErpId, req.body?.sales_channel !== undefined ? req.body.sales_channel : current.sales_channel);
    if (otherChannel && req.body?.confirm_other_channel !== true) return res.status(409).json(otherChannelBody(otherChannel).body);
  }

  if (newErpId && newErpId !== current.erp_customer_id) {
    const conflict = await findErpCustomerIdConflict(newErpId, req.params.id, req.user.id);
    if (conflict) return res.status(409).json(conflict);
  }

  // Only re-check for a duplicate when this edit actually moves the pin
  // and/or renames the customer -- an edit that touches neither can't
  // newly collide with anything.
  const nextName = req.body?.name !== undefined ? req.body.name : current.name;
  const nextLat = req.body?.lat !== undefined ? req.body.lat : current.lat;
  const nextLng = req.body?.lng !== undefined ? req.body.lng : current.lng;
  if ((req.body?.name !== undefined || req.body?.lat !== undefined || req.body?.lng !== undefined) && !req.body?.confirm_duplicate) {
    const duplicate = await findDuplicateCustomer(nextName, nextLat, nextLng, req.params.id);
    if (duplicate) {
      return res.status(409).json({
        error: "duplicate_warning",
        message: `A customer named "${duplicate.name}" already exists within ${DUPLICATE_CUSTOMER_RADIUS_METERS}m of this location -- likely the same shop entered twice`,
        similar_customer: duplicate,
      });
    }
  }

  const fieldsToApply = { ...req.body };
  if (autoUpgradeToBronze) fieldsToApply.customer_tier = "bronze";
  const placeOutcome = normalizeIncomingPlaces({ region: req.body?.region, subregion: req.body?.subregion }, current);
  if ("region" in placeOutcome.values) fieldsToApply.region = placeOutcome.values.region;
  if ("subregion" in placeOutcome.values) fieldsToApply.subregion = placeOutcome.values.subregion;

  // Another channel starts TOMORROW when somebody holds the present one today (plan D1c4; sales_channel_when: "today" = at once): it is
  // planned and applied just after midnight, with the assigned rep named next to it (team/channelMovePlans.js). Decided inside the
  // transaction, so these two are written there.
  const channelAsked = fieldsToApply.sales_channel !== undefined;
  const decidedLater = channelAsked ? ["assigned_manager_id", "sales_channel"].filter((f) => fieldsToApply[f] !== undefined) : [];
  const updates = [];
  const params = [];
  const changedFields = [...decidedLater];
  // An emptied "Visit every N days" brings the customer back to the default of its type (Settings > Sales & customers).
  if (fieldsToApply.visit_frequency_days === null || fieldsToApply.visit_frequency_days === "" || fieldsToApply.visit_frequency_days === 0) {
    delete fieldsToApply.visit_frequency_days;
    updates.push("visit_frequency_manual = false");
    changedFields.push("visit_frequency_days");
  }

  for (const field of EDITABLE_FIELDS) {
    if (decidedLater.includes(field)) continue;
    if (fieldsToApply[field] !== undefined) {
      params.push(field === "phone" ? normalizePhoneForStorage(fieldsToApply[field]) : fieldsToApply[field]);
      updates.push(`${field} = $${params.length}`);
      changedFields.push(field);
    }
  }
  if (!updates.length && !channelAsked) {
    return res.status(400).json({ error: "No editable fields provided" });
  }

  let rows;
  let channelMove = null;
  // the update, the Bronze step-up's audit line and the ERP code's log line are one transaction (X3b review L2)
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (channelAsked) {
      ({ planned: channelMove } = await planCustomerChange(client, {
        customerId: Number(req.params.id), code: fieldsToApply.sales_channel, managerId: fieldsToApply.assigned_manager_id, when: channelWhen, source: "customer_card", actor: req.user,
      }));
      for (const field of channelMove ? [] : decidedLater) {
        params.push(fieldsToApply[field]);
        updates.push(`${field} = $${params.length}`);
      }
      if (!updates.length) updates.push("sales_channel = sales_channel"); // nothing else to write: the row as it is
    }
    params.push(req.params.id);
    // the acting user for the channel history (migration 264): a transaction-local setting the customers trigger reads
    params.push(String(req.user.id));
    ({ rows } = await client.query(
      `UPDATE customers SET ${updates.join(", ")} FROM (SELECT set_config('app.actor_id', $${params.length}, true)) AS actor
        WHERE customers.id = $${params.length - 1} RETURNING customers.*`,
      params
    ));
    if (rows[0]) {
      if (autoUpgradeToBronze) {
        await client.query(
          `INSERT INTO customer_level_audit (customer_id, old_tier, new_tier, reason, changed_by)
           VALUES ($1, 'potential', 'bronze', 'ERP ID assigned', $2)`,
          [req.params.id, req.user.id]
        );
      }
      // every ERP code given, changed or removed in the app is logged (plan X3b, migration 268)
      if (fieldsToApply.erp_customer_id !== undefined && (fieldsToApply.erp_customer_id || null) !== (current.erp_customer_id || null)) {
        await logErpCodeChange(client, { customerId: Number(req.params.id), oldCode: current.erp_customer_id, newCode: fieldsToApply.erp_customer_id || null, source: "customer_edit", userId: req.user.id, otherChannel });
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    // The pre-check above closes the common case; this catches the rare
    // race of two requests linking the same erp_customer_id at once (see
    // customers_erp_customer_id_unique_idx, migration 069).
    if (err.code === "23505" && newErpId) {
      const conflict = await findErpCustomerIdConflict(newErpId, req.params.id, req.user.id);
      if (conflict) return res.status(409).json(conflict);
    }
    throw err;
  } finally {
    client.release();
  }
  if (!rows[0]) return res.status(404).json({ error: "Customer not found" });
  await recordPlaceReviews(pool, req.params.id, req.user.id, placeOutcome);

  // A pending edit request captures its proposed changes at submission
  // time -- if a field it proposes to change gets set directly here first
  // (an admin/director fixing it on the spot, e.g.), approving that older
  // request later would silently reapply its now-stale value right back
  // over the fresher direct edit, with no visible error either time.
  // Reported live as "I changed a customer's sales channel and it later
  // reverted" -- an earlier pending request for that same customer/field
  // got approved after this direct edit. Strip the now-stale fields from
  // any pending request for this customer, auto-rejecting it only if that
  // empties it out entirely; any other fields it still proposes are left
  // untouched for a human to review normally.
  const { rows: pendingRequests } = await pool.query(
    "SELECT id, changes FROM customer_edit_requests WHERE customer_id = $1 AND status = 'pending'",
    [req.params.id]
  );
  for (const pr of pendingRequests) {
    const remaining = { ...pr.changes };
    let stale = false;
    for (const field of changedFields) {
      if (remaining[field] !== undefined) {
        delete remaining[field];
        stale = true;
      }
    }
    if (!stale) continue;
    if (Object.keys(remaining).length) {
      await pool.query("UPDATE customer_edit_requests SET changes = $1 WHERE id = $2", [
        JSON.stringify(remaining),
        pr.id,
      ]);
    } else {
      await pool.query(
        `UPDATE customer_edit_requests
         SET status = 'rejected', reviewed_by = $1, reviewed_at = now(),
             note = COALESCE(note || ' — ', '') || 'Auto-rejected: superseded by a direct edit'
         WHERE id = $2`,
        [req.user.id, pr.id]
      );
    }
  }

  // a first code: the drafts that waited for it go now, under the normal submit rights of the person saving (draftSubmit.js)
  const submitted_drafts = isNewErpLink ? await submitWaitingDrafts(Number(req.params.id), req.user) : undefined;
  res.json({ ...rows[0], place_notice: placeNotice(placeOutcome), ...(channelMove ? { channel_move: channelMove } : {}), ...(submitted_drafts ? { submitted_drafts } : {}) });
});

// The planned channel change of this customer (channel_move of the card) is called off: by whoever moves customers between reps or
// arranges channels, or by the person who planned it (roles.js cancelsChannelMove). A planned merge is cancelled on Channels & reps.
customersRouter.delete("/:id/channel-move", async (req, res) => {
  const { rows: [c] } = Number.isInteger(Number(req.params.id)) ? await pool.query("SELECT id FROM customers WHERE id = $1", [Number(req.params.id)]) : { rows: [] };
  if (!c) return res.status(404).json({ error: "Customer not found" });
  const out = await inTransaction((db) => cancelCustomerPlan(db, c.id, req.user));
  if (out.error === "not_yours") return res.status(403).json({ error: "Only the person who planned it or management can cancel it", code: out.error });
  if (out.error) return res.status(409).json({ error: "This move is no longer waiting: it was applied, cancelled or replaced", code: out.error });
  res.json(out);
});

// Close / reopen (owner, 2026-11-15): the place stopped working with us, but its payments and history stay (it cannot be deleted).
customersRouter.post("/:id/close", async (req, res) => {
  if (!canCloseCustomers(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(404).json({ error: "Customer not found" });
  const reason = String(req.body?.reason ?? "").trim().slice(0, 500);
  if (!reason) return res.status(400).json({ error: "Write why the customer is closed", code: "close_reason_required" });
  const row = await closeCustomer(pool, customerId, req.user.id, reason);
  if (!row) return res.status(404).json({ error: "Customer not found" });
  if (row.already) return res.status(409).json({ error: "This customer is already closed", code: "customer_already_closed" });
  res.json(row);
});

customersRouter.post("/:id/reopen", async (req, res) => {
  if (!canCloseCustomers(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(404).json({ error: "Customer not found" });
  const row = await reopenCustomer(pool, customerId);
  if (!row) return res.status(404).json({ error: "Customer not found" });
  if (row.notClosed) return res.status(409).json({ error: "This customer is not closed", code: "customer_not_closed" });
  // back on a rep's route plan the way a new customer is placed (the plans it left on closing are not restored by hand)
  const route_plan = await placeNewCustomer(customerId, req.user.id);
  res.json({ id: customerId, route_plan });
});

customersRouter.delete("/:id", requireAdmin, async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(404).json({ error: "Customer not found" });
  const blockers = await customerDeleteBlockers(pool, customerId);
  if (blockers.payments || blockers.kad_os_accounts.length) {
    const reasons = [
      blockers.payments ? `${blockers.payments} recorded payment(s), which must be kept for the audit trail` : null,
      blockers.kad_os_accounts.length ? `a linked KAD OS account (${blockers.kad_os_accounts.join(", ")}); remove its access in KAD OS admin first` : null,
    ].filter(Boolean);
    return res.status(409).json({ error: `Can't delete this customer: it has ${reasons.join(" and ")}.`, code: "customer_has_records", ...blockers });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await removeFromPlans(client, customerId);
    const { rowCount } = await client.query("DELETE FROM customers WHERE id = $1", [customerId]);
    if (!rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Customer not found" });
    }
    await client.query("COMMIT");
    res.status(204).end();
  } catch (err) {
    await client.query("ROLLBACK");
    // A record added between the check above and the delete (or a future RESTRICT link): still a clean 409 that says what was found.
    if (err.code === "23503") {
      const blockers = await customerDeleteBlockers(pool, customerId);
      return res.status(409).json({ error: "Can't delete this customer: other records still point to it.", code: "customer_has_records", ...blockers });
    }
    throw err;
  } finally {
    client.release();
  }
});

// The day `n` calendar months before `day` (YYYY-MM-DD), like SQL's `now() - interval 'n months'` (the 31st of a short month: its last day).
function monthsBefore(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  const last = new Date(Date.UTC(y, m - 1 - n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 - n, Math.min(d, last))).toISOString().slice(0, 10);
}

// Order-level list for a customer's ERP order history: individual line
// items grouped into real orders by order_id/order_date, with a summed
// total per order. scope=recent (default) is the last 3 months for the
// inline preview on the customer detail page; scope=all removes that
// filter for the "show all orders" screen.
customersRouter.get("/:id/erp-orders", async (req, res) => {
  // recent = the last 3 months (the card's list); year = this calendar year in Yerevan (the card's totals); all = the whole history.
  const scope = ["all", "year"].includes(req.query.scope) ? req.query.scope : "recent";
  const { rows: customerRows } = await pool.query("SELECT erp_customer_id, assigned_manager_id, sales_channel FROM customers WHERE id = $1", [
    req.params.id,
  ]);
  const erpCustomerId = customerRows[0]?.erp_customer_id;
  if (!customerRows[0]) return res.json([]);
  if (!seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, customerRows[0]))) return res.json([]);
  // Excel stopped (plan X5c, owner 2026-12-27): the app's delivered sales join the list and its totals (customers/customerAppSales.js,
  // net of returns, on the delivery day), flagged source "app"; also for a customer without an ERP id. Live: the Excel's orders only.
  const today = yerevanToday();
  const appFrom = scope === "recent" ? monthsBefore(today, 3) : scope === "year" ? `${today.slice(0, 4)}-01-01` : undefined;
  // (only for a client that asks, ?app=1: an older one lists the app's orders on its own and would show them twice)
  const appRows = listsAppSalesFor(req) ? await appSaleHistoryRows(await customerAppSales(Number(req.params.id), pool, { from: appFrom, today })) : [];
  if (!erpCustomerId && !appRows.length) return res.json([]);

  const dateFilter =
    scope === "recent"
      ? "AND order_date >= now() - interval '3 months'"
      : scope === "year"
        ? "AND order_date >= date_trunc('year', (now() AT TIME ZONE 'Asia/Yerevan'))::date"
        : "";
  // items, liters and brands per order (owner, 2026-11-07: the full list shows them; returns count negative)
  const { rows: excelRows } = !erpCustomerId ? { rows: [] } : await pool.query(
    `SELECT order_id, order_date, to_char(order_date, 'YYYY-MM-DD') AS date_key, sum(revenue_amd) AS total_amd,
            COALESCE(sum(qty), 0)::float8 AS items_qty,
            COALESCE(sum(qty * line_liters(size_l)), 0)::float8 AS liters, -- migration 255: one litre rule
            array_remove(array_agg(DISTINCT NULLIF(trim(brand), '')), NULL) AS brands
     FROM erp_order_lines
     WHERE erp_customer_id = $1 ${dateFilter}
     GROUP BY order_id, order_date
     ORDER BY order_date DESC, order_id DESC
     LIMIT 10000`,
    [erpCustomerId]
  );
  // the app's sales between the Excel's orders, newest first (a stable sort: the Excel's own order kept within a day)
  const rows = appRows.length ? [...excelRows, ...appRows].sort((a, b) => b.date_key.localeCompare(a.date_key)) : excelRows;
  // FIFO on the live debt (release 3c): the oldest orders, Excel and app alike, are paid first; which of these are still (partly) unpaid.
  const unpaid = await liveUnpaid(Number(req.params.id), erpCustomerId);
  res.json(
    rows.map((r) => {
      const { date_key: date, ...row } = r;
      row.brands = displayNames(row.brands ?? []); // "Castrol" and "CASTROL" on one order are one brand (owner, 2026-12-11)
      const u = r.source === "app" ? unpaid?.byApp.get(r.app_order_id) : unpaid?.byOrder.get(`${r.order_id}|${date}`);
      return u ? { ...row, unpaid_amd: u.unpaid, due_days: u.due_days } : { ...row, unpaid_amd: 0, due_days: null };
    })
  );
});

// One customer's live allocation (liveDebt.js): Map("orderId|date" -> invoice) for the Excel orders, Map(app order id -> invoice) for the
// app orders the Excel does not have yet, and the live numbers. null without an Excel debt figure.
async function liveUnpaid(customerId, erpCustomerId) {
  const [{ rows: [c] }, orders, adj] = await Promise.all([
    pool.query("SELECT c.credit_term_days, c.frozen_credit_amd::float8 AS frozen_credit_amd, erp.debt_amd FROM customers c LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id WHERE c.id = $1", [customerId]),
    loadOrdersNewestFirst(pool, [erpCustomerId]),
    liveAdjustments(pool, [customerId]),
  ]);
  if (!c || (c.debt_amd == null && !(await excelStopped(pool)))) return null;
  const live = liveDebtOf({ excelDebt: c.debt_amd ?? 0, excelOrders: orders.get(erpCustomerId) ?? [], adj: adj.get(customerId), today: yerevanToday(), termDays: c.credit_term_days ?? 45, frozenAmd: c.frozen_credit_amd });
  const byOrder = new Map();
  const byApp = new Map();
  for (const inv of live.aging.invoices) {
    if (String(inv.order_id).startsWith("app-")) byApp.set(Number(String(inv.order_id).slice(4)), inv);
    else byOrder.set(`${inv.order_id}|${inv.date}`, inv);
  }
  const { aging, ...numbers } = live;
  return { byOrder, byApp, numbers, appOrders: adj.get(customerId)?.orders ?? [] };
}

// The app's delivered orders the Excel does not have yet, each Paid / Partly paid / Unpaid by the live debt, and the advance (release 3c).
customersRouter.get("/:id/app-orders-paid", async (req, res) => {
  const { rows: [c] } = await pool.query("SELECT erp_customer_id, assigned_manager_id, sales_channel FROM customers WHERE id = $1", [req.params.id]);
  // Excel stopped (plan X1, third review L2): a customer without an ERP code has a live debt too
  if (!c || (!c.erp_customer_id && !(await excelStopped(pool))) || !seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, c))) return res.json({ orders: {}, live: null });
  const unpaid = await liveUnpaid(Number(req.params.id), c.erp_customer_id);
  if (!unpaid) return res.json({ orders: {}, live: null });
  const orders = {};
  for (const o of unpaid.appOrders) {
    const inv = unpaid.byApp.get(o.app_order_id);
    orders[o.app_order_id] = inv ? { unpaid_amd: inv.unpaid, due_days: inv.due_days, total_amd: o.total } : { unpaid_amd: 0, due_days: null, total_amd: o.total };
  }
  res.json({ orders, live: unpaid.numbers });
});

// Payments received from one customer, newest first: the Excel Cashflow
// ("Oil order" rows, erp_cashflow_lines -- the trusted books) plus payments
// recorded in this app (pending/approved). An app payment that the Excel
// ledger already holds is hidden so the same money isn't listed twice: the one
// "in Excel" rule of money/paymentExcelMatch.js (since the payments v2 cutover
// the books track, which also sees 30,000 + 20,000 booked as one 50,000 row).
customersRouter.get("/:id/payments-received", async (req, res) => {
  const { rows: customerRows } = await pool.query("SELECT id, erp_customer_id, assigned_manager_id, sales_channel FROM customers WHERE id = $1", [req.params.id]);
  const customer = customerRows[0];
  if (!customer) return res.status(404).json({ error: "Customer not found" });

  // Excel stopped (plan X3, money/customerPayments.js): the one history -- the live debt's own payments (a pair once, as her Cashflow row)
  // + the Excel lines up to the stop. Who sees what as before: everything with the customer's money data; a person who does not see every
  // payment (a rep ...) sees the customer's other money only on their own customer, and always their own collections (also once approved:
  // as the Cashflow row that holds them).
  if (await excelStopped(pool)) {
    const seesMoney = seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, customer));
    const ownOnly = !seesAllPayments(req.user.role);
    const all = (await paymentHistory(pool, [customer.id])).get(customer.id) ?? [];
    const own = (e) => e.rep_ids.includes(req.user.id);
    // without the customer's money data (review: rep privacy): only this person's own part of an entry -- one row may hold another rep's
    // collection too, so neither its total nor the other payments are shown; their own money is shown as confirmed once a row holds it
    const shownEntries = seesMoney
      ? all.filter((e) => (e.source === "rep" ? !ownOnly || own(e) : true))
      : all.flatMap((e) => {
          const mine = (e.parts ?? []).filter((x) => x.rep_id === req.user.id);
          if (!mine.length) return [];
          return [{ source: "rep", date: e.date, amount: mine.reduce((n, x) => n + x.amount, 0), confirmed: e.source === "cashflow" ? true : e.confirmed, rep_ids: [req.user.id], payment_ids: mine.map((x) => x.payment_id) }];
        });
    // a viewer who does not see the Excel lines: their own collections the Excel holds (not in the live list) as app rows, as before
    if (!seesMoney) {
      const listed = new Set(all.flatMap((e) => e.payment_ids));
      const { rows: mine } = await pool.query(
        `SELECT p.id, to_char(p.payment_date AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS date, round(p.amount_amd)::float8 AS amount, p.status
           FROM payments p WHERE p.customer_id = $1 AND p.status IN ('pending', 'approved') AND p.sales_manager_id = $2`,
        [customer.id, req.user.id]
      );
      for (const p of mine) if (!listed.has(p.id)) shownEntries.push({ source: "rep", date: p.date, amount: p.amount, confirmed: p.status === "approved", rep_ids: [req.user.id], payment_ids: [p.id] });
      shownEntries.sort((a, b) => b.date.localeCompare(a.date));
    }
    const rows = shownEntries.map((e) =>
      e.source === "rep"
        ? { date: e.date, amount_amd: e.amount, source: "app", status: e.confirmed ? "approved" : "pending" }
        : // status "approved": an older phone draws a non-Excel row as an approved app payment
          { date: e.date, amount_amd: e.amount, source: e.source, ...(e.source === "excel" ? {} : { status: "approved" }) }
    );
    return res.json({ rows, total_amd: rows.reduce((sum, r) => sum + r.amount_amd, 0) });
  }

  const excel =
    customer.erp_customer_id && seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, customer))
      ? (
          await pool.query(
            "SELECT to_char(cashflow_date, 'YYYY-MM-DD') AS date, amount_amd FROM erp_cashflow_lines WHERE erp_customer_id = $1 ORDER BY cashflow_date DESC, id DESC",
            [customer.erp_customer_id]
          )
        ).rows
      : [];

  const appParams = [customer.id];
  let appScope = "";
  if (!seesAllPayments(req.user.role)) { // a rep, the warehouse, a driver: only payments they collected (roles.js, 0.13)
    appParams.push(req.user.id);
    appScope = "AND p.sales_manager_id = $2";
  }
  const app = (
    await pool.query(
      `SELECT to_char(p.payment_date AT TIME ZONE 'Asia/Yerevan', 'YYYY-MM-DD') AS date, p.amount_amd, p.status, p.sales_manager_name_snapshot AS manager_name,
              p.approved_by, p.approved_from_erp, ${FROM_EXCEL_SQL} AS from_excel, p.pending_handoff_id, ${BOOKS_BOOKED_SQL} AS books_booked, ${BOOKS_LINKS_SQL} AS books_links, ${CASH_PLACE_SELECT}
       FROM payments p ${CASH_PLACE_JOINS}
       WHERE p.customer_id = $1 AND p.status IN ('pending', 'approved') ${appScope}
       ORDER BY p.payment_date DESC, p.id DESC`,
      appParams
    )
  ).rows;

  const unmatched = excel.map((r) => ({ ts: new Date(r.date).getTime(), amount: Number(r.amount_amd), used: false }));
  // the books track only hides a payment when the Excel rows are on this list (a viewer who does not see them keeps the app row)
  const shown = excel.length > 0;
  const recorded = settleWithCashflow(
    app.map((p, i) => ({ id: i, amount: Number(p.amount_amd), ts: new Date(p.date).getTime(), fromErp: shown && Boolean(p.from_excel), booksBooked: shown ? p.books_booked : null, links: shown ? p.books_links : null })),
    unmatched
  );
  const appRows = [];
  for (const [i, p] of app.entries()) {
    if (recorded.has(i)) continue;
    // cash_place: where this money is now (shared/cashPlace.js), the same mark as on the Payments screen
    appRows.push({ date: p.date, amount_amd: Number(p.amount_amd), source: "app", status: p.status, manager_name: p.manager_name, cash_place: cashPlace(p) });
  }
  const rows = [...excel.map((r) => ({ date: r.date, amount_amd: Number(r.amount_amd), source: "excel" })), ...appRows].sort(
    (a, b) => String(b.date).localeCompare(String(a.date))
  );
  res.json({ rows, total_amd: rows.reduce((sum, r) => sum + r.amount_amd, 0) });
});

// Line-item detail for one order (product/brand/qty/price), for the
// click-into-an-order view. Grouped by brand client-side.
customersRouter.get("/:id/erp-orders/:orderId", async (req, res) => {
  const { rows: customerRows } = await pool.query("SELECT erp_customer_id, assigned_manager_id, sales_channel FROM customers WHERE id = $1", [
    req.params.id,
  ]);
  const erpCustomerId = customerRows[0]?.erp_customer_id;
  if (!erpCustomerId) return res.status(404).json({ error: "Customer not linked to an ERP record" });
  if (!seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, customerRows[0]))) {
    return res.status(403).json({ error: "Not allowed" });
  }

  const { rows } = await pool.query(
    `SELECT order_id, order_date, product_id, brand, product_name, size_l, qty, unit_price_amd, revenue_amd, discount_amd
     FROM erp_order_lines
     WHERE erp_customer_id = $1 AND order_id = $2
     ORDER BY brand, product_name`,
    [erpCustomerId, req.params.orderId]
  );
  if (!rows.length) return res.status(404).json({ error: "Order not found" });
  res.json({
    order_id: rows[0].order_id,
    order_date: rows[0].order_date,
    total_amd: rows.reduce((sum, r) => sum + Number(r.revenue_amd || 0), 0),
    lines: rows,
  });
});

// Distinct products this customer has ever ordered -- from this app's own
// orders (order_items) and, if linked, the full ERP order history
// (erp_order_lines) -- for the "product availability check" picker at
// check-in, so a rep only has to tick which of what this shop actually
// carries is currently in stock, not browse the whole catalog.
// Individually negotiated prices (Gold customers only) -- the order form
// shows these instead of the tier list price.
customersRouter.get("/:id/product-prices", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid customer id" });
  const { rows } = await pool.query(
    `SELECT cpp.product_id, cpp.price_amd, COALESCE(p.landing_cost_amd > 0 AND cpp.price_amd > 0 AND cpp.price_amd < p.landing_cost_amd, false) AS below_landing
     FROM customer_product_prices cpp JOIN products p ON p.id = cpp.product_id WHERE cpp.customer_id = $1`,
    [id]
  );
  res.json(rows.map((r) => ({ product_id: r.product_id, price_amd: Number(r.price_amd), below_landing: r.below_landing })));
});

// Special pricelist of a Gold customer (Customer settings -> Special pricelist): one request saves what the user
// changed -- [{ product_id, price_amd }], price_amd null = back to the list price (Gold pays the Silver list). Directors / admin / CEO only.
customersRouter.put("/:id/product-prices", async (req, res) => {
  if (!canConfirmOrders(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid customer id" });
  const { rows: customerRows } = await pool.query("SELECT customer_tier FROM customers WHERE id = $1", [id]);
  if (!customerRows[0]) return res.status(404).json({ error: "Customer not found" });
  if (customerRows[0].customer_tier !== "gold") return res.status(409).json({ error: "Special prices exist for Gold customers only" });
  const list = Array.isArray(req.body?.prices) ? req.body.prices : null;
  if (!list || !list.length || list.length > 2000) return res.status(400).json({ error: "prices must be a list of 1 to 2000 entries" });
  const set = [];
  const clear = [];
  for (const entry of list) {
    const productId = Number(entry?.product_id);
    if (!Number.isInteger(productId)) return res.status(400).json({ error: "Every entry needs a product_id" });
    if (entry.price_amd === null) clear.push(productId);
    else {
      const price = Number(entry.price_amd);
      if (!Number.isFinite(price) || price < 0) return res.status(400).json({ error: "price_amd must be a non-negative number or null" });
      set.push([productId, Math.round(price)]);
    }
  }
  // every change is kept with who, when and the costs at that moment (plan 1.2; customers/specialPrices.js)
  await saveSpecialPrices({
    customerId: id,
    changes: [...clear.map((productId) => ({ productId, price: null })), ...set.map(([productId, price]) => ({ productId, price }))],
    userId: req.user.id,
    source: "pricelist",
  });
  const { rows } = await pool.query(`SELECT cpp.product_id, cpp.price_amd, COALESCE(p.landing_cost_amd > 0 AND cpp.price_amd > 0 AND cpp.price_amd < p.landing_cost_amd, false) AS below_landing
     FROM customer_product_prices cpp JOIN products p ON p.id = cpp.product_id WHERE cpp.customer_id = $1`, [id]);
  res.json(rows.map((r) => ({ product_id: r.product_id, price_amd: Number(r.price_amd), below_landing: r.below_landing })));
});

// What the customer usually buys (+ their ordering rhythm), and with ?from=erp:<id>|app:<id> the lines of one
// past order -- the "Order usual" / "Reorder" buttons (customerReorder.js). A sales manager only gets the
// Excel history of their own customers (same rule as the ERP order lists).
customersRouter.get("/:id/reorder-profile", async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const { rows } = await pool.query("SELECT assigned_manager_id, sales_channel FROM customers WHERE id = $1", [customerId]);
  if (!rows[0]) return res.status(404).json({ error: "Customer not found" });
  if (!seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, rows[0]))) {
    return res.json({ cadence: { median_gap_days: null, days_since_order: null, state: null }, orders_considered: 0, items: [], skipped: 0, lines: null });
  }
  res.json(await buildReorderProfile(customerId, { from: req.query.from ? String(req.query.from) : null }));
});

// The order menu's "Repeat order" picker: the last few orders with their lines (keys work with ?from= of the order screen).
customersRouter.get("/:id/recent-orders", async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const { rows } = await pool.query("SELECT assigned_manager_id, sales_channel FROM customers WHERE id = $1", [customerId]);
  if (!rows[0]) return res.status(404).json({ error: "Customer not found" });
  if (!seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, rows[0]))) return res.json({ orders: [] });
  res.json({ orders: await recentOrdersFor(customerId) });
});

// Every active catalog product this customer has EVER ordered (Excel history + app orders the Excel does not hold yet), most-ordered first.
// Excel stopped (plan X5c, owner 2026-12-27): the app's part is its delivered sales only (customers/customerAppSales.js), any day.
export async function orderedProductIdsOf(customerId, erpCustomerId) {
  const delivered = await customerAppSales(customerId);
  const { rows: found } = await pool.query(
    `WITH last_erp AS (SELECT max(order_date) AS d FROM erp_order_lines WHERE erp_customer_id = $2)
     SELECT product_id, sum(n)::int AS times, max(last_date)::text AS last_date FROM (
       SELECT p.id AS product_id, count(DISTINCT l.order_id) AS n, max(l.order_date) AS last_date
         FROM erp_order_lines l JOIN products p ON lower(p.erp_product_id) = lower(l.product_id)
        WHERE l.erp_customer_id = $2 AND COALESCE(l.qty, 0) > 0 AND p.active
        GROUP BY p.id
       UNION ALL
       SELECT oi.product_id, count(DISTINCT o.id), max((o.created_at AT TIME ZONE 'Asia/Yerevan')::date)
         FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN products p ON p.id = oi.product_id
        WHERE o.customer_id = $1 AND p.active
          AND (CASE WHEN $3::int[] IS NULL
                    THEN o.status <> 'draft' AND ((SELECT d FROM last_erp) IS NULL OR (o.created_at AT TIME ZONE 'Asia/Yerevan')::date > (SELECT d FROM last_erp))
                    ELSE o.id = ANY($3::int[]) END)
        GROUP BY oi.product_id
     ) x GROUP BY product_id ORDER BY times DESC, max(last_date) DESC, product_id`,
    [customerId, erpCustomerId, delivered ? delivered.map((o) => o.id) : null]
  );
  return found.map((r) => ({ product_id: r.product_id, times: r.times, last_date: r.last_date }));
}

// Every active catalog product this customer has EVER ordered (Excel history + app orders the Excel does not hold
// yet), most-ordered first -- the "Frequent" list of the new order screen. A sales manager gets it for their own
// customers only (same rule as the reorder profile).
customersRouter.get("/:id/ordered-product-ids", async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const { rows } = await pool.query("SELECT erp_customer_id, assigned_manager_id, sales_channel FROM customers WHERE id = $1", [customerId]);
  if (!rows[0]) return res.status(404).json({ error: "Customer not found" });
  if (!seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, rows[0]))) return res.json([]);
  const found = await orderedProductIdsOf(customerId, rows[0].erp_customer_id);
  res.json(found);
});

customersRouter.get("/:id/ordered-products", async (req, res) => {
  const { rows: customerRows } = await pool.query("SELECT erp_customer_id FROM customers WHERE id = $1", [
    req.params.id,
  ]);
  const customer = customerRows[0];
  if (!customer) return res.status(404).json({ error: "Customer not found" });

  // Excel stopped (plan X5c): the app's part is its delivered sales only (customers/customerAppSales.js)
  const delivered = await customerAppSales(Number(req.params.id));
  const { rows } = await pool.query(
    `SELECT DISTINCT brand, product_name FROM (
       SELECT p.brand AS brand, oi.product_name AS product_name
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       LEFT JOIN products p ON p.id = oi.product_id
       WHERE o.customer_id = $1 AND ($3::int[] IS NULL OR o.id = ANY($3::int[]))

       UNION ALL

       SELECT brand, product_name
       FROM erp_order_lines
       WHERE erp_customer_id = $2
     ) combined
     WHERE product_name IS NOT NULL
     ORDER BY brand, product_name`,
    [req.params.id, customer.erp_customer_id, delivered ? delivered.map((o) => o.id) : null]
  );
  // one entry per product whatever the case or spacing of its brand and name, the brand written the way most lines write it (owner,
  // 2026-12-11: "Castrol and CASTROL are the same")
  const shown = canonicalSpelling(rows.map((r) => r.brand));
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const key = `${nameKey(r.brand)}|${nameKey(r.product_name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ brand: r.brand == null ? r.brand : (shown.get(nameKey(r.brand)) ?? r.brand), product_name: r.product_name });
  }
  res.json(out);
});

// Upcoming approved plan dates this customer is on -- for the map pin
// popup ("planned visit dates"). Small, so no pagination.
customersRouter.get("/:id/planned-visits", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT vp.plan_date, vp.user_id, u.name AS user_name
     FROM visit_plans vp
     JOIN users u ON u.id = vp.user_id
     WHERE $1 = ANY(vp.customer_ids) AND vp.status = 'approved' AND vp.plan_date >= (now() AT TIME ZONE 'Asia/Yerevan')::date
     ORDER BY vp.plan_date
     LIMIT 5`,
    [req.params.id]
  );
  res.json(rows);
});

// When is this customer actually due a visit? Joins the three things that
// decide it, which used to live apart (the Map pin only knew the first):
//   1. approved one-off day plans (visit_plans) that include the customer,
//   2. recurring weekday rules (visit_plan_rules, set on Route Plans -- by
//      picked customers or by region/subregion) expanded to their next
//      dates; an explicit plan row for that rep+date overrides the rule,
//   3. the customer's own visit cadence (visit_frequency_days) from their
//      last check-in: the date by which they are due even if nobody planned.
// A sales manager only sees their own plans/rules.
const SCHEDULE_HORIZON_DAYS = 28;
const SCHEDULE_MAX_ENTRIES = 6;
// Everything about the plans that does not depend on one customer, loaded
// once per request so the single-customer and the batch (map pins) paths
// share it.
async function loadScheduleContext(req) {
  const today = yerevanToday();
  const ownOnly = req.user.role === "sales_manager";
  const { rows: ruleRows } = await pool.query(
    `SELECT r.*, u.name AS user_name FROM visit_plan_rules r JOIN users u ON u.id = r.user_id
     WHERE r.active ${ownOnly ? "AND r.user_id = $1" : ""}`,
    ownOnly ? [req.user.id] : []
  );
  const endDate = new Date(`${today}T00:00:00Z`);
  endDate.setUTCDate(endDate.getUTCDate() + SCHEDULE_HORIZON_DAYS);
  const end = endDate.toISOString().slice(0, 10);
  const { rows: planRows } = await pool.query(
    `SELECT p.user_id, p.plan_date::text AS plan_date, p.status, p.customer_ids, u.name AS user_name
     FROM visit_plans p JOIN users u ON u.id = p.user_id
     WHERE p.plan_date BETWEEN $1 AND $2 ${ownOnly ? "AND p.user_id = $3" : ""}`,
    ownOnly ? [today, end, req.user.id] : [today, end]
  );
  // The due date is the same for everyone, so a plain manager's own-only rule
  // list is widened to every active rule for that part.
  const allRules = ownOnly ? (await pool.query(`SELECT day_of_week, customer_ids, areas FROM visit_plan_rules WHERE active`)).rows : ruleRows;
  return { today, ruleRows, planRows, allRules, skipRecentDays: await getPlanSkipRecentVisitDays(), planByUserDate: new Map(planRows.map((p) => [`${p.user_id}:${p.plan_date}`, p])) };
}

// customer: { id, region, subregion, sales_channel, visit_frequency_days, last_visit_at }
function scheduleForCustomer(customer, ctx) {
  const { today, ruleRows, planRows, allRules, planByUserDate } = ctx;
  const customerId = customer.id;
  // KF/CAS/CVO/PCO/OEM are never visited in the field: no due date, no overdue days, no planned visits
  // (not even from a Route Plans area rule that happens to cover their region). A closed customer neither (customerLifecycle.js).
  if (isNoVisitChannel(customer.sales_channel) || customer.checkin_for_all || customer.closed_at) {
    return {
      today,
      no_visit: true,
      planned: [],
      planned_today: false,
      cadence: { frequency_days: null, last_visit_at: customer.last_visit_at, due_by: null, planned_date: null, overdue: false, overdue_days: 0, never_visited: false, no_visit: true },
    };
  }
  const matchingRules = ruleRows.filter(
    (r) =>
      (r.customer_ids ?? []).includes(customerId) ||
      (Array.isArray(r.areas) &&
        r.areas.some((a) => a?.region && a.region === customer.region && (!a.subregion || a.subregion === customer.subregion)))
  );
  const planned = new Map(); // `${date}:${user_id}` -> entry
  // Explicit approved plans that include this customer.
  for (const p of planRows) {
    if (p.status === "approved" && (p.customer_ids ?? []).includes(customerId)) {
      planned.set(`${p.plan_date}:${p.user_id}`, { date: p.plan_date, user_id: p.user_id, user_name: p.user_name, source: "plan" });
    }
  }
  // Recurring rules, expanded day by day (an explicit row for that rep+date wins).
  if (matchingRules.length) {
    for (let i = 0; i < SCHEDULE_HORIZON_DAYS; i++) {
      const d = new Date(`${today}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + i);
      const date = d.toISOString().slice(0, 10);
      const dow = d.getUTCDay();
      for (const r of matchingRules) {
        if (r.day_of_week !== dow) continue;
        if (planByUserDate.has(`${r.user_id}:${date}`)) continue;
        // Visited 1..N days before this route day: the day skips the customer (the next route day plans it).
        if (skippedForRecentVisit({ lastVisitAt: customer.last_visit_at, date, windowDays: ctx.skipRecentDays, frequencyDays: customer.visit_frequency_days })) continue;
        planned.set(`${date}:${r.user_id}`, { date, user_id: r.user_id, user_name: r.user_name, source: "rule" });
      }
    }
  }
  // visited today (owner, 2026-11-20: "visited but still shows planned today"): today's planned visit is done -- the next one is shown
  const visitedToday = Boolean(customer.last_visit_at) && yerevanDateOf(customer.last_visit_at) === today;
  const plannedList = [...planned.values()]
    .filter((p) => !(visitedToday && p.date === today))
    .sort((a, b) => a.date.localeCompare(b.date) || a.user_name.localeCompare(b.user_name))
    .slice(0, SCHEDULE_MAX_ENTRIES);
  const due = computeVisitDue({
    lastVisitAt: customer.last_visit_at,
    frequencyDays: customer.visit_frequency_days,
    ruleWeekdays: ruleWeekdaysFor(customer, allRules),
    today,
  });
  return {
    today,
    planned: plannedList,
    planned_today: plannedList.some((p) => p.date === today),
    visited_today: visitedToday,
    cadence: {
      frequency_days: Number(customer.visit_frequency_days) || null,
      last_visit_at: customer.last_visit_at,
      due_by: due.planned_date,
      planned_date: due.planned_date,
      overdue: due.overdue && !due.never_visited,
      overdue_days: due.overdue_days,
      never_visited: due.never_visited,
    },
  };
}

async function buildVisitSchedule(req, customerId) {
  const { rows: custRows } = await pool.query(
    `SELECT c.id, c.region, c.subregion, c.sales_channel, c.checkin_for_all, c.visit_frequency_days, c.closed_at,
            (SELECT max(ch.timestamp) FROM checkins ch WHERE ch.customer_id = c.id AND ${repVisitSql("ch")}) AS last_visit_at
     FROM customers c WHERE c.id = $1`,
    [customerId]
  );
  if (!custRows[0]) return null;
  return scheduleForCustomer(custRows[0], await loadScheduleContext(req));
}

customersRouter.get("/:id/visit-schedule", async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const schedule = await buildVisitSchedule(req, customerId);
  if (!schedule) return res.status(404).json({ error: "Customer not found" });
  res.json(schedule);
});

// Everything the Map pin popup shows beyond the name, in ONE small request
// (the full GET /:id drags ERP order history along): last visit, debt, plan.
customersRouter.get("/:id/map-facts", async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const [schedule, { rows }] = await Promise.all([
    buildVisitSchedule(req, customerId),
    pool.query(
      `SELECT c.id, c.erp_customer_id, c.credit_term_days, c.assigned_manager_id, c.sales_channel, erp.debt_amd,
              ${LAST_ORDER_DATE_SQL} AS last_order_date
       FROM customers c LEFT JOIN erp_customer_data erp ON erp.erp_customer_id = c.erp_customer_id
       WHERE c.id = $1`,
      [customerId]
    ),
  ]);
  if (!schedule || !rows[0]) return res.status(404).json({ error: "Customer not found" });
  const sees = seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, rows[0]));
  const liveDebt = sees ? await liveDebtById([rows[0]]) : new Map();
  res.json({
    ...schedule,
    last_visit_at: schedule.cadence.last_visit_at,
    erp_debt_amd: sees ? (liveDebt.get(rows[0].id) ?? rows[0].debt_amd) : null, // the live debt, as on the card
    erp_last_order_date: sees ? rows[0].last_order_date : null,
  });
});

// Where this customer's check-ins were REALLY made (the GPS spot saved with every check-in) next to the
// customer's pin -- the evidence for fixing a wrong pin. Last 5, newest first; a sales manager sees only
// their own check-ins, like the visit history.
customersRouter.get("/:id/checkin-spots", async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const { rows: customerRows } = await pool.query("SELECT id, name, lat, lng FROM customers WHERE id = $1", [customerId]);
  if (!customerRows[0]) return res.status(404).json({ error: "Customer not found" });
  const ownCh = seesAllActivity(req.user.role) ? "" : "AND ch.user_id = $2";
  const ownAt = seesAllActivity(req.user.role) ? "" : "AND a.user_id = $2";
  // Refused check-ins (checkin_far_attempts) are real evidence of where the rep stood: listed too, flagged.
  const { rows } = await pool.query(
    `SELECT * FROM (
       SELECT ch.id::text AS id, ch.lat, ch.lng, ch.distance_meters, ch.within_range, ch.timestamp, ch.user_id, u.name AS user_name, false AS attempt
       FROM checkins ch JOIN users u ON u.id = ch.user_id
       WHERE ch.customer_id = $1 ${ownCh}
       UNION ALL
       SELECT 'a' || a.id, a.lat, a.lng, a.distance_meters, false, a.created_at, a.user_id, u.name, true
       FROM checkin_far_attempts a JOIN users u ON u.id = a.user_id
       WHERE a.customer_id = $1 ${ownAt}
     ) s ORDER BY timestamp DESC, id DESC LIMIT 5`,
    ownCh ? [customerId, req.user.id] : [customerId]
  );
  res.json({ customer: customerRows[0], allowance_meters: await getCheckinRadiusMeters(), spots: rows });
});

// Defaults for the new order sheet: the downpayment suggestion (30 % on a new customer's FIRST order, 15 % after
// that -- the rep can change it), the customer's own credit term for "Payment due" and the terms of their last order. "First order" = no ERP order
// line and no real app order (not a draft / cancelled one) for this customer. No money figures, so no debt RBAC.
customersRouter.get("/:id/order-defaults", async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const { rows } = await pool.query(
    `SELECT c.credit_term_days,
            (EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id AND o.status NOT IN ('draft', 'cancelled', 'rejected'))
             OR (c.erp_customer_id IS NOT NULL AND EXISTS (SELECT 1 FROM erp_order_lines l WHERE l.erp_customer_id = c.erp_customer_id))) AS has_orders
     FROM customers c WHERE c.id = $1`,
    [customerId]
  );
  if (!rows[0]) return res.status(404).json({ error: "Customer not found" });
  const firstOrder = !rows[0].has_orders;
  // The terms of this customer's latest real order (method, due days, downpayment %): the sheet starts from them
  // ("remember the last terms"). One more indexed look-up (idx_orders_customer), no extra request from the app.
  const { rows: last } = await pool.query(
    `SELECT payment_method, payment_term_days, downpayment_pct FROM orders
     WHERE customer_id = $1 AND status NOT IN ('draft', 'cancelled') AND payment_method IS NOT NULL
     ORDER BY created_at DESC LIMIT 1`,
    [customerId]
  );
  const lt = last[0];
  res.json({
    first_order: firstOrder,
    downpayment_pct: firstOrder ? 30 : 15,
    credit_term_days: rows[0].credit_term_days ?? 45,
    last_terms: lt ? { payment_method: lt.payment_method, payment_term_days: lt.payment_term_days, downpayment_pct: lt.downpayment_pct == null ? null : Number(lt.downpayment_pct) } : null,
  });
});

// Credit terms (migration 101). The order form reads the current position to warn
// before an order goes over the limit; the accountant/directors set the limit.
customersRouter.get("/:id/credit-status", async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const { rows } = await pool.query("SELECT assigned_manager_id, sales_channel FROM customers WHERE id = $1", [customerId]);
  if (!rows[0]) return res.status(404).json({ error: "Customer not found" });
  if (!seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, rows[0]))) {
    return res.status(403).json({ error: "Not allowed" });
  }
  const snap = await creditSnapshot(pool, customerId);
  // debt_hold: soft warning when the oldest unpaid invoice is far past due (debtAge.js).
  res.json({ limit: snap.limit, debt_amd: snap.debt, open_orders_amd: snap.openOrders, debt_hold: await debtHoldInfo(pool, customerId, yerevanToday()) });
});

// One-page Armenian PDF of the customer's unpaid invoices (oldest first, FIFO) for the rep to send
// to the customer: order, date, due date, amount, unpaid, days late. Same RBAC as the debt itself.
customersRouter.get("/:id/debt-statement", async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  // the customer, its Excel debt and the rep printed on the paper (by channel once owner_live is on): statementCustomer.js
  const c = await statementCustomer(customerId);
  if (!c) return res.status(404).json({ error: "Customer not found" });
  if (!seesCustomerErpData(req.user.role, await ownsCustomerRow(req.user, c)) || !seesAmountPapers(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  // the LIVE debt (owner, 2026-11-03): the Excel debt + delivered app orders the Excel does not have yet - app payments it does not have
  // yet, so the paper the customer gets matches the customer card; the unpaid list holds those app orders too (oldest paid first)
  const today = yerevanToday();
  const termDays = Number(c.term_days);
  const live = await liveDebtForStatement(pool, { customerId, erpCustomerId: c.erp_customer_id, excelDebt: c.debt_amd, termDays, today });
  const debt = live?.debt_amd ?? 0;
  if (debt <= 0) return res.status(400).json({ error: "This customer has no outstanding debt" });
  const pdf = await buildDebtStatementPdf({
    today,
    termDays,
    customer: { name: c.name, erp_customer_id: c.erp_customer_id, legal_name: c.legal_name, tin: c.tin },
    rep: { name: c.rep_name_hy || c.rep_name, phone: c.rep_phone },
    alloc: live.aging,
    debt_amd: debt,
    synced_at: c.synced_on,
    app_part: live.orders_not_in_excel_amd > 0 || live.payments_not_in_excel_amd > 0 || (live.returns_not_in_excel_amd ?? 0) > 0, // (returns: Excel stopped, plan X1)
    excel_stopped: Boolean(await excelStopped(pool)), // plan X3: "data as of today", the app's wording
  });
  res.setHeader("Content-Type", "application/pdf");
  // a customer without an ERP id (Excel stopped, plan X3): named by the app's own id
  const fileId = String(c.erp_customer_id ?? "").replace(/[^A-Za-z0-9_-]/g, "") || `C${customerId}`;
  res.setHeader("Content-Disposition", `attachment; filename="Debt-statement-${fileId}-${today}.pdf"`);
  res.send(pdf);
});

customersRouter.get("/:id/credit-history", async (req, res) => {
  if (!canSetCreditTerms(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const { rows } = await pool.query(
    `SELECT l.id, l.old_limit, l.new_limit, l.changed_at, u.name AS changed_by_name
     FROM customer_credit_limit_log l LEFT JOIN users u ON u.id = l.changed_by
     WHERE l.customer_id = $1 ORDER BY l.changed_at DESC, l.id DESC LIMIT 20`,
    [customerId]
  );
  res.json(rows.map((r) => ({ ...r, old_limit: r.old_limit === null ? null : Number(r.old_limit), new_limit: r.new_limit === null ? null : Number(r.new_limit) })));
});

customersRouter.put("/:id/credit-terms", async (req, res) => {
  if (!canSetCreditTerms(req.user.role)) return res.status(403).json({ error: "Only the accountant or a director can set credit terms" });
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const raw = req.body?.credit_limit_amd;
  let limit = null;
  if (raw !== null && raw !== undefined && raw !== "") {
    limit = Math.round(Number(raw));
    if (!Number.isFinite(limit) || limit < 0 || limit >= 1e13) return res.status(400).json({ error: "credit_limit_amd must be a non-negative amount (empty = no limit)" });
  }
  // the frozen credit amount sits next to the limit (owner, 2026-11-03); left out of the request = unchanged
  let frozen = null;
  if (req.body?.frozen_credit_amd !== undefined) {
    frozen = req.body.frozen_credit_amd === null || req.body.frozen_credit_amd === "" ? 0 : Math.round(Number(req.body.frozen_credit_amd));
    if (!Number.isFinite(frozen) || frozen < 0 || frozen >= 1e13) return res.status(400).json({ error: "frozen_credit_amd must be a non-negative amount (empty = 0)" });
  }
  const { rows: beforeRows } = await pool.query("SELECT credit_limit_amd, frozen_credit_amd::float8 AS frozen_credit_amd FROM customers WHERE id = $1", [customerId]);
  if (!beforeRows[0]) return res.status(404).json({ error: "Customer not found" });
  const oldFrozen = Number(beforeRows[0].frozen_credit_amd);
  if (frozen !== null && frozen !== oldFrozen) {
    await pool.query("UPDATE customers SET frozen_credit_amd = $2 WHERE id = $1", [customerId, frozen]);
    await pool.query("INSERT INTO customer_frozen_credit_log (customer_id, old_amount, new_amount, changed_by) VALUES ($1, $2, $3, $4)", [customerId, oldFrozen, frozen, req.user.id]);
    // Vaghinak's open "collect the debt" task is closed at once when the overdue part is now frozen (not at the next ERP sync)
    if (frozen > 0) await closeFrozenDebtTasks(undefined, customerId).catch((err) => console.error("Closing frozen-debt tasks failed:", err.message));
  }
  const oldLimit = beforeRows[0].credit_limit_amd === null ? null : Number(beforeRows[0].credit_limit_amd);
  const { rows } = await pool.query("UPDATE customers SET credit_limit_amd = $2 WHERE id = $1 RETURNING id, credit_limit_amd", [customerId, limit]);
  // Append-only trail of who changed the limit (only real changes are logged).
  if (oldLimit !== limit) {
    await pool.query("INSERT INTO customer_credit_limit_log (customer_id, old_limit, new_limit, changed_by) VALUES ($1, $2, $3, $4)", [customerId, oldLimit, limit, req.user.id]);
  }
  res.json({ id: rows[0].id, credit_limit_amd: rows[0].credit_limit_amd === null ? null : Number(rows[0].credit_limit_amd), frozen_credit_amd: frozen ?? oldFrozen });
});

// Every photo taken at this customer's check-ins, newest first: ids and dates only (a few bytes each). The Files sheet used to load
// the whole visit history (250 KB for 400 visits) just to find these.
customersRouter.get("/:id/photos", async (req, res) => {
  const customerId = Number(req.params.id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "Invalid customer id" });
  const params = [customerId];
  let userFilter = "";
  if (!seesAllActivity(req.user.role)) {
    params.push(req.user.id);
    // a rep: his own photos, plus every SHELF photo of the shop he is given (the shelf rule, field/shelfPage.js mayOpenCheckinPhoto)
    userFilter = `AND (ch.user_id = $${params.length} OR cp.photo_type = 'shelf')`;
  }
  const { rows } = await pool.query(
    `SELECT cp.id, ch.timestamp
     FROM checkin_photos cp
     JOIN checkins ch ON ch.id = cp.checkin_id
     WHERE ch.customer_id = $1 ${userFilter}
     ORDER BY ch.timestamp DESC, cp.id DESC`,
    params
  );
  res.json(rows);
});

customersRouter.get("/:id/checkins", async (req, res) => {
  // Plain managers only see their own visit history on a customer, same
  // restriction as GET /api/checkins.
  const params = [req.params.id];
  let userFilter = "";
  if (!seesAllActivity(req.user.role)) {
    params.push(req.user.id);
    userFilter = `AND ch.user_id = $${params.length}`;
  }
  // The customer card asks for the latest visits only (?limit=); older ones come with ?offset= when the rep taps "Show older visits".
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 0, 0), 1000);
  const offset = Math.max(Number.parseInt(req.query.offset, 10) || 0, 0);
  const paging = limit ? `LIMIT ${limit} OFFSET ${offset}` : "";

  const { rows } = await pool.query(
    `SELECT ch.*, u.name AS user_name,
       COALESCE(
         (SELECT json_agg(json_build_object('id', cp.id) ORDER BY cp.id) FROM checkin_photos cp WHERE cp.checkin_id = ch.id),
         '[]'
       ) AS photos,
       COALESCE((SELECT json_agg(json_build_object('id', cf.id, 'kind', cf.kind, 'mime', cf.mime, 'version', cf.version) ORDER BY cf.id) FROM customer_files cf WHERE cf.checkin_id = ch.id), '[]') AS files,
       ${VOICE_NOTES_JSON_SQL} AS voice_notes,
       ${CHECKIN_ORDER_LINKS_SQL}
     FROM checkins ch
     JOIN users u ON u.id = ch.user_id
     WHERE ch.customer_id = $1 ${userFilter}
     ORDER BY ch.timestamp DESC
     ${paging}`,
    params
  );
  res.json(rows);
});
