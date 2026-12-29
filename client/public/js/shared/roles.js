// Who may do what: ONE file for the server and the phone app (docs/architecture-roadmap.md, step 3). The server enforces these rules on every
// request (server/src/shared/roles.js re-exports this file); the app imports the same functions to decide which buttons and screens to show, so
// the two can no longer disagree. Plain functions of a role (and sometimes ids), no imports: it must run unchanged in Node and in the
// browser. A rule only the screens need (what to show, not what is allowed) goes into the "Screen rules" section at the end.
export const ROLES = [
  "admin",
  "ceo",
  "operations_director",
  "sales_director",
  "sales_manager",
  "warehouse_manager",
  "delivery_manager",
  "accountant",
];

// ---- Who approves / decides what: ONE table (owner, 2026-11-05, optimization idea 1) -------------------------------------------------
// Every rule below that is a plain list of roles reads this table, the discount policy reads it too, and docs/roles-permissions.md and
// the RBAC test are checked against it. To change who may do something, change the list HERE.
export const APPROVALS = {
  // orders
  orderPricingAny: { roles: ["admin", "ceo", "sales_director"], about: "Approve any discount, price change, line below net cost or below landing cost on an order" },
  orderPricingAboveNetCost: { roles: ["operations_director"], about: "Approve an order discount while every line stays at or above net cost" },
  specialPriceReview: { roles: ["admin", "ceo", "sales_director"], about: "See the review list of Gold special prices below net cost or above the list price" },
  // products (docs/data-simplification-plan.md step B6, owner 2026-12-19)
  priceProposals: { roles: ["admin", "ceo"], about: "Approve or reject a price proposed from the cost calculator (it writes the product's prices and takes them out of Excel's price sync)" },
  returns: { roles: ["admin", "ceo", "operations_director", "sales_director", "accountant"], about: "Approve an order return or cancellation" },
  // customers
  customerEdits: { roles: ["admin", "ceo", "operations_director", "sales_director"], about: "Approve a customer card edit request, tier changes included" },
  // money
  paymentReview: { roles: ["admin", "ceo", "operations_director", "accountant"], about: "Approve / reject / reopen a submitted payment" },
  cashWithoutHandover: { roles: ["admin", "ceo"], about: "Receive cash without a hand-over (approve the payment directly) and confirm or refuse any hand-over" },
  countedPaymentVoid: { roles: ["admin", "ceo"], about: "Void a payment whose cash was already counted" },
  cashDesks: { roles: ["admin", "ceo"], about: "Set up the cash desks" },
  cashflowManagement: { roles: ["admin", "ceo"], about: "Change any ledger row at any age and decide the change requests" },
  fuel: { roles: ["admin", "ceo"], about: "Fuel allowance: consumption, price, home addresses, day corrections" },
  // management
  routePlanSuggestions: { roles: ["admin", "ceo"], about: "Accept or dismiss Vaghinak's route-plan suggestions" },
  appOrderPerks: { roles: ["admin", "ceo"], about: "KAD OS app-order perks and which account belongs to which customer" },
  staffRules: { roles: ["admin", "ceo"], about: "Staff rules" },
  signedDocuments: { roles: ["admin", "ceo"], about: "Change an order after the customer signed; delete or replace documents others added" },
  pivot: { roles: ["admin", "ceo"], about: "Pivot report over every data source" },
  tasksAnyone: { roles: ["admin", "ceo"], about: "Give a task to anyone in the company" },
  // documents the customer signs in KAD OS (e-signature engine, owner 2026-11-13)
  partnerDocuments: { roles: ["admin", "ceo", "operations_director", "sales_director", "accountant"], about: "Documents for signature: send, cancel, make a new version, answer a dispute" },
};
export const approves = (key, role) => APPROVALS[key].roles.includes(role);
/** The rules only the CEO (and admin, the owner's own account) holds: for the "CEO-only" list. */
export const ceoOnlyApprovals = () => Object.entries(APPROVALS).filter(([, a]) => a.roles.every((r) => r === "admin" || r === "ceo")).map(([key, a]) => ({ key, about: a.about }));

// Role names that are shown as their own role but carry another role's permissions exactly (owner, 2026-10-27: the Financial director,
// "with the same permissions as the accountant"). Stored as users.role = the permission role + users.role_title = the name.
export const ROLE_TITLES = { financial_director: "accountant" };
// What the Team form offers.
export const PICKABLE_ROLES = [...ROLES, ...Object.keys(ROLE_TITLES)];
/** "financial_director" -> { role: "accountant", role_title: "financial_director" }; a plain role -> { role, role_title: null }; unknown -> null. */
export function resolveRole(picked) {
  if (ROLE_TITLES[picked]) return { role: ROLE_TITLES[picked], role_title: picked };
  return ROLES.includes(picked) ? { role: picked, role_title: null } : null;
}

// The role of a customer's KAD OS account (created from Settings -> KAD OS, never picked in the Team form): not in ROLES on purpose, so it never
// shows up in role pickers, notification settings or report permissions. It can only use /api/partner/* (see partnerMayUse in appOrders.js).
export const CUSTOMER_ROLE = "customer";

// Field reps (sales managers) only see their own data; every other role
// sees everyone's (admins can also delete/edit directly, the others cannot).
export function seesAllActivity(role) {
  return role !== "sales_manager";
}

// Who can pull the financial CSV exports (payments, debt, orders) --
// narrower than seesAllActivity, which also includes warehouse/delivery
// staff who have no reconciliation reason to need this data.
export function seesFinancialExports(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director" || role === "accountant";
}

// Fuel allowance: consumption, fuel price, home addresses and day corrections
// decide how much money is paid out, so only the owner-level roles change them.
export function canManageFuel(role) {
  return approves("fuel", role);
}

export function canDeleteOrEditDirectly(role) {
  return role === "admin";
}

// Close / reopen a customer (it leaves field work, keeps its history and payments; owner 2026-11-15): the same people who may delete one.
export function canCloseCustomers(role) {
  return role === "admin";
}

