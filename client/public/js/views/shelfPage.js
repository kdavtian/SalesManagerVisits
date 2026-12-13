// The shop's shelf (owner, 2026-12-13): opened by tapping "Products at this shop" on the customer card (#/customers/:id/shelf). What the latest
// shelf check recorded, as product tiles standing on shelves -- our products with their catalogue photo, Castrol / Lotos / Royal, the
// competitors -- each with its status in words and an icon (never colour alone); who recorded it and when; the latest shelf photos (tap =
// full screen); the earlier checks (tap = that check, ?checkin=ID). Data: GET /api/shelf/:id (server field/shelfPage.js).
import { api } from "../api.js";
import { escapeHtml, formatDateTime } from "../util.js";
import { t } from "../i18n.js";
import { icons } from "../icons.js";
import { competitorName } from "../brandChips.js";
import { normalizeUnitLabel } from "../productSort.js";
import { openPhotoLightbox } from "../photoLightbox.js";

// a neutral bottle outline: a tile whose product has no catalogue photo, and every brand / competitor tile
const BOTTLE_ICON = `<svg class="shelf-bottle" viewBox="0 0 40 64" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="15" y="3" width="10" height="7" rx="1.5"/><path d="M15 10h10v5l7 7v36a3 3 0 0 1-3 3H11a3 3 0 0 1-3-3V22l7-7z"/><path d="M8 32h24M8 48h24" stroke-width="1.5"/></svg>`;

// tone: "on" (on the shelf), "off" (not there), "warn" (fake / imported: a flag for management)
const STATUS = {
  available: { key: "shelf_st_on", tone: "on" },
  full_range: { key: "shelf_st_full", tone: "on" },
  unavailable: { key: "shelf_st_none", tone: "off" },
  fake: { key: "shelf_st_fake", tone: "warn" },
};
const TONE_ICON = { on: icons.checkCircle, off: icons.close, warn: icons.warning };

function statusHtml(text, tone) {
  return `<span class="shelf-status shelf-status-${tone}"><span class="shelf-status-icon" aria-hidden="true">${TONE_ICON[tone]}</span><span>${escapeHtml(text)}</span></span>`;
}

function brandStatus(group, value) {
  if (STATUS[value]) return { text: t(STATUS[value].key), tone: STATUS[value].tone };
  return { text: t(`chip_${group}_${value}`), tone: "warn" }; // imported_us / _dubai / _ru / _other: "USA Castrol"
}

function tileHtml({ img, name, size, statuses }) {
  return `
    <li class="shelf-tile">
      <div class="shelf-tile-pic">${img || BOTTLE_ICON}</div>
      <div class="shelf-tile-name">${escapeHtml(name)}</div>
      ${size ? `<div class="shelf-tile-size">${escapeHtml(size)}</div>` : ""}
      <div class="shelf-tile-statuses">${statuses.map((s) => statusHtml(s.text, s.tone)).join("")}</div>
    </li>`;
}

function sectionHtml(title, tiles) {
  if (!tiles.length) return "";
  return `<section class="shelf-section"><h2 class="section-title">${escapeHtml(title)}</h2><ul class="shelf-row">${tiles.join("")}</ul></section>`;
}

function productTiles(products) {
  return products.map((p) =>
    tileHtml({
      img: p.product_id && p.image_v ? `<img src="${api.productImageUrl(p.product_id, { w: 160, v: p.image_v })}" alt="" loading="lazy" decoding="async" />` : "",
      name: p.product_id ? p.name : p.label, // not in the catalogue: the brand too, as written ("Castrol — EDGE 5W-30")
      size: normalizeUnitLabel(p.unit),
      statuses: [{ text: t("shelf_st_on"), tone: "on" }],
    })
  );
}

function brandTiles(groups) {
  return ["castrol", "lotos", "royal"]
    .filter((g) => groups[g]?.length)
    .map((g) => {
      // "Full range" already says the brand is there: no second "On shelf" line
      const values = groups[g].includes("full_range") ? groups[g].filter((v) => v !== "available") : groups[g];
      return tileHtml({ name: t(`brand_group_${g}`), statuses: values.map((v) => brandStatus(g, v)) });
    });
}

function competitorTiles(competitors) {
  return competitors.map((c) => {
    const none = c.packs.includes("none");
    const packs = c.packs.filter((p) => p === "bottle" || p === "drum");
    const text = none ? t("shelf_st_none") : packs.length ? packs.map((p) => t(`cs_${p}`)).join(" · ") : t("shelf_st_on");
    return tileHtml({ name: competitorName(c.key), statuses: [{ text, tone: none ? "off" : "on" }] });
  });
}

