import { refreshOnPull } from "../pullRefresh.js";
import { api } from "../api.js";
import { composeStatement } from "../signStatement.js";
import { cssColor, escapeHtml, formatAmd, formatDateDMY, getCurrentPosition, customerNameLinkHtml, activateCustomerNameLinks, leaveSheetTo, labelColon } from "../util.js";
import { t } from "../i18n.js";
import { state } from "../state.js";
import { canPlanRoutes, canDeliverOrders } from "../shared/roles.js";
import { ensureOwnSignature } from "../signaturePad.js";
import { ensureLeaflet } from "../leafletLoader.js";
import { icons } from "../icons.js";

const canPlan = () => canPlanRoutes(state.user.role);
const canDrive = () => canDeliverOrders(state.user.role);

function stopMarkerIcon(n) {
  return L.divIcon({
    className: "route-stop-marker",
    html: `<span>${n}</span>`,
    iconSize: [26, 26],
  });
}

async function paintRouteMap(el, stops) {
  if (!stops.length) {
    el.innerHTML = `<p class="empty-state">${t("delivery_route_empty")}</p>`;
    return;
  }
  await ensureLeaflet();
  el.innerHTML = "";
  const map = L.map(el, { zoomControl: true, attributionControl: false, kadPlainView: true }).setView([stops[0].lat, stops[0].lng], 12);
  // CARTO's rastertiles (used here previously) now requires a paid API key
  // for every request -- see views/map.js's own TILE_URLS comment. OSM
  // needs no key/account.
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, subdomains: "abc" }).addTo(map);
  const latlngs = [];
  stops.forEach((s, i) => {
    if (s.lat == null || s.lng == null) return;
    L.marker([s.lat, s.lng], { icon: stopMarkerIcon(i + 1) }).addTo(map).bindPopup(escapeHtml(s.customer_name));
    latlngs.push([s.lat, s.lng]);
  });
  if (latlngs.length > 1) {
    L.polyline(latlngs, { color: cssColor("--accent", "#0969da"), weight: 3, opacity: 0.7 }).addTo(map);
    map.fitBounds(latlngs, { padding: [24, 24] });
  }
  setTimeout(() => map.invalidateSize(), 50);
}

