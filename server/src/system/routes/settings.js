import { Router } from "express";
import { getAutoRoutePlanEnabled, setAutoRoutePlanEnabled } from "../../field/autoRoutePlan.js";
import { getAccountantDirectApproval, setAccountantDirectApproval } from "../../money/cashRoute.js";
import { getOrderConfirmTelegram, setOrderConfirmTelegram } from "../../orders/orderGroupPost.js";
import { getUsageEnabled, setUsageEnabled } from "../usageAnalytics.js";
import bcrypt from "bcryptjs";
import { requireAuth, requireAdmin } from "../../middleware/auth.js";
import {
  getCheckinRadiusMeters,
  getCheckinAllowanceEnabled,
  setCheckinAllowanceEnabled,
  setCheckinRadiusMeters,
  getDefaultVisitFrequencyDays,
  setDefaultVisitFrequencyDays,
  getIncentiveMessage,
  setIncentiveMessage,
  getQuickActionVisibility,
  setQuickActionVisibility,
  getCalculatorPinHash,
  setCalculatorPinHash,
  getCalculatorModeEnabled,
  setCalculatorModeEnabled,
} from "../../shared/settings.js";
import { getBonusesEnabled, setBonusesEnabled } from "../../bonus/bonusSettings.js";
import { getAskKadSettings, setAskKadEnabled, setAskKadMonthlyCapUsd } from "../../team/askKad/settings.js";
import { getAiCheckSettings, setAiCheckEnabled, setAiCheckMonthlyCapUsd, isAiConfigured } from "../../customers/aiBlankCheck.js";
import { syncProductsAndWholesaleCustomersToPlatform } from "../../erp/platformSync.js";
import { getTierPricesFromExcel, tierPriceDifferences } from "../../products/tierFromExcel.js";
import { setExcelSwitch } from "../../erp/excelSwitches.js";
import { setCostModel } from "../../products/costModelStore.js";
import { getLandingSettings, setLandingSetting, setLandingRates, landingRateDefaults, displayRates, applyLandingCosts, retailDifferences } from "../../products/landingCalc.js";
import { ensureCurrentRound, ensureOnceRound } from "../../bonus/bonusChallengeRounds.js";
import { ROLES, canPauseErpSync } from "../../shared/roles.js";
import { inTransaction, pool } from "../../db/pool.js";
import { buildAdminCounts } from "../adminCounts.js";
import { getPlanSkipRecentVisitDays, setPlanSkipRecentVisitDays } from "../../utils/planSkipRecent.js";
import { excelStopped } from "../../erp/excelStopped.js";
import {
  getDemandSettings, setDemandSettings, DEMAND_LEAD_TIME_RANGE, DEMAND_SERVICE_LEVEL_RANGE, DEMAND_COVER_DAYS_RANGE,
  getTruckSettings, setTruckSettings, TRUCK_CAPACITY_RANGE, TRUCK_PALLET_RANGE, TRUCK_HINT_RANGE,
} from "../../products/demandSettings.js";
import { getDocumentTexts, setDocumentTexts, DOCUMENT_TEXT_DEFAULTS, getVisitFrequencyByType, setVisitFrequencyByType, recomputeDefaultVisitFrequencies } from "../../shared/documentTexts.js";

export const settingsRouter = Router();

settingsRouter.use(requireAuth);