// Who can reassign a customer's region/subregion/sales channel/manager
// without going through the edit-request approval flow -- a director is
// senior enough to fix a mis-assigned customer on the spot.
export function canReassignCustomers(role) {
  return role === "admin" || role === "sales_director" || role === "ceo" || role === "operations_director";
}

// The "To sort out" list of channels and reps (plan D1a, owner 2026-12-22): two reps on one channel, per-client reps, customers without
// a channel, app vs Excel channel. The same people may later move a customer's channel back in time (D1b).
export function canSortOutChannels(role) {
  return role === "admin" || role === "ceo" || role === "sales_director";
}
// The "Channels & reps" screen (plan D1b, owner 2026-12-23): add, rename, close, remove and merge channels, give a channel to a rep from a
// day, move customers between channels. Admin, CEO, sales director and the accountant.
export function canArrangeChannels(role) {
  return role === "admin" || role === "ceo" || role === "sales_director" || role === "accountant";
}
// "Owner by channel" (plan D1c, owner 2026-12-24): see the preview of whose customers change and switch the rule on or off (Channels &
// reps screen). Admin and CEO only.
export function canSwitchChannelOwner(role) {
  return role === "admin" || role === "ceo";
}
// Moving a customer's channel back in time (a "from" day before today, with a reason that is logged): admin, CEO and sales director only
// (owner decision 4 of plan D1a, 2026-12-22). Everybody else who may move customers moves them from today.
export function canBackdateChannelMove(role) {
  return role === "admin" || role === "ceo" || role === "sales_director";
}
// Calling off a planned change of a customer's channel on its card (plan D1c4): whoever moves customers between reps or arranges channels;
// anybody else (the rep who made the card) only a plan he made himself, never the director's.
export function cancelsChannelMove(role, madeBy, userId) {
  return canReassignCustomers(role) || canArrangeChannels(role) || (madeBy != null && madeBy === userId);
}
// One rep per channel: when another person's period is in the way, the Staff screen offers to end it the day before (one tap) or remove
// it. Whoever manages Staff (admin, CEO, accountant; owner 2026-12-22: "Accountant also can do changes"), the same right the server
// checks; the end itself goes through the usual Staff row change, logged in History.
export function endsBlockingChannelRow(role) {
  return canManageStaff(role);
}

// Sales channel alone (not region/subregion/manager) is also carved out from
// the rest of REASSIGNMENT_FIELDS: a sales_manager can't reassign a customer
// to someone else's territory or book, but they legitimately need to fix the
// channel on a customer they themselves created -- e.g. autoAssignSalesChannel
// resolved the wrong one at creation time, or their own channel assignment
// changed since. Same ownership shape as canAssignErpCustomerId above.
export function canEditOwnSalesChannel(role, customerCreatedBy, userId) {
  if (canReassignCustomers(role)) return true;
  if (role === "sales_manager") return customerCreatedBy === userId;
  return false;
}

// Linking a customer to its ERP record is treated separately from the rest
// of the edit-request flow -- it's a lookup/link action, not a factual
// change someone should have to review. Accountant/CEO/admin can link any
// customer (accountant is the one who actually reconciles against ERP data
// day to day); a sales manager or director can only link customers they
// personally created, so they can't relabel someone else's book.
export function canAssignErpCustomerId(role, customerCreatedBy, userId) {
  if (givesAnyErpCode(role)) return true;
  if (role === "sales_manager" || role === "sales_director") return customerCreatedBy === userId;
  return false;
}
// The roles that may give ANY customer its ERP code (canAssignErpCustomerId without the "own customer" condition). Also who is told when an
// order waits for a code its placer may not give (plan X3b, customers/erpCode.js notifyErpCodeNeeded).
export function givesAnyErpCode(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "accountant";
}
// May ask for the next free ERP code (plan X3b, GET /api/customers/next-erp-id): every role that canAssignErpCustomerId lets give a code
// to at least one customer. Which customer it may be given to is still canAssignErpCustomerId's, checked when the code is saved.
export function mayGiveErpCodes(role) {
  return ["admin", "ceo", "operations_director", "accountant", "sales_manager", "sales_director"].includes(role);
}

// Full product/pricing management (create/edit products, set standard and
// retail prices, create/cancel special prices, bulk-edit, manage the
// company profile) -- accountant is included because they own pricing
// day to day, same as the ERP-linking authority above. Sales director and
// sales manager can browse the catalog and generate a pricelist, but not
// touch master pricing.
// Correct an order after it was confirmed, packed or delivered (owner, 2026-11-07: staff make mistakes; every correction is logged).
export function canCorrectOrders(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}

// Purchases (supplier invoices, owner 2026-11-07): see and type them -- costs are in them, so the cost-seeing management and the accountant.
// The sales director too (owner, 2026-12-10: "ceo or admin and sales director work on purchases orders together"; full Purchases).
export function canManagePurchases(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director" || role === "accountant";
}

// Receive a purchase (Purchases P5, owner 2026-11-20: "Warehouse + office"): count what came. The warehouse manager does it on a screen
// without prices; the purchases managers too.
export function canReceivePurchases(role) {
  return canManagePurchases(role) || role === "warehouse_manager";
}

// Supplier price-change alert (owner, 2026-12-10): who is told when a new purchase invoice brings a different USD price per piece than the
// last one paid (products/purchasePriceAlerts.js): the admin, the CEO and the accountant. Applying the suggested Silver price stays
// canManageProducts.
export function getsPurchasePriceAlerts(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}

// Type the extra costs of a purchase (freight, customs, excise, import VAT, broker ...; plan step C1, owner 2026-12-20 decision 4): the
// accountant, the operations director, the CEO and admin. Everybody who sees the purchases (and product costs) reads them.
export function canEditPurchaseCosts(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "accountant";
}

// Delete a purchase typed by mistake: the admin and the CEO.
export function canDeletePurchases(role) {
  return role === "admin" || role === "ceo";
}

// Cashflow categories (the IN / OUT -> category -> subcategory tree): add, rename, move, remove with a target (owner, 2026-11-07: admin).
export function canManageCashCategories(role) {
  return role === "admin" || role === "ceo";
}

