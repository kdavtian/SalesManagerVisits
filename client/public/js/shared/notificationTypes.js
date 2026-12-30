// Every kind of notification the app sends, grouped as Settings > Notifications shows them, with the roles that can receive each kind
// (owner, 2026-10-28: "1A" -- a person sees only the kinds their role gets).
// Owner, 2026-11-29 (plan 1.9, replaces the "every kind can be switched off" part of 1A): a switch silences only the PUSH; the in-app
// inbox always gets the notification. Kinds marked `mandatory` (cash hand-over, fraud, approval requests, a task given to me) cannot be
// switched off at all: Settings shows them locked "always on" and the server ignores an "off" for them. Shared by the server (notificationPreferences.js: the list the on/off choices are stored against) and the
// Settings screen. A new kind: add it here with its audience, plus notification_type_<kind> in both i18n files.
const ALL = ["admin", "ceo", "operations_director", "sales_director", "sales_manager", "warehouse_manager", "delivery_manager", "accountant"];
const MANAGEMENT = ["admin", "ceo", "operations_director", "sales_director", "accountant"];

export const NOTIFICATION_GROUPS = [
  {
    // the request card (owner, 2026-11-08): a request waits for my decision / my request was decided (system/requests/notify.js).
    // Payments, visit plans and performance plans keep their own kinds below (payment_submitted, plan_submitted, ...).
    key: "requests",
    types: [
      { type: "approval_request", mandatory: true, roles: MANAGEMENT },
      { type: "approval_result", roles: ALL },
    ],
  },
  {
    key: "orders",
    types: [
      { type: "order_placed", roles: ["admin", "ceo", "operations_director", "sales_director", "sales_manager", "accountant"] },
      // an order waits as a draft because its customer has no Excel code and its placer may not give one (plan X3b, customers/erpCode.js)
      { type: "erp_code_needed", roles: ["admin", "ceo", "operations_director", "accountant"] },
      { type: "order_status_changed", roles: ["admin", "ceo", "operations_director", "sales_director", "sales_manager", "accountant"] },
      { type: "order_corrected", roles: ["admin", "ceo", "operations_director", "sales_director", "sales_manager", "accountant"] },
      { type: "order_warehouse_review", roles: ["admin", "warehouse_manager"] },
      { type: "order_stock_issue", roles: ["admin", "ceo", "operations_director", "sales_director"] },
      { type: "order_packed", roles: ["admin", "delivery_manager"] },
      { type: "order_delivered", roles: ["admin", "sales_director", "warehouse_manager"] },
      { type: "order_returned", roles: ["admin", "sales_director", "warehouse_manager"] },
      { type: "order_stale_packed", roles: ["admin", "warehouse_manager"] },
      // the day's stock count found differences against the app's stock, or left products uncounted (orders/stockCount.js)
      { type: "stock_count_diff", roles: ["admin", "ceo"] },
      { type: "accounting_update", roles: MANAGEMENT },
      // the AI check of a photographed order blank found a problem (aiBlankCheck.js): told to the person who took it
      { type: "document_issue", roles: ["admin", "ceo", "operations_director", "sales_director", "sales_manager", "delivery_manager", "accountant"] },
      // the Excel sync changed prices (one notification per sync, priceSyncLog.js)
      { type: "price_changed", roles: ["admin", "sales_director", "sales_manager"] },
      // a new purchase invoice brings another supplier price than the last one paid (products/purchasePriceAlerts.js; roles.js getsPurchasePriceAlerts)
      { type: "purchase_price_change", roles: ["admin", "ceo", "accountant"] },
      // wished products (productWishes.js): a new wish for management, "available again" for the customer's rep
      { type: "product_wish", roles: ["admin", "ceo", "operations_director", "sales_director"] },
      { type: "wish_back_in_stock", roles: ["admin", "sales_director", "sales_manager"] },
    ],
  },
  {
    key: "money",
    types: [
      { type: "payment_submitted", roles: ["admin", "accountant"] },
      // money a rep sent for a customer that is not his was not recorded, and what became of it (money/lateMoney.js); the rep: the office recorded it
      { type: "money_refused", roles: ["sales_director", "sales_manager", "accountant"] },
      // cash custody chain (migration 059): the receiver is asked to count and confirm, the sender learns the outcome
      { type: "cash_handoff_submitted", mandatory: true, roles: ["admin", "ceo", "operations_director", "sales_director", "accountant"] },
      // switchable (owner, 2026-11-29): only the hand-over waiting for MY count is locked; its outcome may be push-silenced (inbox still gets it)
      { type: "cash_handoff_reviewed", roles: ["admin", "ceo", "operations_director", "sales_director", "sales_manager"] },
      // Monday 09:00: total / overdue debt, change since last week, the biggest movers (debtDigest.js)
      { type: "debt_digest", roles: ["admin", "ceo", "sales_director"] },
      // anti-fraud findings for management and the "hand over your cash" reminder for a rep (antiFraud.js)
      { type: "fraud_alert", mandatory: true, roles: ["admin", "ceo", "operations_director", "sales_manager"] },
      // expense findings and the Monday report (expenseWatch.js)
      { type: "expense_alert", roles: ["admin", "ceo", "operations_director", "accountant"] },
      // documents the customer signs in KAD OS (orders/partnerDocuments.js): signed, disputed, "send me one", past the deadline
      { type: "partner_document_signed", roles: ["admin", "ceo", "accountant"] },
      { type: "partner_document_disputed", roles: ["admin", "ceo", "accountant"] },
      { type: "partner_document_request", roles: ["admin", "ceo", "accountant"] },
      { type: "partner_document_overdue", roles: ["admin", "ceo", "sales_director", "sales_manager", "accountant"] },
    ],
  },
  {
    key: "work",
    types: [
      { type: "task_assigned", mandatory: true, roles: ALL },
      { type: "task_deadline", roles: ALL },
      { type: "task_completed", roles: ALL },
      // a planned move of customers, or the rep chosen with it, could not be applied (team/channelMovesDue.js): told to who decided it
      { type: "channel_move_problem", roles: ["admin", "ceo", "operations_director", "sales_director", "sales_manager", "accountant"] },
      // Vaghinak, the AI operations deputy: reminders, questions and day wrap-ups (vaghinak/engine.js)
      { type: "vaghinak", roles: ALL },
      { type: "visit_reminder", roles: ["admin", "sales_manager"] },
      { type: "plan_submitted", roles: ["admin", "ceo", "operations_director", "sales_director"] },
      { type: "plan_reviewed", roles: ["admin", "sales_manager"] },
      // a new customer was put into my route plan by someone else (field/autoRoutePlan.js)
      { type: "route_plan_added", roles: ["admin", "sales_director", "sales_manager"] },
      // Vaghinak's route-plan suggestions wait for the CEO (field/routePlanAnalysis.js)
      { type: "route_plan_suggestions", roles: ["admin", "ceo"] },
      { type: "perf_plan_submitted", roles: ["admin", "ceo", "operations_director", "accountant"] },
      { type: "perf_plan_reviewed", roles: ["admin", "sales_director", "accountant"] },
    ],
  },
  {
    key: "reports",
    types: [
      // Monday 09:00: last week's numbers (scorecard.js)
      { type: "weekly_scorecard", roles: ["admin", "ceo", "operations_director", "sales_director", "sales_manager"] },
      // once-a-day digest of what is still unresolved (dailySummary.js)
      { type: "daily_summary", roles: MANAGEMENT },
      // the CEO bot's sync brought new reports (one notification per sync, erpSync.js / syncNotifier.js)
      { type: "sync_reports_ready", roles: MANAGEMENT },
      // the bot's sync did NOT arrive in time (erpSyncMonitor.js)
      { type: "erp_sync_stale", roles: ["admin", "ceo", "operations_director"] },
      // a competitor brand's median price fell > 5 % month on month (reports/market/priceAlerts.js)
      { type: "market_price_drop", roles: ["admin", "ceo"] },
      // the 1st of a month: last month's market in bullets (reports/market/monthlyReport.js)
      { type: "market_monthly", roles: ["admin", "ceo"] },
      // the 1st of a month: the cost model's overhead items re-measured from the cash ledger (products/overheadFromLedger.js)
      { type: "cost_overhead", roles: ["admin", "ceo", "accountant"] },
    ],
  },
];

// Kept so stored preferences stay valid; nothing sends it any more and Settings does not offer it.
const RETIRED = ["payment_due_soon"];

export const NOTIFICATION_TYPES = [...NOTIFICATION_GROUPS.flatMap((g) => g.types.map((t) => t.type)), ...RETIRED];

// The kinds nobody can switch off (plan 1.9).
export const MANDATORY_NOTIFICATION_TYPES = NOTIFICATION_GROUPS.flatMap((g) => g.types.filter((t) => t.mandatory).map((t) => t.type));
export const isMandatoryNotification = (type) => MANDATORY_NOTIFICATION_TYPES.includes(type);

// The groups (and in each, the kinds) a role can receive; admin sees every kind.
export function notificationGroupsFor(role) {
  return NOTIFICATION_GROUPS.map((g) => ({ key: g.key, types: g.types.filter((t) => role === "admin" || t.roles.includes(role)).map((t) => t.type) })).filter((g) => g.types.length);
}
