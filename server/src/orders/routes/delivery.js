// Route Planner + Driver delivery screens. Distinct from the existing SM
// "Plan day" visit-plan tool (visit_plans table, in routes/visitPlans.js) --
// that plans customer *visits*; this plans *deliveries* of packed orders,
// using the self-hosted OSRM engine (server/src/orders/osrm.js) with a
// straight-line fallback. See migrations/050_warehouse_delivery.sql.
import path from "node:path";
import fs from "node:fs";
import { Router } from "express";
import { pool } from "../../db/pool.js";
import { requireAuth } from "../../middleware/auth.js";
import { canPlanRoutes, canDeliverOrders, seesUnrecordedBadge, canSubmitPaymentsForOthers, canManageAppOrders, validHandoffRecipientRoles } from "../../shared/roles.js";
import { CASH_IN_HAND_SQL } from "../../money/cashCustody.js";
import { getArrivalSettings, saveArrivalSettings, validateArrivalPatch, handleArrivalPing, deliverOnArrival } from "../driverArrival.js";
import { notifyUser } from "../../shared/notifications.js";
import { DRIVER_NOTIFY_ROLES, DELIVERY_OUTCOME_NOTIFY_ROLES } from "../../shared/notificationPreferences.js";
import { buildMatrix, optimizeOrder } from "../osrm.js";
import { signatureUpload, uploadDirPath } from "../../shared/upload.js";
import { lockSignedOrders, createSignedActs, balanceBeforeVisit } from "../signedActs.js";
import { getDocumentTexts } from "../../shared/documentTexts.js";
import { matchesDeclaredImageType } from "../../utils/imageSniff.js";
import { parseCollectedAmount, createDeliveryPayment } from "../deliveryCollection.js";
import { getAppOrderSettings } from "../appOrders.js";
import { orderWaiting } from "../../reports/opsReports.js";
import { yerevanToday } from "../../utils/yerevanDate.js";

export const deliveryRouter = Router();
deliveryRouter.use(requireAuth);