// Pause / resume the Excel sync (Settings > Integrations, owner 2026-11-07).
export function canPauseErpSync(role) {
  return role === "admin" || role === "ceo";
}

// Mark the Excel as stopped for good, or live again (Settings > Excel sync, plan step X1, owner 2026-12-24): from the stop the app is the
// only source of stock, sales and debt (server/src/erp/excelStopped.js).
export function canSetExcelStopped(role) {
  return role === "admin" || role === "ceo";
}

export function canManageProducts(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "accountant";
}
// Add a new product (the product card form), also from the New order page (owner, 2026-12-10: "sales director, accountants, ceo and
// above"): the product managers and the sales director. Editing an existing product stays canManageProducts.
export function canAddProducts(role) {
  return canManageProducts(role) || role === "sales_director";
}

// The warehouse manager works with quantities, not money (owner, 2026-11-03): no order amounts, no bronze / silver / gold prices (retail
// prices only). The server removes those fields from his answers (middleware/roleRedaction.js); the screens hide the labels.
// Everybody sees who their boss is and the whole company's structure -- names, positions and who reports to whom only, never pay
// (owner, 2026-11-03: "all roles"; server/src/team/routes/staff.js GET /structure).
export function seesCompanyStructure(role) {
  return Boolean(role);
}
// The warehouse manager and the driver have no pay of their own in Staff: the structure is their whole Staff screen.
export function staffIsStructureOnly(role) {
  return role === "warehouse_manager" || role === "delivery_manager";
}
export function seesOrderAmounts(role) {
  return role !== "warehouse_manager";
}
export function seesTierPrices(role) {
  return role !== "warehouse_manager";
}
// The product card's Market section (shelf, competitor prices, wishes, potential; owner 2026-11-26): the people who sell and manage sales.
export function seesProductMarket(role) {
  return ["admin", "ceo", "operations_director", "sales_director", "sales_manager"].includes(role);
}
// Papers that carry amounts -- order blanks / acts, accounting documents (invoice, waybill), debt statements, payment slips -- are not for the
// warehouse manager at all (owner, 2026-11-03: "restrict"). The stock-count paper has quantities only and stays his; the price list he may print
// with the retail column only. Checked on the server for every such route.
export function seesAmountPapers(role) {
  return role !== "warehouse_manager";
}

// Who sees the management-only product fields (gold price, landing cost, net
// cost) -- the same circle as the financial exports. A sales manager gets
// bronze / silver / retail only; the API strips the rest.
export function seesProductCosts(role) {
  return seesFinancialExports(role);
}

// The company cost model (the USD rate, duties, freight, commissions, overhead items, taxes behind every landing cost, net cost and
// margin; owner 2026-12-17, docs/data-simplification-plan.md decision 2): admin, CEO and accountant change it. Everybody who sees product
// costs (seesProductCosts) reads it and may try other numbers in the calculator, which are never saved.
export function canEditCostModel(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}

// "Propose this price" from the cost calculator (plan step B6, owner 2026-12-19): everybody who can open the calculator (seesProductCosts).
export function canProposePrices(role) {
  return seesProductCosts(role);
}
// Approve / reject a price proposal: the CEO and admin (APPROVALS priceProposals). A proposer who is not one of them cannot approve their own;
// admin and the CEO may approve their own (owner: what the CEO can do, admin can do too).
export function canApprovePriceProposals(role) {
  return approves("priceProposals", role);
}

// Landing / net cost may be PRINTED into a pricelist PDF (an internal sheet)
// only by admin, CEO and operations director.
export function canPrintCostColumns(role) {
  return role === "admin" || role === "ceo" || role === "operations_director";
}

// Per spec: admin, sales director, and CEO see the live team-location map.
export function canViewTeamLocations(role) {
  return role === "admin" || role === "sales_director" || role === "ceo" || role === "operations_director";
}

// Who can plan a *different* rep's route (day-of or recurring), not just
// their own. A plain sales_manager can only ever plan for themselves.
export function canPlanForOthers(role) {
  return role === "admin" || role === "sales_director" || role === "ceo" || role === "operations_director";
}

// Who accepts or dismisses Vaghinak's route-plan suggestions (owner, 2026-11-03: the CEO decides; the admin is the owner's own account).
export function canReviewRoutePlanSuggestions(role) {
  return approves("routePlanSuggestions", role);
}

// Who can LOOK at every rep's route plans (the overview grid and each rep's
// customers per weekday). The accountant gets this read-only view; creating
// or editing someone else's plan stays with canPlanForOthers.
export function canViewAllRoutePlans(role) {
  return canPlanForOthers(role) || role === "accountant";
}

// Who reviews a freshly-submitted order -- confirms it, rejects it, or
// edits its items/discount before it moves into fulfillment. Distinct from
// FULFILLMENT_ROLES in routes/orders.js, which owns packed/delivered.
export function canConfirmOrders(role) {
  return role === "admin" || role === "sales_director" || role === "ceo" || role === "operations_director";
}

// The accountant works the order queue alongside the directors: they confirm
// a submitted order and ask accounting for its invoice / waybill. This is
// deliberately NOT canConfirmOrders -- that one also unlocks editing a
// submitted order, individual price setting and discount approval, which stay
// with the directors (a discounted order still needs the director's approval
// before anyone, including the accountant, can confirm it).
export function canConfirmSubmittedOrders(role) {
  return canConfirmOrders(role) || role === "accountant";
}

// Who approves or rejects a customer card edit request, tier changes included (owner, 2026-11-05: "the sales director can approve customer
// card edits"; before that admin only). The sales manager only PROPOSES; a pin correction still applies at once (movesAnyPinAtOnce).
export function canReviewCustomerEdits(role) {
  return approves("customerEdits", role);
}

// Credit terms (a customer's credit limit): the accountant and the directors set them.
export function canSetCreditTerms(role) {
  return canConfirmSubmittedOrders(role);
}

// Signed accounting documents (invoices / waybills Lily attaches to orders): the warehouse and the drivers open only those of orders
// placed in the last ACCOUNTING_DOCS_RECENT_DAYS days (owner, 2026-10-27: "access for only orders no older than 2 weeks"); every other
// role sees them all, as on the customer card.
export const ACCOUNTING_DOCS_RECENT_DAYS = 14;
export function seesOnlyRecentAccountingDocs(role) {
  return role === "warehouse_manager" || role === "delivery_manager";
}