settingsRouter.get("/", async (req, res) => {
  const [
    checkinRadiusMeters,
    checkinAllowanceEnabled,
    defaultVisitFrequencyDays,
    planSkipRecentVisitDays,
    incentiveMessage,
    quickActionVisibility,
    calculatorPinHash,
    calculatorModeEnabled,
    bonusesEnabled,
    askKad,
    aiCheck,
    landing,
    documentTexts,
    visitFrequencyByType,
    autoRoutePlan,
    accountantDirectApproval,
    orderConfirmTelegram,
    usageAnalytics,
    demandSettings,
    truckSettings,
  ] = await Promise.all([
    getCheckinRadiusMeters(),
    getCheckinAllowanceEnabled(),
    getDefaultVisitFrequencyDays(),
    getPlanSkipRecentVisitDays(),
    getIncentiveMessage(),
    getQuickActionVisibility(),
    getCalculatorPinHash(),
    getCalculatorModeEnabled(),
    getBonusesEnabled(),
    getAskKadSettings(),
    getAiCheckSettings(),
    getLandingSettings(),
    getDocumentTexts(),
    getVisitFrequencyByType(),
    getAutoRoutePlanEnabled(),
    getAccountantDirectApproval(),
    getOrderConfirmTelegram(),
    getUsageEnabled(),
    getDemandSettings(),
    getTruckSettings(),
  ]);
  res.json({
    checkin_radius_meters: checkinRadiusMeters,
    checkin_allowance_enabled: checkinAllowanceEnabled,
    default_visit_frequency_days: defaultVisitFrequencyDays,
    plan_skip_recent_visit_days: planSkipRecentVisitDays,
    // the demand model's knobs (products/demandSettings.js): the supplier lead time in days and the service level in percent
    demand_lead_time_days: demandSettings.leadTimeDays,
    demand_cover_days: demandSettings.coverDays,
    demand_service_level_pct: demandSettings.serviceLevelPct,
    // Fill the truck on the purchase suggestion cards (products/demandSettings.js getTruckSettings, migration 243)
    truck_fill_enabled: truckSettings.enabled,
    truck_capacity_kg: truckSettings.capacityKg,
    truck_pallet_kg: truckSettings.palletKg,
    truck_hint_below_pct: truckSettings.hintBelowPct,
    // a new customer joins its rep's route plan on the day that holds its area (field/autoRoutePlan.js, ON by default)
    auto_route_plan_new_customers: autoRoutePlan,
    // one route for cash (money/cashRoute.js, OFF by default): ON = the accountant may again approve cash that was never handed over
    accountant_direct_approval: accountantDirectApproval,
    // a confirmed order's details go to the accounting Telegram group (orders/orderGroupPost.js, ON by default)
    order_confirm_telegram: orderConfirmTelegram,
    // usage analytics switch (system/usageAnalytics.js, OFF by default): the admin turns it on in Settings
    usage_analytics_enabled: usageAnalytics,
    incentive_message: incentiveMessage,
    // Read by every role (the dashboard needs its own row to decide which
    // tiles to render); only an admin can PATCH it, same as every other
    // app_settings field here.
    quick_action_visibility: quickActionVisibility,
    // Never the actual PIN or its hash -- same write-only shape as a
    // password field. This just tells Settings whether to say "custom
    // code set" or "using the default code" next to the input.
    calculator_pin_is_custom: calculatorPinHash != null,
    calculator_mode_enabled: calculatorModeEnabled,
    // Read-only here -- the flag is only ever written via the Bonuses
    // admin work (a later step, not this settings PATCH). Every role
    // reads it: the dashboard needs it to decide whether to show the
    // Bonuses quick action/entry point at all (docs/bonuses-design.md).
    bonuses_enabled: bonusesEnabled,
    // Ask KAD (the admin's AI analyst): On/Off and the monthly spending cap in USD.
    ask_kad_enabled: askKad.enabled,
    ask_kad_monthly_cap_usd: askKad.capUsd,
    // AI check of photographed order blanks (OFF by default): the switch, the monthly spending cap in USD, and whether the server has an AI key at all.
    ai_blank_check_enabled: aiCheck.enabled,
    ai_blank_check_monthly_cap_usd: aiCheck.capUsd,
    ai_blank_check_configured: isAiConfigured(),
    // Landing cost calculated from the pack USD price (landingCalc.js) and Retail price taken from Excel.
    landing_calc_enabled: landing.enabled,
    landing_usd_rate: landing.rate,
    // Freight, declared transport, customs, ecology, excise, import VAT, clearance: the values in use and the built-in ones.
    landing_rates: displayRates(landing.rates),
    landing_rate_defaults: landingRateDefaults(),
    retail_from_excel: landing.retailFromExcel,
    // Base + Bronze / Silver / Gold prices from Excel (tierFromExcel.js): on = every upload writes them, off = the app is the source.
    tier_prices_from_excel: await getTierPricesFromExcel(),
    // What the customer reads before signing and the warning on every blank (documentTexts.js), and the built-in ones for "Reset".
    document_texts: documentTexts,
    document_text_defaults: DOCUMENT_TEXT_DEFAULTS,
    // Default visit frequency per customer type; null = no default for that type (the general default applies).
    visit_frequency_by_type: visitFrequencyByType,
  });
});

