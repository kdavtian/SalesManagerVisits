import express, { Router } from "express";
import fs from "node:fs";
import { shelfCatalogue, cleanCompetitorPrices } from "../competitorBrands.js";
import { parseCapturedAt } from "../../utils/capturedAt.js";
import path from "node:path";
import { inTransaction, pool } from "../../db/pool.js";
import { plainId } from "../../shared/ids.js";
import { requireAuth, requireAdmin } from "../../middleware/auth.js";
import { checkinUpload, uploadDirPath, VOICE_FIELD, sniffAudio } from "../../shared/upload.js";
import { scheduleTranscription, VOICE_NOTES_JSON_SQL, MAX_VOICE_SECONDS } from "../voiceNotes.js";
import { matchesDeclaredImageType } from "../../utils/imageSniff.js";
import { screenPathFor, thumbnailPathFor, removeThumbnail, warmUploadCopies } from "../../utils/imageThumbs.js";
import { haversineMeters, creditedDistanceMeters } from "../../utils/geo.js";
import { getCheckinRadiusMeters, getCheckinAllowanceEnabled } from "../../shared/settings.js";
import { seesAllActivity } from "../../shared/roles.js";
import { repStanding, sendPushes, settleRefusal, takeOfficePayment, tellMoneyRefused } from "../../money/lateMoney.js";
import { CUSTOMER_NOT_ASSIGNED, customerAccess, mayReachCustomerRow } from "../../customers/customerAccess.js";
import { FIELD_REP_ROLE } from "../visitCount.js";
import { periodTimestampCondition, PERIOD_KEYS } from "../../utils/periodWindows.js";
import { notifyTelegram, escapeHtml } from "../../shared/telegram.js";
import { insertPayment } from "../../money/routes/payments.js";
import { autoCompleteCollectionTasks, autoCompleteOrderTasksNoOrder, autoCompleteProductCheckTasks, autoCompleteVisitTasks } from "../../team/taskAutoComplete.js";
import { lockSignedOrders, createSignedActs, createPaymentSlip, saveOwnSignature } from "../../orders/signedActs.js";
import { scheduleAiCheck } from "../../customers/aiBlankCheck.js";
import { parseShelfSkipped, SHELF_GROUPS } from "../shelfData.js";
import { parsePhotoTypes, mayOpenCheckinPhoto } from "../shelfPage.js";
import { parseDeliveredOrderIds, deliverableOrders, deliverOrdersAtCheckin, notifyCheckinDelivered, CHECKIN_ORDER_LINKS_SQL } from "../checkinDelivery.js";

// Below this, a payment isn't worth interrupting anyone's Telegram for.
const LARGE_PAYMENT_THRESHOLD_AMD = 100000;

export const checkinsRouter = Router();

checkinsRouter.use(requireAuth);

// GPS accuracy in meters as the phone reported it; anything unusable is stored as NULL.
function parseAccuracy(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 0 && n < 100000 ? n : null;
}

// The app refused a sales manager's check-in for being too far (Check-in allowance) and reports where they
// stood: evidence for the Pin review (is the customer's pin wrong?). Best effort, deduplicated per rep +
// customer within 5 minutes.
checkinsRouter.post("/far-attempt", express.json(), async (req, res) => {
  if (req.user.role !== FIELD_REP_ROLE || !(await getCheckinAllowanceEnabled())) return res.status(204).end();
  const customerId = Number(req.body?.customer_id);
  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);
  if (!Number.isInteger(customerId) || !Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: "customer_id, lat and lng are required" });
  const { rows } = await pool.query("SELECT lat, lng, assigned_manager_id, sales_channel, checkin_for_all FROM customers WHERE id = $1", [customerId]);
  if (!rows[0]) return res.status(404).json({ error: "Customer not found" });
  if (!(await mayReachCustomerRow(req.user, rows[0]))) return res.status(403).json(CUSTOMER_NOT_ASSIGNED); // it feeds the Pin review
  const distance = haversineMeters(lat, lng, rows[0].lat, rows[0].lng);
  if (!(creditedDistanceMeters(distance, parseAccuracy(req.body?.accuracy_m)) > (await getCheckinRadiusMeters()))) return res.status(204).end(); // not far: nothing to record
  await pool.query(
    `INSERT INTO checkin_far_attempts (customer_id, user_id, lat, lng, distance_meters, accuracy_m)
     SELECT $1, $2, $3, $4, $5, $6
     WHERE NOT EXISTS (SELECT 1 FROM checkin_far_attempts WHERE customer_id = $1 AND user_id = $2 AND created_at > now() - interval '5 minutes')`,
    [customerId, req.user.id, lat, lng, distance, parseAccuracy(req.body?.accuracy_m)]
  );
  res.status(204).end();
});

const VALID_OUTCOMES = new Set([
  "order_placed",
  "payment_collected",
  "follow_up_required",
  "assortment_check",
  "customer_unavailable", // legacy value; the app shows it as "Products delivered" (truck icon)
  "other",
]);
// "No order" and "Complaint" were removed (owner, 2026-10-26; migration 155 merged the old records into "other"). A check-in
// still waiting in an old phone's offline queue may carry them: it is saved as "other" and, having been written before the
// rule existed, is not asked for the note that "other" now needs.
const MERGED_INTO_OTHER = new Set(["no_order", "complaint"]);

// The customer's CONFIRMED / PACKED orders, for the "Products delivered" outcome of the check-in form.
checkinsRouter.get("/deliverable-orders", async (req, res) => {
  const customerId = Number(req.query.customer_id);
  if (!Number.isInteger(customerId) || customerId <= 0) return res.status(400).json({ error: "customer_id is required" });
  // a rep: only a customer he reaches (customerAccess.js), like the card itself -- someone else's answers 404
  if ((await customerAccess(req.user, customerId)) !== "ok") return res.status(404).json({ error: "Customer not found" });
  res.json(await deliverableOrders(customerId));
});

