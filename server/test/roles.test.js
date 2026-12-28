// Permission decisions (server/src/shared/roles.js) -- every exported function is
// pure (role string(s) in, boolean/array out), so every one is tested
// directly against all 7 roles rather than only through the HTTP-level
// coverage in test/integration/rolePermissions.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ROLES,
  seesAllActivity,
  seesFinancialExports,
  canDeleteOrEditDirectly,
  canReassignCustomers,
  canEditOwnSalesChannel,
  canAssignErpCustomerId,
  canManageProducts,
  canViewTeamLocations,
  canPlanForOthers,
  canConfirmOrders,
  broadcastsLocation,
  isPerfCeo,
  canEditChannelPlan,
  canEditCostModel,
  canEditPurchaseCosts,
  canReviewPlan,
  canReviseApprovedPlan,
  canReopenPlanAsDraft,
  seesAllPerformance,
  canCloseMonth,
  canReviewPayments,
  canSubmitPaymentsForOthers,
  seesAllPayments,
  validHandoffRecipientRoles,
  isTerminalHandoffRole,
  canSubmitHandoffForOthers,
  canManageWarehouse,
  canCountStock,
  canVoidCountedPayment,
  seesPaymentBooks,
  canRecordBankPayments,
  canManageCashDesks,
  closesCashShortfall,
  canViewStockCount,
  seesStockCountExpected,
  canPlanRoutes,
  canDeliverOrders,
  canMarkDeliveredWithoutRoute,
  isFulfillmentRole,
  canRecordOrders,
  seesUnrecordedBadge,
  PAYMENT_NOTIFY_ROLES,
  seesGeneratedReports,
  seesCustomerErpData,
  canManageBonusChallenges,
  canApproveBonusRewards,
  canRecordBonusPayouts,
} from "../src/shared/roles.js";

const OTHER_ROLES = (role) => ROLES.filter((r) => r !== role);

test("ROLES lists exactly the 8 known roles", () => {
  assert.deepEqual(ROLES, ["admin", "ceo", "operations_director", "sales_director", "sales_manager", "warehouse_manager", "delivery_manager", "accountant"]);
});

test("seesAllActivity: every role except sales_manager", () => {
  assert.equal(seesAllActivity("sales_manager"), false);
  for (const role of OTHER_ROLES("sales_manager")) assert.equal(seesAllActivity(role), true, role);
});

test("seesFinancialExports: admin/ceo/operations_director/sales_director/accountant only", () => {
  for (const role of ["admin", "ceo", "operations_director", "sales_director", "accountant"]) assert.equal(seesFinancialExports(role), true, role);
  for (const role of ["sales_manager", "warehouse_manager", "delivery_manager"]) assert.equal(seesFinancialExports(role), false, role);
});

test("canDeleteOrEditDirectly: admin only", () => {
  assert.equal(canDeleteOrEditDirectly("admin"), true);
  for (const role of OTHER_ROLES("admin")) assert.equal(canDeleteOrEditDirectly(role), false, role);
});

test("canEditCostModel: admin, ceo and accountant only (plan step B1)", () => {
  for (const role of ["admin", "ceo", "accountant"]) assert.equal(canEditCostModel(role), true, role);
  for (const role of ["sales_director", "operations_director", "sales_manager", "warehouse_manager", "delivery_manager", undefined, ""]) assert.equal(canEditCostModel(role), false, String(role));
});

test("canEditPurchaseCosts: accountant, operations_director, ceo and admin only (plan step C1, owner 2026-12-20)", () => {
  for (const role of ["admin", "ceo", "operations_director", "accountant"]) assert.equal(canEditPurchaseCosts(role), true, role);
  for (const role of ["sales_director", "sales_manager", "warehouse_manager", "delivery_manager", undefined, ""]) assert.equal(canEditPurchaseCosts(role), false, String(role));
});