// Same people: send a confirmed order to accounting (invoice / waybill).
export function canRequestAccountingDocs(role) {
  return canConfirmSubmittedOrders(role);
}

// Same people: change an accounting request's condition by hand (POST /orders/:id/accounting-status).
export function canSetAccountingStatus(role) {
  return canConfirmSubmittedOrders(role);
}

// Submitting a rep's draft on their behalf (own drafts are always allowed;
// admin already may submit any).
export function canSubmitOrdersForOthers(role) {
  return role === "accountant";
}

// Every field-facing role broadcasts its own foreground location while the
// app is open, so the office-based roles (admin, CEO, Operations Director)
// have something to look at; those don't visit customers themselves, so
// they don't broadcast.
export function broadcastsLocation(role) {
  return role !== "admin" && role !== "ceo" && role !== "operations_director";
}

// --- Team Performance -------------------------------------------------
// admin is treated as a CEO-equivalent superset throughout: full authority,
// same as the spec's "CEO" role, so a technical admin account can always
// unblock a stuck workflow.

export function isPerfCeo(role) {
  return role === "admin" || role === "ceo" || role === "operations_director";
}

// Who may create/edit a DRAFT plan for a channel owned by the given
// owner_role (see sales_channels.owner_role -- 'sales_director' for most
// channels, 'accountant' for KF/CAS). CEO can touch any channel directly.
export function canEditChannelPlan(role, ownerRole) {
  if (isPerfCeo(role)) return true;
  if (role === "sales_director") return ownerRole === "sales_director";
  if (role === "accountant") return ownerRole === "accountant";
  return false;
}

// Who may approve/reject a PENDING_APPROVAL plan. A Sales Director can
// never approve their own submission -- only CEO or Accountant review it;
// Accountant plans (KF/CAS) go to CEO only, since Accountant can't approve
// their own submission either.
export function canReviewPlan(role, submittedByRole) {
  if (isPerfCeo(role)) return true;
  if (role === "accountant") return submittedByRole === "sales_director";
  return false;
}

// Only CEO (or admin) may create a new revision of an already-approved
// plan -- this is the one mandatory-immutability rule in the whole
// workflow (see perf_plans.supersedes_plan_id).
export function canReviseApprovedPlan(role) {
  return isPerfCeo(role);
}

// Who can manually pull a pending_approval or approved plan straight back
// to draft (see POST /plans/:id/reopen-as-draft) -- an unblock action for
// when the review workflow has a plan stuck (submitted by mistake, waiting
// on a reviewer who isn't available, approved with numbers that turned out
// wrong) and someone with standing on that plan wants to fix it themselves
// right now instead of waiting on -- or in the approved case, being limited
// to -- the versioned CEO-only "Revise" flow above. Same role set as who
// can submit a plan in the first place (POST /plans/:id/submit): the
// reverse of submitting is un-submitting.
export function canReopenPlanAsDraft(role) {
  return isPerfCeo(role) || role === "sales_director" || role === "accountant";
}

// Who sees company-wide Team Performance data (management dashboard, all
// channels) vs only their own channel's numbers.
export function seesAllPerformance(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director" || role === "accountant";
}

// Closing a month freezes its final numbers into an immutable snapshot --
// a finance-close action, so CEO or Accountant (the two roles that also
// reconcile against the Excel books), not a Sales Director.
export function canCloseMonth(role) {
  return isPerfCeo(role) || role === "accountant";
}

// --- Payments -----------------------------------------------------------
// Who reviews (approves/rejects/reverses) a submitted payment -- the
// Accountant who reconciles it against the accounting books, or CEO/admin
// as a backstop. A Sales Director does not review payments (they submit
// like a manager if they log one themselves, same as canSubmitPayments).
export function canReviewPayments(role) {
  return approves("paymentReview", role);
}

// Who can submit a payment on someone else's behalf (picking a sales
// manager + their channel explicitly) vs a plain Sales Manager, who always
// self-submits under their own name/channel and can never impersonate
// another manager.
export function canSubmitPaymentsForOthers(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "accountant" || role === "sales_director";
}

// Deleting a payment for good (it is archived in deleted_payments first): admin only (owner, 2026-10-24). One rule for the route and the screen.
export function canDeletePayments(role) {
  return role === "admin";
}
// Confirm a hand-over they declared themselves for somebody else (never one of their own cash), with a note (owner, 2026-12-27). Everybody else:
// "the receiver counted it" and "I set it up" are never said by one person.
export function confirmsOwnDeclaredHandoff(user, handoff) {
  return user.role === "admin" && handoff.submitted_by === user.id && handoff.from_user_id !== user.id;
}
// Correct a cash hand-over after a mistake: a payment's amount, a payment not collected or not handed over, a confirmation undone -- always
// with a note (owner, 2026-12-27: admin; money/handoffCorrections.js).
export function correctsCashHandoffs(role) {
  return role === "admin";
}

// Who sees every payment, hand-over and shortfall company-wide: the money roles, named one by one (improvement plan 0.13, 2026-11-28).
// Everyone else -- a sales manager, and the warehouse and the drivers, who do not collect money (seesPaymentsOnMoney) -- sees only their own.
// The Sales Director is in: they see all customers / activity company-wide, not one channel.
export function seesAllPayments(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director" || role === "accountant";
}

// The audit library: who did what, when, in the whole app (owner, 2026-12-28: admin and the CEO).
export function seesAudit(role) {
  return role === "admin" || role === "ceo";
}