// The competitors' list, in the order the check-in shows it (owner, 2026-10-26).
export const COMPETITOR_BRANDS = [
  "mobil", "motul", "shell", "liquimoly", "aral", "bardahl", "petronas", "fuchs", "total",
  "ravenol", "oscar", "amsoil", "zic", "pennzoil", "addinol", "s_oil", "kixx", "russian_oil",
];

const BRAND_STATUS_OPTIONS = {
  castrol: new Set([
    "available",
    "unavailable",
    "full_range",
    "fake",
    "imported_us",
    "imported_dubai",
    "imported_ru",
    "imported_other",
  ]),
  lotos: new Set(["available", "unavailable", "full_range"]),
  royal: new Set(["available", "unavailable", "full_range"]),
  competitors: new Set(COMPETITOR_BRANDS),
};

function parseOutcomes(raw) {
  if (!raw) return { values: [], legacy: false };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { values: [], legacy: false };
  }
  if (!Array.isArray(parsed)) return { values: [], legacy: false };
  const legacy = parsed.some((o) => MERGED_INTO_OTHER.has(o));
  const values = [...new Set(parsed.map((o) => (MERGED_INTO_OTHER.has(o) ? "other" : o)).filter((o) => VALID_OUTCOMES.has(o)))];
  return { values, legacy };
}

// A free-text list (product names/brands from this customer's own order
// history, not a fixed catalog whitelist) -- just sanitized and capped,
// same trust level as `note`.
const MAX_AVAILABLE_PRODUCTS = 200;
function parseAvailableProducts(raw) {
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const values = parsed
    .filter((v) => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean)
    .slice(0, MAX_AVAILABLE_PRODUCTS);
  return values.length ? values : null;
}

// Per competitor brand, how it is on the shelf (owner, 2026-11-19): bottles, a drum (bulk), both, or not there ("none" alone).
const PACKS = new Set(["bottle", "drum", "none"]);

// competitorKeys: the brands a visit may record (approved or waiting, field/competitorBrands.js); the code list when the table is not read.
export function parseBrandStatus(raw, competitorKeys = BRAND_STATUS_OPTIONS.competitors, lineCodes = null) {
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const result = {};
  const options = { ...BRAND_STATUS_OPTIONS, competitors: competitorKeys };
  for (const [brand, allowed] of Object.entries(options)) {
    const values = Array.isArray(parsed[brand]) ? parsed[brand].filter((v) => allowed.has(v)) : [];
    if (!values.length) continue;
    // Defensive: "available" and "unavailable" are mutually exclusive; the
    // client already enforces this, but never trust the client alone.
    const deduped = values.includes("available") ? values.filter((v) => v !== "unavailable") : values;
    result[brand] = deduped;
  }
  // bottles / drum / not available per competitor: a brand with bottles or a drum is present (in `competitors`, which every other screen
  // reads); "not available" is never present and clears bottles / drum
  if (parsed.competitor_packs && typeof parsed.competitor_packs === "object" && !Array.isArray(parsed.competitor_packs)) {
    const packs = Object.create(null);
    for (const [key, value] of Object.entries(parsed.competitor_packs)) {
      if (!competitorKeys.has(key) || !Array.isArray(value)) continue;
      const v = [...new Set(value.filter((x) => PACKS.has(x)))];
      if (!v.length) continue;
      packs[key] = v.includes("none") ? ["none"] : v.sort();
    }
    if (Object.keys(packs).length) {
      result.competitor_packs = { ...packs };
      const present = new Set((result.competitors ?? []).filter((k) => !packs[k]?.includes("none")));
      for (const [k, v] of Object.entries(packs)) if (!v.includes("none")) present.add(k);
      // all "not available": an explicit empty list, so every reader sees that this visit recorded the competitors (Codex review)
      result.competitors = [...present];
    }
  }
  // per brand and product line (the Potential lines, 2026-11-19): { brand: { line_code: [bottle|drum] | [none] } }; a line with bottles /
  // a drum makes its brand present too
  const lp = parsed.competitor_line_packs;
  if (lineCodes && lp && typeof lp === "object" && !Array.isArray(lp)) {
    const out = Object.create(null);
    for (const [brand, lines] of Object.entries(lp)) {
      if (!competitorKeys.has(brand) || !lines || typeof lines !== "object" || Array.isArray(lines)) continue;
      for (const [code, value] of Object.entries(lines)) {
        if (!lineCodes.has(code) || !Array.isArray(value)) continue;
        const v = [...new Set(value.filter((x) => PACKS.has(x)))];
        if (!v.length) continue;
        (out[brand] ??= Object.create(null))[code] = v.includes("none") ? ["none"] : v.sort();
      }
    }
    const brands = Object.keys(out);
    if (brands.length) {
      result.competitor_line_packs = Object.fromEntries(brands.map((b) => [b, { ...out[b] }]));
      const present = new Set(result.competitors ?? []);
      const brandNone = (b) => Array.isArray(result.competitor_packs?.[b]) && result.competitor_packs[b].includes("none");
      for (const b of brands) if (!brandNone(b) && Object.values(out[b]).some((v) => !v.includes("none"))) present.add(b);
      result.competitors = [...present];
    }
  }
  // the rep could not look at the shelf, and why (owner, 2026-11-20): kept with the visit, never counted as shelf data (field/shelfData.js)
  const skipped = parseShelfSkipped(parsed.shelf_skipped);
  if (skipped && !SHELF_GROUPS.some((g) => result[g]?.length) && !result.competitor_packs) result.shelf_skipped = skipped;
  return Object.keys(result).length ? result : null;
}

const MAX_PHOTOS_PER_CHECKIN = 5;
// A live save that timed out after 30 s (or met a 502) is queued and sent again with the moment Save was pressed: always older than this.
const QUEUED_MIN_AGE_MS = 15 * 1000;

// A check-in sent from the offline queue: its `timestamp` is the moment the rep pressed submit (captured_at); see utils/capturedAt.js.
export { parseCapturedAt };

const MAX_ORDER_BLANK_PHOTOS = 6;

