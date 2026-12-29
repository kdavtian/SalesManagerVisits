// Every background job of the server, in one list (docs/architecture-roadmap.md, step 4). Each keeps the cadence its module had when it
// started its own setInterval; the work itself stays in its module. index.js starts them; Settings > System health shows how they ran.
import { runOrderGroupPosts } from "../orders/orderGroupPost.js";
import { syncExcelBalance } from "../money/excelBalanceHandoffs.js";
import { createScheduler, jobStatus } from "./scheduler.js";
import { enabled as pushEnabled } from "../shared/push.js";
import { runReconciliationSweep } from "../bonus/bonusReconciliation.js";
import { runChallengeEngineTick } from "../bonus/bonusChallengeWorker.js";
import { checkOverdueReminders } from "../field/overdueReminders.js";
import { freezeFinishedDays } from "../field/plannedCustomers.js";
import { syncTodayRule } from "../money/payRules.js";
import { runOpsJobs } from "../reports/opsJobs.js";
import { runCashSheetJobs } from "../money/cashSheets.js";
import { checkDailySummary } from "../reports/dailySummary.js";
import { checkErpSyncFreshness, checkWorkbookAge } from "../erp/erpSyncMonitor.js";
import { sendDeadlineReminders, runAutoTasksOnceADay } from "../team/taskReminders.js";
import { closeOpenDays } from "../orders/stockCount.js";
import { runBridge } from "../money/payments2/bridge.js";
import { runBooks } from "../money/payments2/books.js";
import { withBooksLock } from "../money/payments2/service.js";
import { recordBankLines } from "../money/payments2/bankPayments.js";
import { sendWeeklyScorecards } from "../reports/scorecard.js";
import { sendWeeklyDebtDigest } from "../money/debtDigest.js";
import { checkStalePackedOrders } from "../orders/stalePackedReminder.js";
import { recordFunnelMoves } from "../team/vaghinak/funnel.js";
import { runWeeklyPicks } from "../team/vaghinak/nextSteps.js";
import { runWeeklyStrategy } from "../team/vaghinak/strategist.js";
import { tick as vaghinakTick, wrapUp as vaghinakWrapUp } from "../team/vaghinak/engine.js";
import { weeklyDigest as vaghinakWeeklyDigest } from "../team/vaghinak/digest.js";
import { fullDigest as vaghinakFullDigest } from "../team/vaghinak/fullDigest.js";
import { birthdayTick as vaghinakBirthdays } from "../team/vaghinak/birthdays.js";
import { runAntiFraud } from "../money/antiFraud.js";
import { runExpenseWatch } from "../money/expenseWatch.js";
import { runWeeklyRoutePlanAnalysis } from "../field/routePlanAnalysisJob.js";
import { deleteOldUsage } from "../system/usageAnalytics.js";
import { deleteOldNavTimings } from "../system/navTimings.js";
import { remindOverdueDocuments } from "../orders/partnerDocuments.js";
import { checkLateTenders } from "../money/tenders.js";
import { checkLatePurchases } from "../products/purchaseFollowUp.js";
import { recordStockDay } from "../products/stockHistory.js";
import { checkPriceDrops } from "../reports/market/priceAlerts.js";
import { checkMonthlyMarketReport } from "../reports/market/monthlyReport.js";
import { syncChannelOwnersJob } from "../team/channelOwners.js";
import { runCustomerMoves } from "../team/channelMovesDue.js";
import { checkMonthlyOverhead } from "../products/overheadFromLedger.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const needsPush = { enabled: () => pushEnabled, why: "push notifications are not set up (VAPID keys)" };

