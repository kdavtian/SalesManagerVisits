// What each check-in photo shows (owner, 2026-12-13): Shelf / Storefront / Other, picked with chips under the photo. Shelf photos feed the
// shop's shelf page (views/shelfPage.js; server field/shelfPage.js). Sent as photo_types, a JSON list in the order of the photos; a server
// that does not know it ignores it, and a photo sent without a type is read as "other".
import { t } from "./i18n.js";
import { escapeHtml } from "./util.js";

export const PHOTO_TYPES = ["shelf", "storefront", "other"];
// The reason most photos are taken at a visit; visible and changeable under every photo
export const DEFAULT_PHOTO_TYPE = "shelf";

/** The short line above the camera button: what to photograph and why. */
export function photoStepHintHtml() {
  return `<p class="photo-step-hint" id="photo-step-hint">${escapeHtml(t("photo_step_hint"))}</p>`;
}

/** One photo row of the check-in: the thumbnail (tap = full screen, x = remove) and its type chips. */
export function typedPhotoHtml(photo, i, alt) {
  const type = PHOTO_TYPES.includes(photo.type) ? photo.type : DEFAULT_PHOTO_TYPE;
  return `
    <div class="photo-typed-row">
      <div class="photo-thumb">
        <img src="${photo.url}" alt="${escapeHtml(alt)}" />
        <button type="button" class="photo-remove-btn" data-index="${i}" aria-label="${escapeHtml(t("remove_photo"))}">&times;</button>
      </div>
      <div class="photo-type-chips" role="radiogroup" aria-label="${escapeHtml(t("photo_type_label"))}">
        ${PHOTO_TYPES.map(
          (v) => `<label class="photo-type-chip"><input type="radio" class="visually-hidden" name="photo-type-${i}" value="${v}" data-photo-type="${i}" ${v === type ? "checked" : ""} /><span>${escapeHtml(t(`photo_type_${v}`))}</span></label>`
        ).join("")}
      </div>
    </div>`;
}

/** Keeps photos[i].type in step with the chips drawn by typedPhotoHtml inside `grid`. */
export function bindPhotoTypeChips(grid, photos) {
  grid.querySelectorAll("input[data-photo-type]").forEach((input) => {
    input.addEventListener("change", () => {
      const photo = photos[Number(input.dataset.photoType)];
      if (photo && input.checked) photo.type = input.value;
    });
  });
}

/** The photo_types field: one type per photo, in the order the photos are sent. */
export function photoTypesJson(photos) {
  return JSON.stringify(photos.map((p) => (PHOTO_TYPES.includes(p.type) ? p.type : DEFAULT_PHOTO_TYPE)));
}