checkinsRouter.post("/", (req, res, next) => {
  checkinUpload.fields([
    { name: VOICE_FIELD, maxCount: 1 },
    { name: "photos", maxCount: MAX_PHOTOS_PER_CHECKIN },
    { name: "order_blank_photos", maxCount: MAX_ORDER_BLANK_PHOTOS },
    { name: "payment_slip_photos", maxCount: MAX_ORDER_BLANK_PHOTOS },
    { name: "customer_signature", maxCount: 1 },
    { name: "rep_signature", maxCount: 1 },
  ])(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    next();
  });
}, async (req, res) => {
  const { customer_id, lat, lng, note, brand_status, competitor_prices, outcomes, amount_collected_amd, available_products, client_ref, captured_at, accuracy_m, delivered_order_ids, no_order_reason, voice_duration_s, expected_volume_l, photo_types } = req.body ?? {};
  const customerId = plainId(customer_id);
  const latNum = Number(lat);
  const lngNum = Number(lng);
  const { values: outcomeValues, legacy: legacyOutcome } = parseOutcomes(outcomes);
  // Visit photos and photos of the signed order blank arrive as two upload fields; both are checked and stored.
  const visitFiles = req.files?.photos ?? [];
  const blankFiles = req.files?.order_blank_photos ?? [];
  // A photo of the paper payment slip the customer signed (owner, 2026-10-27: "not only electronic one").
  const slipFiles = req.files?.payment_slip_photos ?? [];
  // The customer's electronic signature on the delivery-acceptance act, and the rep's own one when it is not on their profile yet.
  const customerSignature = req.files?.customer_signature?.[0] ?? null;
  const repSignature = req.files?.rep_signature?.[0] ?? null;
  // A voice note of the visit (owner, 2026-11-12): checked by its own bytes; its real container sets the stored type and extension. A file that
  // is not audio is left out -- never the reason the visit (with its money, delivery and photos) is refused: a queued visit refused with a 4xx
  // would be dropped by the offline queue. Deleted with the photos on every refusal below.
  let voiceFile = req.files?.[VOICE_FIELD]?.[0] ?? null;
  let voiceNoteRejected = Boolean(req.voiceNoteRejected);
  let voiceType = null;
  if (voiceFile) {
    voiceType = sniffAudio(voiceFile.path);
    if (!voiceType) {
      fs.unlink(voiceFile.path, () => {});
      voiceFile = null;
      voiceNoteRejected = true;
    } else if (!voiceFile.filename.endsWith(`.${voiceType.ext}`)) {
      const renamed = voiceFile.filename.replace(/\.[^.]+$/, "") + `.${voiceType.ext}`;
      fs.renameSync(voiceFile.path, path.join(path.dirname(voiceFile.path), renamed));
      voiceFile = { ...voiceFile, filename: renamed, path: path.join(path.dirname(voiceFile.path), renamed) };
    }
  }
  const files = [...visitFiles, ...blankFiles, ...slipFiles, ...[customerSignature, repSignature, voiceFile].filter(Boolean)];

  // multer's fileFilter only ever sees the client-declared Content-Type
  // (see upload.js) -- this checks the bytes actually written to disk
  // match one of the allowed image signatures, catching a renamed
  // non-image file fileFilter alone can't.
  if (files.some((f) => f !== voiceFile && !matchesDeclaredImageType(f.path, f.mimetype))) {
    files.forEach((f) => fs.unlink(f.path, () => {}));
    return res.status(400).json({ error: "One or more uploaded files are not valid images" });
  }

  // Checking in at the office (customers.checkin_for_all) needs no visit outcome: it is just "I'm here".
  let officeCheckin = false;
  if (customerId) {
    const { rows: officeRows } = await pool.query("SELECT 1 FROM customers WHERE id = $1 AND checkin_for_all", [customerId]);
    officeCheckin = officeRows.length > 0;
    if (officeCheckin && !outcomeValues.length) outcomeValues.push("other");
  }

  if (!customerId || Number.isNaN(latNum) || Number.isNaN(lngNum) || !outcomeValues.length) {
    files.forEach((f) => fs.unlink(f.path, () => {}));
    return res.status(400).json({ error: "customer_id, lat, lng and at least one outcome are required" });
  }

  // "Other" must be explained (owner, 2026-10-26) -- except the office check-in, which has nothing to explain, and a check-in an
  // older phone queued before this rule existed.
  if (outcomeValues.includes("other") && !officeCheckin && !legacyOutcome && !String(note ?? "").trim()) {
    files.forEach((f) => fs.unlink(f.path, () => {}));
    return res.status(400).json({ error: "A note is required when the outcome is Other", code: "note_required_for_other" });
  }

  // The photo of a signed order blank belongs to a delivery.
  if (blankFiles.length && !outcomeValues.includes("customer_unavailable")) {
    files.forEach((f) => fs.unlink(f.path, () => {}));
    return res.status(400).json({ error: "An order-blank photo needs the Products delivered outcome" });
  }

  // A photo of a paper payment slip belongs to money collected.
  if (slipFiles.length && !outcomeValues.includes("payment_collected")) {
    files.forEach((f) => fs.unlink(f.path, () => {}));
    return res.status(400).json({ error: "A payment-slip photo needs the Payment collected outcome" });
  }

  // The customer signs the act (Products delivered) or the payment slip (Payment collected).
  if (customerSignature && !outcomeValues.includes("customer_unavailable") && !outcomeValues.includes("payment_collected")) {
    files.forEach((f) => fs.unlink(f.path, () => {}));
    return res.status(400).json({ error: "A signature needs the Products delivered or Payment collected outcome" });
  }

  // A retried submission (the offline queue's flushQueue() re-sending an
  // entry whose earlier attempt actually succeeded but whose response was
  // lost) carries the same client_ref every time -- recognize it here and
  // return the original check-in instead of creating a duplicate. The
  // photos on this retry are discarded (already saved with the original).
  if (client_ref) {
    const { rows: existingRows } = await pool.query("SELECT *, (SELECT count(*)::int FROM checkin_photos WHERE checkin_id = checkins.id) AS photo_count FROM checkins WHERE user_id = $1 AND client_ref = $2", [
      req.user.id,
      client_ref,
    ]);
    if (existingRows[0]) {
      files.forEach((f) => fs.unlink(f.path, () => {}));
      return res.status(201).json(existingRows[0]);
    }
  }

  // Only meaningful (and required) when the rep actually flagged this visit
  // as a collection -- an amount on a visit with no such outcome would be
  // an orphaned, unexplainable number in the accountant's payment list.
  let amountCollected = null;
  if (outcomeValues.includes("payment_collected")) {
    amountCollected = Number(amount_collected_amd);
    if (!Number.isFinite(amountCollected) || amountCollected <= 0) {
      files.forEach((f) => fs.unlink(f.path, () => {}));
      return res.status(400).json({ error: "amount_collected_amd must be a positive number when payment_collected is selected" });
    }
  }

  // The customer confirms the money (owner, 2026-10-27): signed on the phone, or a photo of a signed paper slip / order blank. Neither is
  // required -- the phone warns, the rep may still save -- and the payment remembers which it was (payments.customer_confirmation), so the
  // unconfirmed ones can be found on the Payments screen.
  const confirmation = customerSignature ? "signed" : slipFiles.length || blankFiles.length ? "photo" : "none";

  const { rows: customerRows } = await pool.query(
    "SELECT id, name, lat, lng, erp_customer_id, assigned_manager_id, sales_channel, checkin_for_all FROM customers WHERE id = $1",
    [customerId]
  );
  const customer = customerRows[0];
  if (!customer) {
    files.forEach((f) => fs.unlink(f.path, () => {}));
    return res.status(404).json({ error: "Customer not found" });
  }
  // A check-in the phone's queue sends later carries the moment of Save. Only a believable queued save counts: a capture time that parses, is
  // not older than a week (parseCapturedAt) and lies at least QUEUED_MIN_AGE_MS in the past.
  const capturedMs = parseCapturedAt(captured_at) ? Date.parse(parseCapturedAt(captured_at)) : null;
  const queuedSave = capturedMs !== null && capturedMs <= Date.now() - QUEUED_MIN_AGE_MS;
  // The day of the visit: its own moment from the queue, now for a live one (a time that is not believable is no day).
  const visitAt = capturedMs !== null ? new Date(capturedMs) : captured_at ? null : new Date();
  // A rep checks in (and so records money and marks orders delivered) only at a customer he reaches: his own and the offices
  // (customerAccess.js, the card's rule) -- or one that was his on the day of the visit, live or sent later (money/lateMoney.js, the rule
  // his payments follow). 403, not 404: a queued visit refused this way stays on the phone as "needs attention" (offlineQueue.js) instead
  // of being dropped; with money on it the office is told too.
  const standing = await repStanding(req.user, customer, visitAt);
  const moneyItem = amountCollected == null ? null : { user: req.user, customer, amount: amountCollected, day: visitAt ?? new Date(), clientRef: client_ref };
  if (!standing) {
    files.forEach((f) => fs.unlink(f.path, () => {}));
    let office = null;
    if (moneyItem) {
      // sent again after the office recorded the money: only the visit is refused now, and the phone says so
      office = await inTransaction((db) => takeOfficePayment(db, moneyItem));
      if (office) sendPushes(office.sent);
      else await tellMoneyRefused({ ...moneyItem, source: "checkin" });
    }
    return res.status(403).json(office ? { ...CUSTOMER_NOT_ASSIGNED, money_recorded: true } : CUSTOMER_NOT_ASSIGNED);
  }
  const { late } = standing;

  // Check-in allowance (Settings, can be switched off): a sales manager must be within this many meters of the customer's pin,
  // otherwise the check-in is refused. Management roles (director, admin, CEO...) check in from anywhere;
  // theirs is saved with within_range = false when far, and never counts as the customer's visit anyway.
  const radiusMeters = await getCheckinRadiusMeters();
  const distance = haversineMeters(latNum, lngNum, customer.lat, customer.lng);
  // The refusal forgives GPS accuracy up to 100 m (owner, 2026-10-13). The saved within_range flag ("at the customer") follows the same
  // forgiven distance (plan 1.4, owner 2026-11-29): a visit the app accepted is not marked "not at the customer" afterwards (bonus points,
  // fuel km, "End visit", the dashboard, the rep's result screen read it). The raw distance_meters and accuracy_m stay saved for audit.
  const tooFar = creditedDistanceMeters(distance, parseAccuracy(accuracy_m)) > radiusMeters;
  const withinRange = !tooFar;
  // "At the customer's place" for the tasks a visit closes: what the refusal above accepts (accuracy forgiven), not the raw distance --
  // a rep 150 m away with 80 m of GPS error was let in, and his visit / product-check / no-order tasks (locked, nobody closes them by hand)
  // must close with that check-in. Management checking in from far away is not at the customer, whatever the allowance says.
  const atCustomer = !tooFar;
  // A check-in sent later from the phone's offline queue carries the moment the rep pressed Save (captured_at; only the queue sends it). It
  // cannot be refused any more -- the rep has left the shop, and a refusal used to delete the visit with its photos, payment and delivery
  // from the phone (Phase 0 item 0.1, owner 2026-11-28). It is saved FLAGGED instead: within_range = false (the distance is over the
  // allowance, so this is already false), which means it does not count as the customer's visit or for the bonus, closes no visit task
  // (atCustomer is false), shows as refused on the dashboard and lands in Pin review -- exactly what a far check-in by management gets.
  // Only a believable queued save counts: a capture time that parses, is not older than a week (parseCapturedAt) and lies at least
  // QUEUED_MIN_AGE_MS in the past -- a live save from the check-in screen sends none, and "captured_at=now" or garbage typed by hand
  // cannot switch the distance refusal off (independent review, 2026-11-28).
  if (tooFar && !queuedSave && req.user.role === FIELD_REP_ROLE && (await getCheckinAllowanceEnabled())) {
    files.forEach((f) => fs.unlink(f.path, () => {}));
    return res.status(422).json({
      error: `You are ${Math.round(distance)} m from the customer; check-in is allowed within ${radiusMeters} m`,
      code: "checkin_too_far",
      distance_meters: Math.round(distance),
      allowance_meters: radiusMeters,
    });
  }
  // the brands and product lines a visit may name (approved / waiting brands, the Potential lines), read once
  const shelf = brand_status || competitor_prices ? await shelfCatalogue() : null;
  const brandStatusValue = parseBrandStatus(brand_status, shelf?.brandKeys, shelf ? new Set(shelf.lineUnits.keys()) : null);
  const competitorPriceRows = shelf && competitor_prices ? cleanCompetitorPrices(competitor_prices, shelf) : [];
  const availableProductsValue = parseAvailableProducts(available_products);

  // "Products delivered" (stored as customer_unavailable): the orders the rep picked move to Delivered together with the check-in.
  // Picking is optional -- goods can be handed over without a confirmed / packed order in the system.
  let deliveredIds = outcomeValues.includes("customer_unavailable") ? parseDeliveredOrderIds(delivered_order_ids) : [];
  // a late visit of the customer's former rep: only orders that were there while it was his, never the new rep's later ones
  if (late && deliveredIds.length) {
    const before = standing.until instanceof Date && standing.until < visitAt ? standing.until : visitAt;
    deliveredIds = (await pool.query("SELECT id FROM orders WHERE id = ANY($1) AND customer_id = $2 AND created_at <= $3", [deliveredIds, customerId, before])).rows.map((o) => o.id);
  }

  const client = await pool.connect();
  let checkin;
  let rep = null;
  let deliveredOrders = [];
  let signatureSavedPath = null;
  let paymentId = null;
  let moneyPushes = [];
  const blankFileIds = [];
  let voiceNoteId = null;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO checkins (customer_id, user_id, lat, lng, distance_meters, within_range, note, brand_status, outcomes, amount_collected_amd, available_products, client_ref, timestamp, accuracy_m)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE($13::timestamptz, now()), $14)
       RETURNING *`,
      [customerId, req.user.id, latNum, lngNum, distance, withinRange, note ?? null, brandStatusValue, outcomeValues, amountCollected, availableProductsValue, client_ref || null, parseCapturedAt(captured_at), parseAccuracy(accuracy_m)]
    );
    checkin = rows[0];
    // competitor prices written at this visit (market analysis, 2026-11-19): one row per brand, line and volume
    for (const r of competitorPriceRows) {
      await client.query(
        `INSERT INTO competitor_prices (checkin_id, customer_id, user_id, brand_key, line_code, volume, unit, wholesale_amd, retail_amd, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [checkin.id, customerId, req.user.id, r.brand, r.line, r.volume, r.unit, r.wholesale, r.retail, checkin.timestamp]
      );
    }
    // The shop's whole monthly oil need, all brands (Sales Expert funnel, stage 4), when the rep wrote it at this visit. A number that makes no
    // sense is left out -- never the reason a (possibly offline-queued) visit is refused.
    // Only when the visit really is at the shop (the number is asked from its owner); a 0 says nothing, so it is not saved. Dated with the visit's
    // own time (an offline visit syncs later) and never over a number written after that moment.
    const monthlyNeed = expected_volume_l === undefined || expected_volume_l === null || String(expected_volume_l).trim() === "" ? null : Number(expected_volume_l);
    const at = parseCapturedAt(captured_at);
    // a visit that came with its own time which was refused (queued too long): the visit is kept, but its old number is not written as new
    const staleCapture = captured_at !== undefined && captured_at !== null && captured_at !== "" && at === null;
    if (atCustomer && !staleCapture && monthlyNeed !== null && monthlyNeed > 0 && monthlyNeed <= 1e6) {
      await client.query(
        `UPDATE customers SET expected_volume_l = $2, expected_volume_at = COALESCE($4::timestamptz, now()), expected_volume_by = $3
         WHERE id = $1 AND (expected_volume_at IS NULL OR expected_volume_at <= COALESCE($4::timestamptz, now()))`,
        [customerId, Math.round(monthlyNeed * 10) / 10, req.user.id, at]
      );
    }
    if (voiceFile) {
      const seconds = Math.round(Number(voice_duration_s));
      const { rows: vn } = await client.query(
        "INSERT INTO checkin_voice_notes (checkin_id, file_path, mime, size_bytes, duration_s, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
        [checkin.id, voiceFile.filename, voiceType.mime, voiceFile.size, Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, MAX_VOICE_SECONDS) : null, req.user.id]
      );
      voiceNoteId = vn[0].id;
    }
    // what each photo shows (Shelf / Storefront / Other, owner 2026-12-13), in the order of the photos; an older phone sends none (NULL)
    const photoTypes = parsePhotoTypes(photo_types, visitFiles.length);
    for (const [i, file] of visitFiles.entries()) {
      await client.query("INSERT INTO checkin_photos (checkin_id, photo_path, photo_type) VALUES ($1, $2, $3)", [
        checkin.id,
        file.filename,
        photoTypes[i],
      ]);
      warmUploadCopies(uploadDirPath, file.filename, file.mimetype || "image/jpeg");
    }
    // The signed order blank of a delivery: a customer document kept with the check-in, linked to the delivered orders (Files > Documents,
    // the order's Documents, the accountant's inbox). Only a visit marked "Products delivered" can carry one.
    for (const file of blankFiles) {
      const { rows: inserted } = await client.query(
        "INSERT INTO customer_files (customer_id, kind, file_path, mime, size_bytes, order_ids, checkin_id, created_by) VALUES ($1, 'order_blank', $2, $3, $4, $5, $6, $7) RETURNING id",
        [customerId, file.filename, file.mimetype, file.size, deliveredIds, checkin.id, req.user.id]
      );
      blankFileIds.push(inserted[0].id);
      warmUploadCopies(uploadDirPath, file.filename, file.mimetype);
    }

    // In the same transaction as the check-in itself, not a fire-and-forget
    // call after the response was already sent -- that used to mean a
    // failure here (a transient DB error, nothing to do with the check-in
    // data itself) silently discarded the payment while the check-in still
    // saved and returned 201, leaving money marked "collected" on the visit
    // with no corresponding row in the accountant's reconciliation queue.
    // Now either both commit or neither does, and the rep sees the actual
    // error instead of a false success. client_ref ties it 1:1 to this
    // check-in, so it can never double-sync.
    if (amountCollected != null) {
      const { rows: repRows } = await client.query("SELECT name, position, role FROM users WHERE id = $1", [req.user.id]);
      rep = repRows[0] ?? null;
      if (rep) {
        // The check-in itself is the field-visit record of the money
        // changing hands; this mirrors it into the reviewed Payments
        // workflow so an accountant sees and reconciles it the same way
        // as a manually-submitted payment, instead of it sitting invisibly
        // on amount_collected_amd where only checkin/activity views show it.
        // refused earlier and recorded by the office since: that payment is this money (money/lateMoney.js)
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`payment-dup:${customer.id}:${req.user.id}:${amountCollected}`]);
        const office = await takeOfficePayment(client, moneyItem);
        paymentId = office?.paymentId ?? await insertPayment({
          customer,
          amount: amountCollected,
          paymentDate: checkin.timestamp,
          salesManagerId: req.user.id,
          manager: rep,
          note: null,
          createdBy: req.user.id,
          clientRef: `checkin-${checkin.id}`,
          standing,
          db: client,
        });
        moneyPushes = office ? office.sent : await settleRefusal(client, moneyItem, paymentId);
        if (paymentId && !(office && confirmation === "none")) await client.query("UPDATE payments SET customer_confirmation = $2 WHERE id = $1", [paymentId, confirmation]);
        // The paper slip(s): customer documents of the payment (Files > Documents, the Payment slips filter).
        for (const file of slipFiles) {
          await client.query(
            "INSERT INTO customer_files (customer_id, kind, file_path, mime, size_bytes, payment_id, checkin_id, created_by) VALUES ($1, 'payment_slip', $2, $3, $4, $5, $6, $7)",
            [customerId, file.filename, file.mimetype, file.size, paymentId, checkin.id, req.user.id]
          );
          warmUploadCopies(uploadDirPath, file.filename, file.mimetype);
        }
      }
    }

    deliveredOrders = await deliverOrdersAtCheckin(client, { customerId, orderIds: deliveredIds, userId: req.user.id, checkinId: checkin.id });

    // The customer signed the delivery-acceptance act on the rep's phone: one signature for every order delivered at this visit. The orders
    // lock in the same transaction; the signed PDFs are made right after it commits.
    if (customerSignature && deliveredOrders.length) {
      signatureSavedPath = customerSignature.filename;
      await lockSignedOrders(client, { customerId, checkinId: checkin.id, filePath: signatureSavedPath, createdBy: req.user.id, orderIds: deliveredOrders.map((o) => o.id) });
    } else if (customerSignature && amountCollected != null) {
      // No delivery, only money: the customer signed the payment slip (made below, after the commit).
      signatureSavedPath = customerSignature.filename;
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    files.forEach((f) => fs.unlink(f.path, () => {}));
    // 23505 = unique_violation -- two near-simultaneous retries of the same
    // queued entry both passed the client_ref check above before either had
    // committed; the loser here just needs the winner's row, not an error.
    if (err.code === "23505" && client_ref) {
      const { rows: existingRows } = await pool.query(
        "SELECT *, (SELECT count(*)::int FROM checkin_photos WHERE checkin_id = checkins.id) AS photo_count FROM checkins WHERE user_id = $1 AND client_ref = $2",
        [req.user.id, client_ref]
      );
      if (existingRows[0]) return res.status(201).json(existingRows[0]);
    }
    throw err;
  } finally {
    client.release();
  }

  sendPushes(moneyPushes);

  // The rep's own signature first (when it was not on their profile yet), so the very first signed act already carries it.
  let repSignatureSaved = false;
  if (repSignature) {
    const { rows: ownRows } = await pool.query("SELECT signature_path FROM users WHERE id = $1", [req.user.id]);
    if (!ownRows[0]?.signature_path) {
      await saveOwnSignature(req.user.id, repSignature);
      repSignatureSaved = true;
    } else {
      fs.unlink(repSignature.path, () => {});
    }
  }

  // The signed acts: one PDF per delivered order.
  let signedActs = [];
  let signedActError = false;
  let paymentSlip = null;
  let paymentSlipError = false;
  if (signatureSavedPath && deliveredOrders.length) {
    try {
      // Money collected at the same visit goes on the act too: previous balance, order, payment, current balance (owner, 2026-10-27).
      signedActs = await createSignedActs({ orderIds: deliveredOrders.map((o) => o.id), customerId, checkinId: checkin.id, customerSignaturePath: signatureSavedPath, signerId: req.user.id, paymentAmd: amountCollected, excludePaymentIds: paymentId ? [paymentId] : [], hideBalance: late });
    } catch (err) {
      signedActError = true;
      console.error("Signed act PDF failed:", err);
    }
  } else if (customerSignature && !signatureSavedPath) {
    fs.unlink(customerSignature.path, () => {}); // nothing was delivered or paid with it
  }
  // Money without a delivery: the payment slip, signed by the customer when they signed, ready to look at, save and share (owner, 2026-10-27).
  // (A photographed paper slip without an electronic signature is the slip itself: no second, unsigned one is made.)
  if (amountCollected != null && !deliveredOrders.length && !(slipFiles.length && !signatureSavedPath)) {
    try {
      paymentSlip = await createPaymentSlip({ paymentId, customerId, checkinId: checkin.id, amountAmd: amountCollected, paidAt: new Date(checkin.timestamp), customerSignaturePath: signatureSavedPath, signerId: req.user.id, hideBalance: late });
    } catch (err) {
      paymentSlipError = true;
      console.error("Payment slip PDF failed:", err);
    }
  }
  res.status(201).json({
    ...checkin,
    photo_count: visitFiles.length,
    voice_note_count: voiceNoteId ? 1 : undefined,
    voice_note_rejected: voiceNoteRejected || undefined,
    order_blank_count: blankFiles.length,
    payment_slip_photo_count: slipFiles.length || undefined,
    customer_confirmation: amountCollected != null ? confirmation : undefined,
    delivered_orders: deliveredOrders,
    signed_acts: signedActs,
    signed_act_error: signedActError || undefined,
    payment_slip: paymentSlip || undefined,
    payment_slip_error: paymentSlipError || undefined,
    rep_signature_saved: repSignatureSaved || undefined,
  });

  // The AI check of the photographed blanks (a switch in App configuration, OFF by default) runs after the answer, never delaying it.
  blankFileIds.forEach((id) => scheduleAiCheck(id));
  // the voice note's text is made after the answer too (the speech service takes a few seconds)
  if (voiceNoteId) scheduleTranscription(voiceNoteId);

  notifyCheckinDelivered({ delivered: deliveredOrders, customerName: customer.name, actorId: req.user.id });

  // Money collected on this visit closes the customer's "collect the debt" task (taskAutoComplete.js).
  if (amountCollected != null) {
    autoCompleteCollectionTasks({ customerId, actorId: req.user.id, amountAmd: amountCollected }).catch((err) => console.error("Task auto-complete failed:", err.message));
  }

  // The visit itself closes the "Visit" task given to this rep for this customer -- only a check-in AT the customer's place counts
  // (owner, 2026-11-05: a visit task cannot be closed without the visit; a far check-in never counts as the customer's visit).
  if (atCustomer) autoCompleteVisitTasks({ customerId, actorId: req.user.id }).catch((err) => console.error("Task auto-complete failed:", err.message));

  // Saying why there was no order, at the customer's place, closes the customer's order tasks (order tasks close only by an order or by this).
  if (atCustomer && no_order_reason) {
    autoCompleteOrderTasksNoOrder({ customerId, actorId: req.user.id, reason: String(no_order_reason) }).catch((err) => console.error("Task auto-complete failed:", err.message));
  }

  // Recording what the shop has (brand chips / available products) closes the customer's "check products" task.
  if (atCustomer && (brandStatusValue || (Array.isArray(availableProductsValue) && availableProductsValue.length))) {
    autoCompleteProductCheckTasks({ customerId, actorId: req.user.id, onlyAssignee: late ? req.user.id : null }).catch((err) => console.error("Task auto-complete failed:", err.message));
  }

  if (amountCollected != null && amountCollected >= LARGE_PAYMENT_THRESHOLD_AMD) {
    notifyTelegram(
      `💰 <b>Large payment collected</b>\n${escapeHtml(rep?.name || "Someone")} — ${escapeHtml(customer.name)}\n${Math.round(amountCollected).toLocaleString()} AMD`
    );
  }
});