test("canReassignCustomers: admin/sales_director/ceo/operations_director only", () => {
  for (const role of ["admin", "sales_director", "ceo", "operations_director"]) assert.equal(canReassignCustomers(role), true, role);
  for (const role of ["sales_manager", "warehouse_manager", "delivery_manager", "accountant"]) assert.equal(canReassignCustomers(role), false, role);
});

test("canEditOwnSalesChannel: reassignment roles always can; sales_manager only on their own customer", () => {
  assert.equal(canEditOwnSalesChannel("admin", 5, 1), true);
  assert.equal(canEditOwnSalesChannel("sales_director", 5, 1), true);
  assert.equal(canEditOwnSalesChannel("ceo", 5, 1), true);
  assert.equal(canEditOwnSalesChannel("operations_director", 5, 1), true);
  assert.equal(canEditOwnSalesChannel("sales_manager", 1, 1), true, "own customer");
  assert.equal(canEditOwnSalesChannel("sales_manager", 2, 1), false, "someone else's customer");
  assert.equal(canEditOwnSalesChannel("warehouse_manager", 1, 1), false);
});

test("canAssignErpCustomerId: admin/ceo/operations_director/accountant always; sales_manager/sales_director only on their own", () => {
  for (const role of ["admin", "ceo", "operations_director", "accountant"]) assert.equal(canAssignErpCustomerId(role, 99, 1), true, role);
  assert.equal(canAssignErpCustomerId("sales_manager", 1, 1), true);
  assert.equal(canAssignErpCustomerId("sales_manager", 2, 1), false);
  assert.equal(canAssignErpCustomerId("sales_director", 1, 1), true);
  assert.equal(canAssignErpCustomerId("sales_director", 2, 1), false);
  assert.equal(canAssignErpCustomerId("warehouse_manager", 1, 1), false);
});

test("canManageProducts: admin/ceo/operations_director/accountant only", () => {
  for (const role of ["admin", "ceo", "operations_director", "accountant"]) assert.equal(canManageProducts(role), true, role);
  for (const role of ["sales_manager", "sales_director", "warehouse_manager", "delivery_manager"]) assert.equal(canManageProducts(role), false, role);
});

test("canViewTeamLocations: admin/sales_director/ceo/operations_director only", () => {
  for (const role of ["admin", "sales_director", "ceo", "operations_director"]) assert.equal(canViewTeamLocations(role), true, role);
  for (const role of ["sales_manager", "warehouse_manager", "delivery_manager", "accountant"]) assert.equal(canViewTeamLocations(role), false, role);
});

test("canPlanForOthers: admin/sales_director/ceo/operations_director only", () => {
  for (const role of ["admin", "sales_director", "ceo", "operations_director"]) assert.equal(canPlanForOthers(role), true, role);
  assert.equal(canPlanForOthers("sales_manager"), false);
});

test("canConfirmOrders: admin/sales_director/ceo/operations_director only", () => {
  for (const role of ["admin", "sales_director", "ceo", "operations_director"]) assert.equal(canConfirmOrders(role), true, role);
  assert.equal(canConfirmOrders("sales_manager"), false);
});

test("broadcastsLocation: every role except admin/ceo/operations_director", () => {
  assert.equal(broadcastsLocation("admin"), false);
  assert.equal(broadcastsLocation("ceo"), false);
  assert.equal(broadcastsLocation("operations_director"), false);
  for (const role of ["sales_manager", "sales_director", "warehouse_manager", "delivery_manager", "accountant"]) {
    assert.equal(broadcastsLocation(role), true, role);
  }
});

test("isPerfCeo: admin, ceo, and operations_director are treated as equivalent", () => {
  assert.equal(isPerfCeo("admin"), true);
  assert.equal(isPerfCeo("ceo"), true);
  assert.equal(isPerfCeo("operations_director"), true);
  assert.equal(isPerfCeo("sales_director"), false);
});