// ---- driver arrival (owner, 2026-10-23; see ../driverArrival.js) ------------------------------------------------------
// The mode the screens follow (off / suggest / auto) -- drivers and planners read it, admin / CEO change it.
deliveryRouter.get("/arrival-settings", async (req, res) => {
  if (!canDeliverOrders(req.user.role) && !canPlanRoutes(req.user.role) && !canManageAppOrders(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  res.json(await getArrivalSettings());
});

deliveryRouter.put("/arrival-settings", async (req, res) => {
  if (!canManageAppOrders(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const v = validateArrivalPatch(req.body ?? {});
  if (v.error) return res.status(400).json({ error: v.error });
  res.json((await saveArrivalSettings(v.value)).after);
});

// The driver's phone reports its position (every ~20 s while a route has open stops).
deliveryRouter.post("/arrival", async (req, res) => {
  if (!canDeliverOrders(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return res.status(400).json({ error: "lat and lng are required" });
  res.json(await handleArrivalPing(req.user, { lat, lng, accuracy: req.body?.accuracy }));
});

// One tap on the arrival banner: this customer's orders on today's route are delivered.
deliveryRouter.post("/arrival/deliver", async (req, res) => {
  if (!canDeliverOrders(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const customerId = Number(req.body?.customer_id);
  if (!Number.isInteger(customerId) || customerId <= 0) return res.status(400).json({ error: "customer_id is required" });
  const result = await deliverOnArrival(req.user, customerId);
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json(result);
});

// The driver's new Home (owner, 2026-10-23): today's route with the next stop first, and what is going wrong. Numbers + the stops only.
deliveryRouter.get("/home", async (req, res) => {
  if (!canDeliverOrders(req.user.role) && !canPlanRoutes(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const today = yerevanToday();
  const [{ rows: stops }, { rows: [unrouted] }, { rows: [stale] }, { list }] = await Promise.all([
    pool.query(
    `SELECT rs.id AS stop_id, rs.sequence, rs.completed_at, rs.arrived_at, o.id AS order_id, o.order_code, o.total_amd::float8 AS total_amd, o.status AS order_status,
            c.id AS customer_id, c.name AS customer_name, c.address, c.phone, c.lat, c.lng
     FROM route_stops rs
     JOIN delivery_routes r ON r.id = rs.route_id
     JOIN orders o ON o.id = rs.order_id
     JOIN customers c ON c.id = o.customer_id
     WHERE r.driver_id = $1 AND r.route_date = $2
     ORDER BY rs.sequence`,
      [req.user.id, today]
    ),
    pool.query(`SELECT COUNT(*)::int AS n FROM orders o WHERE o.status = 'packed_stock_out' AND NOT EXISTS (SELECT 1 FROM route_stops rs WHERE rs.order_id = o.id)`),
    pool.query(`SELECT COUNT(*)::int AS n FROM route_stops rs JOIN delivery_routes r ON r.id = rs.route_id WHERE r.driver_id = $1 AND rs.completed_at IS NULL AND r.route_date < $2`, [req.user.id, today]),
    orderWaiting(),
  ]);
  const open = stops.filter((s) => !s.completed_at);
  // Cash in the driver's hands (plan 1.5): what he collected at deliveries and has not handed over, and his hand-overs still waiting to be
  // counted. The same "in hand" rule as the Cash screen and the hand-over list (cashCustody.js).
  const [{ rows: [inHand] }, { rows: waiting }] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(p.amount_amd), 0)::float8 AS amd, count(*)::int AS n FROM payments p
       WHERE p.current_holder_id = $1 AND p.pending_handoff_id IS NULL AND ${CASH_IN_HAND_SQL}`,
      [req.user.id]
    ),
    pool.query(
      `SELECT h.id, tu.name AS to_name, h.amount_amd::float8 AS amd FROM cash_handoffs h JOIN users tu ON tu.id = h.to_user_id
       WHERE h.from_user_id = $1 AND h.status = 'pending' ORDER BY h.submitted_at`,
      [req.user.id]
    ),
  ]);
  res.json({
    stops,
    total: stops.length,
    done: stops.length - open.length,
    next: open[0] ?? null,
    unrouted_packed: unrouted.n,
    stale_stops: stale.n,
    deliver_over_sla: list.filter((w) => w.step === "deliver" && w.over_sla).length,
    cash: {
      amd: Math.round(inHand.amd),
      n: inHand.n,
      can_hand_over: validHandoffRecipientRoles(req.user.role).length > 0,
      waiting: waiting.map((w) => ({ id: w.id, to_name: w.to_name, amd: Math.round(w.amd) })),
    },
  });
});

// Every packed_stock_out order not already on an active route -- what the
// planner auto-pools stops from (spec: the planner gathers these itself,
// no manual checkbox selection).
deliveryRouter.get("/packed-orders", async (req, res) => {
  if (!canPlanRoutes(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `SELECT o.id, o.order_code, o.total_amd, o.placed_via_app, o.promised_date, c.name AS customer_name, c.address, c.lat, c.lng
     FROM orders o
     JOIN customers c ON c.id = o.customer_id
     WHERE o.status = 'packed_stock_out'
       AND NOT EXISTS (SELECT 1 FROM route_stops rs WHERE rs.order_id = o.id)
     ORDER BY ${(await getAppOrderSettings()).priority_enabled ? "o.placed_via_app DESC, " : ""}o.created_at ASC`
  );
  res.json(rows);
});

// Backs the badge on the Home tab's Delivery icon -- how much unfinished
// delivery work is sitting there: packed orders nobody's routed yet
// (needs planning) plus stops on a route that haven't been delivered yet
// (needs driving). Not split by driver -- same shared-queue model as
// warehouse's own badge, since canPlanRoutes/canDeliverOrders are
// currently the same role gate (see roles.js).
deliveryRouter.get("/pending-count", async (req, res) => {
  if (!canPlanRoutes(req.user.role) && !canDeliverOrders(req.user.role)) return res.json({ count: 0 });
  const { rows } = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM orders o WHERE o.status = 'packed_stock_out'
          AND NOT EXISTS (SELECT 1 FROM route_stops rs WHERE rs.order_id = o.id))
       + (SELECT COUNT(*)::int FROM route_stops WHERE completed_at IS NULL)
       AS count`
  );
  res.json({ count: rows[0].count });
});

// Every route stop still open (completed_at IS NULL), across every driver
// and date -- exactly what the "pending-count" badge above sums the second
// half of. The planner previously had no way to see this half at all: once
// an order is routed it drops out of /packed-orders (NOT EXISTS route_stops
// filters it out), so a stop stuck open on some driver's route (planned for
// a date they never opened the app on, or a route nobody's actively
// driving) was invisible everywhere except as an unexplained badge count.
deliveryRouter.get("/active-stops", async (req, res) => {
  if (!canPlanRoutes(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `SELECT rs.id, rs.route_id, rs.sequence, r.route_date::text AS route_date, r.driver_id, u.name AS driver_name,
            o.id AS order_id, o.order_code, o.status AS order_status, o.total_amd,
            c.id AS customer_id, c.name AS customer_name, c.address
     FROM route_stops rs
     JOIN delivery_routes r ON r.id = rs.route_id
     JOIN users u ON u.id = r.driver_id
     JOIN orders o ON o.id = rs.order_id
     JOIN customers c ON c.id = o.customer_id
     WHERE rs.completed_at IS NULL
     ORDER BY r.route_date ASC, u.name ASC, rs.sequence ASC`
  );
  res.json(rows);
});

// Releases a stuck-open stop back into the unrouted pool -- the planner's
// escape hatch for exactly what /active-stops above makes visible: a route
// nobody's actively driving (the driver never opened the app for that date,
// the route was planned by mistake, etc). Just removes the route_stops row;
// the order's own status is untouched (still packed_stock_out), so it falls
// straight back into /packed-orders and can be replanned onto a fresh route
// the normal way. Deliberately not a delivery outcome (no fail/complete
// semantics) -- this is "this route assignment was wrong", not "this
// delivery happened or didn't".
deliveryRouter.delete("/routes/:routeId/stops/:orderId", async (req, res) => {
  if (!canPlanRoutes(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rowCount } = await pool.query(
    "DELETE FROM route_stops WHERE route_id = $1 AND order_id = $2 AND completed_at IS NULL",
    [req.params.routeId, req.params.orderId]
  );
  if (!rowCount) return res.status(404).json({ error: "Open stop not found" });
  res.status(204).end();
});

deliveryRouter.get("/drivers", async (req, res) => {
  if (!canPlanRoutes(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query("SELECT id, name FROM users WHERE role = 'delivery_manager' AND status = 'active' ORDER BY name");
  res.json(rows);
});

async function loadRoute(routeId) {
  const { rows: routeRows } = await pool.query(
    `SELECT r.*, u.name AS driver_name FROM delivery_routes r JOIN users u ON u.id = r.driver_id WHERE r.id = $1`,
    [routeId]
  );
  const route = routeRows[0];
  if (!route) return null;
  const { rows: stops } = await pool.query(
    `SELECT rs.*, o.order_code, o.total_amd, o.status AS order_status, c.id AS customer_id, c.name AS customer_name, c.address, c.phone, c.lat, c.lng, c.erp_customer_id
     FROM route_stops rs
     JOIN orders o ON o.id = rs.order_id
     JOIN customers c ON c.id = o.customer_id
     WHERE rs.route_id = $1
     ORDER BY rs.sequence ASC`,
    [routeId]
  );
  return { ...route, stops };
}

// Builds (or refreshes) a driver's route for a day from every
// packed_stock_out order not already on a route -- the planner auto-pools
// stops itself (spec: no manual checkbox selection). Runs
// nearest-neighbor + 2-opt against OSRM (or the haversine fallback)
// starting from the driver's given location. Order status is left at
// "packed_stock_out" -- v3 has no separate "out for delivery" state, so
// routing doesn't move the order forward, only delivery confirmation does.
deliveryRouter.post("/routes/plan", async (req, res) => {
  if (!canPlanRoutes(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { driver_id, route_date, start_lat, start_lng } = req.body ?? {};
  const driverId = Number(driver_id);
  const routeDate = route_date || yerevanToday();
  if (!driverId) return res.status(400).json({ error: "driver_id is required" });
  const { rows: driverRows } = await pool.query("SELECT id, role FROM users WHERE id = $1", [driverId]);
  if (!driverRows[0] || !canDeliverOrders(driverRows[0].role)) {
    return res.status(400).json({ error: "driver_id must be a delivery_manager" });
  }

  const { rows: orders } = await pool.query(
    `SELECT o.id, o.status, c.name AS customer_name, c.lat, c.lng
     FROM orders o JOIN customers c ON c.id = o.customer_id
     WHERE o.status = 'packed_stock_out'
       AND NOT EXISTS (SELECT 1 FROM route_stops rs WHERE rs.order_id = o.id)
       AND c.lat IS NOT NULL AND c.lng IS NOT NULL
     ORDER BY o.created_at ASC`
  );
  if (!orders.length) return res.status(409).json({ error: "No packed orders with a map location are waiting to be routed" });

  // Point 0 is the driver's starting location (defaults to the first
  // stop's location if not given, so the optimizer still has something to
  // anchor from).
  const startPoint =
    start_lat != null && start_lng != null ? { lat: Number(start_lat), lng: Number(start_lng) } : { lat: orders[0].lat, lng: orders[0].lng };
  const points = [startPoint, ...orders.map((o) => ({ lat: o.lat, lng: o.lng }))];
  const { distances, durations, usedOsrm } = await buildMatrix(points);
  const visitOrder = optimizeOrder(distances); // indices into `points`, index 0 is the depot

  const client = await pool.connect();
  let routeId;
  try {
    await client.query("BEGIN");
    const { rows: routeRows } = await client.query(
      `INSERT INTO delivery_routes (driver_id, route_date, created_by) VALUES ($1, $2, $3) RETURNING id`,
      [driverId, routeDate, req.user.id]
    );
    routeId = routeRows[0].id;

    // visitOrder[0] is always the depot (index 0) -- everything after it is
    // the stop sequence.
    const stopIndices = visitOrder.filter((i) => i !== 0);
    let sequence = 1;
    let prevPointIndex = visitOrder[0];
    for (const pointIndex of stopIndices) {
      const order = orders[pointIndex - 1]; // points[0] is the depot, so orders[pointIndex - 1]
      await client.query(
        `INSERT INTO route_stops (route_id, order_id, sequence, leg_distance_meters, leg_duration_seconds)
         VALUES ($1, $2, $3, $4, $5)`,
        [routeId, order.id, sequence, distances[prevPointIndex][pointIndex], durations[prevPointIndex][pointIndex]]
      );
      prevPointIndex = pointIndex;
      sequence++;
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  const route = await loadRoute(routeId);
  res.status(201).json({ ...route, used_osrm: usedOsrm });

  (async () => {
    try {
      for (const recipient of await pool.query("SELECT id FROM users WHERE role = ANY($1)", [DRIVER_NOTIFY_ROLES]).then((r) => r.rows)) {
        if (recipient.id === driverId) continue;
        notifyUser(recipient.id, "order_packed", {
          title: "Առաքման երթուղին պլանավորվեց",
          body: `Այսօրվա համար պլանավորվել է ${orders.length} կանգառով երթուղի։`,
          url: "/#/delivery",
        });
      }
      notifyUser(driverId, "order_packed", {
        title: "Նոր առաքման երթուղի",
        body: `Ձեզ մոտ կա ${orders.length} կանգառ այսօրվա երթուղում։`,
        url: "/#/delivery",
      });
    } catch (err) {
      console.error("Post-route-plan notification failed:", err);
    }
  })();
});

deliveryRouter.get("/routes/:id", async (req, res) => {
  const route = await loadRoute(req.params.id);
  if (!route) return res.status(404).json({ error: "Route not found" });
  if (!canPlanRoutes(req.user.role) && route.driver_id !== req.user.id) {
    return res.status(403).json({ error: "Not allowed" });
  }
  res.json(route);
});

// A driver's own route for a given day (defaults to today) -- what the
// mobile delivery screen loads.
deliveryRouter.get("/my-route", async (req, res) => {
  if (!canDeliverOrders(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const routeDate = req.query.date || yerevanToday();
  const { rows } = await pool.query(
    "SELECT id FROM delivery_routes WHERE driver_id = $1 AND route_date = $2 ORDER BY created_at DESC LIMIT 1",
    [req.user.id, routeDate]
  );
  if (!rows[0]) return res.json(null);
  res.json(await loadRoute(rows[0].id));
});

// Manual drag-reorder of an existing route's stops -- send the full
// order_ids array in the new sequence.
deliveryRouter.post("/routes/:id/reorder", async (req, res) => {
  if (!canPlanRoutes(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { order_ids } = req.body ?? {};
  if (!Array.isArray(order_ids) || !order_ids.length) {
    return res.status(400).json({ error: "order_ids is required" });
  }
  const route = await loadRoute(req.params.id);
  if (!route) return res.status(404).json({ error: "Route not found" });
  const currentIds = new Set(route.stops.map((s) => s.order_id));
  if (order_ids.length !== currentIds.size || !order_ids.every((id) => currentIds.has(Number(id)))) {
    return res.status(400).json({ error: "order_ids must match this route's existing stops exactly" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (let i = 0; i < order_ids.length; i++) {
      await client.query("UPDATE route_stops SET sequence = $1 WHERE route_id = $2 AND order_id = $3", [
        i + 1,
        req.params.id,
        Number(order_ids[i]),
      ]);
    }
    await client.query("UPDATE delivery_routes SET updated_at = now() WHERE id = $1", [req.params.id]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  res.json(await loadRoute(req.params.id));
});

// The debt & payment panel on the driver's per-stop screen: ERP-synced
// debt (as of last sync), this order's amount, and what the resulting
// balance would be with no payment collected yet -- refreshed live as the
// driver types an amount client-side, this endpoint just supplies the
// starting numbers.
deliveryRouter.get("/orders/:id/debt-snapshot", async (req, res) => {
  if (!canDeliverOrders(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    "SELECT o.id, o.order_code, o.total_amd, o.customer_id FROM orders o WHERE o.id = $1",
    [req.params.id]
  );
  const row = rows[0];
  if (!row) return res.status(404).json({ error: "Order not found" });
  res.json({
    order_amount_amd: Number(row.total_amd),
    // the same figure the signed act will print (Excel + what Excel does not show yet)
    debt_before_amd: await balanceBeforeVisit(pool, row.customer_id, { excludeOrderIds: [row.id] }),
    // what the customer reads above the signature box (documentTexts.js); the phone fills in the amount as the driver types it
    order_code: row.order_code || `#${row.id}`,
    sign_texts: await getDocumentTexts(),
  });
});

// Confirms a delivery: saves the signature as Proof of Delivery, records
// the amount/method collected as informational fields on the POD record
// (no payment-approval workflow here -- Excel remains the source of truth
// for collections, per spec section 9), and moves the order to delivered.
deliveryRouter.post("/orders/:id/confirm", (req, res, next) => {
  signatureUpload.single("signature")(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    next();
  });
}, async (req, res) => {
  // Every early return below used to leave the just-uploaded signature file
  // sitting on disk forever -- nothing referenced it once the request
  // bailed (wrong role, stale/missing order, the loser of the double-tap
  // race below), so it could never be cleaned up. Unlinked on every path
  // out of this handler that doesn't end in a committed pod_records row.
  const cleanupUpload = () => {
    if (req.file) fs.unlink(req.file.path, () => {});
  };

  if (!canDeliverOrders(req.user.role)) {
    cleanupUpload();
    return res.status(403).json({ error: "Not allowed" });
  }
  if (!req.file) return res.status(400).json({ error: "A signature image is required" });
  if (!matchesDeclaredImageType(req.file.path, req.file.mimetype)) {
    cleanupUpload();
    return res.status(400).json({ error: "The uploaded file is not a valid image" });
  }

  const { rows: driverRows } = await pool.query("SELECT name FROM users WHERE id = $1", [req.user.id]);
  const driverName = driverRows[0]?.name || "Driver";

  const { rows } = await pool.query(
    `SELECT o.*, c.name AS customer_name, c.erp_customer_id, c.assigned_manager_id
     FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) {
    cleanupUpload();
    return res.status(404).json({ error: "Order not found" });
  }
  if (order.status !== "packed_stock_out") {
    cleanupUpload();
    return res.status(409).json({ error: `Cannot confirm delivery for an order that is "${order.status}"` });
  }

  // Negative, non-numeric or absurd amounts are refused (plan 1.5); it used to take any number, a minus included.
  const parsed = parseCollectedAmount(req.body.amount_collected_amd);
  if (parsed.error) {
    cleanupUpload();
    return res.status(400).json({ error: parsed.error });
  }
  const amountCollected = parsed.amount;
  const paymentMethod = amountCollected > 0 && ["cash", "other"].includes(req.body.payment_method) ? req.body.payment_method : null;
  // Excel debt + delivered app orders / app payments Excel does not show yet (signedActs.balanceBeforeVisit), this order left out.
  const debtBefore = await balanceBeforeVisit(pool, order.customer_id, { excludeOrderIds: [order.id] });
  const newBalance = debtBefore != null ? debtBefore + Number(order.total_amd) - amountCollected : null;
  const signaturePath = path.join("signatures", req.file.filename);

  const client = await pool.connect();
  let paymentId = null;
  try {
    await client.query("BEGIN");
    // The status===packed_stock_out check above is only a pre-check --
    // two drivers (or one driver double-tapping on a slow connection)
    // confirming the same order at the same instant would both pass it.
    // This guarded UPDATE inside the transaction is the actual lock: only
    // the request that flips the status keeps its POD insert; the loser's
    // whole transaction rolls back instead of leaving a second signature/
    // POD record and re-running the debt math against a now-stale
    // debtBefore snapshot.
    const { rowCount } = await client.query(
      "UPDATE orders SET status = 'delivered', updated_at = now() WHERE id = $1 AND status = 'packed_stock_out'",
      [order.id]
    );
    if (!rowCount) {
      await client.query("ROLLBACK");
      cleanupUpload();
      return res.status(409).json({ error: `Cannot confirm delivery for an order that is "${order.status}"` });
    }
    const { rows: podRows } = await client.query(
      `INSERT INTO pod_records
         (order_id, driver_id, driver_name_snapshot, signature_path, debt_balance_before_amd, order_amount_amd, amount_collected_amd, new_balance_after_amd, payment_method)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, driver_id, delivered_at, amount_collected_amd, payment_method`,
      [order.id, req.user.id, driverName, signaturePath, debtBefore, order.total_amd, amountCollected, newBalance, paymentMethod]
    );
    // Money paid at the door is a payment right away, held by this driver until he hands it over (deliveryCollection.js).
    if (amountCollected > 0) {
      paymentId = await createDeliveryPayment(client, {
        pod: podRows[0],
        customer: { id: order.customer_id, name: order.customer_name, erp_customer_id: order.erp_customer_id, assigned_manager_id: order.assigned_manager_id },
        createdBy: req.user.id,
      });
    }
    await client.query("UPDATE route_stops SET completed_at = now() WHERE order_id = $1", [order.id]);
    await client.query(
      `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by)
       VALUES ($1, 'packed_stock_out', 'delivered', 'Delivered (signature captured)', $2)`,
      [order.id, req.user.id]
    );
    // The customer's signature on the driver's phone is the same electronic signature as at a visit: it locks the order and signs the act.
    await lockSignedOrders(client, { customerId: order.customer_id, filePath: signaturePath, createdBy: req.user.id, orderIds: [order.id] });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    cleanupUpload();
    throw err;
  } finally {
    client.release();
  }

  const { assigned_manager_id: _rep, ...orderRow } = order;
  res.json({ ...orderRow, status: "delivered", payment_id: paymentId });

  (async () => {
    try {
      await createSignedActs({ orderIds: [order.id], customerId: order.customer_id, customerSignaturePath: signaturePath, signerId: req.user.id, paymentAmd: amountCollected > 0 ? amountCollected : null, excludePaymentIds: paymentId ? [paymentId] : [] });
    } catch (err) {
      console.error("Signed act PDF failed:", err);
    }
    try {
      const { rows: recipients } = await pool.query("SELECT id FROM users WHERE role = ANY($1)", [DELIVERY_OUTCOME_NOTIFY_ROLES]);
      for (const recipient of recipients) {
        notifyUser(recipient.id, "order_delivered", {
          title: "Պատվերն առաքվեց",
          body: `${order.customer_name}-ի պատվերն առաքվել է։`,
          url: `/#/orders?open=${order.id}`,
        });
      }
    } catch (err) {
      console.error("Post-delivery notification failed:", err);
    }
  })();
});

// Delivery failed -- no reason required, no stock adjustment (per spec).
// The order stays "Packed / Stock Out" (owner's rule, 2026-10): it is still
// packed and waiting, just off its route, so it can be put on a new route.
// It is NOT sent back to draft, which looked like an unfinished order.
deliveryRouter.post("/orders/:id/fail", async (req, res) => {
  if (!canDeliverOrders(req.user.role)) return res.status(403).json({ error: "Not allowed" });
  const { rows } = await pool.query(
    `SELECT o.*, c.name AS customer_name FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = $1`,
    [req.params.id]
  );
  const order = rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.status !== "packed_stock_out") {
    return res.status(409).json({ error: `Cannot fail delivery for an order that is "${order.status}"` });
  }

  // Same guarded-UPDATE reasoning as /orders/:id/confirm just above -- the
  // status check on `order` above is stale the instant another request
  // (e.g. this same "fail" tapped twice, or a race against /confirm) beats
  // it to the actual UPDATE.
  const { rows: updatedRows } = await pool.query(
    "UPDATE orders SET updated_at = now() WHERE id = $1 AND status = 'packed_stock_out' RETURNING *",
    [order.id]
  );
  if (!updatedRows[0]) {
    return res.status(409).json({ error: `Cannot fail delivery for an order that is "${order.status}"` });
  }
  await pool.query("UPDATE route_stops SET completed_at = now() WHERE order_id = $1", [order.id]);
  await pool.query(
    `INSERT INTO order_status_history (order_id, old_status, new_status, reason, changed_by)
     VALUES ($1, 'packed_stock_out', 'packed_stock_out', 'Delivery attempt failed -- back to packed', $2)`,
    [order.id, req.user.id]
  );
  res.json(updatedRows[0]);

  (async () => {
    try {
      const { rows: recipients } = await pool.query("SELECT id FROM users WHERE role = ANY($1)", [DELIVERY_OUTCOME_NOTIFY_ROLES]);
      for (const recipient of recipients) {
        notifyUser(recipient.id, "order_returned", {
          title: "Առաքումը ձախողվեց",
          body: `${order.customer_name}-ի առաքման փորձը ձախողվել է, պատվերը մնում է «Փաթեթավորված»՝ նոր փորձի համար։`,
          url: `/#/orders?open=${order.id}`,
        });
      }
    } catch (err) {
      console.error("Post-return notification failed:", err);
    }
  })();
});

// Accountant's "Create payment record" action on the Recorded screen
// (v3 spec section 6): turns a POD's informational amount_collected_amd
// into a real, reviewable row in the Payments approval table -- mirrors
// checkins.js's "payment collected" outcome, except the money here was
// collected by the driver at delivery, not by a rep during a visit, so
// the sales manager credited is the customer's *owner*
// (customers.assigned_manager_id), not whoever is clicking this button.
// Gated the same as manual payment creation (canSubmitPaymentsForOthers);
// that role set is already a superset of who sees this screen at all
// (seesUnrecordedBadge), so a single check is enough -- nobody who can see
// this screen but not create payments can reach this endpoint.
deliveryRouter.post("/pod-records/:id/create-payment", async (req, res) => {
  if (!canSubmitPaymentsForOthers(req.user.role)) return res.status(403).json({ error: "Not allowed" });

  const { rows } = await pool.query(
    `SELECT pod.*, c.id AS customer_id, c.name AS customer_name, c.erp_customer_id, c.assigned_manager_id
     FROM pod_records pod
     JOIN orders o ON o.id = pod.order_id
     JOIN customers c ON c.id = o.customer_id
     WHERE pod.id = $1`,
    [req.params.id]
  );
  const pod = rows[0];
  if (!pod) return res.status(404).json({ error: "POD record not found" });

  const amount = Number(pod.amount_collected_amd);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(409).json({ error: "Nothing was collected on this delivery -- there is nothing to create a payment record for" });
  }
  if (pod.payment_id) {
    return res.status(409).json({ error: "Payment already created for this delivery" });
  }
  if (!pod.assigned_manager_id && !pod.driver_id) {
    return res.status(409).json({ error: "This customer has no assigned sales manager to credit the payment to" });
  }

  // Since plan 1.5 a delivery makes its own payment; this button is left for the older proofs that have none. Same rule as a delivery
  // (deliveryCollection.js): credited to the customer's rep, held by the driver who took the money -- not by the rep, as it used to be.
  const client = await pool.connect();
  let paymentId;
  try {
    await client.query("BEGIN");
    // pod_records.payment_id IS NULL is re-checked inside this transaction (createDeliveryPayment): two accountants tapping at the same
    // instant both pass the pre-check above, only the one that wins the UPDATE keeps its payment; the other rolls back.
    paymentId = await createDeliveryPayment(client, {
      pod,
      customer: { id: pod.customer_id, name: pod.customer_name, erp_customer_id: pod.erp_customer_id, assigned_manager_id: pod.assigned_manager_id },
      createdBy: req.user.id,
    });
    if (!paymentId) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Payment already created for this delivery" });
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  } finally {
    client.release();
  }

  res.status(201).json({ payment_id: paymentId });
});

// Serves a POD signature image -- gated the same way checkin photos are:
// fulfillment/management roles, or the driver who captured it.
deliveryRouter.get("/pod/:orderId/signature", async (req, res) => {
  const { rows } = await pool.query("SELECT signature_path, driver_id FROM pod_records WHERE order_id = $1 ORDER BY id DESC LIMIT 1", [
    req.params.orderId,
  ]);
  const pod = rows[0];
  if (!pod) return res.status(404).json({ error: "Signature not found" });
  if (!canPlanRoutes(req.user.role) && !canDeliverOrders(req.user.role) && !seesUnrecordedBadge(req.user.role) && pod.driver_id !== req.user.id) {
    return res.status(403).json({ error: "Not allowed" });
  }
  res.sendFile(path.join(uploadDirPath, pod.signature_path), (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: "Signature not found" });
  });
});