function isValidDateString(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

const CHECKINS_PAGE_SIZE = 1000;

checkinsRouter.get("/", async (req, res) => {
  const { range, customer_id, from, to, payments_only, offset } = req.query;
  let { user_id } = req.query;

  // Plain managers only see their own check-ins; admins and every
  // director-tier role (sales/warehouse/delivery) can filter by any user.
  if (!seesAllActivity(req.user.role)) {
    user_id = req.user.id;
  }

  const conditions = [];
  const params = [];

  // An explicit custom range (from/to) takes priority over the range
  // keyword -- the two are alternative ways to express "since when", not
  // meant to be combined.
  if (isValidDateString(from)) {
    params.push(from);
    conditions.push(`ch.timestamp >= $${params.length}::date`);
  } else if (PERIOD_KEYS.includes(range)) {
    // today / week / month / quarter / year and the previous one of each, as Yerevan calendar days (a check-in logged
    // between 00:00 and 03:59 Yerevan belongs to that day, not to the UTC day before; the week starts on Monday).
    conditions.push(periodTimestampCondition("ch.timestamp", range, params));
  }
  if (isValidDateString(to)) {
    params.push(to);
    conditions.push(`ch.timestamp < ($${params.length}::date + interval '1 day')`);
  }
  if (user_id) {
    params.push(user_id);
    conditions.push(`ch.user_id = $${params.length}`);
  }
  if (customer_id) {
    params.push(customer_id);
    conditions.push(`ch.customer_id = $${params.length}`);
  }
  if (payments_only === "true") {
    conditions.push(`ch.amount_collected_amd IS NOT NULL`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ") || "TRUE"}` : "";
  const offsetNum = Math.max(0, Number(offset) || 0);

  // Fetch one extra row to know whether there's a next page, without a
  // separate COUNT(*) query -- trimmed back to CHECKINS_PAGE_SIZE before
  // sending.
  params.push(CHECKINS_PAGE_SIZE + 1, offsetNum);
  const { rows } = await pool.query(
    `SELECT ch.*, u.name AS user_name, c.name AS customer_name, c.category AS customer_category,
       c.customer_tier AS customer_tier, c.erp_customer_id AS customer_erp_id, -- Activity search: a 5-digit ERP ID exactly
       -- Aliased away from a bare "region" so it can't collide with the
       -- check-in's own columns when the row is spread client-side.
       c.region AS customer_region,
       COALESCE(
         (SELECT json_agg(json_build_object('id', cp.id) ORDER BY cp.id) FROM checkin_photos cp WHERE cp.checkin_id = ch.id),
         '[]'
       ) AS photos,
       COALESCE((SELECT json_agg(json_build_object('id', cf.id, 'kind', cf.kind, 'mime', cf.mime, 'version', cf.version) ORDER BY cf.id) FROM customer_files cf WHERE cf.checkin_id = ch.id), '[]') AS files,
       ${VOICE_NOTES_JSON_SQL} AS voice_notes,
       -- Lets an "Order placed" outcome row link straight to the order it
       -- created (see visitDetail.js). A scalar subquery, not a join, so a
       -- checkin never fans out into multiple rows even in the unlikely
       -- case of more than one order referencing the same checkin_id.
       ${CHECKIN_ORDER_LINKS_SQL}
     FROM checkins ch
     JOIN users u ON u.id = ch.user_id
     JOIN customers c ON c.id = ch.customer_id
     ${where}
     ORDER BY ch.timestamp DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  res.json({ rows: rows.slice(0, CHECKINS_PAGE_SIZE), has_more: rows.length > CHECKINS_PAGE_SIZE });
});

// Legacy single-photo endpoint -- still works for check-ins recorded before
// the multi-photo table existed (backfilled into checkin_photos, but this
// keeps old client caches / bookmarked URLs working).
// "End visit" (migration 106): the rep's own check-in made today at a customer and not ended yet.
checkinsRouter.get("/open", async (req, res) => {
  const customerId = Number(req.query.customer_id);
  if (!Number.isInteger(customerId)) return res.status(400).json({ error: "customer_id is required" });
  const { rows } = await pool.query(
    `SELECT id, customer_id, timestamp FROM checkins
     WHERE user_id = $1 AND customer_id = $2 AND within_range AND ended_at IS NULL
       AND (timestamp AT TIME ZONE 'Asia/Yerevan')::date = (now() AT TIME ZONE 'Asia/Yerevan')::date
     ORDER BY timestamp DESC LIMIT 1`,
    [req.user.id, customerId]
  );
  res.json(rows[0] ?? null);
});

checkinsRouter.post("/:id/end", async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE checkins SET ended_at = now() WHERE id = $1 AND user_id = $2 AND ended_at IS NULL RETURNING id, timestamp, ended_at`,
    [req.params.id, req.user.id]
  );
  if (!rows[0]) return res.status(404).json({ error: "No open visit to end" });
  res.json(rows[0]);
});

checkinsRouter.get("/:id/photo", async (req, res) => {
  const { rows } = await pool.query("SELECT user_id, photo_path FROM checkins WHERE id = $1", [
    req.params.id,
  ]);
  const checkin = rows[0];
  if (!checkin || !checkin.photo_path) {
    return res.status(404).json({ error: "Photo not found" });
  }
  if (!seesAllActivity(req.user.role) && checkin.user_id !== req.user.id) {
    return res.status(403).json({ error: "Not allowed" });
  }

  res.sendFile(path.join(uploadDirPath, checkin.photo_path), (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: "Photo not found" });
  });
});

checkinsRouter.delete("/:id/photo", requireAdmin, async (req, res) => {
  const { rows } = await pool.query("SELECT photo_path FROM checkins WHERE id = $1", [
    req.params.id,
  ]);
  const checkin = rows[0];
  if (!checkin || !checkin.photo_path) {
    return res.status(404).json({ error: "Photo not found" });
  }

  fs.unlink(path.join(uploadDirPath, checkin.photo_path), () => {});
  removeThumbnail(uploadDirPath, checkin.photo_path);
  await pool.query("UPDATE checkins SET photo_path = NULL WHERE id = $1", [req.params.id]);
  res.status(204).end();
});

// A visit's voice note (owner, 2026-11-12): the same people who see the visit's photos hear it -- the rep who recorded it and everyone who
// sees all activity. Streamed with range support (iPhone Safari needs it to play audio).
checkinsRouter.get("/voice-notes/:noteId/audio", async (req, res) => {
  const noteId = Number(req.params.noteId);
  if (!Number.isInteger(noteId) || noteId <= 0 || noteId > 2147483647) return res.status(404).json({ error: "Voice note not found" });
  const { rows } = await pool.query(
    "SELECT vn.file_path, vn.mime, ch.user_id FROM checkin_voice_notes vn JOIN checkins ch ON ch.id = vn.checkin_id WHERE vn.id = $1",
    [noteId]
  );
  const note = rows[0];
  if (!note) return res.status(404).json({ error: "Voice note not found" });
  if (!seesAllActivity(req.user.role) && note.user_id !== req.user.id) return res.status(403).json({ error: "Not allowed" });
  res.sendFile(path.join(uploadDirPath, note.file_path), { headers: { "Content-Type": note.mime, "Cache-Control": "private, max-age=31536000, immutable" } }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: "Voice note not found" });
  });
});