test("canEditChannelPlan: perf-CEO always; sales_director/accountant only their own owner_role", () => {
  assert.equal(canEditChannelPlan("admin", "sales_director"), true);
  assert.equal(canEditChannelPlan("ceo", "accountant"), true);
  assert.equal(canEditChannelPlan("sales_director", "sales_director"), true);
  assert.equal(canEditChannelPlan("sales_director", "accountant"), false);
  assert.equal(canEditChannelPlan("accountant", "accountant"), true);
  assert.equal(canEditChannelPlan("accountant", "sales_director"), false);
  assert.equal(canEditChannelPlan("sales_manager", "sales_director"), false);
});

test("canReviewPlan: perf-CEO reviews everything; accountant reviews only sales_director submissions", () => {
  assert.equal(canReviewPlan("admin", "sales_director"), true);
  assert.equal(canReviewPlan("ceo", "accountant"), true);
  assert.equal(canReviewPlan("accountant", "sales_director"), true);
  assert.equal(canReviewPlan("accountant", "accountant"), false, "accountant cannot approve their own submission");
  assert.equal(canReviewPlan("sales_director", "sales_director"), false, "director never reviews plans");
});

test("canReviseApprovedPlan: perf-CEO only", () => {
  assert.equal(canReviseApprovedPlan("admin"), true);
  assert.equal(canReviseApprovedPlan("ceo"), true);
  assert.equal(canReviseApprovedPlan("accountant"), false);
  assert.equal(canReviseApprovedPlan("sales_director"), false);
});

test("canReopenPlanAsDraft: perf-CEO, sales_director, accountant", () => {
  for (const role of ["admin", "ceo", "operations_director", "sales_director", "accountant"]) assert.equal(canReopenPlanAsDraft(role), true, role);
  for (const role of ["sales_manager", "warehouse_manager", "delivery_manager"]) assert.equal(canReopenPlanAsDraft(role), false, role);
});

test("seesAllPerformance: admin/ceo/operations_director/sales_director/accountant only", () => {
  for (const role of ["admin", "ceo", "operations_director", "sales_director", "accountant"]) assert.equal(seesAllPerformance(role), true, role);
  assert.equal(seesAllPerformance("sales_manager"), false);
});

test("canCloseMonth: perf-CEO and accountant only, never sales_director", () => {
  assert.equal(canCloseMonth("admin"), true);
  assert.equal(canCloseMonth("ceo"), true);
  assert.equal(canCloseMonth("operations_director"), true);
  assert.equal(canCloseMonth("accountant"), true);
  assert.equal(canCloseMonth("sales_director"), false);
});

test("canReviewPayments: admin/ceo/operations_director/accountant only, not sales_director", () => {
  for (const role of ["admin", "ceo", "operations_director", "accountant"]) assert.equal(canReviewPayments(role), true, role);
  assert.equal(canReviewPayments("sales_director"), false);
  assert.equal(canReviewPayments("sales_manager"), false);
});

test("canSubmitPaymentsForOthers: admin/ceo/operations_director/accountant/sales_director only", () => {
  for (const role of ["admin", "ceo", "operations_director", "accountant", "sales_director"]) assert.equal(canSubmitPaymentsForOthers(role), true, role);
  assert.equal(canSubmitPaymentsForOthers("sales_manager"), false);
});

test("seesAllPayments: the money roles only (2026-11-28, 0.13) -- the warehouse and the drivers see only their own", () => {
  for (const role of ["admin", "ceo", "operations_director", "sales_director", "accountant"]) assert.equal(seesAllPayments(role), true, role);
  for (const role of ["sales_manager", "warehouse_manager", "delivery_manager"]) assert.equal(seesAllPayments(role), false, role);
});