export async function renderDelivery(root, navigate) {
  root.innerHTML = `
    <div class="detail-view">
      <div class="detail-header">
        <button class="icon-btn" id="back-btn" aria-label="${t("back")}">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
        </button>
        <div class="detail-header-title"><h1>${t("qa_delivery")}</h1></div>
      </div>
      ${
        canPlan()
          ? `<div class="segmented" id="delivery-tabs">
        <button type="button" class="chip chip-active" data-tab="my-route">${t("delivery_tab_my_route")}</button>
        <button type="button" class="chip" data-tab="plan">${t("delivery_tab_plan")}</button>
      </div>`
          : ""
      }
      <p class="form-error" id="delivery-error" hidden></p>
      <div id="delivery-content" style="margin-top:12px;"></div>
    </div>
  `;
  const container = root.querySelector(".detail-view");
  container.querySelector("#back-btn").addEventListener("click", () => navigate.goBack("#/dashboard"));
  const contentEl = container.querySelector("#delivery-content");
  const errorEl = container.querySelector("#delivery-error");
  let activeTab = "my-route";

  container.querySelector("#delivery-tabs")?.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab;
      container.querySelectorAll("#delivery-tabs [data-tab]").forEach((b) => b.classList.toggle("chip-active", b.dataset.tab === activeTab));
      load();
    });
  });

  async function load() {
    errorEl.hidden = true;
    contentEl.innerHTML = `<p class="loading-state" role="status">${t("loading")}</p>`;
    try {
      if (activeTab === "plan") await loadPlanner();
      else await loadMyRoute();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      contentEl.innerHTML = "";
    }
  }

  // --- My Route (driver view) ------------------------------------------
  async function loadMyRoute() {
    if (!canDrive()) {
      contentEl.innerHTML = `<p class="empty-state">${t("not_allowed")}</p>`;
      return;
    }
    const route = await api.getMyRoute();
    if (!route || !route.stops.length) {
      contentEl.innerHTML = `<p class="empty-state">${t("delivery_route_empty")}</p>`;
      return;
    }
    paintDriverRoute(route);
  }

  // The driver's day (owner, 2026-11-03): ONE next stop, big, with what he needs on it (name, phone + address on one line, amount) and two
  // big buttons -- Navigate and Delivered. Signature and payment come only after "Delivered" (the sheet). The rest of the day is folded away:
  // "Stops left" and "Done" open on tap, the map too.
  function paintDriverRoute(route) {
    const stops = route.stops;
    const open = stops.filter((s) => !s.completed_at);
    const done = stops.filter((s) => s.completed_at);
    const next = open[0];
    const pct = stops.length ? Math.round((done.length / stops.length) * 100) : 0;
    const navUrl = (s) => (s.lat != null && s.lng != null ? `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}&travelmode=driving` : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.address || s.customer_name)}`);
    const contactLine = (s) =>
      `<p class="drv-contact">${s.phone ? `<a class="drv-phone" href="tel:${escapeHtml(String(s.phone).replace(/[^\d+]/g, ""))}">${icons.phone}<span>${escapeHtml(s.phone)}</span></a>` : ""}<span class="drv-address">${escapeHtml(s.address || "")}</span></p>`;
    const row = (s) => `<button type="button" class="card drv-row ${s.completed_at ? "route-stop-done" : ""}" data-open-stop="${s.order_id}"><span class="drv-row-seq">${stops.indexOf(s) + 1}</span><span class="drv-row-body"><strong>${escapeHtml(s.customer_name)}</strong><span class="muted drv-row-address">${escapeHtml(s.address || "")}</span></span><span class="text-amount">${formatAmd(Number(s.total_amd))}</span></button>`;
    contentEl.innerHTML = `
      <div class="drv-progress"><strong>${escapeHtml(next ? t("delivery_stop_n_of").replace("{n}", done.length + 1).replace("{total}", stops.length) : t("ops_driver_all_done"))}</strong><span class="ops-bar" aria-hidden="true"><span class="ops-bar-fill" style="width:${pct}%"></span></span></div>
      ${
        next
          ? `<article class="card ops-next drv-next">
              <strong class="drv-customer">${escapeHtml(next.customer_name)}</strong>
              ${contactLine(next)}
              <p class="drv-sum">${escapeHtml(next.order_code || "")} · <span class="text-amount">${formatAmd(Number(next.total_amd))}</span></p>
              <div class="ops-actions drv-actions">
                <a class="btn ops-problem-btn drv-navigate" href="${navUrl(next)}" target="_blank" rel="noopener">${icons.map} ${t("ops_driver_navigate")}</a>
                <button type="button" class="btn btn-primary ops-pack-btn" data-open-stop="${next.order_id}">${t("delivery_delivered_btn")}</button>
              </div>
            </article>`
          : ""
      }
      ${open.length > 1 ? `<details class="drv-fold"><summary>${t("delivery_stops_left").replace("{n}", open.length - 1)}</summary><div class="card-list">${open.slice(1).map(row).join("")}</div></details>` : ""}
      ${done.length ? `<details class="drv-fold"><summary>${t("delivery_stops_done").replace("{n}", done.length)}</summary><div class="card-list">${done.map(row).join("")}</div></details>` : ""}
      <details class="drv-fold" id="drv-map-fold"><summary>${t("delivery_show_map")}</summary><div id="route-map" class="drv-map"></div></details>`;
    contentEl.querySelectorAll("[data-open-stop]").forEach((btn) => {
      btn.addEventListener("click", () => openDeliverySheet(Number(btn.dataset.openStop), stops.find((s) => s.order_id === Number(btn.dataset.openStop))));
    });
    // the map is the heaviest part of the screen (Leaflet + tiles): only drawn when he opens it
    contentEl.querySelector("#drv-map-fold").addEventListener(
      "toggle",
      (e) => e.currentTarget.open && paintRouteMap(contentEl.querySelector("#route-map"), stops).catch(() => {}),
      { once: true }
    );
  }

  // --- Planner (delivery_manager/admin) ---------------------------------
  // The planner auto-pools every packed_stock_out order not already on a
  // route -- no manual checkbox selection (spec section 4). The driver
  // picker plus a single "Plan/Refresh Route" action is all that's left.
  async function loadPlanner() {
    const [packedOrders, drivers, activeStops] = await Promise.all([api.listPackedOrders(), api.listDrivers(), api.listActiveStops()]);
    contentEl.innerHTML = `
      <label class="form-label" for="plan-driver">${t("delivery_choose_driver")}</label>
      <select id="plan-driver">${drivers.map((d) => `<option value="${d.id}">${escapeHtml(d.name)}</option>`).join("")}</select>
      <p class="muted" style="margin:10px 0 4px;">${t("delivery_waiting_orders_count")}${labelColon()}${packedOrders.filter((o) => o.lat != null).length}</p>
      ${
        packedOrders.some((o) => o.lat == null)
          ? `<p class="muted">${packedOrders.filter((o) => o.lat == null).length} ${t("delivery_no_location")}</p>`
          : ""
      }
      <button type="button" class="btn btn-primary btn-block" id="plan-route-btn" style="margin-top:12px;" ${packedOrders.some((o) => o.lat != null) ? "" : "disabled"}>${t("delivery_plan_route_btn")}</button>
      <div id="planned-route-result" style="margin-top:16px;"></div>
      <h2 class="section-title" style="margin-top:20px;">${t("delivery_active_stops_title")}</h2>
      ${
        activeStops.length
          ? `<div class="card-list">${activeStops
              .map(
                (s) => `
            <button type="button" class="card settings-list-row" data-open-active-stop="${s.route_id}" data-order-id="${s.order_id}">
              <span class="settings-row-label">
                <span class="order-line-top"><strong>${escapeHtml(s.driver_name)}</strong><span class="muted">${formatDateDMY(s.route_date)}</span></span>
                <span class="muted">${t("delivery_active_stop_line").replace("{customer}", escapeHtml(s.customer_name)).replace("{order}", escapeHtml(s.order_code || ""))}</span>
              </span>
              <span class="settings-row-chevron">&rsaquo;</span>
            </button>`
              )
              .join("")}</div>`
          : `<p class="empty-state">${t("delivery_active_stops_empty")}</p>`
      }
    `;
    contentEl.querySelectorAll("[data-open-active-stop]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const stop = activeStops.find((s) => s.route_id === Number(btn.dataset.openActiveStop) && s.order_id === Number(btn.dataset.orderId));
        if (stop) openActiveStopSheet(stop, loadPlanner);
      });
    });
    contentEl.querySelector("#plan-route-btn").addEventListener("click", async () => {
      const btn = contentEl.querySelector("#plan-route-btn");
      btn.disabled = true;
      btn.textContent = t("saving");
      try {
        let start = null;
        try {
          start = await getCurrentPosition();
        } catch {
          start = null;
        }
        const route = await api.planRoute({
          driver_id: Number(contentEl.querySelector("#plan-driver").value),
          start_lat: start?.lat,
          start_lng: start?.lng,
        });
        window.dispatchEvent(new Event("delivery-changed"));
        const resultEl = contentEl.querySelector("#planned-route-result");
        resultEl.innerHTML = `
          <h2 class="section-title">${t("delivery_route_planned")}</h2>
          ${route.used_osrm === false ? `<span class="badge badge-warning">${t("delivery_osrm_fallback_badge")}</span>` : ""}
          <div class="route-planner-result">
            <div id="planned-route-map" class="route-planner-map"></div>
            <div class="card-list route-planner-stops" id="planned-route-list"></div>
          </div>
        `;
        await paintRouteMap(resultEl.querySelector("#planned-route-map"), route.stops);
        renderReorderableList(resultEl.querySelector("#planned-route-list"), route);
      } catch (err) {
        errorEl.textContent = err.message;
        errorEl.hidden = false;
      } finally {
        btn.disabled = false;
        btn.textContent = t("delivery_plan_route_btn");
      }
    });
  }

  // Detail sheet for one row of "Open stops on drivers' routes" -- the
  // planner previously had no way to actually look at or act on what that
  // list surfaces, only see it. "Remove from route" doesn't touch the
  // order's own status (still packed_stock_out) -- it just undoes the
  // routing so the order falls back into the unrouted pool and can be
  // replanned normally, for exactly the stuck-route case that list exists
  // to surface (a route nobody's driving, planned by mistake, etc).
  function openActiveStopSheet(stop, onDone) {
    const overlay = document.createElement("div");
    overlay.className = "sheet-overlay";
    overlay.innerHTML = `
      <div class="sheet">
        <h2>${customerNameLinkHtml(stop.customer_name, stop.customer_id)}</h2>
        ${stop.address ? `<p class="muted">${escapeHtml(stop.address)}</p>` : ""}
        <div class="card" style="margin:12px 0;">
          <div class="order-detail-ids"><span>${t("order_id_label")}${labelColon()}${escapeHtml(stop.order_code || "")}</span></div>
          <p><span class="text-amount">${formatAmd(Number(stop.total_amd))}</span></p>
          <p class="muted">${escapeHtml(stop.driver_name)} &middot; ${formatDateDMY(stop.route_date)}</p>
        </div>
        <p class="form-error" id="active-stop-error" hidden></p>
        <div class="sheet-actions">
          <button type="button" class="btn" id="active-stop-close">${t("cancel")}</button>
          <button type="button" class="btn btn-danger" id="active-stop-remove">${t("delivery_remove_from_route_btn")}</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());
    overlay.querySelector("#active-stop-close").addEventListener("click", () => overlay.remove());
    activateCustomerNameLinks(overlay, (hash) => leaveSheetTo(overlay, navigate, hash));
    overlay.querySelector("#active-stop-remove").addEventListener("click", async (e) => {
      if (!confirm(t("delivery_remove_from_route_confirm"))) return;
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await api.releaseRouteStop(stop.route_id, stop.order_id);
        window.dispatchEvent(new Event("delivery-changed"));
        overlay.remove();
        onDone();
      } catch (err) {
        const errEl = overlay.querySelector("#active-stop-error");
        errEl.textContent = err.message;
        errEl.hidden = false;
        btn.disabled = false;
      }
    });
  }

  // Drag-reorder using native HTML5 drag events -- simplest touch-friendly
  // approach without pulling in a library.
  function renderReorderableList(listEl, route) {
    listEl.innerHTML = route.stops
      .map(
        (s, i) => `
      <div class="card route-stop-draggable" draggable="true" data-order-id="${s.order_id}">
        <span class="route-stop-handle">☰ ${i + 1}</span>
        <strong>${escapeHtml(s.customer_name)}</strong>
        <span class="muted">${escapeHtml(s.address || "")}</span>
      </div>`
      )
      .join("");

    let draggedEl = null;
    listEl.querySelectorAll(".route-stop-draggable").forEach((row) => {
      row.addEventListener("dragstart", () => {
        draggedEl = row;
        row.classList.add("dragging");
      });
      row.addEventListener("dragend", async () => {
        row.classList.remove("dragging");
        const orderIds = Array.from(listEl.querySelectorAll(".route-stop-draggable")).map((r) => Number(r.dataset.orderId));
        try {
          await api.reorderRouteStops(route.id, orderIds);
        } catch (err) {
          errorEl.textContent = err.message;
          errorEl.hidden = false;
        }
      });
      row.addEventListener("dragover", (e) => {
        e.preventDefault();
        if (!draggedEl || draggedEl === row) return;
        const rect = row.getBoundingClientRect();
        const after = e.clientY - rect.top > rect.height / 2;
        row.parentNode.insertBefore(draggedEl, after ? row.nextSibling : row);
      });
    });
  }

  // --- Delivery confirm sheet (driver) -----------------------------------
  async function openDeliverySheet(orderId, stop) {
    const overlay = document.createElement("div");
    overlay.className = "overlay";
    overlay.innerHTML = `<div class="sheet"><p class="loading-state" role="status">${t("loading")}</p></div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener("click", (e) => e.target === overlay && overlay.remove());

    let snapshot;
    try {
      snapshot = await api.getOrderDebtSnapshot(orderId);
    } catch (err) {
      overlay.querySelector(".sheet").innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
      return;
    }

    const debtBefore = snapshot.debt_before_amd;
    let amountCollected = 0;

    function newBalanceHtml() {
      if (debtBefore == null) return `<p class="muted">${t("delivery_debt_unknown")}</p>`;
      const newBalance = debtBefore + snapshot.order_amount_amd - amountCollected;
      return `<p>${t("delivery_new_balance")}${labelColon()}<span class="text-amount">${formatAmd(newBalance)}</span></p>`;
    }

    overlay.querySelector(".sheet").innerHTML = `
      <h2>${escapeHtml(stop.customer_name)}</h2>
      <p class="muted">${escapeHtml(stop.address || "")}</p>
      <div class="card" style="margin:12px 0;">
        ${debtBefore != null ? `<p>${t("delivery_debt_before")}${labelColon()}<span class="text-amount">${formatAmd(debtBefore)}</span></p>` : ""}
        <p>${t("delivery_order_amount")}${labelColon()}<span class="text-amount">${formatAmd(snapshot.order_amount_amd)}</span></p>
        <label class="form-label" for="amount-collected-input">${t("delivery_amount_collected")}</label>
        <input type="number" id="amount-collected-input" min="0" max="100000000" step="1" value="0" inputmode="numeric" />
        <div class="segmented" id="payment-method-row">
          <button type="button" class="chip chip-active" data-method="cash">${t("payment_method_cash")}</button>
          <button type="button" class="chip" data-method="other">${t("payment_method_other")}</button>
        </div>
        <div id="new-balance-display">${newBalanceHtml()}</div>
      </div>
      <p class="sig-pad-statement" id="delivery-statement"></p>
      <label class="form-label">${t("delivery_signature_label")}</label>
      <canvas id="signature-canvas" width="320" height="150" style="width:100%;touch-action:none;border:1px solid var(--border-color, #ccc);border-radius:8px;background:#fff;"></canvas>
      <button type="button" class="btn" id="signature-clear-btn" style="margin-top:6px;">${t("delivery_clear_signature")}</button>
      <p class="form-error" id="delivery-sheet-error" hidden></p>
      <div class="sheet-actions" style="margin-top:14px;">
        <button type="button" class="btn btn-danger" id="delivery-fail-btn">${t("delivery_failed_btn")}</button>
        <button type="button" class="btn btn-primary" id="delivery-confirm-btn">${t("delivery_confirm_btn")}</button>
      </div>
    `;

    // What the customer confirms by signing (owner, 2026-10-27): "I received order X [and paid Y]. My debt is Z." -- follows the amount.
    const statementEl = overlay.querySelector("#delivery-statement");
    const paintStatement = () => {
      const text = snapshot.sign_texts
        ? composeStatement(snapshot.sign_texts, {
            orderCodes: [snapshot.order_code],
            paymentAmd: amountCollected,
            balanceAfterAmd: debtBefore == null ? null : debtBefore + snapshot.order_amount_amd - amountCollected,
          })
        : "";
      statementEl.textContent = text;
      statementEl.hidden = !text;
    };
    paintStatement();
    const amountInput = overlay.querySelector("#amount-collected-input");
    amountInput.addEventListener("input", () => {
      // AMD has no subunit in this app (see formatAmd) -- rounded on input
      // rather than left as whatever decimal was typed/pasted.
      amountCollected = Math.round(Number(amountInput.value) || 0);
      overlay.querySelector("#new-balance-display").innerHTML = newBalanceHtml();
      paintStatement();
    });

    let paymentMethod = "cash";
    overlay.querySelectorAll("#payment-method-row [data-method]").forEach((btn) => {
      btn.addEventListener("click", () => {
        paymentMethod = btn.dataset.method;
        overlay.querySelectorAll("#payment-method-row [data-method]").forEach((b) => b.classList.toggle("chip-active", b === btn));
      });
    });

    // Minimal canvas signature pad -- pointer events cover mouse, touch and
    // pen with one listener set.
    const canvas = overlay.querySelector("#signature-canvas");
    const ctx = canvas.getContext("2d");
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    ctx.strokeStyle = "#111";
    let drawing = false;
    let hasSignature = false;
    function pos(e) {
      const rect = canvas.getBoundingClientRect();
      const scaleX = canvas.width / rect.width;
      const scaleY = canvas.height / rect.height;
      return { x: (e.clientX - rect.left) * scaleX, y: (e.clientY - rect.top) * scaleY };
    }
    canvas.addEventListener("pointerdown", (e) => {
      drawing = true;
      hasSignature = true;
      const p = pos(e);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!drawing) return;
      const p = pos(e);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
    });
    canvas.addEventListener("pointerup", () => (drawing = false));
    canvas.addEventListener("pointercancel", () => (drawing = false));
    overlay.querySelector("#signature-clear-btn").addEventListener("click", () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      hasSignature = false;
    });

    const sheetErrorEl = overlay.querySelector("#delivery-sheet-error");

    overlay.querySelector("#delivery-fail-btn").addEventListener("click", async () => {
      if (!confirm(t("delivery_confirm_fail_prompt"))) return;
      overlay.querySelectorAll("button").forEach((b) => (b.disabled = true));
      try {
        await api.failDelivery(orderId);
        window.dispatchEvent(new Event("delivery-changed"));
        overlay.remove();
        load();
      } catch (err) {
        sheetErrorEl.textContent = err.message;
        sheetErrorEl.hidden = false;
        overlay.querySelectorAll("button").forEach((b) => (b.disabled = false));
      }
    });

    overlay.querySelector("#delivery-confirm-btn").addEventListener("click", async () => {
      if (!hasSignature) {
        sheetErrorEl.textContent = t("delivery_signature_required");
        sheetErrorEl.hidden = false;
        return;
      }
      overlay.querySelectorAll("button").forEach((b) => (b.disabled = true));
      try {
        // The customer's signature below is the electronic signature of the act: the driver's own comes from their profile (drawn the first time).
        const own = await ensureOwnSignature();
        if (!own.ok) {
          overlay.querySelectorAll("button").forEach((b) => (b.disabled = false));
          return;
        }
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        const formData = new FormData();
        formData.append("signature", blob, "signature.png");
        formData.append("amount_collected_amd", String(amountCollected));
        formData.append("payment_method", paymentMethod);
        await api.confirmDelivery(orderId, formData);
        window.dispatchEvent(new Event("delivery-changed"));
        overlay.remove();
        load();
      } catch (err) {
        sheetErrorEl.textContent = err.message;
        sheetErrorEl.hidden = false;
        overlay.querySelectorAll("button").forEach((b) => (b.disabled = false));
      }
    });
  }

  refreshOnPull(root.firstElementChild, load);
  load();
}