// --- Cash custody chain ---------------------------------------------------
// The route (owner, 2026-12-27): rep -> sales director -> office, or straight to the office; the office = the accountant or the CEO. Each hop is
// declared by the sender and confirmed by the receiver (migrations/059_cash_handoffs.sql). The CEO / operations director are no longer a
// stop on the way: a director's cash goes to the accountant. Cash one of them still holds from before can only go on to the accountant.
// The accountant (the end of the route) never sends.
// Drivers too (improvement plan 1.5, owner 2026-11-29): money a customer pays at delivery is a payment held by the driver, who hands it
// over the same way a rep does.
export function collectsCashInField(role) {
  return role === "sales_manager" || role === "delivery_manager";
}
export function validHandoffRecipientRoles(fromRole) {
  if (collectsCashInField(fromRole)) return ["sales_director", "ceo", "accountant"];
  if (fromRole === "sales_director" || fromRole === "admin" || fromRole === "operations_director") return ["accountant", "ceo"];
  if (fromRole === "ceo") return ["accountant"]; // cash a CEO still holds from before he was the office himself
  return [];
}

// Reaching an accountant's custody is what completes the journey, so that
// confirmation -- and only that one -- is what flips the underlying
// payments to the existing 'approved' status everything downstream already
// keys off.
// The CEO is the office too (owner, 2026-12-27: "go up to office (accountant, ceo) and sit in Cash"): what he approves is received.
export function isTerminalHandoffRole(role) {
  return role === "accountant" || role === "ceo" || role === "admin"; // admin: whatever the CEO is (owner, 2026-12-19)
}

// The owner's side keeps every right on cash (owner, 2026-11-23: "CEO can do all"): admin and the CEO may take cash without a hand-over
// (approving the payment = "I received this money") and may confirm or refuse any hand-over, also one addressed to somebody else.
// Everybody else's cash goes through the route above: the accountant no longer approves a rep's cash that was never handed over
// (App configuration can switch that back on; her own entries, money paid at the office, she still approves).
export function receivesCashWithoutHandover(role) {
  return approves("cashWithoutHandover", role);
}
export function decidesAnyHandoff(role) {
  return approves("cashWithoutHandover", role);
}

// Who may declare a handoff on someone else's behalf. Same permission (and
// same reasoning) as canSubmitPaymentsForOthers: the first hop is submitted
// by the sales DIRECTOR receiving the cash, not by the field rep handing it
// over -- the rep is out in the field and the director is the one who
// becomes accountable at that moment. See routes/cashHandoffs.js.
export function canSubmitHandoffForOthers(role) {
  return canSubmitPaymentsForOthers(role);
}

// --- Warehouse & Delivery -----------------------------------------------
// Who sees the Warehouse Manager's pick list / staging list and can mark an
// order packed or flag a stock issue. Sales Director is included alongside
// Warehouse Manager/admin -- the warehouse manager role isn't currently
// using the app day to day, so the sales director covers the same ground
// for now (see canMarkDeliveredWithoutRoute below for the equivalent gap on
// the delivery side). CEO/Operations Director also included -- same broad
// operational-oversight access as every other company-wide screen
// (activity, financial exports, team performance), not just the roles who
// actually staff the warehouse. Accountant included too -- inventory
// (stock value, landing/net cost) is financial data, the same access line
// seesFinancialExports already draws for every other financial screen.
export function canManageWarehouse(role) {
  return (
    role === "warehouse_manager" ||
    role === "sales_director" ||
    role === "ceo" ||
    role === "operations_director" ||
    role === "accountant" ||
    role === "admin"
  );
}

// Payments, redesigned (owner, 2026-11-02, answer 7): once a payment's cash is counted (or for a card / bank payment) only admin and CEO
// may void it, with a reason; the books track (Excel matching, payments the Excel does not have) is read by admin, CEO and the accountant.
export function canVoidCountedPayment(role) {
  return approves("countedPaymentVoid", role);
}
// Excel "Balance" rows -> cash handovers (money/excelBalanceHandoffs.js): the accountant, admin and CEO read what it did (or would do in test mode);
// only admin and CEO switch it (off / test / live).
export function seesExcelBalance(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}
export function setsExcelBalanceMode(role) {
  return role === "admin" || role === "ceo";
}
export function seesPaymentBooks(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}
// Release 2 (owner, 2026-11-02): card payments go through the bank, and the accountants handle bank payments -- typed by hand or read
// from an uploaded statement, with the "Unspecified" list for what the app cannot decide. Admin and CEO can do the same. The cash desks
// (which desk exists, who holds it) are set by admin and the CEO (owner, 2026-11-02: "yes ceo too"). Admin can do everything in every
// desk (owner, same day): the cash steps of release 3 treat admin as a holder of all desks.
export function canRecordBankPayments(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}
// A counting shortfall on someone's line (owner's answer 6) is closed as "paid in" by whoever received the missing notes: the sales
// director, the accountant, admin, the CEO or the operations director (written off: canVoidCountedPayment, admin / CEO).
export function closesCashShortfall(role) {
  return role === "sales_director" || role === "accountant" || role === "admin" || role === "ceo" || role === "operations_director";
}
export function canManageCashDesks(role) {
  return approves("cashDesks", role);
}

// Stock count (Գույքագրում, owner 2026-10-30): the warehouse manager counts the day's plan; admin, CEO and the operations director can
// count too (they cover for him) and see the Excel numbers; the accountant, who gets the differences as a task, sees the results.
// The warehouse manager counts blind: he does not see the Excel stock of a product before its count is closed.
export function canCountStock(role) {
  return role === "warehouse_manager" || role === "admin" || role === "ceo" || role === "operations_director";
}
export function canViewStockCount(role) {
  return canCountStock(role) || role === "accountant";
}
export function seesStockCountExpected(role) {
  return canViewStockCount(role) && role !== "warehouse_manager";
}
// "Apply to stock" (plan X4, owner 2026-12-26): only the opening month's finished count becomes the products' stock, applied by admin, CEO
// or the accountant after seeing every difference (server/src/orders/stockBaseline.js). The counter stays blind.
export function canApplyStockCount(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}

// Who plans/edits a delivery route (distinct from canPlanForOthers, which
// is about the SM "Plan day" visit-plan tool, not deliveries).
export function canPlanRoutes(role) {
  return role === "delivery_manager" || role === "admin";
}

// Who can act as a driver on a delivery stop (confirm/fail a delivery).
// A route's own driver_id is checked separately per-route -- this is just
// "is this role allowed to drive at all".
export function canDeliverOrders(role) {
  return role === "delivery_manager" || role === "admin";
}