test("validHandoffRecipientRoles: the exact custody chain", () => {
  assert.deepEqual(validHandoffRecipientRoles("sales_manager"), ["sales_director", "ceo", "accountant"], "owner 2026-12-27: the CEO receives again");
  assert.deepEqual(validHandoffRecipientRoles("delivery_manager"), ["sales_director", "ceo", "accountant"], "plan 1.5: a driver hands delivery cash over like a rep");
  assert.deepEqual(validHandoffRecipientRoles("warehouse_manager"), []);
  assert.deepEqual(validHandoffRecipientRoles("sales_director"), ["accountant", "ceo"], "the office: accountant or CEO (2026-12-27)");
  assert.deepEqual(validHandoffRecipientRoles("ceo"), ["accountant"]);
  assert.deepEqual(validHandoffRecipientRoles("operations_director"), ["accountant", "ceo"]);
  assert.deepEqual(validHandoffRecipientRoles("accountant"), [], "the terminal role is never a sender");
  assert.deepEqual(validHandoffRecipientRoles("admin"), ["accountant", "ceo"], "owner 2026-12-19: whatever the CEO can do, admin can do");
});

test("isTerminalHandoffRole: the office, accountant or CEO", () => {
  assert.equal(isTerminalHandoffRole("accountant"), true);
  assert.equal(isTerminalHandoffRole("ceo"), true, "owner 2026-12-27: what the CEO approves is received");
});

test("canSubmitHandoffForOthers: mirrors canSubmitPaymentsForOthers", () => {
  for (const role of ["admin", "ceo", "operations_director", "accountant", "sales_director"]) assert.equal(canSubmitHandoffForOthers(role), true, role);
  assert.equal(canSubmitHandoffForOthers("sales_manager"), false);
});

test("canManageWarehouse: warehouse_manager/sales_director/ceo/operations_director/accountant/admin only", () => {
  for (const role of ["warehouse_manager", "sales_director", "ceo", "operations_director", "accountant", "admin"]) assert.equal(canManageWarehouse(role), true, role);
  assert.equal(canManageWarehouse("delivery_manager"), false);
});

test("stock count: warehouse_manager/admin/ceo/operations_director count, the accountant only views, the counter counts blind", () => {
  for (const role of ROLES) {
    const counts = ["warehouse_manager", "admin", "ceo", "operations_director"].includes(role);
    assert.equal(canCountStock(role), counts, role);
    assert.equal(canViewStockCount(role), counts || role === "accountant", role);
    assert.equal(seesStockCountExpected(role), (counts || role === "accountant") && role !== "warehouse_manager", role);
  }
});

test("payments: only admin and CEO void a counted payment; admin, CEO and the accountant read the books track", () => {
  for (const role of ROLES) {
    assert.equal(canVoidCountedPayment(role), role === "admin" || role === "ceo", role);
    assert.equal(seesPaymentBooks(role), ["admin", "ceo", "accountant"].includes(role), role);
    assert.equal(canRecordBankPayments(role), ["admin", "ceo", "accountant"].includes(role), role);
    assert.equal(canManageCashDesks(role), role === "admin" || role === "ceo", role);
    assert.equal(closesCashShortfall(role), ["sales_director", "accountant", "admin", "ceo", "operations_director"].includes(role), role);
  }
});

test("canPlanRoutes: delivery_manager/admin only", () => {
  assert.equal(canPlanRoutes("delivery_manager"), true);
  assert.equal(canPlanRoutes("admin"), true);
  assert.equal(canPlanRoutes("warehouse_manager"), false);
});

test("canDeliverOrders: delivery_manager/admin only", () => {
  assert.equal(canDeliverOrders("delivery_manager"), true);
  assert.equal(canDeliverOrders("admin"), true);
  assert.equal(canDeliverOrders("sales_director"), false);
});

test("canMarkDeliveredWithoutRoute: delivery_manager plus the office-side override roles", () => {
  for (const role of ["delivery_manager", "sales_director", "accountant", "ceo", "operations_director", "admin"]) {
    assert.equal(canMarkDeliveredWithoutRoute(role), true, role);
  }
  for (const role of ["sales_manager", "warehouse_manager"]) assert.equal(canMarkDeliveredWithoutRoute(role), false, role);
});

test("isFulfillmentRole: union of canManageWarehouse and canDeliverOrders", () => {
  for (const role of ["warehouse_manager", "sales_director", "ceo", "operations_director", "accountant", "admin", "delivery_manager"]) assert.equal(isFulfillmentRole(role), true, role);
  assert.equal(isFulfillmentRole("sales_manager"), false);
});

