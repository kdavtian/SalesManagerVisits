import { mountVoiceRecorder, voiceFileName } from "../voiceRecorder.js";
import { api, isNoSignal } from "../api.js";
import { renderPotentialCard } from "../potential.js";
import { showToast, escapeHtml, formatDateDMY, getCurrentPosition, locationErrorHint, compressImage, rotateImageBlob, formatDistance, haversineMeters, creditedDistanceMeters, activateDialog } from "../util.js";
import { enqueueCheckin, fileBytes, isRefusedMoney, keepRefused } from "../offlineQueue.js";
import { openFileViewer } from "../fileViewer.js";
import { openSyncQueueSheet } from "../syncQueueSheet.js";
import { openOrderMenu } from "../orderMenu.js";
import { t, getLang, siteBrandGroups } from "../i18n.js";
import { icons } from "../icons.js";
import { state } from "../state.js";
import { openPhotoLightbox } from "../photoLightbox.js";
import { photoStepHintHtml, typedPhotoHtml, bindPhotoTypeChips, photoTypesJson, DEFAULT_PHOTO_TYPE } from "../checkinPhotoTypes.js";
import { openOrderTaskSheet } from "../orderTaskSheet.js";
import { loadReorderProfile, usualOrderHash } from "../reorder.js";
import { openCompetitorSheet } from "../competitorShelf.js";
import { openSignaturePad, ensureOwnSignature, clearPendingOwnSignature } from "../signaturePad.js";
import { customerSignStatement } from "../signStatement.js";
import { outcomeHints } from "../visitOutcomeHint.js";
import { BRAND_STATUS_ICONS } from "../shelfIcons.js";

// Order Placed, Revisit, Payment Collected, Assortment check, Products delivered, Other (owner, 2026-10-26: "No order" and
// "Complaint" were removed and their old records merged into Other). "customer_unavailable" is the stored value of "Products delivered".
const CAMERA_ICON = `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
  <path d="M4 8a2 2 0 0 1 2-2h1.5l1-1.5h7l1 1.5H18a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/>
  <circle cx="12" cy="13" r="3.5"/>
</svg>`;

const OUTCOME_OPTIONS = [
  { value: "order_placed", labelKey: "outcome_order_placed", icon: icons.cart },
  { value: "follow_up_required", labelKey: "outcome_follow_up_required", icon: icons.clock },
  { value: "payment_collected", labelKey: "outcome_payment_collected", icon: icons.payment },
  { value: "assortment_check", labelKey: "outcome_assortment_check", icon: icons.clipboardCheck },
  { value: "customer_unavailable", labelKey: "outcome_customer_unavailable", icon: icons.truck },
  { value: "other", labelKey: "outcome_other", icon: icons.more },
];

// Castrol/Lotos/Royal each get their own status tags; Competitors is a flat
// list of brand names (presence is implied by ticking the name, no sub-status).
const BRAND_GROUPS = siteBrandGroups([
  {
    key: "castrol",
    labelKey: "brand_group_castrol",
    options: [
      "available",
      "unavailable",
      "full_range",
      "fake",
      "imported_us",
      "imported_dubai",
      "imported_ru",
      "imported_other",
    ].map((v) => ({ value: v, labelKey: `brand_status_${v}` })),
  },
  {
    key: "lotos",
    labelKey: "brand_group_lotos",
    options: ["available", "unavailable", "full_range"].map((v) => ({ value: v, labelKey: `brand_status_${v}` })),
  },
  {
    key: "royal",
    labelKey: "brand_group_royal",
    options: ["available", "unavailable", "full_range"].map((v) => ({ value: v, labelKey: `brand_status_${v}` })),
  },
  {
    key: "competitors",
    labelKey: "brand_group_competitors",
    options: [], // the competitors sheet (competitorShelf.js) reads the live list: competitorBrandList.js
  },
]);

// The two cards of "Products found at this location": one "KAD products" card (Castrol, Lotos and Royal in one sheet) and Competitors.
const BRAND_CARDS = [
  { key: "kad", labelKey: "brand_group_kad", groups: siteBrandGroups(["castrol", "lotos", "royal"]) },
  { key: "competitors", labelKey: "brand_group_competitors", groups: ["competitors"] },
];

// The shop's whole monthly oil need is no longer a field of the visit (owner, 2026-11-17): it is the total of the customer's volume potential,
// and the «Պոտենցիալ» card above the form offers an optional "Update potential" chip when that is missing or over 90 days old.

