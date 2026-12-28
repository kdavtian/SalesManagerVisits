# Roles and permissions

Seven roles, defined in `server/src/shared/roles.js`. Access control is
**entirely application-code enforcement** — every capability below is a
function checked in a route handler, not a database-level policy. See
[`governance/service-objectives-and-security.md`](governance/service-objectives-and-security.md)
for what that implies.

| Role | Who |
|---|---|
| `admin` | Technical/system administrator. A CEO-equivalent superset throughout — can always unblock a stuck workflow. Owner, 2026-12-19: "ALWAYS admin is top: what the CEO can do, admin can also do." `server/test/roles.test.js` ("admin can do everything the CEO can") fails any rule that lets the CEO do something and not admin (1.679.0 added admin to `movesAnyPinAtOnce` and to the cash hand-over to the accountant). |
| `ceo` | Full company-wide visibility and final approval authority on performance plans and cash custody. |
| `sales_director` | Manages a team of sales managers; reviews orders, reassigns customers, plans routes for others. |
| `sales_manager` | Field rep. The only role scoped to "own data only" by default. |
| `warehouse_manager` | Packs orders, manages stock/staging. |
| `delivery_manager` | Plans and drives delivery routes, confirms deliveries. |
| `accountant` | Reviews/approves payments, manages product pricing, reconciles against ERP data. |

## Data visibility