// Who can move an order straight from packed_stock_out to delivered without
// planning/completing a delivery route (no signature/POD captured either) --
// the driver role (delivery_manager) isn't currently using the app, so
// nothing ever completes a route stop through the normal confirm-with-
// signature flow (see delivery.js's /orders/:id/confirm) and a packed order
// planned onto a route has no way back into view once route planning
// excludes it from the "packed and awaiting route" pool (see
// GET /delivery/packed-orders' NOT EXISTS route_stops filter) -- this is the
// manual override for the office-side roles who need to reconcile order
// status by hand in the meantime, plus the driver role itself for when it
// does have a phone in hand but no completed route to confirm against.
export function canMarkDeliveredWithoutRoute(role) {
  return (
    role === "delivery_manager" ||
    role === "sales_director" ||
    role === "accountant" ||
    role === "ceo" ||
    role === "operations_director" ||
    role === "admin"
  );
}

// Fulfillment staff who move an order between confirmed and delivered --
// the single shared set orders.js's own FULFILLMENT_ROLES draws from, so
// there is exactly one place that defines "who does fulfillment".
export function isFulfillmentRole(role) {
  return canManageWarehouse(role) || canDeliverOrders(role);
}

// Who can give a delivered order the final status "Recorded" (or take it back): the accountant who checks it against the books, the CEO
// (owner, 2026-11-11: "Recorded (by accountants, ceo, admin)"), or admin as a backstop.
export function canRecordOrders(role) {
  return role === "accountant" || role === "ceo" || role === "admin";
}

// Record a payment in Cashflow or take it out again, at any time (owner, 2026-12-28, answers 1a and 2b).
export function canRecordPayments(role) {
  return role === "accountant" || role === "ceo" || role === "admin";
}

// Who sees the unrecorded-order backlog (count badge, recorded-list
// screen) -- the accountant doing the recording, plus CEO/admin so a
// growing backlog gets caught before it becomes a problem (explicit
// decision, not just seesFinancialExports -- sales_director does not see
// this one).
export function seesUnrecordedBadge(role) {
  return role === "accountant" || role === "ceo" || role === "operations_director" || role === "admin";
}

// Payments push notifications go only to whoever actually reconciles them
// day to day (Accountant) -- explicitly NOT CEO or admin, who can both
// still review payments in-app but shouldn't be paged for every single one
// (see task spec: "CEO should NOT receive automatic payment push
// notifications").
export const PAYMENT_NOTIFY_ROLES = ["accountant"];

// --- Bonuses (docs/bonuses-design.md) -------------------------------------
// Who can create/edit/publish/cancel challenge templates -- CEO/admin only.
// Deliberately NOT accountant or sales_director: template design (targets,
// audience, reward amounts) is a management call, not a finance-review one
// (that's canApproveBonusRewards below, which mirrors canReviewPayments
// exactly, per the design doc's confirmed role mapping).
export function canManageBonusChallenges(role) {
  return role === "admin" || role === "ceo" || role === "operations_director";
}

// Reward approval -- confirmed with the user to mirror canReviewPayments
// exactly (docs/bonuses-design.md: "Role mapping for money-adjacent
// actions").
export function canApproveBonusRewards(role) {
  return canReviewPayments(role);
}

// Payout recording: the accountant or admin (it mirrored canRecordOrders until the CEO was given the order "Recorded" status on 2026-11-11;
// paying bonuses out did not change).
export function canRecordBonusPayouts(role) {
  return role === "accountant" || role === "admin";
}

// Who can download the generated report files (Sales Director workbook,
// debt/receivables Excel, CEO management workbook) the CEO Telegram bot
// pushes in as-is -- same audience as every other financial report/export
// in this app (seesFinancialExports), not a narrower set per report type.
export function seesGeneratedReports(role) {
  return seesFinancialExports(role);
}

// A plain sales_manager only sees ERP-sourced commercial data (debt
// balance, order/payment history) for his OWN customers -- the offices
// every rep checks in at stay visible, just with that ERP data withheld.
// Every other role already sees everyone's ERP data. ownsCustomer: the
// server's owner rule (customers/customerAccess.js ownsCustomerRow: the
// assigned rep, or the rep by channel once owner_live is on; plan D1c).
export function seesCustomerErpData(role, ownsCustomer) {
  if (role !== "sales_manager") return true;
  return ownsCustomer === true;
}

// --- Tasks ---------------------------------------------------------------
// Management gives tasks: CEO / operations director / admin to ANY staff
// member, a sales director to sales managers only. The accountant (and the
// financial director, who has the accountant's role) sends REQUESTS
// (Խնդրանք) to the sales director: the same thing under another name
// (owner, 2026-10-27; see sendsRequests). Everyone else only receives and
// completes tasks.
export function canCreateTasks(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director" || sendsRequests(role);
}
export function sendsRequests(role) {
  return role === "accountant";
}

// Tasks that close ONLY by the work itself (owner, 2026-11-05): a visit task when the rep checks in at the customer, a "check products" task
// when a check-in records which brands the shop has, a "collect debt" task when a payment is recorded, and (owner, 2026-11-08) a "make order" /
// "he stopped ordering" task when an order is made (or the rep checks in and says why there is no order). Nobody marks them done by hand (a rep
// not at all; the server refuses it); management can CANCEL one with a reason. Plain tasks and call tasks are not in this list.
export const SELF_CLOSING_TASK_KINDS = ["visit_customer", "check_products", "collect_debt", "make_order"];
export function taskClosesItself(task) {
  // the "orders not in the Excel" list (orders/notInExcel.js) closes only when the list is empty: ticking every line must not close it;
  // the "put back a cancelled packed order" task (orders/orderReturns.js) only when the warehouse confirms the goods are back
  return SELF_CLOSING_TASK_KINDS.includes(task?.task_kind) || ["debt_collection", "reorder_followup", "order_not_in_excel", "cancel_putback"].includes(task?.auto_kind);
}
// Who may cancel a self-closing task (with a written reason): the task givers above the sales manager.
export function canCancelSelfClosingTask(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director";
}