export const JOBS = [
  { name: "vaghinak-tick", everyMs: MINUTE, run: (now) => vaghinakTick(now) },
  { name: "vaghinak-wrap-up", everyMs: MINUTE, run: (now) => vaghinakWrapUp(now) },
  { name: "vaghinak-weekly-digest", everyMs: MINUTE, run: (now) => vaghinakWeeklyDigest(now) },
  { name: "vaghinak-full-digest", everyMs: MINUTE, run: (now) => vaghinakFullDigest(now) },
  { name: "vaghinak-birthdays", everyMs: MINUTE, run: (now) => vaghinakBirthdays(now) },
  { name: "vaghinak-route-plan-analysis", everyMs: HOUR, run: (now) => runWeeklyRoutePlanAnalysis(now) },
  { name: "usage-retention", everyMs: 6 * HOUR, run: () => deleteOldUsage() },
  { name: "nav-timing-retention", everyMs: 6 * HOUR, run: () => deleteOldNavTimings() },
  { name: "task-deadline-reminders", everyMs: MINUTE, run: () => sendDeadlineReminders() },
  { name: "weekly-scorecard", everyMs: MINUTE, run: (now) => sendWeeklyScorecards(now) },
  { name: "weekly-debt-digest", everyMs: MINUTE, run: (now) => sendWeeklyDebtDigest(now) },
  { name: "auto-tasks", everyMs: MINUTE, run: (now) => runAutoTasksOnceADay(now) },
  { name: "stock-count-close", everyMs: 15 * MINUTE, run: (now) => closeOpenDays(now) },
  // an Ordered / On the way purchase past its expected date: a task to ask the supplier (products/purchaseFollowUp.js)
  { name: "purchase-late", everyMs: HOUR, run: (now) => checkLatePurchases(now) },
  // a tender deposit past its return date and not back: a task (money/tenders.js)
  { name: "tender-late", everyMs: HOUR, run: (now) => checkLateTenders(now) },
  // today's stock of every product into the stock history, also on a day without an Excel upload (products/stockHistory.js)
  { name: "stock-history", everyMs: 6 * HOUR, run: () => recordStockDay() },
  // the redesigned payments: copy what the old module recorded since the cutover, then match with the Excel (money/payments2)
  { name: "payments-v2", everyMs: 10 * MINUTE, run: () => withBooksLock(async (client) => ({ bridge: await runBridge(client), bank: await recordBankLines(), books: await runBooks(client) })) },
  { name: "daily-summary", everyMs: 5 * MINUTE, run: () => checkDailySummary(), ...needsPush },
  { name: "ops-control", everyMs: 30 * MINUTE, run: () => runOpsJobs() },
  { name: "cash-sheets", everyMs: 30 * MINUTE, run: () => runCashSheetJobs() },
  // confirmed orders for the accounting Telegram group: whatever a route did not say at once (orders/orderGroupPost.js)
  { name: "order-group-posts", everyMs: MINUTE, run: () => runOrderGroupPosts() },
  { name: "excel-balance", everyMs: 3 * HOUR, run: () => syncExcelBalance() },
  { name: "stale-packed-orders", everyMs: 30 * MINUTE, run: () => checkStalePackedOrders(), ...needsPush },
  { name: "erp-sync-freshness", everyMs: HOUR, run: () => checkErpSyncFreshness(), ...needsPush },
  { name: "excel-file-age", everyMs: HOUR, run: () => checkWorkbookAge(), ...needsPush },
  { name: "bonus-reconciliation", everyMs: HOUR, run: () => runReconciliationSweep() },
  { name: "bonus-challenges", everyMs: HOUR, run: () => runChallengeEngineTick() },
  { name: "anti-fraud", everyMs: HOUR, run: () => runAntiFraud() },
  { name: "sales-funnel", everyMs: 3 * HOUR, run: () => recordFunnelMoves() },
  { name: "sales-steps", everyMs: HOUR, run: (now) => runWeeklyPicks(now) },
  { name: "sales-strategy", everyMs: HOUR, run: (now) => runWeeklyStrategy(now) },
  { name: "expense-watch", everyMs: HOUR, run: () => runExpenseWatch() },
  // documents for signature past their deadline: the rep gets a task, then a reminder once a day (orders/partnerDocuments.js)
  { name: "partner-document-reminders", everyMs: HOUR, run: (now) => remindOverdueDocuments(now) },
  // once a month: competitor brands whose median price fell > 5 % (reports/market/priceAlerts.js)
  { name: "market-price-drop", everyMs: HOUR, run: (now) => checkPriceDrops(now) },
  // the 1st of a month from 10:00: last month's market summary for admin / CEO (reports/market/monthlyReport.js)
  { name: "market-monthly-report", everyMs: HOUR, run: (now) => checkMonthlyMarketReport(now) },
  // the 1st of a month from 10:00: the overhead items of the cost model re-measured from the cash ledger (products/overheadFromLedger.js)
  { name: "cost-overhead-ledger", everyMs: HOUR, run: (now) => checkMonthlyOverhead(now) },
  { name: "overdue-visit-reminders", everyMs: 2 * HOUR, run: () => checkOverdueReminders(), ...needsPush },
  // a finished day's weekly-route-rule customers are frozen for pay (from 23:30), so a later rule change does not rewrite it (plannedCustomers.js)
  { name: "weekly-plan-freeze", everyMs: 15 * MINUTE, run: (now) => freezeFinishedDays(now) },
  // customer moves and channel merges planned for today, just after midnight; then open automatic tasks follow the customers' reps while
  // owner by channel is on (team/channelMovesDue.js, team/autoTaskHandover.js)
  { name: "customer-moves", everyMs: MINUTE, run: (now) => runCustomerMoves(now) },
  // a Staff channel row that starts or ends today changes the channel's owner without anybody saving (team/channelOwners.js)
  { name: "channel-owners-sync", everyMs: HOUR, run: () => syncChannelOwnersJob() },
  // a pay rule that starts on a later day becomes the person's rule of today without anybody saving (money/payRules.js)
  { name: "staff-pay-rule-today", everyMs: HOUR, run: () => syncTodayRule(undefined, null, undefined, { recentDays: 3 }) },
];

let scheduler = null;
export function startBackgroundJobs() {
  scheduler ??= createScheduler(JOBS);
  scheduler.start();
}

// A deploy (index.js shutdown): no new run starts; resolves when the runs in progress finished or after waitMs.
export function stopBackgroundJobs(waitMs) {
  return scheduler ? scheduler.stop(waitMs) : Promise.resolve(0);
}

export const backgroundJobStatus = () => jobStatus(JOBS);