test("canRecordOrders: accountant/CEO/admin only", () => {
  assert.equal(canRecordOrders("accountant"), true);
  assert.equal(canRecordOrders("admin"), true);
  assert.equal(canRecordOrders("ceo"), true);
  assert.equal(canRecordOrders("operations_director"), false);
});

test("seesUnrecordedBadge: accountant/ceo/operations_director/admin only, explicitly not sales_director", () => {
  for (const role of ["accountant", "ceo", "operations_director", "admin"]) assert.equal(seesUnrecordedBadge(role), true, role);
  assert.equal(seesUnrecordedBadge("sales_director"), false);
});

test("PAYMENT_NOTIFY_ROLES: accountant only, explicitly excludes CEO/Operations Director/admin", () => {
  assert.deepEqual(PAYMENT_NOTIFY_ROLES, ["accountant"]);
});

test("seesGeneratedReports: mirrors seesFinancialExports", () => {
  for (const role of ["admin", "ceo", "operations_director", "sales_director", "accountant"]) assert.equal(seesGeneratedReports(role), true, role);
  assert.equal(seesGeneratedReports("sales_manager"), false);
});

test("seesCustomerErpData: every role sees it, except a sales_manager viewing a customer that is not his own", () => {
  for (const role of ["admin", "ceo", "operations_director", "sales_director", "accountant", "warehouse_manager", "delivery_manager"]) {
    assert.equal(seesCustomerErpData(role, false), true, role);
  }
  assert.equal(seesCustomerErpData("sales_manager", true), true, "own customer");
  assert.equal(seesCustomerErpData("sales_manager", false), false, "someone else's customer");
  assert.equal(seesCustomerErpData("sales_manager", 7), false, "only a real yes (the owner rule's boolean) opens it");
});

test("canManageBonusChallenges: admin/ceo/operations_director only", () => {
  for (const role of ["admin", "ceo", "operations_director"]) assert.equal(canManageBonusChallenges(role), true, role);
  for (const role of OTHER_ROLES("admin").filter((r) => r !== "ceo" && r !== "operations_director")) {
    assert.equal(canManageBonusChallenges(role), false, role);
  }
});

test("canApproveBonusRewards: mirrors canReviewPayments", () => {
  for (const role of ROLES) assert.equal(canApproveBonusRewards(role), canReviewPayments(role), role);
});

test("canRecordBonusPayouts: accountant/admin only (the CEO records orders, not payouts)", () => {
  for (const role of ROLES) assert.equal(canRecordBonusPayouts(role), role === "accountant" || role === "admin", role);
});

test("tasks: management creates, sales director only for sales managers, CEO-level for anyone", async () => {
  const { canCreateTasks, seesAllTasks, taskAssigneeRoles } = await import("../src/shared/roles.js");
  for (const role of ["admin", "ceo", "operations_director", "sales_director", "accountant"]) assert.equal(canCreateTasks(role), true, role);
  for (const role of ["sales_manager", "warehouse_manager", "delivery_manager"]) assert.equal(canCreateTasks(role), false, role);
  assert.deepEqual(taskAssigneeRoles("sales_director"), ["sales_manager"]);
  // the accountant / financial director: requests (Խնդրանք) to the sales director only (owner, 2026-10-27)
  assert.deepEqual(taskAssigneeRoles("accountant"), ["sales_director"]);
  assert.equal(taskAssigneeRoles("ceo"), null);
  assert.deepEqual(taskAssigneeRoles("sales_manager"), []);
  assert.equal(seesAllTasks("ceo"), true);
  assert.equal(seesAllTasks("sales_director"), false);
});

test("tasks: admin and CEO give tasks to anyone; the others follow Staff 'reports to' (owner, 2026-10-28)", async () => {
  const { tasksAnyone } = await import("../src/shared/roles.js");
  for (const role of ROLES) assert.equal(tasksAnyone(role), role === "admin" || role === "ceo", role);
});