// Who sees every task in the company (not just their own / created ones).
export function seesAllTasks(role) {
  return role === "admin" || role === "ceo" || role === "operations_director";
}

// Who gets a task from whom (owner, 2026-10-28: "follow Staff 'reports to'"): admin and CEO give tasks to anyone; every other
// task giver to the people below them in the Staff tree (direct and indirect; routes/tasks.js), and the accountant's requests
// still go to the sales director.
export function tasksAnyone(role) {
  return approves("tasksAnyone", role);
}

// The roles a creator may assign a task to; null = any role. Since 2026-10-28 only the fallback for a task giver who has no
// Staff record yet (no place in the tree to follow).
export function taskAssigneeRoles(role) {
  if (role === "sales_director") return ["sales_manager"];
  if (sendsRequests(role)) return ["sales_director"];
  if (seesAllTasks(role)) return null;
  return [];
}

// KAD OS link (migration 136). Campaigns and bundles for the customers that run KAD OS: created by the owner-level roles and the sales
// director (owner, 2026-10-21); they go live at once, the net-cost guard in appOrders.js protects the price. The app-order perks' numbers
// and which account belongs to which customer change what every app order costs, so those stay with admin / CEO.
export function canManageCampaigns(role) {
  return role === "admin" || role === "ceo" || role === "sales_director";
}
export function canManageAppOrders(role) {
  return approves("appOrderPerks", role);
}

// Cashflow (owner, 2026-10-23): every money movement of the company, salaries included -- the owner's own roles only.
// Reading: admin, CEO, operations director, accountant. Changing / importing: admin, CEO, accountant.
export function canSeeCashflow(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "accountant";
}
export function canEditCashflow(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}
// Who changes any ledger row the app made, at any age, and decides the change requests (owner, 2026-10-27: "management").
export function isCashflowManagement(role) {
  return approves("cashflowManagement", role);
}
// The accountant edits / deletes a row up to this many days after it was made; an older row needs a request to management.
export const CASH_EDIT_WINDOW_DAYS = 3;
// Pay a purchase's extra cost from Cashflow ("Paid now from", "Link a Cashflow row") or type a Cashflow expense "For purchase" (plan step
// C6, owner 2026-12-21): the money is written on both sides, so both rights are needed, the Cashflow write right AND the purchase-cost right.
export function canLinkPurchaseCash(role) {
  return canEditCashflow(role) && canEditPurchaseCosts(role);
}

// Staff (owner, 2026-10-23): people, hierarchy, payroll. Everything about money is the owner's circle: admin, CEO and the accountant see and edit
// everyone; the CEO / admin alone set the company rules. Anyone else sees only themselves and the people below them in the tree (the sales
// director -> the reps); the days are marked by admin / CEO / accountant and by a boss for those below -- scoping happens in routes/staff.js.
export function seesAllStaff(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}
export function canManageStaff(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}
export function canSetStaffRules(role) {
  return approves("staffRules", role);
}
// Marking the days of the timesheet (owner, 2026-12-02: "the accountant should be able to record the time table so that she pays the salary"):
// admin, the CEO and the accountant mark anybody's days; a boss marks the days of the people below them. Nobody marks their OWN days except
// admin and the CEO (review, 2026-12-02: the accountant pays the salaries, so her own days are marked by admin / the CEO).
export function marksAnyStaffDay(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}
// owner 2026-12-02: the accountant marks her own days too (she runs the timesheet); every mark is in the person's History (staff_audit)
export function marksOwnStaffDays(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}
/** May `role` mark this person's days? `isBossOf` = the user is above the person in the tree; `isSelf` = it is the user's own row. */
export function canMarkStaffDays(role, { isBossOf = false, isSelf = false } = {}) {
  if (isSelf) return marksOwnStaffDays(role);
  return marksAnyStaffDay(role) || isBossOf === true;
}
// The team timesheet as a file (owner, 2026-12-02: the old Excel "Tabel"): the .xlsx export and the print view of the whole team's month.
// Only the roles that see everybody's pay; a boss sees his people's grid on screen but does not take the company's pay out as a file.
export function exportsStaffTimesheet(role) {
  return seesAllStaff(role);
}
// The pay history of a person (plan 1.8, owner 2026-11-29): every pay-setting change and premium / bonus / deduction, who and when.
// Admin and the CEO read it; the accountant edits pay but does not read the log of their own edits.
export function seesStaffHistory(role) {
  return role === "admin" || role === "ceo";
}
// "Not a duplicate" on a bonus claim payroll flagged as typed by hand too (owner, 2026-11-29): admin and the CEO.
export function marksClaimNotDuplicate(role) {
  return role === "admin" || role === "ceo";
}

// Potential Customer classification (owner, 2026-10-24). Management sets any customer's level; a sales manager only their own customers.
// Resolving the "counterfeit products" restriction is a management decision.
export function canManagePotentialAll(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director";
}
export function canResolveCounterfeit(role) {
  return canManagePotentialAll(role);
}

// Order returns and cancellations (owner, 2026-10-24): the rep asks, management / the accountant approves, the warehouse manager confirms the goods
// are back, the accountant records it in Excel.
export function canApproveReturns(role) {
  return approves("returns", role);
}
export function canReceiveReturns(role) {
  return role === "warehouse_manager" || role === "admin";
}
export function canRecordReturns(role) {
  return role === "accountant" || role === "admin";
}

// Customer documents (signed order blanks / acts, payment slips). Everyone who works with customers can add one; warehouse staff cannot.
export function canAddCustomerFiles(role) {
  return role !== "warehouse_manager";
}

// Who sees every customer's documents (and the accountant's inbox). A rep sees what he added and his own customers' documents, a driver what he added.
export function seesAllCustomerFiles(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director" || role === "accountant";
}

// Delete or replace a document that somebody else added; also the only people who may change an order after the customer signed for it.
export function canManageSignedDocuments(role) {
  return approves("signedDocuments", role);
}