export async function renderCheckin(root, navigate, customerId) {
  root.innerHTML = `<div class="checkin-view"><p class="loading-state" role="status">${t("loading")}</p></div>`;
  const container = root.querySelector(".checkin-view");

  let customer, settings;
  try {
    [customer, settings] = await Promise.all([api.getCustomer(customerId), api.getSettings()]);
  } catch (err) {
    container.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    return;
  }
  const radiusMeters = settings.checkin_radius_meters;
  // Admin can switch the Check-in allowance off in Settings: then nobody is blocked for distance.
  const allowanceOn = settings.checkin_allowance_enabled !== false;
  // the tiles that fit today's plan (overdue debt, an order to deliver, the reorder rhythm): an accent and a reason, never pre-ticked
  const hints = outcomeHints(customer);

  // Owner, 2026-12-13: the visit outcome (the reason for the visit) comes first, right under the name; the location and the potential follow
  // as one row of small chips (the location's full card and the big "Rate now" box were the biggest things on the screen).
  container.innerHTML = `
    <div class="checkin-head">
      <h1>${escapeHtml(customer.name)}</h1>
      <button type="button" class="icon-btn" id="checkin-close-btn" aria-label="${t("close")}"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
    </div>

    <form id="checkin-form">
      <label class="outcome-label">
        ${t("visit_outcome")}
        <div class="outcome-grid">
          ${OUTCOME_OPTIONS.map(
            (o) => `
            <label class="outcome-chip${hints[o.value] ? " outcome-chip-hint" : ""}">
              <input type="checkbox" name="outcomes" value="${o.value}" />
              <span class="outcome-icon">${o.icon}</span>
              <span class="outcome-text"><span>${t(o.labelKey)}</span>${hints[o.value] ? `<small class="outcome-hint">${escapeHtml(t(`ci_hint_${hints[o.value]}`))}</small>` : ""}</span>
            </label>
          `
          ).join("")}
        </div>
        <p class="form-error" id="outcome-error" hidden>${t("select_outcome_required")}</p>
      </label>

      <label id="amount-collected-field" hidden>
        ${t("amount_collected_amd")}
        <input type="number" name="amount_collected_amd" id="amount-collected-input" min="1" step="any" inputmode="numeric" placeholder="${t("amount_collected_placeholder")}" />
        <p class="form-error" id="amount-collected-error" hidden>${t("amount_collected_required")}</p>
      </label>
      <!-- Money without a delivery: the customer signs the payment slip the app makes (owner, 2026-10-27). With delivered orders the act's
           signature covers it (the payment is written on the act). -->
      <div class="slip-sign-block" id="slip-sign-block" hidden>
        <span class="delivered-orders-title">${t("slip_sign_hint")}</span>
        <!-- or a photo of the paper slip the customer signed (owner, 2026-10-27) -->
        <div class="photo-thumb-grid" id="slip-thumb-grid"></div>
        <input type="file" id="slip-photo-input" accept="image/*" capture="environment" class="visually-hidden" />
        <div class="blank-actions">
          <button type="button" class="camera-btn" id="slip-photo-btn">${CAMERA_ICON}<span id="slip-photo-label">${t("slip_photo_button")}</span></button>
          <button type="button" class="camera-btn" id="slip-sign-btn">${icons.pencil}<span>${t("signature_button")}</span></button>
        </div>
        <div class="sign-chip" id="slip-sign-chip" hidden>
          <img id="slip-sign-img" alt="" />
          <span>${t("slip_signed")}</span>
          <button type="button" class="photo-remove-btn sign-chip-remove" id="slip-sign-remove" aria-label="${t("remove_photo")}">&times;</button>
        </div>
        <p class="form-error" id="slip-sign-error" hidden>${t("slip_sign_required")}</p>
      </div>

      <div id="delivered-orders-field" class="delivered-orders-field" hidden>
        <span class="delivered-orders-title">${t("delivered_orders_title")}</span>
        <div id="delivered-orders-list" class="delivered-orders-list"></div>
        <!-- The signed order blank: a photo OR the customer's electronic signature on the phone is required (owner, 2026-10-26). -->
        <div class="blank-photo-block">
          <span class="delivered-orders-title">${t("delivered_blank_title")}</span>
          <div class="photo-thumb-grid" id="blank-thumb-grid"></div>
          <input type="file" id="blank-photo-input" accept="image/*" capture="environment" class="visually-hidden" />
          <div class="blank-actions">
            <button type="button" class="camera-btn" id="blank-photo-btn">${CAMERA_ICON}<span id="blank-photo-label">${t("take_photo")}</span></button>
            <button type="button" class="camera-btn" id="blank-sign-btn">${icons.pencil}<span>${t("signature_button")}</span></button>
          </div>
          <div class="sign-chip" id="blank-sign-chip" hidden>
            <img id="blank-sign-img" alt="" />
            <span>${t("signature_customer_signed")}</span>
            <button type="button" class="photo-remove-btn sign-chip-remove" id="blank-sign-remove" aria-label="${t("remove_photo")}">&times;</button>
          </div>
          <p class="form-error" id="blank-photo-error" hidden>${t("delivered_blank_required")}</p>
        </div>
      </div>

      <label id="available-products-field" hidden>
        ${t("available_products_label")}
        <button type="button" class="btn btn-block" id="available-products-btn">${t("select_available_products")}</button>
      </label>

      <!-- the location and the potential: one row of chips under the outcome (owner, 2026-12-13); what management asked for here and
           Vaghinak's talking points follow, no longer between the name and the outcome. Far from the customer is the case that matters: it is
           a full amber card above the row instead of the chip (owner, 2026-12-13: "invert the emphasis") -->
      <div class="loc-far-card" id="checkin-far" role="status" hidden></div>
      <div class="checkin-meta">
        <span class="loc-chip" id="verify-banner" role="status" aria-busy="true"><span class="loc-chip-text">${t("getting_location")}</span></span>
        <div id="checkin-potential"></div>
      </div>
      <div class="gps-status" id="gps-status" hidden></div>
      <div id="checkin-tasks"></div>
      <div id="checkin-points"></div>

      <!-- while the shelf box below shows, these two buttons move into it (paintShelfRule): the box then holds the real actions, not only the excuse -->
      <label class="brands-label">
        ${t("products_found")}
        <div class="brand-group-grid" id="brand-group-grid">
          ${BRAND_CARDS.map(
            (c) => `
            <button type="button" class="brand-group-btn" data-brand-card="${c.key}">${t(c.labelKey)}</button>
          `
          ).join("")}
        </div>
      </label>
      <!-- the shelf (owner, 2026-11-20): a reminder at a shop's first visit, required when it still has none or the last one is 60+ days old -->
      <div class="shelf-rule" id="shelf-rule" hidden>
        <p class="shelf-rule-text" id="shelf-rule-text"></p>
        <div class="shelf-rule-actions" id="shelf-rule-actions"></div>
        <button type="button" class="shelf-skip-btn" id="shelf-skip-btn" aria-expanded="false">${t("shelf_skip")}</button>
        <label class="shelf-skip-field" id="shelf-skip-field" hidden>
          <span>${t("shelf_skip_reason")}</span>
          <input type="text" id="shelf-skip-reason" maxlength="300" autocomplete="off" />
        </label>
        <p class="form-error" id="shelf-error" role="alert" hidden>${t("shelf_error")}</p>
      </div>


      <label id="note-field">
        <span id="note-label">${t("note_optional")}</span>
        <textarea name="note" rows="3" placeholder="${t("note_placeholder")}"></textarea>
        <p class="form-error" id="note-error" hidden>${t("note_required_for_other")}</p>
      </label>

      <div class="camera-field">
        <input type="file" name="photo" accept="image/*" capture="environment" id="photo-input" class="visually-hidden" />
        ${photoStepHintHtml()}
        <div class="photo-thumb-grid photo-typed-list" id="photo-thumb-grid"></div>
        <div class="capture-row">
          <button type="button" class="camera-btn" id="camera-btn" aria-label="${t("take_photo")}">
            ${CAMERA_ICON}
            <span id="camera-btn-label">${t("take_photo")}</span>
          </button>
          <div class="voice-slot" id="voice-slot"></div>
        </div>
        <label class="high-res-photo-toggle">
          <input type="checkbox" id="high-res-photo-toggle" />
          <span class="high-res-photo-label">${t("high_res_photo")}</span>
        </label>
      </div>

      <p class="form-error" id="checkin-error" hidden></p>
      <!-- why Save is off, next to it (client rule = server rule): too far from the customer; the full explanation + map is up with the location -->
      <p class="form-error" id="checkin-far-reason" role="status" hidden></p>
      <button type="submit" class="btn btn-primary btn-block" id="checkin-submit" disabled>
        ${t("locating")}
      </button>
    </form>
    <div id="checkin-result" hidden></div>
  `;
  // A potential customer's level is asked at the visit, not when the customer is added (owner, 2026-10-25).
  const potentialSlot = container.querySelector("#checkin-potential");
  const paintPotential = () =>
    renderPotentialCard(potentialSlot, customer, {
      askFresh: true, // at the visit: a level never set or older than 60 days is asked again
      compact: true, // one row of chips after the outcome; the full card opens with its "more" button
      reload: async () => {
        customer = await api.getCustomer(customerId);
        paintPotential();
      },
    });
  paintPotential();
  container.querySelector("#checkin-close-btn").addEventListener("click", () => navigate.goBack(`#/customers/${customerId}`));

  // Open "make an order" tasks of this rep at this customer (filled by showCustomerTasks below);
  // submitting a check-in without an order shows them as a bottom sheet first.
  let openOrderTasks = [];
  let orderTaskAnswered = false;
  let skippedOrderTasks = null;

  // Vaghinak's talking points for this customer this week (the weekly AI strategy), when management switched them on. Online only: a visit
  // without network simply shows none.
  api
    .getSalesPoints(customerId)
    .then(({ points }) => {
      const slot = container.querySelector("#checkin-points");
      if (!slot || !points?.length) return;
      slot.innerHTML = `<div class="card ci-points"><h2 class="section-title section-title-tight">${escapeHtml(t("ci_points_title"))}</h2>
        <ul>${points.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul><p class="muted ci-points-note">${escapeHtml(t("ci_points_note"))}</p></div>`;
    })
    .catch(() => {});

  // What management asked for at this customer (open tasks): shown above the
  // form so the visit covers them; tap one to tick its checklist off.
  (async function showCustomerTasks() {
    const slot = container.querySelector("#checkin-tasks");
    if (!slot) return;
    try {
      const tasksModule = await import("./tasks.js");
      const load = async () => {
        const { rows, today } = await tasksModule.loadCustomerTasks(customerId);
        const mine = rows.filter((r) => r.assignee_id === state.user.id || r.creator_id === state.user.id);
        openOrderTasks = mine.filter((r) => (r.auto_kind === "reorder_followup" || r.task_kind === "make_order") && r.assignee_id === state.user.id);
        slot.innerHTML = mine.length
          ? `<h2 class="section-title section-title-tight">${t("tasks_customer_title")}</h2><div class="card-list">${mine.map((r) => tasksModule.taskCardHtml(r, today, { showCustomer: false })).join("")}</div>`
          : "";
        slot.querySelectorAll("[data-task-id]").forEach((el) =>
          el.addEventListener("click", () => tasksModule.openTaskSheet(Number(el.dataset.taskId), { onChanged: load, navigate }))
        );
      };
      await load();
    } catch {
      /* optional card */
    }
  })();

  const gpsStatus = container.querySelector("#gps-status");
  const verifyBanner = container.querySelector("#verify-banner");
  const submitBtn = container.querySelector("#checkin-submit");
  const form = container.querySelector("#checkin-form");
  const errorEl = container.querySelector("#checkin-error");
  const resultEl = container.querySelector("#checkin-result");
  const photoInput = container.querySelector("#photo-input");
  const cameraBtn = container.querySelector("#camera-btn");
  // the voice note next to Take photo (owner, 2026-11-12)
  const voice = mountVoiceRecorder(container.querySelector("#voice-slot"));
  const cameraBtnLabel = container.querySelector("#camera-btn-label");
  const photoThumbGrid = container.querySelector("#photo-thumb-grid");
  const highResToggle = container.querySelector("#high-res-photo-toggle");
  const outcomeError = container.querySelector("#outcome-error");
  const noteLabel = container.querySelector("#note-label");
  const noteError = container.querySelector("#note-error");
  const noteInput = container.querySelector('textarea[name="note"]');
  // "Other" must be explained: the note stops being optional while Other is ticked (the office check-in has nothing to explain).
  const noteRequired = () => container.querySelector('input[name="outcomes"][value="other"]').checked && !customer.checkin_for_all;
  function syncNoteRequirement() {
    const required = noteRequired();
    noteLabel.textContent = required ? t("note_required") : t("note_optional");
    if (!required) noteError.hidden = true;
  }
  noteInput.addEventListener("input", () => {
    noteError.hidden = true;
  });
  // With "Order placed" ticked the button says what will happen next: confirm the check-in AND open the order menu.
  const submitLabel = () => (container.querySelector('input[name="outcomes"][value="order_placed"]')?.checked ? t("submit_checkin_and_order") : t("submit_checkin"));

  let position = null;
  let photos = [];
  const MAX_PHOTOS = 5;
  const brandStatus = Object.fromEntries(BRAND_GROUPS.map((g) => [g.key, []]));
  // per competitor brand: bottles / drum / not available (owner, 2026-11-19; competitorShelf.js). The brands with bottles or a drum also go
  // into brandStatus.competitors, which every other screen reads.
  const competitorPacks = Object.create(null); // any brand word can be a key
  // per brand and product line (bottles / drum / not available) and the prices typed per volume (owner, 2026-11-19)
  const competitorLinePacks = Object.create(null);
  const competitorPrices = new Map();
  let competitorSheetOpening = false;

  // Which of this customer's own previously-ordered products the rep found
  // in stock right now -- distinct from brandStatus above (that's the
  // general market landscape; this is specific to what this shop has
  // actually bought from us before). Fetched lazily the first time the
  // picker opens, since most check-ins never touch this outcome.
  let orderedProducts = null;
  let selectedAvailableProducts = new Set();

  const availableProductsField = container.querySelector("#available-products-field");
  const availableProductsBtn = container.querySelector("#available-products-btn");

  function syncAvailableProductsVisibility() {
    const checked = container.querySelector('input[name="outcomes"][value="assortment_check"]').checked;
    availableProductsField.hidden = !checked;
  }

  function paintAvailableProductsBtn() {
    availableProductsBtn.textContent = selectedAvailableProducts.size
      ? `${t("select_available_products")} (${selectedAvailableProducts.size})`
      : t("select_available_products");
  }

  async function openAvailableProductsSheet() {
    if (!orderedProducts) {
      availableProductsBtn.disabled = true;
      availableProductsBtn.textContent = t("loading");
      try {
        orderedProducts = await api.customerOrderedProducts(customerId);
      } catch {
        orderedProducts = [];
      }
      availableProductsBtn.disabled = false;
      paintAvailableProductsBtn();
    }

    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    overlay.innerHTML = `
      <div class="sheet">
        <button type="button" class="icon-btn sheet-close-x" data-action="close-sheet" aria-label="${t("close")}">${icons.close}</button>
        <h2>${t("select_available_products")}</h2>
        ${
          orderedProducts.length
            ? `<div class="brand-grid">
                ${orderedProducts
                  .map((p, i) => {
                    const label = p.brand ? `${p.brand} — ${p.product_name}` : p.product_name;
                    return `
                <label class="brand-chip">
                  <input type="checkbox" data-index="${i}" ${selectedAvailableProducts.has(label) ? "checked" : ""} />
                  <span>${escapeHtml(label)}</span>
                </label>`;
                  })
                  .join("")}
              </div>`
            : `<p class="empty-state">${t("no_ordered_products_found")}</p>`
        }
        <div class="sheet-actions">
          <button type="button" class="btn btn-primary btn-block" id="available-products-done">${t("done")}</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    activateDialog(overlay);
    const apply = () => {
      selectedAvailableProducts = new Set(
        [...overlay.querySelectorAll("input[type=\"checkbox\"]:checked")].map((input) => {
          const p = orderedProducts[Number(input.dataset.index)];
          return p.brand ? `${p.brand} — ${p.product_name}` : p.product_name;
        })
      );
      paintAvailableProductsBtn();
      overlay.remove();
    };
    overlay.addEventListener("click", (e) => e.target === overlay && apply());
    overlay.querySelector('[data-action="close-sheet"]').addEventListener("click", apply);
    overlay.querySelector("#available-products-done").addEventListener("click", apply);
  }

  availableProductsBtn.addEventListener("click", openAvailableProductsSheet);

  // ---- the shelf rule (owner, 2026-11-20; server field/shelfData.js) ----------------------------------------------------------------------
  // off: an office check-in, a never-visited channel, or an older server that sends no shelf facts
  const SHELF_FRESH_DAYS = 60;
  const shelfAgeDays = customer.shelf_last_at ? Math.floor((Date.now() - new Date(customer.shelf_last_at).getTime()) / 86_400_000) : null;
  const shelfMode =
    customer.checkin_for_all || customer.requires_visit === false || customer.checkins_count === undefined
      ? "off"
      : customer.shelf_last_at
        ? shelfAgeDays > SHELF_FRESH_DAYS
          ? "required"
          : "off"
        : customer.checkins_count > 0
          ? "required"
          : "nudge";
  const shelfRule = container.querySelector("#shelf-rule");
  const shelfSkipBtn = container.querySelector("#shelf-skip-btn");
  const shelfSkipField = container.querySelector("#shelf-skip-field");
  const shelfSkipInput = container.querySelector("#shelf-skip-reason");
  const shelfError = container.querySelector("#shelf-error");
  const shelfActions = container.querySelector("#shelf-rule-actions");
  const brandsLabel = container.querySelector(".brands-label");
  const shelfFilled = () => BRAND_GROUPS.some((g) => brandStatus[g.key].length) || Object.keys(competitorPacks).length > 0;
  const shelfSkipReason = () => (shelfSkipField.hidden ? "" : shelfSkipInput.value.trim());
  function paintShelfRule() {
    if (shelfMode === "off") return;
    const filled = shelfFilled();
    shelfRule.hidden = filled;
    if (filled) shelfError.hidden = true;
    // the box holds the two real actions (KAD products / Competitors) while it shows; once the shelf is filled they go back under their title
    const grid = container.querySelector("#brand-group-grid");
    const home = filled ? brandsLabel : shelfActions;
    if (grid.parentElement !== home) home.appendChild(grid);
    // ... and their title hides meanwhile, so no heading sits empty above the box (review of #785)
    brandsLabel.hidden = !filled;
    shelfRule.classList.toggle("shelf-rule-required", shelfMode === "required");
    container.querySelector("#shelf-rule-text").textContent =
      shelfMode === "nudge" ? t("shelf_nudge") : customer.shelf_last_at ? t("shelf_required_old").replace("{n}", shelfAgeDays) : t("shelf_required_none");
    // "could not check" is offered only where the shelf is required; a first-visit reminder needs no excuse
    shelfSkipBtn.hidden = shelfMode !== "required";
  }
  shelfSkipBtn.addEventListener("click", () => {
    shelfSkipField.hidden = !shelfSkipField.hidden;
    shelfSkipBtn.setAttribute("aria-expanded", String(!shelfSkipField.hidden));
    if (!shelfSkipField.hidden) shelfSkipInput.focus();
  });
  shelfSkipInput.addEventListener("input", () => (shelfError.hidden = true));
  paintShelfRule();

  const cardCount = (card) => (card.key === "competitors" ? Object.keys(competitorPacks).length : card.groups.reduce((n, key) => n + brandStatus[key].length, 0));
  const cardGroupsHaveValues = (card) => cardCount(card) > 0;
  function paintBrandGroupButtons() {
    container.querySelectorAll("[data-brand-card]").forEach((btn) => {
      const card = BRAND_CARDS.find((c) => c.key === btn.dataset.brandCard);
      const count = cardCount(card);
      btn.classList.toggle("brand-group-btn-active", cardGroupsHaveValues(card));
      btn.textContent = count ? `${t(card.labelKey)} (${count})` : t(card.labelKey);
    });
    paintShelfRule();
  }

  // One bottom sheet per card. "KAD products" shows two columns: Castrol on the left, Lotos with Royal under it on the right
  // (owner, 2026-10-26); Competitors is one list.
  function openBrandSheet(card) {
    if (card.key === "competitors") {
      if (competitorSheetOpening) return; // a second tap while the list loads opens no second sheet
      competitorSheetOpening = true;
      openCompetitorSheet({
        title: t(card.labelKey),
        packs: competitorPacks,
        linePacks: competitorLinePacks,
        prices: competitorPrices,
        onApply: () => {
          brandStatus.competitors = Object.entries(competitorPacks).filter(([, v]) => !v.includes("none")).map(([k]) => k);
          paintBrandGroupButtons();
        },
      }).finally(() => (competitorSheetOpening = false));
      return;
    }
    const groups = card.groups.map((key) => BRAND_GROUPS.find((g) => g.key === key));
    const selected = Object.fromEntries(groups.map((g) => [g.key, new Set(brandStatus[g.key])]));
    const sectionHtml = (g) => `
      <section class="brand-sheet-section" data-sheet-group="${g.key}">
        ${card.groups.length > 1 ? `<h3 class="brand-sheet-heading">${escapeHtml(t(g.labelKey))}</h3>` : ""}
        <div class="brand-grid">
          ${g.options
            .map(
              (o) => `
            <label class="brand-chip${BRAND_STATUS_ICONS[o.value] ? ` bs-chip bs-${BRAND_STATUS_ICONS[o.value].tone}` : ""}">
              <input type="checkbox" value="${o.value}" ${selected[g.key].has(o.value) ? "checked" : ""} />
              ${BRAND_STATUS_ICONS[o.value] ? `<span class="bs-icon" data-bs-icon="${o.value}">${BRAND_STATUS_ICONS[o.value].icon}</span>` : ""}
              <span>${escapeHtml(t(o.labelKey))}</span>
            </label>
          `
            )
            .join("")}
        </div>
      </section>`;
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    overlay.innerHTML = `
      <div class="sheet brand-sheet brand-sheet-${card.key}">
        <button type="button" class="icon-btn sheet-close-x" data-action="close-sheet" aria-label="${t("close")}">${icons.close}</button>
        <h2>${escapeHtml(t(card.labelKey))}</h2>
        ${
          card.key === "kad" && groups.length > 1
            ? `<div class="brand-sheet-columns">
                <div class="brand-sheet-col">${sectionHtml(groups[0])}</div>
                <div class="brand-sheet-col">${groups.slice(1).map(sectionHtml).join("")}</div>
              </div>`
            : groups.map(sectionHtml).join("")
        }
        <div class="sheet-actions">
          <button type="button" class="btn btn-primary btn-block" id="brand-sheet-done">${t("done")}</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    activateDialog(overlay);
    // Every way out (Close button, X, a tap beside the sheet) keeps what was ticked: nothing the rep selected is lost by closing.
    const apply = () => {
      overlay.querySelectorAll("[data-sheet-group]").forEach((section) => {
        brandStatus[section.dataset.sheetGroup] = [...section.querySelectorAll('input[type="checkbox"]:checked')].map((i) => i.value);
      });
      paintBrandGroupButtons();
      overlay.remove();
    };
    overlay.addEventListener("click", (e) => e.target === overlay && apply());
    overlay.querySelector('[data-action="close-sheet"]').addEventListener("click", apply);

    // "Available" and "Not available" are contradictory -- picking one clears
    // the other. "Full range" implies "Available": ticking it ticks Available
    // and locks Not available until Full range is unticked. Every other tag
    // stays freely combinable. Each section (Castrol, Lotos, Royal) follows this on its own.
    function syncExclusive(section, changed) {
      const box = (value) => section.querySelector(`input[value="${value}"]`);
      const available = box("available");
      const unavailable = box("unavailable");
      const full = box("full_range");
      if (!available || !unavailable) return;
      if (changed === "unavailable" && unavailable.checked) {
        available.checked = false;
        if (full) full.checked = false;
      } else if (changed === "available" && available.checked) {
        unavailable.checked = false;
      }
      if (full?.checked) {
        available.checked = true;
        unavailable.checked = false;
      }
      unavailable.disabled = Boolean(full?.checked);
      unavailable.closest("label")?.classList.toggle("is-disabled", unavailable.disabled);
    }
    overlay.querySelectorAll("[data-sheet-group]").forEach((section) => {
      section.querySelectorAll('input[type="checkbox"]').forEach((input) => {
        input.addEventListener("change", () => syncExclusive(section, input.value));
      });
      syncExclusive(section);
    });

    overlay.querySelector("#brand-sheet-done").addEventListener("click", apply);
  }

  container.querySelectorAll("[data-brand-card]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const card = BRAND_CARDS.find((c) => c.key === btn.dataset.brandCard);
      if (card) openBrandSheet(card);
    });
  });

  const amountField = container.querySelector("#amount-collected-field");
  const amountInput = container.querySelector("#amount-collected-input");
  const amountError = container.querySelector("#amount-collected-error");

  function syncAmountFieldVisibility() {
    const collected = container.querySelector('input[name="outcomes"][value="payment_collected"]').checked;
    amountField.hidden = !collected;
    syncSlipSign();
    if (!collected) {
      amountInput.value = "";
      amountError.hidden = true;
    }
  }

  // "Products delivered": which of this customer's CONFIRMED / PACKED orders were handed over. They move to Delivered on submit.
  const deliveredField = container.querySelector("#delivered-orders-field");
  const deliveredList = container.querySelector("#delivered-orders-list");
  let deliverableLoaded = false;

  async function loadDeliverableOrders() {
    deliverableLoaded = true;
    deliveredList.innerHTML = `<p class="muted">${t("loading")}</p>`;
    try {
      const orders = await api.getDeliverableOrders(customerId);
      if (!orders.length) {
        deliveredList.innerHTML = `<p class="muted">${t("delivered_orders_none")}</p>`;
        return;
      }
      deliveredList.innerHTML = orders
        .map(
          (o) => `
          <label class="delivered-order-row">
            <input type="checkbox" name="delivered_orders" value="${o.id}" ${orders.length === 1 ? "checked" : ""} />
            <span class="delivered-order-main">
              <strong>${escapeHtml(o.order_code || `#${o.id}`)}</strong>
              <span class="muted">${escapeHtml(formatDateDMY(o.created_at))} · ${o.unit_count} ${t("delivered_orders_units")}</span>
            </span>
            <span class="delivered-order-total">${Number(o.total_amd).toLocaleString("en-US")}</span>
            <span class="badge ${o.status === "packed_stock_out" ? "badge-success" : "badge-neutral"}">${t(o.status === "packed_stock_out" ? "delivered_orders_packed" : "delivered_orders_confirmed")}</span>
          </label>`
        )
        .join("");
    } catch {
      deliverableLoaded = false; // offline or failed: the check-in still goes through, the office marks the delivery
      deliveredList.innerHTML = `<p class="muted">${t("delivered_orders_offline")}</p>`;
    }
  }

  function syncDeliveredVisibility() {
    const on = container.querySelector('input[name="outcomes"][value="customer_unavailable"]').checked;
    deliveredField.hidden = !on;
    if (on && !deliverableLoaded) loadDeliverableOrders();
    syncSlipSign();
  }
  // The payment slip's signature button: money collected and no order ticked as delivered (then the act carries the payment instead).
  function syncSlipSign() {
    const collected = container.querySelector('input[name="outcomes"][value="payment_collected"]').checked;
    const delivering = container.querySelector('input[name="outcomes"][value="customer_unavailable"]').checked && Boolean(deliveredList.querySelector('input[name="delivered_orders"]:checked'));
    container.querySelector("#slip-sign-block").hidden = !collected || delivering;
  }
  deliveredList.addEventListener("change", syncSlipSign);

  container.querySelectorAll('input[name="outcomes"]').forEach((input) => {
    input.addEventListener("change", () => {
      outcomeError.hidden = true;
      if (!submitBtn.disabled) submitBtn.textContent = submitLabel();
      syncAmountFieldVisibility();
      syncDeliveredVisibility();
      syncAvailableProductsVisibility();
      syncNoteRequirement();
    });
  });
  amountInput.addEventListener("input", () => {
    amountError.hidden = true;
  });

  // The photo of the signed order blank ("Products delivered"): required, up to MAX_BLANK_PHOTOS pages. Always re-encoded at a size
  // where the printed text and the signatures stay readable (documents are not price tags: no "High resolution" tick needed).
  const MAX_BLANK_PHOTOS = 6;
  const blankPhotos = [];
  const blankInput = container.querySelector("#blank-photo-input");
  const blankBtn = container.querySelector("#blank-photo-btn");
  const blankLabel = container.querySelector("#blank-photo-label");
  const blankGrid = container.querySelector("#blank-thumb-grid");
  const blankError = container.querySelector("#blank-photo-error");
  function paintBlankThumbs() {
    blankGrid.innerHTML = blankPhotos
      .map(
        (photo, i) => `
        <div class="photo-thumb">
          <img src="${photo.url}" alt="${t("delivered_blank_title")}" />
          <button type="button" class="photo-remove-btn" data-index="${i}" aria-label="${t("remove_photo")}">&times;</button>
          <button type="button" class="photo-rotate-btn" data-rotate="${i}" aria-label="${t("rotate_right")}">&#8635;</button>
        </div>`
      )
      .join("");
    blankGrid.querySelectorAll(".photo-rotate-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const photo = blankPhotos[Number(btn.dataset.rotate)];
        btn.disabled = true;
        try {
          const turned = await rotateImageBlob(photo.blob, 90);
          URL.revokeObjectURL(photo.url);
          photo.blob = turned;
          photo.url = URL.createObjectURL(turned);
          paintBlankThumbs();
        } catch {
          btn.disabled = false;
        }
      });
    });
    blankGrid.querySelectorAll(".photo-thumb img").forEach((img, i) => {
      img.addEventListener("click", () => openPhotoLightbox(blankPhotos.map((photo) => photo.url), i));
    });
    blankGrid.querySelectorAll(".photo-remove-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        URL.revokeObjectURL(blankPhotos[Number(btn.dataset.index)].url);
        blankPhotos.splice(Number(btn.dataset.index), 1);
        paintBlankThumbs();
      });
    });
    blankLabel.textContent = blankPhotos.length ? t("add_another_photo") : t("take_photo");
    blankBtn.hidden = blankPhotos.length >= MAX_BLANK_PHOTOS;
  }
  blankBtn.addEventListener("click", () => blankInput.click());
  blankInput.addEventListener("change", async () => {
    const file = blankInput.files[0];
    blankInput.value = "";
    if (!file) return;
    try {
      const compressed = await compressImage(file, { maxDimension: 2400, quality: 0.9 });
      blankPhotos.push({ blob: compressed, url: URL.createObjectURL(compressed) });
      blankError.hidden = true;
      paintBlankThumbs();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  });

  // Photos of the paper payment slip the customer signed (owner, 2026-10-27: "not only electronic one").
  const slipPhotos = [];
  const slipInput = container.querySelector("#slip-photo-input");
  const slipPhotoBtn = container.querySelector("#slip-photo-btn");
  const slipGrid = container.querySelector("#slip-thumb-grid");
  function paintSlipThumbs() {
    slipGrid.innerHTML = slipPhotos
      .map(
        (photo, i) => `
        <div class="photo-thumb">
          <img src="${photo.url}" alt="${t("slip_photo_button")}" />
          <button type="button" class="photo-remove-btn" data-index="${i}" aria-label="${t("remove_photo")}">&times;</button>
          <button type="button" class="photo-rotate-btn" data-rotate="${i}" aria-label="${t("rotate_right")}">&#8635;</button>
        </div>`
      )
      .join("");
    slipGrid.querySelectorAll(".photo-rotate-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const photo = slipPhotos[Number(btn.dataset.rotate)];
        btn.disabled = true;
        try {
          const turned = await rotateImageBlob(photo.blob, 90);
          URL.revokeObjectURL(photo.url);
          photo.blob = turned;
          photo.url = URL.createObjectURL(turned);
          paintSlipThumbs();
        } catch {
          btn.disabled = false;
        }
      });
    });
    slipGrid.querySelectorAll(".photo-thumb img").forEach((img, i) => {
      img.addEventListener("click", () => openPhotoLightbox(slipPhotos.map((photo) => photo.url), i));
    });
    slipGrid.querySelectorAll(".photo-remove-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        URL.revokeObjectURL(slipPhotos[Number(btn.dataset.index)].url);
        slipPhotos.splice(Number(btn.dataset.index), 1);
        paintSlipThumbs();
      });
    });
    container.querySelector("#slip-photo-label").textContent = slipPhotos.length ? t("add_another_photo") : t("slip_photo_button");
    slipPhotoBtn.hidden = slipPhotos.length >= MAX_BLANK_PHOTOS;
    if (slipPhotos.length) container.querySelector("#slip-sign-error").hidden = true;
  }
  slipPhotoBtn.addEventListener("click", () => slipInput.click());
  slipInput.addEventListener("change", async () => {
    const file = slipInput.files[0];
    slipInput.value = "";
    if (!file) return;
    try {
      const compressed = await compressImage(file, { maxDimension: 2400, quality: 0.9 });
      slipPhotos.push({ blob: compressed, url: URL.createObjectURL(compressed) });
      paintSlipThumbs();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  });

  // The customer's electronic signature on the delivery-acceptance act (owner, 2026-10-26): the rep hands the phone over, the customer signs ONCE
  // for every ticked order, the server makes one signed PDF per order. The rep's own signature comes from their profile (drawn the first time).
  let customerSignature = null; // { blob, url }
  let ownSignaturePending = null; // the rep's own signature, when it could not be uploaded yet (offline)
  const signBtn = container.querySelector("#blank-sign-btn");
  const signChip = container.querySelector("#blank-sign-chip");
  // One customer signature for the visit: on the act when orders are delivered, otherwise on the payment slip.
  const slipBtn = container.querySelector("#slip-sign-btn");
  const slipChip = container.querySelector("#slip-sign-chip");
  function paintSignature() {
    signChip.hidden = !customerSignature;
    signBtn.hidden = Boolean(customerSignature);
    slipChip.hidden = !customerSignature;
    slipBtn.hidden = Boolean(customerSignature);
    if (customerSignature) {
      container.querySelector("#blank-sign-img").src = customerSignature.url;
      container.querySelector("#slip-sign-img").src = customerSignature.url;
    }
  }
  // The warning sheet before saving money nobody confirmed: "Go back" (default) or "Save anyway".
  let unconfirmedAccepted = false;
  function confirmUnconfirmedPayment() {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "sheet-overlay";
      overlay.innerHTML = `
        <div class="sheet unconfirmed-payment-sheet" role="alertdialog" aria-modal="true" aria-labelledby="unconfirmed-title">
          <h2 id="unconfirmed-title">${t("unconfirmed_payment_title")}</h2>
          <p>${t("unconfirmed_payment_text")}</p>
          <div class="sheet-actions">
            <button type="button" class="btn" data-act="back">${t("unconfirmed_payment_back")}</button>
            <button type="button" class="btn btn-danger" data-act="save">${t("unconfirmed_payment_save")}</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);
      activateDialog(overlay);
      const done = (ok) => {
        overlay.remove();
        resolve(ok);
      };
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) return done(false);
        const act = e.target.closest("[data-act]")?.dataset.act;
        if (act) done(act === "save");
      });
    });
  }
  // What the customer's signature covers right now: the ticked delivered orders and the money typed in.
  function signingFor() {
    const delivering = container.querySelector('input[name="outcomes"][value="customer_unavailable"]').checked;
    const boxes = delivering ? [...deliveredList.querySelectorAll('input[name="delivered_orders"]:checked')] : [];
    const collected = container.querySelector('input[name="outcomes"][value="payment_collected"]').checked;
    return {
      orderIds: boxes.map((b) => Number(b.value)),
      orderCodes: boxes.map((b) => b.closest(".delivered-order-row")?.querySelector("strong")?.textContent.trim() || `#${b.value}`),
      paymentAmd: collected ? Math.round(Number(amountInput.value)) || 0 : 0,
    };
  }
  const signingKey = (f) => JSON.stringify([f.orderIds, f.paymentAmd]);
  async function askCustomerSignature(btn, hintKey = "signature_customer_hint") {
    const covers = signingFor();
    // The customer reads the amount before signing for it: it has to be typed first.
    if (container.querySelector('input[name="outcomes"][value="payment_collected"]').checked && !(covers.paymentAmd > 0)) {
      amountError.hidden = false;
      amountInput.focus();
      return;
    }
    btn.disabled = true;
    try {
      const own = await ensureOwnSignature();
      if (!own.ok) return;
      ownSignaturePending = own.pending;
      // "I received order X [and paid Y]. My debt is Z." (owner, 2026-10-27: the customer must know what he is signing for)
      const statement = await customerSignStatement(customerId, covers);
      const blob = await openSignaturePad({ title: t("signature_customer_title"), hint: t(hintKey), doneLabel: t("signature_sign"), statement });
      if (!blob) return;
      customerSignature = { blob, url: URL.createObjectURL(blob), key: signingKey(covers) };
      container.querySelector("#slip-sign-error").hidden = true;
      paintSignature();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  }
  signBtn.addEventListener("click", async () => {
    if (!deliveredList.querySelector('input[name="delivered_orders"]:checked')) {
      blankError.textContent = t("signature_need_orders");
      blankError.hidden = false;
      return;
    }
    blankError.hidden = true;
    await askCustomerSignature(signBtn);
  });
  slipBtn.addEventListener("click", () => askCustomerSignature(slipBtn, "signature_slip_hint"));
  const removeSignature = () => {
    URL.revokeObjectURL(customerSignature?.url);
    customerSignature = null;
    paintSignature();
  };
  // The orders or the amount changed after the customer signed: what he signed for is no longer true, he signs again.
  const dropStaleSignature = () => {
    if (!customerSignature || customerSignature.key === signingKey(signingFor())) return false;
    removeSignature();
    showToast(t("signature_redo"));
    return true;
  };
  amountInput.addEventListener("change", dropStaleSignature);
  deliveredList.addEventListener("change", dropStaleSignature);
  container.querySelectorAll('input[name="outcomes"]').forEach((input) => input.addEventListener("change", dropStaleSignature));
  container.querySelector("#blank-sign-remove").addEventListener("click", removeSignature);
  container.querySelector("#slip-sign-remove").addEventListener("click", removeSignature);

  function paintPhotoThumbs() {
    // each photo with its type chips: Shelf / Storefront / Other (checkinPhotoTypes.js, owner 2026-12-13)
    photoThumbGrid.innerHTML = photos.map((photo, i) => typedPhotoHtml(photo, i, t("photo_optional"))).join("");
    bindPhotoTypeChips(photoThumbGrid, photos);
    // Tap a thumbnail to look at the photo full-screen (pinch to zoom, swipe between photos)
    // before submitting -- the grid thumbnails are too small to judge focus or legibility.
    photoThumbGrid.querySelectorAll(".photo-thumb img").forEach((img, i) => {
      img.addEventListener("click", () => openPhotoLightbox(photos.map((photo) => photo.url), i));
    });
    photoThumbGrid.querySelectorAll(".photo-remove-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        URL.revokeObjectURL(photos[Number(btn.dataset.index)].url);
        photos.splice(Number(btn.dataset.index), 1);
        paintPhotoThumbs();
      });
    });
    cameraBtnLabel.textContent = photos.length ? t("add_another_photo") : t("take_photo");
    cameraBtn.hidden = photos.length >= MAX_PHOTOS;
  }

  cameraBtn.addEventListener("click", () => photoInput.click());

  photoInput.addEventListener("change", async () => {
    const file = photoInput.files[0];
    photoInput.value = "";
    if (!file) return;
    try {
      // Default (unchecked) compresses the same as every other photo
      // upload in this app -- 1600px/0.75, small and fast to upload over a
      // field connection. "High resolution" is an explicit opt-in for the
      // cases that default would blur past legibility, a price tag or a
      // label's fine print being the actual reason a rep took the photo --
      // still re-encoded (not the raw multi-MB camera original) so an
      // opted-in upload doesn't stall on a bad connection, just at a size
      // and quality where small text stays readable.
      const compressed = highResToggle.checked
        ? await compressImage(file, { maxDimension: 2560, quality: 0.92 })
        : await compressImage(file);
      photos.push({ blob: compressed, url: URL.createObjectURL(compressed), type: DEFAULT_PHOTO_TYPE });
      paintPhotoThumbs();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  });

  let checkinBlocked = false;
  const farBanner = container.querySelector("#checkin-far");
  const farReason = container.querySelector("#checkin-far-reason");
  // The location (owner, 2026-12-13, "invert the emphasis"): near the customer (within the check-in radius) is a small quiet chip "✓ Location
  // verified · 140 m"; far from the customer, the case that matters, is a full amber card (#checkin-far) with the distance and the accuracy,
  // and the chip hides. Too far for a sales manager adds the rule and the map button to that card (the Save button is blocked, the reason
  // must be readable). A failed fix keeps the full error box with Retry. Presentation only: what counts as far / blocked is unchanged.
  function paintLocationChip({ ok, text, label = text }) {
    verifyBanner.className = `loc-chip ${ok === true ? "loc-chip-ok" : ""}`;
    verifyBanner.setAttribute("aria-label", label);
    verifyBanner.title = label;
    verifyBanner.innerHTML = `${ok ? `<span class="loc-chip-mark" aria-hidden="true">✓</span>` : ""}<span class="loc-chip-text">${escapeHtml(text)}</span>`;
  }
  function paintFarCard({ distanceText, accuracyText, blocked }) {
    verifyBanner.hidden = true;
    farBanner.hidden = false;
    farBanner.innerHTML = `
      <span class="loc-far-icon" aria-hidden="true">${icons.mapWarning}</span>
      <div class="loc-far-body">
        <strong class="loc-far-title">${escapeHtml(t("ci_loc_far_title"))}</strong>
        <span class="loc-far-dist">${escapeHtml(t("ci_loc_away").replace("{d}", distanceText))}<span class="loc-far-acc"> · ${escapeHtml(accuracyText)} ${escapeHtml(t("accuracy"))}</span></span>
        ${
          blocked
            ? `<span class="loc-far-rule">${escapeHtml(t("ci_loc_far_rule").replace("{m}", String(radiusMeters)))}</span>
               <button type="button" class="btn btn-sm loc-far-map" id="checkin-see-map">${t("checkin_too_far_map")}</button>`
            : ""
        }
      </div>
    `;
  }
  async function acquirePosition() {
    position = null;
    checkinBlocked = false;
    submitBtn.disabled = true;
    submitBtn.textContent = t("locating");
    farBanner.hidden = true;
    farReason.hidden = true;
    gpsStatus.hidden = true;
    gpsStatus.className = "gps-status";
    verifyBanner.hidden = false;
    paintLocationChip({ ok: null, text: t("getting_location") });
    verifyBanner.setAttribute("aria-busy", "true");
    try {
      position = await getCurrentPosition({ timeout: 25000, goodAccuracy: 30, refineMs: 10000 });
      const accuracy = Math.round(position.coords.accuracy);
      const unit = getLang() === "hy" ? "մ" : "m";
      submitBtn.disabled = false;
      submitBtn.textContent = submitLabel();

      const distance = haversineMeters(position.coords.latitude, position.coords.longitude, customer.lat, customer.lng);
      const withinRange = distance <= radiusMeters;
      const accuracyText = `±${accuracy}${unit}`;
      // Check-in allowance: a sales manager too far from the pin cannot check in (management can). The pin
      // may be the thing that is wrong, so offer the map with the real spots and "you are here".
      checkinBlocked = allowanceOn && creditedDistanceMeters(distance, position.coords.accuracy) > radiusMeters && state.user?.role === "sales_manager";
      const fullLabel = `${withinRange ? t("location_verified") : t("location_mismatch_away")}. ${t("you_are_from_customer").replace("{d}", formatDistance(distance))} · ${accuracyText} ${t("accuracy")}`;
      if (withinRange) paintLocationChip({ ok: true, text: `${t("location_verified")} · ${formatDistance(distance)}`, label: fullLabel });
      else paintFarCard({ distanceText: formatDistance(distance), accuracyText, blocked: checkinBlocked });
      if (checkinBlocked) {
        submitBtn.disabled = true;
        // Where the rep really stands is evidence for the Pin review (best effort, nothing to do if offline).
        api
          .reportFarAttempt({ customer_id: Number(customerId), lat: position.coords.latitude, lng: position.coords.longitude, accuracy_m: Math.round(position.coords.accuracy) })
          .catch(() => {});
        farReason.textContent = t("checkin_too_far").replace("{d}", formatDistance(distance)).replace("{m}", String(radiusMeters));
        farReason.hidden = false;
        farBanner.querySelector("#checkin-see-map").addEventListener("click", () => {
          navigate(`#/customers/${customerId}/spots?here=${position.coords.latitude.toFixed(6)},${position.coords.longitude.toFixed(6)}`);
        });
      }
    } catch (err) {
      verifyBanner.hidden = true;
      gpsStatus.hidden = false;
      gpsStatus.textContent = `${t("location_error")}. ${locationErrorHint(err)} `;
      gpsStatus.classList.add("gps-error");
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn btn-sm gps-retry-btn";
      retryBtn.textContent = t("retry");
      retryBtn.addEventListener("click", acquirePosition);
      gpsStatus.appendChild(retryBtn);
    } finally {
      verifyBanner.removeAttribute("aria-busy");
    }
  }

  await acquirePosition();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!position || checkinBlocked) return;

    const data = new FormData(form);
    const outcomes = data.getAll("outcomes");
    // The office check-in (every rep's "I'm at work") needs no visit outcome.
    if (!outcomes.length && customer.checkin_for_all) outcomes.push("other");
    if (!outcomes.length) {
      outcomeError.hidden = false;
      outcomeError.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }

    // Rounded here, not just step="1" on the input -- a decimal amount used
    // to silently block the browser's own native form submission with no
    // visible error at all.
    const amountCollected = outcomes.includes("payment_collected") ? Math.round(Number(data.get("amount_collected_amd"))) : null;
    if (outcomes.includes("payment_collected") && (!Number.isFinite(amountCollected) || amountCollected <= 0)) {
      amountError.hidden = false;
      amountError.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }

    dropStaleSignature();
    // The customer signs for the money (owner, 2026-10-27: it is also the debt balance). A photographed paper blank of a delivery carries it.
    // Not required (owner, 2026-10-27): a payment the customer neither signed nor confirmed on a photographed slip / blank gets a warning,
    // and the rep may still save it -- the payment is then marked "not confirmed" and found with the Payments filter.
    const paperBlank = outcomes.includes("customer_unavailable") && blankPhotos.length > 0;
    if (amountCollected != null && !customerSignature && !paperBlank && !slipPhotos.length && !unconfirmedAccepted) {
      const slipError = container.querySelector("#slip-sign-error");
      slipError.hidden = false;
      if (!(await confirmUnconfirmedPayment())) {
        slipError.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      unconfirmedAccepted = true;
    }

    if (outcomes.includes("other") && !customer.checkin_for_all && !String(data.get("note") ?? "").trim()) {
      noteError.hidden = false;
      noteError.scrollIntoView({ behavior: "smooth", block: "center" });
      noteInput.focus({ preventScroll: true });
      return;
    }
    if (outcomes.includes("customer_unavailable") && !blankPhotos.length && !(customerSignature && data.getAll("delivered_orders").length)) {
      blankError.textContent = t("delivered_blank_required");
      blankError.hidden = false;
      blankError.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }

    if (shelfMode === "required" && !shelfFilled() && shelfSkipReason().length < 3) {
      shelfError.hidden = false;
      shelfRule.scrollIntoView({ behavior: "smooth", block: "center" });
      if (!shelfSkipField.hidden) shelfSkipInput.focus({ preventScroll: true });
      return;
    }

    if (openOrderTasks.length && !orderTaskAnswered && !outcomes.includes("order_placed")) {
      const answer = await openOrderTaskSheet(openOrderTasks);
      if (!answer) return;
      orderTaskAnswered = true;
      if (answer.action === "order") {
        outcomes.push("order_placed");
        const box = container.querySelector('input[name="outcomes"][value="order_placed"]');
        if (box) box.checked = true;
      } else {
        skippedOrderTasks = { tasks: openOrderTasks, reason: answer.reason };
      }
    }

    errorEl.hidden = true;
    submitBtn.disabled = true;
    submitBtn.textContent = t("submitting");
    form.setAttribute("aria-busy", "true");

    const note = data.get("note");
    const brandStatusPayload = Object.fromEntries(Object.entries(brandStatus).filter(([, v]) => v.length));
    if (Object.keys(competitorPacks).length) brandStatusPayload.competitor_packs = { ...competitorPacks };
    if (Object.keys(competitorLinePacks).length) brandStatusPayload.competitor_line_packs = { ...competitorLinePacks };
    if (!shelfFilled() && shelfSkipReason().length >= 3) brandStatusPayload.shelf_skipped = { reason: shelfSkipReason() };
    const competitorPricesPayload = [...competitorPrices.values()];
    const { latitude: lat, longitude: lng } = position.coords;

    // Generated once, before the first (online) attempt -- reused as-is if
    // this falls through to enqueueCheckin below, so a retry after a lost
    // response (the fetch throws even though the server actually received
    // and saved this exact request) can't create a second check-in. See
    // server/src/field/routes/checkins.js and offlineQueue.js.
    const clientRef = crypto.randomUUID();
    const formData = new FormData();
    formData.set("customer_id", customerId);
    formData.set("lat", lat);
    formData.set("lng", lng);
    formData.set("client_ref", clientRef);
    if (Number.isFinite(position.coords.accuracy)) formData.set("accuracy_m", Math.round(position.coords.accuracy));
    if (note) formData.set("note", note);
    formData.set("outcomes", JSON.stringify(outcomes));
    // why there was no order: the SERVER closes the order tasks with the visit (order tasks cannot be closed by hand)
    if (skippedOrderTasks) formData.set("no_order_reason", skippedOrderTasks.reason);
    if (amountCollected != null) formData.set("amount_collected_amd", amountCollected);
    const slipBlobs = amountCollected != null ? slipPhotos.map((photo) => photo.blob) : [];
    slipBlobs.forEach((blob, i) => formData.append("payment_slip_photos", blob, `payment-slip-${i}.jpg`));
    const deliveredOrderIds = outcomes.includes("customer_unavailable") ? data.getAll("delivered_orders").map(Number) : [];
    if (deliveredOrderIds.length) formData.set("delivered_order_ids", JSON.stringify(deliveredOrderIds));
    if (Object.keys(brandStatusPayload).length) formData.set("brand_status", JSON.stringify(brandStatusPayload));
    if (competitorPricesPayload.length) formData.set("competitor_prices", JSON.stringify(competitorPricesPayload));
    const availableProductsPayload = [...selectedAvailableProducts];
    if (availableProductsPayload.length) formData.set("available_products", JSON.stringify(availableProductsPayload));
    photos.forEach((photo, i) => formData.append("photos", photo.blob, `checkin-${i}.jpg`));
    if (photos.length) formData.set("photo_types", photoTypesJson(photos));
    // a recording still running when Save is tapped is finished first (MediaRecorder hands over its data a moment after stop)
    const voiceNote = await voice.finish();
    if (voiceNote) {
      formData.append("voice_note", voiceNote.blob, voiceFileName(voiceNote.mime));
      formData.set("voice_duration_s", voiceNote.durationS);
    }
    const orderBlankBlobs = outcomes.includes("customer_unavailable") ? blankPhotos.map((photo) => photo.blob) : [];
    orderBlankBlobs.forEach((blob, i) => formData.append("order_blank_photos", blob, `order-blank-${i}.jpg`));
    // The customer signed on the phone: for the ticked delivered orders (the act), or for the money collected (the payment slip).
    const signatureBlob = customerSignature && ((outcomes.includes("customer_unavailable") && deliveredOrderIds.length) || amountCollected != null) ? customerSignature.blob : null;
    if (signatureBlob) {
      formData.append("customer_signature", signatureBlob, "customer-signature.png");
      if (ownSignaturePending) formData.append("rep_signature", ownSignaturePending, "rep-signature.png");
    }

    try {
      const checkin = await api.createCheckin(formData);
      showResult(checkin);
    } catch (err) {
      // refused because the customer is no longer his, with money on it: kept on the phone too, with the reason
      const refused = isRefusedMoney(err, amountCollected);
      if (isNoSignal(err) || refused) {
        // No signal, no answer in 30 s, the server busy for a moment (502/503/504) or an update required -- queue it instead of losing the visit.
        // Raw Blobs, not base64 -- offlineQueue.js's IndexedDB store
        // handles Blobs natively, no data-URL round trip needed.
        // awaited: the visit must be stored on the phone before "saved on this phone" shows (an update reload may follow at once)
        const queued = enqueueCheckin({
          clientRef,
          customerId,
          customerName: customer.name,
          lat,
          lng,
          accuracy: Number.isFinite(position.coords.accuracy) ? Math.round(position.coords.accuracy) : undefined,
          note,
          brandStatus: brandStatusPayload,
          competitorPrices: competitorPricesPayload,
          outcomes,
          noOrderReason: skippedOrderTasks?.reason,
          amountCollected,
          deliveredOrderIds,
          availableProducts: availableProductsPayload,
          photos: photos.map((photo) => photo.blob),
          photoTypes: photos.length ? photoTypesJson(photos) : undefined,
          // kept as plain bytes, not a Blob: Safari refuses a Blob in IndexedDB in some states (offlineQueue.js, payments do the same)
          voiceNote: voiceNote ? { bytes: await fileBytes(voiceNote.blob), mime: voiceNote.mime, durationS: voiceNote.durationS } : null,
          orderBlankPhotos: orderBlankBlobs,
          customerSignature: signatureBlob,
          repSignature: signatureBlob ? ownSignaturePending : null,
          paymentSlipPhotos: slipBlobs,
          ...(refused ? keepRefused(err) : {}),
        }).then(
          () => true,
          (queueErr) => {
            errorEl.textContent = queueErr?.message || String(queueErr);
            errorEl.hidden = false;
            submitBtn.disabled = false;
            submitBtn.textContent = submitLabel();
            form.removeAttribute("aria-busy");
            return false;
          }
        );
        if (await queued) showQueued(refused);
      } else {
        errorEl.textContent = err.message;
        errorEl.hidden = false;
        submitBtn.disabled = false;
        submitBtn.textContent = submitLabel();
        form.removeAttribute("aria-busy");
      }
    }
  });

  function showResult(checkin) {
    // The signed acts and the payment slip just made (owner, 2026-10-27): View opens the document viewer -- the page at once, Share, Save as
    // a picture -- instead of a share button that had to download first.
    const madeDocs = [
      ...(checkin.signed_acts ?? []).map((a) => ({ id: a.id, kind: "signed_act", label: `${t("signature_acts_title")} · ${a.order_code ?? `#${a.order_id}`}` })),
      ...(checkin.payment_slip ? [{ id: checkin.payment_slip.id, kind: "payment_slip", label: t("slip_title") }] : []),
    ].map((d) => ({ ...d, mime: "application/pdf", version: 1, created_at: checkin.timestamp, customer_name: customer.name }));
    form.removeAttribute("aria-busy");
    form.hidden = true;
    resultEl.hidden = false;
    const placedOrder = (checkin.outcomes ?? []).includes("order_placed");
    resultEl.innerHTML = `
      <div class="checkin-result ${checkin.within_range ? "result-success" : "result-warning"}">
        <div class="result-icon">${checkin.within_range ? "✓" : "!"}</div>
        <h2>${checkin.within_range ? t("location_verified") : t("location_mismatch_away")}</h2>
        <p>${
          checkin.within_range
            ? t("checked_in_onsite")
            : `${t("you_were")} ${formatDistance(checkin.distance_meters)} ${t("from")} ${escapeHtml(customer.name)}.`
        }</p>
        ${checkin.within_range && state.user?.role !== "sales_manager" ? `<p class="muted">${t("checkin_not_rep_visit")}</p>` : ""}
        ${(checkin.delivered_orders ?? []).length ? `<p class="delivered-orders-done">${t("delivered_orders_moved").replace("{n}", String(checkin.delivered_orders.length))}</p>` : ""}
        ${
          madeDocs.length
            ? `<div class="signed-acts">${madeDocs
                .map((d, i) => `<div class="signed-act-row"><span>${escapeHtml(d.label)}</span><button type="button" class="btn btn-sm" data-view-doc="${i}">${t("slip_view")}</button></div>`)
                .join("")}</div>`
            : ""
        }
        ${checkin.signed_act_error ? `<p class="form-error">${t("signature_acts_failed")}</p>` : ""}
        ${checkin.payment_slip_error ? `<p class="form-error">${t("slip_failed")}</p>` : ""}
        ${placedOrder ? `<button class="btn btn-primary btn-block" id="create-order-btn">${t("create_order")}</button>` : ""}
        <button class="btn ${placedOrder ? "" : "btn-primary"} btn-block" id="back-to-customer">${t("done")}</button>
      </div>
    `;
    resultEl.querySelector("#back-to-customer").addEventListener("click", () => {
      navigate(`#/customers/${customerId}`);
    });
    resultEl.querySelectorAll("[data-view-doc]").forEach((btn) => btn.addEventListener("click", () => openFileViewer(madeDocs, Number(btn.dataset.viewDoc))));
    if (checkin.rep_signature_saved) {
      state.user.has_signature = true;
      clearPendingOwnSignature();
    }
    resultEl.querySelector("#create-order-btn")?.addEventListener("click", () => {
      navigate(`#/orders/new/${customerId}?checkin=${checkin.id}`);
    });
    // "Order placed": the check-in is confirmed, now the order menu opens (new / usual / repeat last / repeat an order).
    if (placedOrder) openOrderMenu({ customer: { ...customer, id: Number(customerId) }, navigate, checkinId: checkin.id });
    // The customer's usual basket one tap away (only when they have one).
    loadReorderProfile(customerId).then((profile) => {
      if (!profile?.items?.length || !resultEl.querySelector("#back-to-customer")) return;
      resultEl.querySelector("#back-to-customer").insertAdjacentHTML("beforebegin", `<button class="btn ${placedOrder ? "" : "btn-primary"} btn-block" id="order-usual-btn">${t("usual_order_btn")}</button>`);
      resultEl.querySelector("#order-usual-btn").addEventListener("click", () => navigate(`${usualOrderHash(customerId)}&checkin=${checkin.id}`));
      if (!placedOrder) resultEl.querySelector("#back-to-customer").classList.remove("btn-primary");
    });
  }

  function showQueued(refused = false) {
    form.removeAttribute("aria-busy");
    form.hidden = true;
    resultEl.hidden = false;
    resultEl.innerHTML = `
      <div class="checkin-result result-warning">
        <div class="result-icon">⇪</div>
        <h2>${t(refused ? "sync_item_attention" : "saved_on_phone")}</h2>
        <p>${t(refused ? "sync_refused_not_yours_money" : "queued_checkin_text")}</p>
        <button class="btn btn-block" id="queue-btn">${t("view_waiting")}</button>
        <button class="btn btn-primary btn-block" id="back-to-customer">${t("done")}</button>
      </div>
    `;
    resultEl.querySelector("#queue-btn").addEventListener("click", openSyncQueueSheet);
    resultEl.querySelector("#back-to-customer").addEventListener("click", () => {
      navigate(`#/customers/${customerId}`);
    });
  }
}
