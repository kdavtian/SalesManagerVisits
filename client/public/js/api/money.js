// Part of the `api` object of ../api.js (docs/architecture-roadmap.md, step 8): joined back there with ...moneyApi.
import { bankForm, json, request } from "./core.js";
import { rememberCategoryNames } from "../cashCategoryNames.js";

export const moneyApi = {
  expenses: () => request("/expenses", { fresh: true }).then(rememberCategoryNames),
  expensesRunNow: () => json("/expenses/run-now", "POST", {}),
  expensesDismiss: (id) => json(`/expenses/alerts/${id}/dismiss`, "POST", {}),
  antiFraud: () => request("/anti-fraud", { fresh: true }),
  antiFraudRunNow: () => json("/anti-fraud/run-now", "POST", {}),
  antiFraudVerdict: (id, status, note) => json(`/anti-fraud/alerts/${id}`, "PATCH", { status, note }),
  antiFraudSpotCheck: (id, status, note) => json(`/anti-fraud/spot-checks/${id}`, "PATCH", { status, note }),
  antiFraudSettings: (patch) => json("/anti-fraud/settings", "PUT", patch),
  // Warehouse (see server/src/orders/routes/warehouse.js)
  getCashMeta: (params = {}) => request(`/cashflow/meta?${new URLSearchParams(params)}`, { fresh: true }).then(rememberCategoryNames),
  getCashSummary: (params = {}) => request(`/cashflow/summary?${new URLSearchParams(params)}`, { fresh: true }).then(rememberCategoryNames),
  getCashEntries: (params = {}) => request(`/cashflow/entries?${new URLSearchParams(params)}`, { fresh: true }).then(rememberCategoryNames),
  listTenders: () => request("/cashflow/tenders", { fresh: true }),
  getTender: (id) => request(`/cashflow/tenders/${Number(id)}`, { fresh: true }).then(rememberCategoryNames),
  addTender: (data) => json("/cashflow/tenders", "POST", data),
  linkTender: (data) => json("/cashflow/tenders/link", "POST", data),
  updateTender: (id, data) => json(`/cashflow/tenders/${Number(id)}`, "PATCH", data),
  tenderMoney: (id, data) => json(`/cashflow/tenders/${Number(id)}/money`, "POST", data),
  deleteTender: (id) => json(`/cashflow/tenders/${Number(id)}`, "DELETE", {}),
  addCashEntry: (data) => json("/cashflow/entries", "POST", data),
  updateCashEntry: (id, data) => json(`/cashflow/entries/${id}`, "PUT", data),
  // partner (plan step C6): a row that paid a purchase cost, "delete" removes the cost too, "unlink" leaves it unpaid
  deleteCashEntry: (id, partner = null) => request(`/cashflow/entries/${id}${partner ? `?partner=${encodeURIComponent(partner)}` : ""}`, { method: "DELETE" }),
  getCashPurchasesToLink: (q = "") => request(`/cashflow/purchase-link/purchases?q=${encodeURIComponent(q)}`, { fresh: true }),
  getCashEntry: (id) => request(`/cashflow/entries/${id}`, { fresh: true }),
  markCashTwinOk: (id) => json(`/cashflow/entries/${id}/twin-ok`, "POST", {}),
  getPaymentChecks: () => request("/cashflow/payment-checks", { fresh: true }),
  decidePaymentCheck: (paymentId, body) => json(`/cashflow/payment-checks/${paymentId}`, "POST", body),
  requestCashChange: (id, body) => json(`/cashflow/entries/${id}/requests`, "POST", body),
  getCashRequests: () => request("/cashflow/requests", { fresh: true }),
  decideCashRequest: (id, decision, reason) => json(`/cashflow/requests/${id}/${decision}`, "POST", { reason }),
  getCashCustomers: () => request("/cashflow/customers"),
  addCashAccount: (data) => json("/cashflow/accounts", "POST", data),
  addCashCategory: (data) => json("/cashflow/categories", "POST", data),
  updateCashCategory: (id, data) => json(`/cashflow/categories/${id}`, "PATCH", data),
  deleteCashCategory: (id, moveTo = null) => json(`/cashflow/categories/${id}`, "DELETE", moveTo ? { move_to: moveTo } : {}),
  // Bank statements (see server/src/money/routes/bankStatements.js)
  previewBankStatement: (file, accountId, mapping) => request("/cashflow/bank/preview", { method: "POST", body: bankForm(file, accountId, mapping) }),
  importBankStatement: (file, accountId, mapping, options) => request("/cashflow/bank/import", { method: "POST", body: bankForm(file, accountId, mapping, options) }),
  getBankCheck: (accountId) => request(`/cashflow/bank/check?account=${encodeURIComponent(accountId)}`, { fresh: true }),
  getBankLines: (params = {}) => request(`/cashflow/bank/lines?${new URLSearchParams(params)}`, { fresh: true }),
  addBankLine: (id, data) => json(`/cashflow/bank/lines/${id}/add`, "POST", data),
  ignoreBankLine: (id) => request(`/cashflow/bank/lines/${id}/ignore`, { method: "POST" }),
  reopenBankLine: (id) => request(`/cashflow/bank/lines/${id}/reopen`, { method: "POST" }),
  // Payments redesign, release 2: bank payments and cash desks (see server/src/money/routes/payments2.js)
  getPay2Setup: () => request("/payments2/setup", { fresh: true }),
  getPay2Unspecified: () => request("/payments2/bank/unspecified", { fresh: true }),
  getPay2BankPayments: (params = {}) => request(`/payments2/bank/payments?${new URLSearchParams(params)}`, { fresh: true }),
  recordPay2BankPayment: (data) => json("/payments2/bank/payments", "POST", data),
  resolvePay2Line: (id, data) => json(`/payments2/bank/lines/${id}/resolve`, "POST", data),
  getPay2Payment: (id) => request(`/payments2/${id}`, { fresh: true }),
  changePay2Customer: (id, data) => json(`/payments2/${id}/customer`, "POST", data),
  voidPay2Payment: (id, reason) => json(`/payments2/${id}/void`, "POST", { reason }),
  getCashDesks: () => request("/payments2/desks", { fresh: true }),
  addCashDesk: (data) => json("/payments2/desks", "POST", data),
  updateCashDesk: (id, data) => json(`/payments2/desks/${id}`, "PATCH", data),
  getDeskRepair: () => request("/payments2/desk-repair", { fresh: true }),
  repairDesks: (seen) => json("/payments2/desk-repair", "POST", { seen }),
  autoRepDesks: () => json("/payments2/desks/auto", "POST", {}),
  importCashWorkbook: (file) => {
    const form = new FormData();
    form.set("file", file);
    return request("/cashflow/import", { method: "POST", body: form });
  },
  createPayment: (data) => json("/payments", "POST", data),
  // with the customer's proof (slip photo / signature): multipart, same endpoint (payments redesign, release 3b)
  createPaymentForm: (form, opts = {}) => request("/payments", { ...opts, method: "POST", body: form }),
  listPayments: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request(`/payments${qs ? `?${qs}` : ""}`);
  },
  getPayment: (id) => request(`/payments/${id}`),
  getWallets: () => request("/payments/wallets"),
  getCashDesk: (holder, take = 10) => request(`/payments/wallets/${encodeURIComponent(holder)}?take=${take}`),
  getPaymentsPendingCount: () => request("/payments/pending-count"),
  getPaymentManagerOf: (customerId) => request(`/payments/manager-of/${customerId}`),
  getEligiblePaymentManagers: () => request("/payments/eligible-managers"),
  // with the amount on the screen: corrected meanwhile = refused, never approved unseen
  approvePayment: (id, amount) => json(`/payments/${id}/approve`, "POST", { amount: amount === undefined ? undefined : Number(amount) }),
  getUnrecordedCounts: () => request("/payments/unrecorded-counts", { fresh: true }),
  recordPayments: (ids, more = {}) => json("/payments/record", "POST", { ids, ...more }),
  getUnrecord: (id) => request(`/payments/${id}/unrecord`),
  unrecordPayment: (id, body) => json(`/payments/${id}/unrecord`, "POST", body),
  approvePayments: (rows) => json("/payments/approve-many", "POST", { ids: rows.map((p) => p.id), amounts: Object.fromEntries(rows.map((p) => [p.id, Number(p.amount_amd)])) }),
  deletePayment: (id, reason) => json(`/payments/${id}`, "DELETE", { reason }),
  getDeletedPayments: () => request("/payments/deleted/list", { fresh: true }),
  correctPaymentAmount: (id, amount, reason) => json(`/payments/${id}/amount`, "POST", { amount, reason }),
  rejectPayment: (id, reason) => json(`/payments/${id}/reject`, "POST", { reason }),
  returnPaymentToPending: (id, reason) => json(`/payments/${id}/return-to-pending`, "POST", { reason }),
  // Cash custody chain (see server/src/money/routes/cashHandoffs.js) -- the
  // hand-to-hand journey of the physical cash, layered on top of the
  // payment rows above.
  getHandoffAvailable: (asUserId) =>
    request(`/cash-handoffs/available${asUserId ? `?as_user_id=${asUserId}` : ""}`),
  getHandoffSenders: () => request("/cash-handoffs/senders"),
  getCashShortfalls: () => request("/cash-handoffs/shortfalls", { fresh: true }),
  getExcelBalance: () => request("/cash-handoffs/excel-balance", { fresh: true }),
  setExcelBalanceMode: (mode) => json("/cash-handoffs/excel-balance/mode", "PUT", { mode }),
  closeCashShortfall: (id, how, note) => json(`/cash-handoffs/shortfalls/${id}/close`, "POST", { how, note }),
  listCashHandoffs: (offset = 0) => request(`/cash-handoffs?offset=${offset}`),
  getCashHandoff: (id) => request(`/cash-handoffs/${id}`),
  // the Cash screen: my cash, what waits for me, where the company's cash is now (always read fresh: it is the page's whole point)
  getCashOverview: () => request("/cash/overview", { fresh: true }),
  createCashHandoff: (data) => json("/cash-handoffs", "POST", data),
  // body: { counted_amd, note } -- what the receiver counted; a different amount needs a note (document flow, 1.453.0)
  confirmCashHandoff: (id, body = {}) => json(`/cash-handoffs/${id}/confirm`, "POST", body),
  correctHandoffPayment: (id, paymentId, data) => json(`/cash-handoffs/${id}/payments/${paymentId}/correct`, "POST", data),
  returnHandoffPayments: (id, paymentIds, reason) => json(`/cash-handoffs/${id}/return-payments`, "POST", { payment_ids: paymentIds, reason }),
  undoHandoffConfirm: (id, reason) => json(`/cash-handoffs/${id}/undo-confirm`, "POST", { reason }),
  getOldHandoffs: () => request("/cash-handoffs/old", { fresh: true }),
  closeOldHandoffs: (ids, reason) => json("/cash-handoffs/old/close", "POST", { handoff_ids: ids, reason }),
  listCashSheets: () => request("/cash-sheets"),
  markCashSheetRecorded: (id, recorded = true) => json(`/cash-sheets/${id}/recorded`, "POST", { recorded }),
  takeBackCashHandoff: (id) => json(`/cash-handoffs/${id}/take-back`, "POST", {}),
  sendAgainCashHandoff: (id, data) => json(`/cash-handoffs/${id}`, "PUT", data),
  deleteCashHandoff: (id) => json(`/cash-handoffs/${id}`, "DELETE", {}),
  rejectCashHandoff: (id, reason) => json(`/cash-handoffs/${id}/reject`, "POST", { reason }),
  listCashExpenses: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request(`/cash-expenses${qs ? `?${qs}` : ""}`);
  },
  createCashExpense: (data) => json("/cash-expenses", "POST", data),
  updateCashExpense: (id, data) => json(`/cash-expenses/${id}`, "PATCH", data),
  getExpenseChoices: (id) => request(`/cash-expenses/${id}/record`, { fresh: true }),
  recordExpense: (id, data) => json(`/cash-expenses/${id}/record`, "POST", data),
  unrecordExpense: (id, data) => json(`/cash-expenses/${id}/unrecord`, "POST", data),
  deleteCashExpense: (id) => request(`/cash-expenses/${id}`, { method: "DELETE" }),
  // Debt balances (see server/src/money/routes/debtBalances.js) -- read-only,
  // role-scoped server-side already.
  getDebtBalances: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request(`/debt-balances${qs ? `?${qs}` : ""}`);
  },
};
