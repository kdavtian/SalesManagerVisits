// Part of the `api` object of ../api.js (docs/architecture-roadmap.md, step 8): joined back there with ...fieldApi.
import { json, request, stripCompetitorIds } from "./core.js";

export const fieldApi = {
  reportFarAttempt: (data) => json("/checkins/far-attempt", "POST", data),
  // competitor brands of the check-in shelf (owner, 2026-11-19): the list, a rep's new brand, admin / CEO decisions
  getCompetitorBrands: () => request("/competitor-brands"),
  addCompetitorBrand: (name) => json("/competitor-brands", "POST", { name }),
  getCompetitorPrices: (key) => request(`/competitor-brands/${encodeURIComponent(key)}/prices`),
  approveCompetitorBrand: (id) => json(`/competitor-brands/${id}/approve`, "POST", {}),
  denyCompetitorBrand: (id, reason) => json(`/competitor-brands/${id}/deny`, "POST", { reason }),
  // opts.saveTimeoutMs: the offline queue's longer limit for a background send (core.js SAVE_TIMEOUT_MS)
  createCheckin: (formData, opts = {}) =>
    request("/checkins", { ...opts, method: "POST", body: formData }),
  // the shop's shelf page (owner, 2026-12-13): the latest shelf check, or one of the earlier ones (checkinId)
  getShelf: (customerId, checkinId = null) => request(`/shelf/${customerId}${checkinId ? `?checkin=${checkinId}` : ""}`),
  getDeliverableOrders: (customerId) => request(`/checkins/deliverable-orders?customer_id=${customerId}`),
  listCheckins: (params = {}, options = {}) => {
    const qs = new URLSearchParams(params).toString();
    return request(`/checkins${qs ? `?${qs}` : ""}`, options);
  },
  checkinPhotoByIdUrl: (photoId) => `/api/checkins/photos/${photoId}`,
  voiceNoteAudioUrl: (noteId) => `/api/checkins/voice-notes/${noteId}/audio`,
  checkinPhotoThumbUrl: (photoId) => `/api/checkins/photos/${photoId}?size=thumb`,
  deleteCheckinPhotoById: (photoId) => request(`/checkins/photos/${photoId}`, { method: "DELETE" }),
  fuelReport: (month, retry = false) => request(`/fuel/report?month=${month}${retry ? "&retry=1" : ""}`),
  fuelSettings: (month) => request(`/fuel/settings?month=${month}`),
  setFuelUser: (id, data) => json(`/fuel/settings/users/${id}`, "PUT", data),
  setFuelPrice: (month, price) => json(`/fuel/prices/${month}`, "PUT", { price_amd_per_l: price }),
  setFuelOverride: (data) => json("/fuel/overrides", "PUT", data),
  postLocation: (lat, lng) => json("/locations", "POST", { lat, lng }),
  getTeamLocations: () => request("/locations"),
  getMyDay: () => request("/visit-plans/my-day"),
  getMyVisitPlan: async (date, userId) => {
    const params = new URLSearchParams();
    if (date) params.set("date", date);
    if (userId) params.set("user_id", userId);
    const qs = params.toString();
    const plan = await request(`/visit-plans/mine${qs ? `?${qs}` : ""}`);
    if (!plan || !Array.isArray(plan.customer_ids)) return plan;
    return { ...plan, customer_ids: stripCompetitorIds(plan.customer_ids) };
  },
  saveVisitPlan: (date, customerIds, userId) =>
    json("/visit-plans", "POST", { date, customer_ids: stripCompetitorIds(customerIds), user_id: userId }),
  getPendingVisitPlans: () => request("/visit-plans/pending"),
  getTeamTodayVisitPlans: () => request("/visit-plans/team-today"),
  reviewVisitPlan: (id, action, reason) => json(`/visit-plans/${id}`, "PATCH", { action, reason }),
  getVisitPlanRules: (userId) => request(`/visit-plans/rules${userId ? `?user_id=${userId}` : ""}`),
  // planChannel: "" = save the main plan, "SM B2B" = that channel's own plan (the person's other plans stay as they are);
  // undefined = save the sent lists only (the Map's quick planner sends areas; customerIds undefined keeps the day's customers)
  saveVisitPlanRule: (dayOfWeek, areas, userId, customerIds, planChannel) =>
    json(`/visit-plans/rules/${dayOfWeek}`, "PUT", { areas, user_id: userId, customer_ids: stripCompetitorIds(customerIds), ...(planChannel === undefined ? {} : { plan_channel: planChannel }) }),
  listRoutePlanSuggestions: () => request("/route-plan-suggestions"),
  analyzeRoutePlans: () => json("/route-plan-suggestions/analyze", "POST", {}),
  acceptRoutePlanSuggestion: (id) => json(`/route-plan-suggestions/${id}/accept`, "POST", {}),
  dismissRoutePlanSuggestion: (id) => json(`/route-plan-suggestions/${id}/dismiss`, "POST", {}),
  acceptAllRoutePlanSuggestions: () => json("/route-plan-suggestions/accept-all", "POST", {}),
  listRoutePlanSets: () => request("/route-plan-sets"),
  autoRoutePlanSet: (data) => json("/route-plan-sets/auto", "POST", data),
  snapshotRoutePlanSet: (name) => json("/route-plan-sets/snapshot", "POST", { name }),
  getRoutePlanSet: (id) => request(`/route-plan-sets/${id}`),
  updateRoutePlanSet: (id, data) => json(`/route-plan-sets/${id}`, "PATCH", data),
  setRoutePlanSetRep: (id, userId, days, scope) => json(`/route-plan-sets/${id}/reps/${userId}`, "PUT", scope === undefined ? { days } : { days, scope }),
  duplicateRoutePlanSet: (id, name) => json(`/route-plan-sets/${id}/duplicate`, "POST", { name }),
  activateRoutePlanSet: (id, previousName) => json(`/route-plan-sets/${id}/activate`, "POST", { previous_name: previousName }),
  deleteRoutePlanSet: (id) => request(`/route-plan-sets/${id}`, { method: "DELETE" }),
  getRoutePlansOverview: () => request("/visit-plans/rules/overview"),
  // scope: "" = the main plan, "SM B2B" = that channel's separate plan; undefined = every customer of the person
  getRoutePlanCustomers: (userId, scope) => {
    const qs = [userId ? `user_id=${userId}` : "", scope === undefined ? "" : `scope=${encodeURIComponent(scope)}`].filter(Boolean).join("&");
    return request(`/visit-plans/rules/customers${qs ? `?${qs}` : ""}`);
  },
  getMyRoutePlans: (userId) => request(`/visit-plans/rules/plans${userId ? `?user_id=${userId}` : ""}`),
  listRouteDistribution: () => request("/route-distribution"),
  lookupRouteDistribution: (region, subregion) => {
    const qs = new URLSearchParams({ region, ...(subregion ? { subregion } : {}) }).toString();
    return request(`/route-distribution/lookup?${qs}`);
  },
  bulkRouteDistribution: (items) => json("/route-distribution/bulk", "PUT", { items }),
  createRouteDistribution: (data) => json("/route-distribution", "POST", data),
  updateRouteDistribution: (id, data) => json(`/route-distribution/${id}`, "PATCH", data),
  deleteRouteDistribution: (id) => request(`/route-distribution/${id}`, { method: "DELETE" }),
  getOpenVisit: (customerId) => request(`/checkins/open?customer_id=${customerId}`),
  endVisit: (checkinId) => request(`/checkins/${checkinId}/end`, { method: "POST" }),
};