test("KAD OS link: campaigns for admin/ceo/sales_director, perks + account links for admin/ceo", async () => {
  const { canManageCampaigns, canManageAppOrders } = await import("../src/shared/roles.js");
  for (const role of ROLES) {
    assert.equal(canManageCampaigns(role), ["admin", "ceo", "sales_director"].includes(role), role);
    assert.equal(canManageAppOrders(role), ["admin", "ceo"].includes(role), role);
  }
});

test("canEditCustomerPotential: management any customer, a sales manager only their own", async () => {
  const { canEditCustomerPotential } = await import("../src/shared/roles.js");
  assert.equal(canEditCustomerPotential({ id: 1, role: "sales_director" }, false), true);
  assert.equal(canEditCustomerPotential({ id: 9, role: "sales_manager" }, true), true);
  assert.equal(canEditCustomerPotential({ id: 8, role: "sales_manager" }, false), false);
  assert.equal(canEditCustomerPotential({ id: 9, role: "sales_manager" }, null), false);
  assert.equal(canEditCustomerPotential({ id: 9, role: "accountant" }, true), false);
});

test("canApproveCompetitorBrands: admin and CEO only", async () => {
  const { canApproveCompetitorBrands } = await import("../src/shared/roles.js");
  for (const [role, yes] of [["admin", true], ["ceo", true], ["sales_director", false], ["sales_manager", false], ["accountant", false]]) assert.equal(canApproveCompetitorBrands(role), yes, role);
});

// Owner, 2026-12-19: "ALWAYS admin is top. So what can do ceo, can also do admin." Every rule of a role that lets the CEO do something
// lets admin do it too: every exported function of one role, every approval list. A new rule that forgets admin fails here.
test("admin can do everything the CEO can", async () => {
  const roles = await import("../src/shared/roles.js");
  for (const [name, fn] of Object.entries(roles)) {
    if (typeof fn !== "function" || fn.length !== 1) continue;
    let ceo;
    let admin;
    try {
      ceo = fn("ceo");
      admin = fn("admin");
    } catch {
      continue;
    }
    if (ceo === true) assert.equal(admin, true, `${name}: the CEO may, so admin must`);
    if (Array.isArray(ceo)) for (const v of ceo) assert.ok(Array.isArray(admin) && admin.includes(v), `${name}: admin must get everything the CEO gets (${v})`);
  }
  for (const [key, a] of Object.entries(roles.APPROVALS)) if (a.roles.includes("ceo")) assert.ok(a.roles.includes("admin"), `APPROVALS.${key}: the CEO approves, so admin must`);
});

test("canSortOutChannels: admin, CEO and sales director (plan D1a, owner 2026-12-22)", async () => {
  const { canSortOutChannels } = await import("../src/shared/roles.js");
  for (const role of ROLES) assert.equal(canSortOutChannels(role), ["admin", "ceo", "sales_director"].includes(role), role);
});

test("canArrangeChannels: admin, CEO, sales director and accountant; canBackdateChannelMove: admin, CEO, sales director (plan D1b, owner 2026-12-23)", async () => {
  const { canArrangeChannels, canBackdateChannelMove } = await import("../src/shared/roles.js");
  for (const role of ROLES) {
    assert.equal(canArrangeChannels(role), ["admin", "ceo", "sales_director", "accountant"].includes(role), role);
    assert.equal(canBackdateChannelMove(role), ["admin", "ceo", "sales_director"].includes(role), role);
  }
});

test("endsBlockingChannelRow: admin, CEO and accountant, the roles that manage Staff (owner 2026-12-22)", async () => {
  const { endsBlockingChannelRow, canManageStaff } = await import("../src/shared/roles.js");
  for (const role of ROLES) {
    assert.equal(endsBlockingChannelRow(role), ["admin", "ceo", "accountant"].includes(role), role);
    assert.equal(endsBlockingChannelRow(role), canManageStaff(role), `${role}: screen and server agree`);
  }
});