checkinsRouter.get("/photos/:photoId", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT cp.photo_path, cp.photo_type, ch.user_id, c.assigned_manager_id, c.sales_channel, c.checkin_for_all
     FROM checkin_photos cp
     JOIN checkins ch ON ch.id = cp.checkin_id
     LEFT JOIN customers c ON c.id = ch.customer_id
     WHERE cp.id = $1`,
    [req.params.photoId]
  );
  const photo = rows[0];
  if (!photo) return res.status(404).json({ error: "Photo not found" });
  if (!(await mayOpenCheckinPhoto(req.user, photo))) return res.status(403).json({ error: "Not allowed" });

  // A stored photo never changes (a new one gets a new id), so the phone may keep it for a year: it is downloaded once, not on every
  // open. ?size=thumb sends a small copy for grids; the original is the fallback when none can be made.
  const cacheHeaders = { "Cache-Control": "private, max-age=31536000, immutable" };
  let file = path.join(uploadDirPath, photo.photo_path);
  if (req.query.size === "thumb") file = (await thumbnailPathFor(uploadDirPath, photo.photo_path)) || file;
  else if (req.query.size === "screen") file = (await screenPathFor(uploadDirPath, photo.photo_path)) || file; // what the viewer shows first
  res.sendFile(file, { headers: cacheHeaders }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: "Photo not found" });
  });
});

checkinsRouter.delete("/photos/:photoId", requireAdmin, async (req, res) => {
  const { rows } = await pool.query("DELETE FROM checkin_photos WHERE id = $1 RETURNING photo_path", [
    req.params.photoId,
  ]);
  const photo = rows[0];
  if (!photo) return res.status(404).json({ error: "Photo not found" });

  fs.unlink(path.join(uploadDirPath, photo.photo_path), () => {});
  removeThumbnail(uploadDirPath, photo.photo_path);
  res.status(204).end();
});