// --- Operations control, Home numbers, places, Vaghinak, anti-fraud, expenses --------------------------------------------------------
// Operations control (routes/opsControl.js): who opens it, who decides its findings, who sets the dollar rate, who decides on dead stock.
export function seesOpsControl(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director" || role === "accountant";
}
export function decidesOpsControl(role) {
  return role === "admin" || role === "ceo" || role === "operations_director";
}
export function setsFxRate(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "accountant";
}
export function decidesDeadStock(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director";
}
// The company numbers on a computer's Home screen (dashboardKpis.js).
export function seesHomeKpis(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director" || role === "accountant";
}
// The Pivot report over every data source (reports/pivot): admin and CEO only (owner, 2026-11-03), never widened by the per-role report settings.
export function usesPivot(role) {
  return approves("pivot", role);
}
// Who reviews a region / subregion the app could not place with confidence (placeReviews.js).
export function reviewsPlaces(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director";
}
// A pin correction applied at once for any customer (routes/editRequests.js canAutoApprovePin; a rep's only for their own customers,
// admin edits directly anyway).
export function movesAnyPinAtOnce(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director";
}
// Vaghinak (vaghinak/engine.js): management sees his pulse, questions and feed; the settings are the owner's circle.
export function isVaghinakManagement(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director" || role === "accountant";
}
export function editsVaghinakSettings(role) {
  return role === "admin" || role === "ceo" || role === "operations_director";
}
// Anti-fraud findings and their settings (antiFraud.js); the expense watch (expenseWatch.js).
export function seesFraudAlerts(role) {
  return role === "admin" || role === "ceo" || role === "operations_director";
}
export function editsFraudSettings(role) {
  return role === "admin" || role === "ceo" || role === "operations_director";
}
export function seesExpenseWatch(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "accountant";
}
// The roles that hold customers (map colour per rep, offboarding hands their customers over) and those that own a sales channel's plan.
export function ownsCustomers(role) {
  return role === "sales_manager" || role === "sales_director";
}
export function ownsSalesChannels(role) {
  return role === "sales_manager" || role === "sales_director" || role === "accountant";
}

// Documents for signature (orders/partnerDocuments.js): who works them, and who is told when a customer signs, disputes or asks for one
// (for now admin, CEO and the accountant for every kind; per kind later: operations for deliveries / returns, sales for deals).
export function canManagePartnerDocuments(role) {
  return approves("partnerDocuments", role);
}
// The review list of Gold special prices below net cost or above the current list price (owner, 2026-11-29, plan 1.2). Who may SET a special
// price is unchanged (canConfirmOrders).
export function reviewsSpecialPrices(role) {
  return approves("specialPriceReview", role);
}
// Read only (owner 2026-11-13: "reps see the documents section"): the sales reps and the sales director also SEE a customer's documents
// and open them (the customer card, the PDF); sending, cancelling, correcting and answering stay with canManagePartnerDocuments.
export function canViewPartnerDocuments(role) {
  return canManagePartnerDocuments(role) || role === "sales_manager" || role === "sales_director";
}
export function answersPartnerDocuments(role) {
  return role === "admin" || role === "ceo" || role === "accountant";
}

// The roles a rule allows, as a list (for SQL `role = ANY($1)`).
export function rolesWhere(rule) {
  return ROLES.filter((role) => rule(role));
}

// --- Screen rules -----------------------------------------------------------------------------------------------------------------------
// What the app SHOWS to a role where that is narrower or different from what the server allows; each names the server rule it sits under.

// New product right in Purchases (owner 2026-12-11): adding a product (canAddProducts) AND choosing its supplier, which only the roles
// that see costs do on the card (seesProductCosts); without a supplier the new product would not be on the supplier's list
export function addsProductsInPurchases(role) {
  return canAddProducts(role) && seesProductCosts(role);
}

// Editing an order: these roles approve their own price / discount changes, so the edit screen does not say "needs a director's approval"
// (the server decides per change: discountPolicy.js canApproveDiscountRole; the sales director approves everything since 2026-11-05).
export function approvesOwnOrderChanges(role) {
  return role === "admin" || role === "ceo" || role === "operations_director" || role === "sales_director";
}

// The "hand over on behalf of a rep" picker. The only on-behalf case is the FIRST hop: a sales director or the accountant declaring "I have
// received this rep's collections" (the actor must be the receiver). Admin and the CEO may declare it for any receiver (decidesAnyHandoff).
export function offersHandoffOnBehalf(role) {
  return role === "sales_director" || role === "accountant" || decidesAnyHandoff(role);
}

// Settings: the "draw my signature" button for the people who hand over delivery-acceptance acts (anyone may save one).
export function signsHandoverActs(role) {
  return role === "sales_manager" || role === "sales_director" || role === "ceo" || role === "admin" || role === "operations_director" || role === "delivery_manager";
}

// The Money page shows the Payments part (the warehouse and the drivers do not collect money).
export function seesPaymentsOnMoney(role) {
  return role !== "warehouse_manager" && role !== "delivery_manager";
}

// Home: management sees company-wide numbers, a rep and a driver their own day.
export function homeShowsCompanyData(role) {
  return role !== "sales_manager" && role !== "delivery_manager";
}
// Home: the company dashboard preview instead of the recent-activity list.
export function homeShowsCompanyDashboard(role) {
  return role === "admin" || role === "ceo" || role === "operations_director";
}

// The customer volume potential (customers/routes/volumePotential.js), like the prospect level on the same card: management any customer,
// a sales manager only his own customers (ownsCustomer: customers/customerAccess.js ownsCustomerRow, plan D1c).
export function canEditCustomerPotential(user, ownsCustomer) {
  return canManagePotentialAll(user?.role) || (user?.role === "sales_manager" && ownsCustomer === true);
}
// A new oil type (product line) added on the volume potential sheet (owner, 2026-12-13): the people who fill the sheet; usable at once by
// the rep who added it, everyone's after management approve it in Settings (canManagePotentialAll; added by management = approved at once).
export function canRequestPotentialLine(role) {
  return canManagePotentialAll(role) || role === "sales_manager";
}

// A competitor brand a rep added at a check-in becomes everyone's after admin or CEO approve it (owner, 2026-11-19).
export function canApproveCompetitorBrands(role) {
  return role === "admin" || role === "ceo";
}