| Who sees what | Function | Behavior |
|---|---|---|
| Activity, customers, most lists | `seesAllActivity` | Every role except `sales_manager` sees everyone's data; `sales_manager` sees only their own. |
| Financial CSV exports (payments, debt, orders) | `seesFinancialExports` | `admin`, `ceo`, `sales_director`, `accountant`. |
| Live team-location map | `canViewTeamLocations` | `admin`, `sales_director`, `ceo`. |
| A customer's ERP data (debt, order/payment history) | `seesCustomerErpData` | `sales_manager` only for customers assigned to them; every other role sees it for any customer. |
| Payments, cash hand-overs, shortfalls | `seesAllPayments` | `admin`, `ceo`, `operations_director`, `sales_director`, `accountant` see all; everyone else (a rep, the warehouse, a driver) only their own (2026-11-28, improvement plan 0.13). |
| Reaching one customer by id (card, check-in, delivery list, social profiles, an order's signed documents, shelf status) | `server/src/customers/customerAccess.js` | Every role except `sales_manager` reaches every customer; a `sales_manager` his assigned customers and the offices (`checkin_for_all`). Someone else's: 404 on reads, 403 on a check-in (an offline-queued visit stays on the phone). |
| Team Performance plan, versions, audit, comments | `seesAllPerformance` | Management only; a rep reads his own channels via My Performance (2026-11-28, 0.10). |
| Supplier costs on products (gold price, landing, net, pack cost USD, workbook landing) | `seesProductCosts` | Roles without it get an allow-list of product fields (`PRODUCT_FIELDS_FOR_ALL`, 2026-11-28, 0.14). The product page's Cost card (breakdown, source, history; `GET /api/products/:id/cost`, plan step B3, 1.676.0) and its "How this cost was built" (`GET /api/products/:id/cost-history`, plan step C3, 1.684.0) follow the same rule: `admin`, `ceo`, `operations_director`, `sales_director`, `accountant`. Its purchase figures are changed (live preview `POST .../cost/preview`, save = the product edit `PATCH /api/products/:id`) by `canManageProducts`: `admin`, `ceo`, `operations_director`, `accountant`, as the product's edit card always allowed. Nothing widened. |
| Company cost model (USD rate, duties, freight, commissions, overhead, taxes, method): save, history | `canEditCostModel` | `admin`, `ceo`, `accountant` (owner, plan step B1, 1.674.0). `PUT /api/settings/cost-model`, `GET .../history`. Reading it (`GET /api/settings/cost-model`) follows `seesProductCosts`. A value typed in the calculator by anyone else is a trial on that screen only. The old `PATCH /api/settings` fields `landing_usd_rate` / `landing_rates` stay admin-only. |
| Overhead items measured from the cash ledger (plan step B5, 1.678.0): see where each comes from, how it was measured, freeze / unfreeze, confirm / reject a value that moved more than 25 %, "Recalculate now" | `canEditCostModel` | `admin`, `ceo`, `accountant`. `GET /api/settings/cost-model/overhead`, `POST .../overhead/recalculate`, `PUT .../overhead/items/:item/freeze`, `POST .../overhead/proposals/:id/confirm` and `.../reject`; every other role gets 403. The measurement holds the company's 12-month spend per category (salaries included), so the roles that only read the cost model see the values, not the ledger flags (`ledger` is sent with `GET /api/settings/cost-model` to editors only). The monthly notification `cost_overhead` goes to admin, CEO and accountant. |
| Unrecorded-order backlog badge | `seesUnrecordedBadge` | `accountant`, `ceo`, `admin` — deliberately not `sales_director`. |
| Generated reports (Sales Director/debt/CEO workbooks) | `seesGeneratedReports` (= `seesFinancialExports`) | Same as financial exports. |
| Team Performance (company-wide vs. own channel) | `seesAllPerformance` | `admin`, `ceo`, `sales_director`, `accountant`. |
| Location broadcast (foreground GPS while app is open) | `broadcastsLocation` | Every field-facing role except `admin`/`ceo` (they don't visit customers). |

## Customers

| Action | Function | Behavior |
|---|---|---|
| Direct edit/delete (bypassing the edit-request approval flow) | `canDeleteOrEditDirectly` | `admin` only. |
| Reassign region/subregion/sales channel/manager | `canReassignCustomers` | `admin`, `sales_director`, `ceo`. |
| Edit own sales channel on a customer they created | `canEditOwnSalesChannel` | `sales_manager` for customers with `created_by = self`; the reassign-capable roles above for any customer. |
| Approve / reject a customer card edit request (tier changes included) | `canReviewCustomerEdits` | `admin`, `ceo`, `operations_director`, `sales_director` (owner, 2026-11-05; it was admin only). A sales manager only proposes; a pin correction still applies at once. |
| Link a customer to its ERP record | `canAssignErpCustomerId` | `admin`/`ceo`/`accountant` for any customer; `sales_manager`/`sales_director` only for customers they created. |

## Products and pricing

| Action | Function | Behavior |
|---|---|---|
| Create/edit products, set prices, manage promos, edit company profile | `canManageProducts` | `admin`, `ceo`, `operations_director`, `accountant`. Sales roles can browse/generate a pricelist but not touch master pricing. "New product" (1.526.0): brand, name, size L, family, Bronze / Silver / Retail, HC code; the same brand + name + size is refused unless confirmed; the Excel sync links to it later. |
| See and type purchases (supplier invoices beside the Excel Purchase_IN) | `canManagePurchases` | `admin`, `ceo`, `operations_director`, `sales_director` (1.651.0: works on purchase drafts together with the CEO), `accountant` (1.526.0). Delete a purchase: `canDeletePurchases` = `admin`, `ceo`. |
| Type the extra costs of a purchase (freight, customs, excise, import VAT, broker ...; plan step C1, 1.681.0) | `canEditPurchaseCosts` | `accountant`, `operations_director`, `ceo`, `admin` (owner 2026-12-20). `POST /api/purchases/:id/costs`, `PATCH` / `DELETE .../costs/:costId`; the sales director and everyone else get 403. Reading (`GET .../costs`, `GET .../landed-preview`) needs `canManagePurchases` (the purchases router) and `seesProductCosts`: today the same five roles, the sales director included. Every add / edit / delete is in the purchase's history. |
| Turn "Landed cost from purchases" on / off (the cost ledger, plan step C2, 1.683.0) | `canEditCostModel` | `admin`, `ceo`, `accountant`. `GET` / `PUT /api/settings/landing-from-purchases` (every other role 403); every change asks first and is logged with who. The "Average: before -> after" lines on the purchase sheet come with `GET /api/purchases/:id/landed-preview`, so they follow its reading rule (`canManagePurchases` + `seesProductCosts`). |
| Correct (or set) a product's opening in the cost ledger (plan step C4, decision C-2, 1.685.0): "Correct" / "Set the opening" in "How this cost was built" | `canEditCostModel` | `admin`, `ceo`, `accountant`. `PUT /api/products/:id/cost-opening` (every other role 403, even those who read the sheet); the reason is required and every change is logged (`product_cost_opening_log`, with who) and shown to the sheet's readers under "Opening changes". The sheet sends `can_edit_opening` so the button shows to these roles only. |
| Propose a new price from the cost calculator ("Propose this price", plan step B6, 1.680.0) | `canProposePrices` | Same as `seesProductCosts`: `admin`, `ceo`, `operations_director`, `sales_director`, `accountant`. `POST /api/price-proposals`, `GET /api/price-proposals/product/:id` (the one waiting); everyone else 403. A new proposal for the same product replaces the one waiting (logged). |
| Approve / reject a price proposal | `canApprovePriceProposals` | `admin`, `ceo` (`APPROVALS.priceProposals`; admin can do whatever the CEO can). `POST /api/price-proposals/:id/approve` (`confirm_below_net_cost: true` required when a changed price is below its net cost), `.../reject` (reason required). An approver's own proposal applies at once on send ("approvers don't ask", 2026-11-19: same approval and logs, the proposer as decider; below net cost the sheet asks for the tick first); a proposer who is not an approver cannot decide. Approval writes the app's price and turns the Excel price sync off for that product (`prices_from_excel`, and `retail_price_from_excel` if retail was proposed). |
| Hand a product's prices back to Excel | admin / CEO (the Excel switches router) | `POST /api/settings/excel-sync/product_prices/hand-back` from Settings > Excel sync > prices, "set in the app" list. Logged in `product_price_source_log`. |
| Pause / resume the Excel sync | `canPauseErpSync` | `admin`, `ceo` (System health > Excel sync, 1.526.0). While paused the bot's syncs are refused (423) and change nothing. |
| Mark the Excel as stopped for good (or live again) | `canSetExcelStopped` | `admin`, `ceo` (Settings > Integrations > Excel stopped, plan X1, 1.691.0). From the stop the app is the only source of stock, sales and debt. The one-off review of the last deliveries before the stop (Recorded screen) follows `canRecordOrders`: `accountant`, `ceo`, `admin`. |

## Orders

| Action | Function | Behavior |
|---|---|---|
| Confirm/reject/edit a submitted order before fulfillment | `canConfirmOrders` | `admin`, `sales_director`, `ceo`. |
| Correct a confirmed / packed / delivered order (lines, discount, payment terms) | `canCorrectOrders` | `admin`, `ceo`, `accountant` (owner 2026-11-07, 1.526.0). A reason is required; before / after kept in `order_corrections`; the rep and the accountants are notified (`order_corrected`). Kept lines keep their price; added products get the customer's price. |
| Approve a discount, a price change, a line below net cost or below landing cost | `canApproveDiscountRole` (`orders/discountPolicy.js`) | `admin`, `ceo`, `sales_director` approve anything (owner, 2026-11-05). `operations_director` only while every line stays at or above net cost. Nobody else. **Which lines are checked** (`costBasis`, plan steps B2, 1.675.0, and C5, 1.686.0): every product with a landing cost, with or without litres (the net cost is computed at the price sold: landing + commission of the customer's channel + overhead + taxes of the company cost model). Excel's own net cost is not used (C5, owner 2026-12-21; until 1.686.0 a product with no landing cost but an Excel net cost was checked against that number). A product without a landing cost (or a line whose product is gone) has no cost data: it is not checked, it is left out of the margin, it does not change who may approve (owner, 2026-12-18), and the approver reads "No cost data for: ..." on the request card and the order sheet. |
| Discounts a person types | `decideDiscountApproval` | EVERY discount waits for approval, however small (before: up to 3 % was automatic). The KAD OS app's standing discount keeps the old 3 % automatic rule. |
| Gold special prices: set / remove (Special pricelist, or a price typed on an order) | `canConfirmOrders` | Unchanged. Every change is kept in `customer_product_price_history` (who, when, old / new price, net and landing cost at that moment; plan 1.2, 2026-11-29) and shown as "History" on each price. |
| Review list of special prices below net cost or above the list price | `reviewsSpecialPrices` (APPROVALS `specialPriceReview`) | `admin`, `ceo`, `sales_director` (plan 1.2, 2026-11-29). `GET /api/special-prices/review`; the "To check" chip on the Special pricelist screen. Net cost by the same `costBasis` rule as orders (a landing cost is enough); `?no_cost=1` also returns the special prices whose product has no cost data (`no_cost_data: true`), shown as the note "No cost data for: ...". |
| Plan for another rep's route (day-of or recurring) | `canPlanForOthers` | `admin`, `sales_director`, `ceo`. A plain `sales_manager` only plans for themselves. |
| Documents for signature (KAD OS e-signature): see all, send the agreement, cancel, new version, answer a dispute | `canManagePartnerDocuments` (APPROVALS `partnerDocuments`) | `admin`, `ceo`, `operations_director`, `sales_director`, `accountant` (1.549.0). Routes `/api/sign-documents/*`. A KAD OS account reaches only its own customer's documents through `/api/partner/documents`. |
| Told when a customer signs / disputes / asks for a document | `answersPartnerDocuments` | `admin`, `ceo`, `accountant` for every kind for now. An overdue document gives the customer's sales manager a task (`document_unsigned`). |

## Warehouse and delivery

| Action | Function | Behavior |
|---|---|---|
| Pick list / staging, mark packed, flag stock issue | `canManageWarehouse` | `warehouse_manager`, `sales_director`, `admin` (director covers the same ground while the warehouse role isn't in day-to-day use). |
| Plan/edit a delivery route | `canPlanRoutes` | `delivery_manager`, `admin`. |
| Act as a driver (confirm/fail a delivery stop) | `canDeliverOrders` | `delivery_manager`, `admin`. |
| Manual override: mark delivered without a planned route | `canMarkDeliveredWithoutRoute` | `delivery_manager`, `sales_director`, `accountant`, `ceo`, `admin`. |
| Check/uncheck the accountant's "Recorded" flag on a delivered order | `canRecordOrders` | `accountant`, `admin`. |
| Mark a person's days in Staff (the timesheet) | `canMarkStaffDays` / `marksAnyStaffDay` / `marksOwnStaffDays` | `admin`, `ceo`, `accountant` for anybody; a boss for the people below them in the Staff tree. One's OWN days only `admin` / `ceo` / `accountant` (owner 2026-12-02: the accountant marks her own days too; History shows every mark). Every mark is logged in `staff_audit` (`day_marked`); the day notes and who marked are returned only to those who may mark the person (owner 2026-12-02, 1.625.0; before, the accountant could not). |

`isFulfillmentRole` = `canManageWarehouse` OR `canDeliverOrders` — the
shared set used to gate the order status-transition endpoints.

## Payments and cash custody

| Action | Function | Behavior |
|---|---|---|
| Approve/reject/reverse a submitted payment | `canReviewPayments` + `money/cashRoute.js` `approvalBlock` | `admin`, `ceo`, `operations_director`, `accountant`. Not `sales_director`. One route for cash (2026-11-23): cash that was not handed over yet is approved only by `admin` / `ceo` (`receivesCashWithoutHandover`); the accountant approves her own entries, and anybody's only when App configuration switches "Accountant approves without a hand-over" on; every reviewer may approve again once the cash is with an accountant. Never while a hand-over is waiting. |
| Submit a payment on someone else's behalf | `canSubmitPaymentsForOthers` | `admin`, `ceo`, `accountant`, `sales_director`. A plain `sales_manager` always self-submits. |
| Declare a cash handoff on someone else's behalf | `canSubmitHandoffForOthers` (= `canSubmitPaymentsForOthers`) | Same as above. |
| Receive a cash handoff | `validHandoffRecipientRoles(fromRole)` | A rep or a driver (`delivery_manager`) hands over to a `sales_director`, the `ceo` or an `accountant`; a director to an `accountant` or the `ceo` (owner, 2026-12-27). The office = accountant or CEO (`isTerminalHandoffRole`): what they approve is received, nothing is handed on. See [`data-model.md`](data-model.md) for the underlying table. |
| Correct a payment's amount while the cash is not handed over | `money/handoffCorrections.js` `ownAmountBlock` | The person who collected and recorded it, while he holds it; `admin` for anybody. A sum somebody else recorded for him: `admin`. Never inside a waiting hand-over, never once received; when the Excel already has it, only `admin`. Always with a note; admin and the CEO are told. |
| Record a payment in Cashflow, take it out again (any time, any age) | `canRecordPayments` | `accountant`, `ceo`, `admin` (owner, 2026-12-28). |
| Read the audit library (who did what, in the whole app) | `seesAudit` | `admin`, `ceo` (owner, 2026-12-28). |
| Take back, change and send again, or delete a hand-over | `money/handoffRevise.js` `mayRevise` | The person whose cash it is, whoever sent it for them, `admin`. Take back only while it waits; change or delete only when it was returned or taken back; an approved one never. |
| Approve or return ANY hand-over (also one addressed to somebody else) | `decidesAnyHandoff` | `admin`, `ceo`. Everybody else: only the receiver. |
| Terminal custody (flips the payment to `approved`) | `isTerminalHandoffRole` | The office: `accountant` or `ceo` (`admin` where the CEO is; owner, 2026-12-27). |

Push notifications for payments go only to `accountant`
(`PAYMENT_NOTIFY_ROLES`) — explicitly not `ceo`/`admin`, who can still
review in-app but shouldn't be paged for every single payment.

## Team Performance

| Action | Function | Behavior |
|---|---|---|
| Create/edit a draft plan for a channel | `canEditChannelPlan(role, ownerRole)` | CEO/admin: any channel. `sales_director`: only director-owned channels. `accountant`: only accountant-owned channels (KF/CAS). |
| Approve/reject a submitted plan | `canReviewPlan(role, submittedByRole)` | CEO/admin: any. `accountant`: only director-submitted plans (never their own). A director can never approve their own submission. |
| Create a new revision of an approved plan | `canReviseApprovedPlan` | CEO/admin only — the one mandatory-immutability rule in the workflow. |
| Pull a plan back to draft | `canReopenPlanAsDraft` | CEO/admin, `sales_director`, `accountant`. |
| Close a month (freeze final numbers) | `canCloseMonth` | CEO/admin, `accountant` — a finance-close action, not a director one. |

`isPerfCeo(role)` = `admin` OR `ceo`, used throughout the above as the
shorthand for "full authority."

## Where this is enforced

Every function above lives in `server/src/shared/roles.js` and is imported
directly into route handlers (`server/src/routes/*.js`) — there is no
central "permission table" separate from the code. If this doc and the
code ever disagree, the code wins; open a PR to fix whichever is wrong.

## What only the CEO (and admin, the owner's own account) decides (2026-11-05)

Everything below is limited to `ceo` + `admin`; the sales director cannot do it.
- Voiding a payment whose cash was already counted, with a reason (`canVoidCountedPayment`).
- Receiving cash without a hand-over (approving the payment directly) and confirming or refusing any hand-over (`receivesCashWithoutHandover`, `decidesAnyHandoff`).
- Fuel allowance: consumption, fuel price, home addresses, day corrections (`canManageFuel`).
- Accepting or dismissing Vaghinak's route-plan suggestions (`canReviewRoutePlanSuggestions`).
- Cash desks setup (`canManageCashDesks`).
- Ledger (Cashflow) changes at any age and the decisions on change requests (`isCashflowManagement`).
- KAD OS app-order perks and which account belongs to which customer (`canManageAppOrders`).
- Staff rules (`canSetStaffRules`).
- Reading a person's pay history: every pay-setting change and premium / bonus / deduction added or removed, who, when, why (`seesStaffHistory`; 2026-11-29, improvement plan 1.8 "log only": who may edit pay is unchanged, admin / CEO / accountant).
- Changing an order after the customer signed for it, and deleting / replacing documents others added (`canManageSignedDocuments`, `canChangeSignedOrder`).
- The Pivot report over every data source (`usesPivot`).
- Giving tasks to anyone in the company (`tasksAnyone`).
- Approving or rejecting a price proposed from the cost calculator (`canApprovePriceProposals`, plan step B6, 1.680.0).
- Performance plans: approving or rejecting a sales director's plan, revising an approved plan, closing a month (`isPerfCeo` rules; the operations director shares these).

> The list above is also in code: the table `APPROVALS` in `client/public/js/shared/roles.js` (`ceoOnlyApprovals()` gives it). The rules for the items it covers read that table, and `server/test/approvalMatrix.test.js` checks every rule against it for every role. To change who approves something, change the table.
