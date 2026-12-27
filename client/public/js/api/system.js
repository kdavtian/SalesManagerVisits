// Part of the `api` object of ../api.js (docs/architecture-roadmap.md, step 8): joined back there with ...systemApi.
import { rememberCategoryNames } from "../cashCategoryNames.js";
import { APP_VERSION } from "../version.js";
import { getCsrfToken, json, request } from "./core.js";

export const systemApi = {
  // staff birthdays (team/routes/birthdays.js): who has a birthday today, and a colleague's one-tap wish
  getBirthdaysToday: () => request("/birthdays/today", { fresh: true }),
  wishBirthday: (staffId) => json(`/birthdays/${staffId}/wish`, "POST", {}),
  // usage analytics: the app's batch of screens / taps (answers { enabled }) and the admin's report (system/usageAnalytics.js)
  postUsageEvents: (events) => json("/usage/events", "POST", { events }),
  getAudit: (params) => request(`/audit?${new URLSearchParams(params)}`),
  getAuditPeople: () => request("/audit/people"),
  getUsageReport: (days) => request(`/usage/report?days=${days}`),
  login: (email, password) => json("/auth/login", "POST", { email, password }),
  logout: () => request("/auth/logout", { method: "POST" }),
  me: () => request("/me"),
  setHomeTileOrder: (order) => json("/me/home-order", "PUT", { order }),
  // pinned screens (shared/screens.js; server: system/routes/auth.js)
  getPins: () => request("/me/pins", { fresh: true }),
  savePins: (pins) => json("/me/pins", "PUT", { pins }),
  // tap-to-screen timings (kit/navTiming.js -> system/navTimings.js): a keepalive fetch, so a batch sent while the app goes to the
  // background still arrives; it never waits for or reports an error
  postNavTimings: (items, device) => {
    const csrfToken = getCsrfToken();
    return fetch("/api/perf/nav", {
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: { "Content-Type": "application/json", ...(csrfToken ? { "X-CSRF-Token": csrfToken } : {}) },
      body: JSON.stringify({ items, device }),
    }).catch(() => {});
  },
  getSlowScreens: (days = 7) => request(`/perf/slow-screens?days=${days}`, { fresh: true }),
  // a person's desktop table settings (columns, their order, fit-to-content), the same on every computer (server/src/system/routes/tablePrefs.js)
  getTablePrefs: () => request("/table-prefs", { fresh: true }),
  saveTablePrefs: (page, config) => json(`/table-prefs/${encodeURIComponent(page)}`, "PUT", { config }),
  resetTablePrefs: (page) => request(`/table-prefs/${encodeURIComponent(page)}`, { method: "DELETE" }),
  // Backs app.js's periodic (every-60s) badge poll -- one request for all
  // seven Home-tab/nav counts instead of seven separate ones. Event-driven
  // refreshes right after a specific action still use each badge's own
  // single-purpose endpoint below (getOrdersPendingCount etc.), unchanged.
  getBadgeCounts: () => request("/badges"),
  // the request card (system/routes/requests.js): everything waiting that I may decide, and one request in full
  listRequests: () => request("/requests", { fresh: true }),
  getRequest: (kind, id) => request(`/requests/${kind}/${id}`, { fresh: true }),
  // Settings > Excel sync (server/src/erp/excelSwitches.js): the switches, and turning one on or off ({ on, confirm_risk? })
  excelSyncSwitches: () => request("/settings/excel-sync", { fresh: true }),
  setExcelSyncSwitch: (key, data) => json(`/settings/excel-sync/${key}`, "PUT", data),
  // Excel stopped for good (plan X1, server/src/erp/excelStopped.js): the setting ({ excel_stopped, last_sync_at }) and stop / restart
  excelStopped: () => request("/excel-stopped", { fresh: true }),
  setExcelStopped: (stopped) => json("/excel-stopped", "PUT", { stopped }),
  // the one-off review of the last deliveries before the stop (server/src/orders/excelStopReview.js)
  excelStopReview: () => request("/excel-stopped/review", { fresh: true }),
  decideExcelStopReview: (orderId, decision) => json(`/excel-stopped/review/${orderId}`, "POST", { decision }),
  decideExcelStopReturn: (returnId, decision) => json(`/excel-stopped/review/return/${returnId}`, "POST", { decision }),
  // the differences sheet of one switch (server/src/erp/excelDifferences.js): the records where the app and Excel differ, and Excel's
  // value taken for single records ({ ids })
  excelDifferences: (key, { limit, offset }) => request(`/settings/excel-sync/${key}/differences?limit=${limit}&offset=${offset}`, { fresh: true }),
  takeExcelValues: (key, ids) => json(`/settings/excel-sync/${key}/take-excel`, "POST", { ids }),
  // products whose prices are set in the app (an approved price proposal, plan step B6): follow Excel's price sync again
  handBackPricesToExcel: (ids) => json("/settings/excel-sync/product_prices/hand-back", "POST", { ids }),
  // the company cost model (server/src/products/costModelStore.js): the rates behind every landing cost, net cost and margin; a save takes
  // { patch, version } (admin, CEO, accountant); the history lists who changed which value
  getCostModel: () => request("/settings/cost-model", { fresh: true }),
  saveCostModel: (data) => json("/settings/cost-model", "PUT", data),
  costModelHistory: () => request("/settings/cost-model/history", { fresh: true }),
  // "Landed cost from purchases" (plan step C2; server products/routes/landingFromPurchases.js): the switch and what the cost ledger holds
  getLandingFromPurchases: () => request("/settings/landing-from-purchases", { fresh: true }),
  setLandingFromPurchases: (on) => json("/settings/landing-from-purchases", "PUT", { on }),
  // the overhead items measured from the cash ledger every month (server/src/products/overheadFromLedger.js; admin, CEO, accountant)
  getCostOverhead: () => request("/settings/cost-model/overhead", { fresh: true }).then(rememberCategoryNames),
  recalcCostOverhead: () => json("/settings/cost-model/overhead/recalculate", "POST", {}),
  freezeCostItem: (itemId, frozen) => json(`/settings/cost-model/overhead/items/${encodeURIComponent(itemId)}/freeze`, "PUT", { frozen }),
  confirmCostProposal: (id) => json(`/settings/cost-model/overhead/proposals/${Number(id)}/confirm`, "POST", {}),
  rejectCostProposal: (id) => json(`/settings/cost-model/overhead/proposals/${Number(id)}/reject`, "POST", {}),
  getSettings: () => request("/settings"),
  updateSettings: async (data) => {
    const result = await json("/settings", "PATCH", data);
    // Admin settings change what Home / the sidebar show: drop stale screens.
    window.dispatchEvent(new Event("app-preferences-changed"));
    return result;
  },
  // Unauthenticated on purpose -- see routes/lockdown.js.
  getLockdownStatus: () => request("/lockdown"),
  engageLockdown: () => json("/lockdown/engage", "POST", {}),
  liftLockdown: () => json("/lockdown/lift", "POST", {}),
  changeMyPassword: (currentPassword, newPassword) =>
    json("/me/password", "PATCH", { current_password: currentPassword, new_password: newPassword }),
  logoutOtherSessions: () => request("/me/logout-other-sessions", { method: "POST" }),
  uploadMyAvatar: (formData) => request("/me/avatar", { method: "POST", body: formData }),
  deleteMyAvatar: () => request("/me/avatar", { method: "DELETE" }),
  saveMySignature: (blob) => {
    const form = new FormData();
    form.set("signature", blob, "signature.png");
    return request("/me/signature", { method: "POST", body: form });
  },
  mySignatureUrl: () => `/api/me/signature?t=${Date.now()}`,
  myAvatarUrl: () => `/api/me/avatar?t=${Date.now()}`,
  // Excel file of a table the client already holds (Sales / Payments export).
  buildXlsx: async (payload) => {
    const res = await fetch("/api/table-export/xlsx", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-App-Version": APP_VERSION, ...(getCsrfToken() ? { "X-CSRF-Token": getCsrfToken() } : {}) },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => null);
      throw new Error(err?.error || `HTTP ${res.status}`);
    }
    return res.blob();
  },
  getCompanyProfile: () => request("/company-profile"),
  updateCompanyProfile: (data) => json("/company-profile", "PATCH", data),
  updateMyProfile: (data) => json("/me/profile", "PATCH", data),
  getAdminCounts: () => request("/settings/admin-counts", { fresh: true }),
  getVapidPublicKey: () => request("/push/vapid-public-key"),
  subscribePush: (subscription) => json("/push", "POST", subscription),
  unsubscribePush: (endpoint) => json("/push", "DELETE", { endpoint }),
  getMyNotificationSettings: () => request("/notification-settings/mine"),
  setMyNotificationSetting: (notification_type, enabled) =>
    json("/notification-settings/mine", "PUT", { notification_type, enabled }),
  clearMyNotificationOverride: (type) => request(`/notification-settings/mine/${type}`, { method: "DELETE" }),
  getNotificationDefaults: () => request("/notification-settings"),
  setNotificationDefault: (role, notification_type, enabled) =>
    json("/notification-settings", "PUT", { role, notification_type, enabled }),
  listNotifications: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request(`/notifications${qs ? `?${qs}` : ""}`);
  },
  getUnreadNotificationCount: () => request("/notifications/unread-count"),
  getNotificationDeliveryLog: () => request("/notifications/delivery-log"),
  markNotificationRead: (id) => request(`/notifications/${id}/read`, { method: "PATCH" }),
  markAllNotificationsRead: () => request("/notifications/read-all", { method: "PATCH" }),
  // Admin data-quality dashboard (see server/src/system/routes/dataQuality.js) --
  // admin-only server-side already.
  getDataQuality: () => request("/data-quality"),
  getSystemHealth: () => request("/system-health"),
  // Frontend error monitoring (see errorMonitoring.js) -- fire-and-forget,
  // the caller there never awaits or surfaces a failure from this.
  reportClientError: (report) => json("/client-errors", "POST", { ...report, user_agent: navigator.userAgent }),
  getClientErrorLog: (limit = 100) => request(`/client-errors?limit=${limit}`),
};