// The two price difference lists open from Settings > Excel sync, which admin and CEO use (erp/routes/excelSwitches.js).
const requireExcelSyncManager = (req, res, next) => (canPauseErpSync(req.user.role) ? next() : res.status(403).json({ error: "Not allowed" }));

// The numbers next to the Administration categories in Settings (what is waiting for this user).
settingsRouter.get("/admin-counts", async (req, res) => res.json(await buildAdminCounts(req.user)));

// What switching "Retail price from Excel" on would change: the app's retail next to the workbook's, per product.
settingsRouter.get("/retail-differences", requireExcelSyncManager, async (req, res) => res.json({ products: await retailDifferences() }));

// Where the app's base / Bronze / Silver / Gold prices differ from Excel's, per product (shown before "Tier prices from Excel" is turned off).
settingsRouter.get("/tier-price-differences", requireExcelSyncManager, async (req, res) => res.json({ products: await tierPriceDifferences() }));

settingsRouter.patch("/", requireAdmin, async (req, res) => {
  // Excel stopped (plan Phase X): turning an Excel price switch on would apply Excel's old stored prices -- refused before anything is saved
  if ((req.body?.retail_from_excel === true || req.body?.tier_prices_from_excel === true) && (await excelStopped())) {
    return res.status(409).json({ error: "Excel is marked stopped: its values are old. Undo \"Excel stopped\" in Settings first if Excel is back.", code: "excel_stopped" });
  }
  const result = {};

  if (req.body?.checkin_radius_meters !== undefined) {
    const meters = Number(req.body.checkin_radius_meters);
    if (!Number.isFinite(meters) || meters < 10 || meters > 5000) {
      return res.status(400).json({ error: "checkin_radius_meters must be between 10 and 5000" });
    }
    result.checkin_radius_meters = await setCheckinRadiusMeters(Math.round(meters));
  }

  if (req.body?.checkin_allowance_enabled !== undefined) {
    if (typeof req.body.checkin_allowance_enabled !== "boolean") {
      return res.status(400).json({ error: "checkin_allowance_enabled must be a boolean" });
    }
    result.checkin_allowance_enabled = await setCheckinAllowanceEnabled(req.body.checkin_allowance_enabled);
  }

  if (req.body?.default_visit_frequency_days !== undefined) {
    const days = Number(req.body.default_visit_frequency_days);
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      return res.status(400).json({ error: "default_visit_frequency_days must be between 1 and 365" });
    }
    result.default_visit_frequency_days = await setDefaultVisitFrequencyDays(Math.round(days));
    await recomputeDefaultVisitFrequencies(); // customers that follow the defaults move with it
  }

  if (req.body?.document_texts !== undefined) {
    if (typeof req.body.document_texts !== "object" || req.body.document_texts === null) return res.status(400).json({ error: "document_texts must be an object" });
    result.document_texts = await setDocumentTexts(req.body.document_texts);
  }

  if (req.body?.visit_frequency_by_type !== undefined) {
    if (typeof req.body.visit_frequency_by_type !== "object" || req.body.visit_frequency_by_type === null) return res.status(400).json({ error: "visit_frequency_by_type must be an object" });
    try {
      result.visit_frequency_by_type = await setVisitFrequencyByType(req.body.visit_frequency_by_type);
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ error: err.message });
      throw err;
    }
  }

  if (req.body?.plan_skip_recent_visit_days !== undefined) {
    const days = Number(req.body.plan_skip_recent_visit_days);
    if (!Number.isFinite(days) || days < 0 || days > 60) {
      return res.status(400).json({ error: "plan_skip_recent_visit_days must be between 0 and 60" });
    }
    result.plan_skip_recent_visit_days = await setPlanSkipRecentVisitDays(Math.round(days));
  }

  if (req.body?.demand_lead_time_days !== undefined || req.body?.demand_service_level_pct !== undefined || req.body?.demand_cover_days !== undefined) {
    const lead = req.body.demand_lead_time_days === undefined ? null : Number(req.body.demand_lead_time_days);
    const level = req.body.demand_service_level_pct === undefined ? null : Number(req.body.demand_service_level_pct);
    const cover = req.body.demand_cover_days === undefined ? null : Number(req.body.demand_cover_days);
    if (cover !== null && !(Number.isInteger(cover) && cover >= DEMAND_COVER_DAYS_RANGE[0] && cover <= DEMAND_COVER_DAYS_RANGE[1])) {
      return res.status(400).json({ error: `demand_cover_days must be a whole number between ${DEMAND_COVER_DAYS_RANGE[0]} and ${DEMAND_COVER_DAYS_RANGE[1]}` });
    }
    if (lead !== null && !(Number.isInteger(lead) && lead >= DEMAND_LEAD_TIME_RANGE[0] && lead <= DEMAND_LEAD_TIME_RANGE[1])) {
      return res.status(400).json({ error: `demand_lead_time_days must be a whole number between ${DEMAND_LEAD_TIME_RANGE[0]} and ${DEMAND_LEAD_TIME_RANGE[1]}` });
    }
    if (level !== null && !(Number.isInteger(level) && level >= DEMAND_SERVICE_LEVEL_RANGE[0] && level <= DEMAND_SERVICE_LEVEL_RANGE[1])) {
      return res.status(400).json({ error: `demand_service_level_pct must be a whole number between ${DEMAND_SERVICE_LEVEL_RANGE[0]} and ${DEMAND_SERVICE_LEVEL_RANGE[1]}` });
    }
    const saved = await setDemandSettings({ leadTimeDays: lead, serviceLevelPct: level, coverDays: cover });
    result.demand_lead_time_days = saved.leadTimeDays;
    result.demand_cover_days = saved.coverDays;
    result.demand_service_level_pct = saved.serviceLevelPct;
  }

  const truckKeys = ["truck_fill_enabled", "truck_capacity_kg", "truck_pallet_kg", "truck_hint_below_pct"];
  if (truckKeys.some((k) => req.body?.[k] !== undefined)) {
    const b = req.body;
    if (b.truck_fill_enabled !== undefined && typeof b.truck_fill_enabled !== "boolean") {
      return res.status(400).json({ error: "truck_fill_enabled must be a boolean" });
    }
    const whole = (key, [min, max]) => {
      if (b[key] === undefined || b[key] === null) return { value: null };
      // a number or a number written as text; never true / "" (which Number() would read as 1 / 0; review 2026-12-10)
      const raw = b[key];
      const n = typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "") ? Number(raw) : NaN;
      return Number.isInteger(n) && n >= min && n <= max ? { value: n } : { error: `${key} must be a whole number between ${min} and ${max}` };
    };
    const capacity = whole("truck_capacity_kg", TRUCK_CAPACITY_RANGE);
    const pallet = whole("truck_pallet_kg", TRUCK_PALLET_RANGE);
    const hint = whole("truck_hint_below_pct", TRUCK_HINT_RANGE);
    const bad = capacity.error ?? pallet.error ?? hint.error;
    if (bad) return res.status(400).json({ error: bad });
    const saved = await setTruckSettings({ enabled: b.truck_fill_enabled, capacityKg: capacity.value, palletKg: pallet.value, hintBelowPct: hint.value });
    result.truck_fill_enabled = saved.enabled;
    result.truck_capacity_kg = saved.capacityKg;
    result.truck_pallet_kg = saved.palletKg;
    result.truck_hint_below_pct = saved.hintBelowPct;
  }

  if (req.body?.incentive_message !== undefined) {
    const message = String(req.body.incentive_message).trim();
    if (message.length > 200) {
      return res.status(400).json({ error: "incentive_message must be 200 characters or fewer" });
    }
    // Empty string resets to the built-in default (stored as NULL).
    result.incentive_message = await setIncentiveMessage(message || null);
  }

  if (req.body?.quick_action_visibility !== undefined) {
    const value = req.body.quick_action_visibility;
    // null clears every override and puts all roles back on the built-in
    // defaults -- the "reset" path, same idea as an empty incentive_message.
    if (value === null) {
      result.quick_action_visibility = await setQuickActionVisibility(null);
    } else {
      if (typeof value !== "object" || Array.isArray(value)) {
        return res.status(400).json({ error: "quick_action_visibility must be an object or null" });
      }
      const cleaned = {};
      for (const [role, ids] of Object.entries(value)) {
        // `_known`: the tile ids that existed when the admin saved (quickActions.js visibleQuickActionIds), not a role
        if (role === "_known") {
          if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) return res.status(400).json({ error: "quick_action_visibility._known must be an array of ids" });
          cleaned._known = [...new Set(ids)];
          continue;
        }
        if (!ROLES.includes(role)) {
          return res.status(400).json({ error: `Unknown role: ${role}` });
        }
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
          return res.status(400).json({ error: `quick_action_visibility.${role} must be an array of ids` });
        }
        cleaned[role] = [...new Set(ids)];
      }
      result.quick_action_visibility = await setQuickActionVisibility(cleaned);
    }
  }

  if (req.body?.calculator_pin !== undefined) {
    const pin = req.body.calculator_pin;
    // Empty string resets to the built-in default, same "empty clears the
    // override" convention as incentive_message/quick_action_visibility
    // above -- never null itself, since the client sends a plain string.
    if (pin === "") {
      await setCalculatorPinHash(null);
      result.calculator_pin_is_custom = false;
    } else {
      if (typeof pin !== "string" || !/^\d{4,8}$/.test(pin)) {
        return res.status(400).json({ error: "calculator_pin must be 4 to 8 digits" });
      }
      await setCalculatorPinHash(await bcrypt.hash(pin, 10));
      result.calculator_pin_is_custom = true;
    }
  }

  if (req.body?.calculator_mode_enabled !== undefined) {
    if (typeof req.body.calculator_mode_enabled !== "boolean") {
      return res.status(400).json({ error: "calculator_mode_enabled must be a boolean" });
    }
    result.calculator_mode_enabled = await setCalculatorModeEnabled(req.body.calculator_mode_enabled);
  }

  if (req.body?.landing_calc_enabled !== undefined || req.body?.landing_usd_rate !== undefined) {
    if (req.body.landing_calc_enabled !== undefined && typeof req.body.landing_calc_enabled !== "boolean") {
      return res.status(400).json({ error: "landing_calc_enabled must be a boolean" });
    }
    const rate = req.body.landing_usd_rate !== undefined ? Number(req.body.landing_usd_rate) : null;
    if (rate !== null && (!Number.isFinite(rate) || rate < 100 || rate > 1000)) return res.status(400).json({ error: "landing_usd_rate must be between 100 and 1000" });
    // the USD rate is part of the company cost model (products/costModelStore.js): this older field writes the same store and history,
    // and every landing cost follows it in that same transaction (setCostModel)
    if (rate !== null) await setCostModel({ rate }, { userId: req.user.id, source: "settings" });
    // Every landing cost follows the new rate / switch at once, no new workbook needed. The switch, the recalculation and the cost
    // history are ONE change (plan step B3): all or nothing.
    await inTransaction(async (client) => {
      if (req.body.landing_calc_enabled !== undefined) await setLandingSetting("enabled", req.body.landing_calc_enabled, client);
      await applyLandingCosts(client, null, { source: "cost_model", userId: req.user.id });
    });
    const landing = await getLandingSettings();
    result.landing_calc_enabled = landing.enabled;
    result.landing_usd_rate = landing.rate;
  }

  if (req.body?.landing_rates !== undefined) {
    try {
      result.landing_rates = await setLandingRates(req.body.landing_rates, { userId: req.user.id });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    // (every landing cost followed the new rates in the same transaction: setCostModel)
    result.landing_rate_defaults = landingRateDefaults();
  }

  // The two older Excel switches are part of the Excel sync switches now (erp/excelSwitches.js: product_retail, product_prices). This
  // path stays for phones still running an older app; it saves through the same function, so there is one store and one log.
  if (req.body?.retail_from_excel !== undefined) {
    if (typeof req.body.retail_from_excel !== "boolean") return res.status(400).json({ error: "retail_from_excel must be a boolean" });
    const { on, changed } = await setExcelSwitch("product_retail", req.body.retail_from_excel, { userId: req.user.id });
    if (on) result.retail_changed = changed;
    result.retail_from_excel = on;
  }

  if (req.body?.tier_prices_from_excel !== undefined) {
    if (typeof req.body.tier_prices_from_excel !== "boolean") return res.status(400).json({ error: "tier_prices_from_excel must be a boolean" });
    // turning it on again: Excel's stored prices apply at once (same transaction), as the next upload would
    const { on, changed } = await setExcelSwitch("product_prices", req.body.tier_prices_from_excel, { userId: req.user.id });
    result.tier_prices_from_excel = on;
    result.tier_prices_changed = changed;
    // the website mirrors the catalogue's prices (as after an upload); best effort, never blocks the answer
    if (changed > 0 && process.env.NODE_ENV !== "test") {
      syncProductsAndWholesaleCustomersToPlatform().catch((err) => console.error("Platform sync failed:", err.message));
    }
  }

  if (req.body?.ask_kad_enabled !== undefined) {
    if (typeof req.body.ask_kad_enabled !== "boolean") {
      return res.status(400).json({ error: "ask_kad_enabled must be a boolean" });
    }
    result.ask_kad_enabled = await setAskKadEnabled(req.body.ask_kad_enabled);
  }

  if (req.body?.ask_kad_monthly_cap_usd !== undefined) {
    const usd = Number(req.body.ask_kad_monthly_cap_usd);
    if (!Number.isFinite(usd) || usd < 1 || usd > 5000) {
      return res.status(400).json({ error: "ask_kad_monthly_cap_usd must be between 1 and 5000" });
    }
    result.ask_kad_monthly_cap_usd = await setAskKadMonthlyCapUsd(Math.round(usd * 100) / 100);
  }

  if (req.body?.auto_route_plan_new_customers !== undefined) {
    if (typeof req.body.auto_route_plan_new_customers !== "boolean") {
      return res.status(400).json({ error: "auto_route_plan_new_customers must be a boolean" });
    }
    result.auto_route_plan_new_customers = await setAutoRoutePlanEnabled(req.body.auto_route_plan_new_customers);
  }
  if (req.body?.order_confirm_telegram !== undefined) {
    if (typeof req.body.order_confirm_telegram !== "boolean") {
      return res.status(400).json({ error: "order_confirm_telegram must be a boolean" });
    }
    result.order_confirm_telegram = await setOrderConfirmTelegram(req.body.order_confirm_telegram);
  }
  if (req.body?.accountant_direct_approval !== undefined) {
    if (typeof req.body.accountant_direct_approval !== "boolean") {
      return res.status(400).json({ error: "accountant_direct_approval must be a boolean" });
    }
    result.accountant_direct_approval = await setAccountantDirectApproval(req.body.accountant_direct_approval);
  }
  if (req.body?.usage_analytics_enabled !== undefined) {
    if (typeof req.body.usage_analytics_enabled !== "boolean") {
      return res.status(400).json({ error: "usage_analytics_enabled must be a boolean" });
    }
    result.usage_analytics_enabled = await setUsageEnabled(req.body.usage_analytics_enabled);
  }
  if (req.body?.ai_blank_check_enabled !== undefined) {
    if (typeof req.body.ai_blank_check_enabled !== "boolean") {
      return res.status(400).json({ error: "ai_blank_check_enabled must be a boolean" });
    }
    result.ai_blank_check_enabled = await setAiCheckEnabled(req.body.ai_blank_check_enabled);
  }

  if (req.body?.ai_blank_check_monthly_cap_usd !== undefined) {
    const usd = Number(req.body.ai_blank_check_monthly_cap_usd);
    if (!Number.isFinite(usd) || usd < 1 || usd > 5000) {
      return res.status(400).json({ error: "ai_blank_check_monthly_cap_usd must be between 1 and 5000" });
    }
    result.ai_blank_check_monthly_cap_usd = await setAiCheckMonthlyCapUsd(Math.round(usd * 100) / 100);
  }

  if (req.body?.bonuses_enabled !== undefined) {
    if (typeof req.body.bonuses_enabled !== "boolean") {
      return res.status(400).json({ error: "bonuses_enabled must be a boolean" });
    }
    result.bonuses_enabled = await setBonusesEnabled(req.body.bonuses_enabled);
    // Turning the flag on shouldn't leave every already-published template
    // waiting on the next hourly bonusChallengeWorker.js tick (see
    // routes/bonusChallenges.js's own publish handler for the same fix on
    // the publish path) -- create each one's current round right away.
    if (result.bonuses_enabled) {
      const { rows: templates } = await pool.query("SELECT * FROM bonus_challenge_templates WHERE status = 'published'");
      for (const template of templates) {
        if (template.recurrence === "once") await ensureOnceRound(template);
        else await ensureCurrentRound(template);
      }
    }
  }

  res.json(result);
});