export async function renderShelfPage(root, navigate, customerId, query) {
  root.innerHTML = `<div class="detail-view shelf-view"><p class="loading-state" role="status">${t("loading")}</p></div>`;
  const container = root.querySelector(".detail-view");
  const checkinId = Number(query?.get("checkin")) || null;
  let data;
  try {
    data = await api.getShelf(customerId, checkinId);
  } catch (err) {
    container.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
    return;
  }
  const { check, history, photos } = data;
  const latestId = history[0]?.id ?? null;
  const isEarlier = Boolean(check && latestId && check.id !== latestId);

  container.innerHTML = `
    <div class="detail-header">
      <button type="button" class="icon-btn" id="back-btn" aria-label="${t("back")}">${icons.chevronLeft}</button>
      <div class="detail-header-title">
        <h1>${t("brand_chips_title")}</h1>
        <span class="badge badge-neutral">${escapeHtml(data.customer.name)}</span>
      </div>
    </div>
    ${
      check
        ? `<div class="shelf-meta" id="shelf-meta">
            <span class="shelf-meta-icon" aria-hidden="true">${icons.clock}</span>
            <span><strong>${escapeHtml(formatDateTime(check.timestamp, { year: true }))}</strong>${check.user_name ? ` · ${escapeHtml(t("shelf_recorded_by").replace("{name}", check.user_name))}` : ""}</span>
            ${isEarlier ? `<span class="badge badge-neutral">${t("shelf_earlier_check")}</span><button type="button" class="btn btn-link shelf-latest-btn" id="shelf-latest-btn">${t("shelf_show_latest")}</button>` : ""}
          </div>
          <div class="shelf-board" id="shelf-board">
            ${sectionHtml(t("shelf_our_products"), productTiles(check.products))}
            ${sectionHtml(t("shelf_brands"), brandTiles(check.groups))}
            ${sectionHtml(t("shelf_competitors"), competitorTiles(check.competitors))}
          </div>`
        : `<p class="card muted shelf-empty" id="shelf-empty">${t("shelf_none")}</p>`
    }
    ${
      photos.length
        ? `<section class="shelf-section"><h2 class="section-title">${t("shelf_photos")}</h2>
            <div class="shelf-photo-strip" id="shelf-photo-strip">${photos
              .map((p, i) => {
                const when = formatDateTime(p.timestamp);
                return `<button type="button" class="shelf-photo" data-photo-index="${i}" aria-label="${escapeHtml(t("shelf_photo_alt").replace("{date}", when))}">
                  <img src="${api.checkinPhotoThumbUrl(p.id)}" alt="" loading="lazy" decoding="async" /><span class="shelf-photo-date">${escapeHtml(when)}</span></button>`;
              })
              .join("")}</div></section>`
        : ""
    }
    <section class="shelf-section">
      <h2 class="section-title">${t("shelf_history")}</h2>
      ${
        history.length > 1 || (history.length === 1 && isEarlier)
          ? `<ul class="card shelf-history" id="shelf-history">${history
              .map(
                (h) => `<li><button type="button" class="shelf-history-row${check && h.id === check.id ? " is-current" : ""}" data-checkin="${h.id}" ${check && h.id === check.id ? 'aria-current="true"' : ""}>
                  <span class="shelf-history-text"><span class="shelf-history-date">${escapeHtml(formatDateTime(h.timestamp, { year: true }))}</span>
                  <span class="shelf-history-who">${escapeHtml(h.user_name)}</span></span>
                  <span class="shelf-history-chev" aria-hidden="true">${icons.chevronRight}</span></button></li>`
              )
              .join("")}</ul>`
          : `<p class="muted">${t("shelf_history_none")}</p>`
      }
    </section>
  `;

  container.querySelector("#back-btn").addEventListener("click", () => navigate.goBack(`#/customers/${customerId}`));
  container.querySelector("#shelf-latest-btn")?.addEventListener("click", () => navigate(`#/customers/${customerId}/shelf`));
  container.querySelectorAll("[data-checkin]").forEach((row) =>
    row.addEventListener("click", () => {
      const id = Number(row.dataset.checkin);
      if (check && id === check.id) return;
      navigate(id === latestId ? `#/customers/${customerId}/shelf` : `#/customers/${customerId}/shelf?checkin=${id}`);
    })
  );
  const urls = photos.map((p) => api.checkinPhotoByIdUrl(p.id));
  container.querySelectorAll("[data-photo-index]").forEach((btn) => btn.addEventListener("click", () => openPhotoLightbox(urls, Number(btn.dataset.photoIndex))));
}
