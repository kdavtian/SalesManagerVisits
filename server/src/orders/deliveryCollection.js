// Money a customer pays the driver at delivery (improvement plan 1.5, owner's decision 2026-11-29). It used to stay a number on the proof
// of delivery until the accountant tapped "Create payment record", and that payment then sat in the rep's hands. Now the delivery itself
// makes the payment, in the same transaction: pending, credited to the customer's rep (sales, commission and the rep's lists stay as they
// were), but HELD by the driver, who hands it over through the normal cash hand-over (rep -> sales director / accountant). The customer's
// live debt drops at once (liveDebt.js counts app payments the Excel does not show yet), so the credit check no longer blocks the next order.
import { insertPayment } from "../money/routes/payments.js";
import { repOnDay } from "../customers/ownerSnapshot.js";

// More than this at one delivery is a typing slip (an extra zero or three), not a payment: refused, the driver corrects it.
export const MAX_DELIVERY_COLLECTION_AMD = 100_000_000;

// Only CASH makes the payment at delivery (delivery.js); "other" waits for the accountant's button.
// The amount typed on the delivery sheet -> whole AMD, or { error } (400). Empty = nothing collected.
export function parseCollectedAmount(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return { amount: 0 };
  const n = Number(raw);
  if (!Number.isFinite(n)) return { error: "The amount collected must be a number" };
  if (n < 0) return { error: "The amount collected cannot be negative" };
  const amount = Math.round(n);
  if (amount > MAX_DELIVERY_COLLECTION_AMD) return { error: "The amount collected is too large -- check the number" };
  return { amount };
}

/**
 * The payment of one proof of delivery, inside the caller's transaction `db`. Idempotent: the ref `pod-<id>` (per creator) and the
 * pod_records.payment_id guard mean one proof never makes two payments. Returns the payment id, or null when the proof already has one.
 * pod: { id, driver_id, delivered_at, amount_collected_amd, payment_method }  customer: { id, name, erp_customer_id, assigned_manager_id }
 */
export async function createDeliveryPayment(db, { pod, customer, createdBy }) {
  const amount = Math.round(Number(pod.amount_collected_amd));
  if (!(amount > 0)) return null;
  // the customer's rep is credited; a customer with no rep: the driver (the payment must name somebody, and he collected it). The rep is
  // the one ON THE DELIVERY DAY (plan D1c3, ownerSnapshot.js; switch off: assigned_manager_id as before), and the payment keeps him.
  const creditedId = (await repOnDay(db, customer, pod.delivered_at ?? new Date())) ?? pod.driver_id;
  const { rows } = await db.query("SELECT id, name, position, role FROM users WHERE id = $1", [creditedId]);
  const manager = rows[0];
  if (!manager) throw Object.assign(new Error("The person to credit this payment to was not found"), { status: 409 });
  const paymentId = await insertPayment({
    customer: { id: customer.id, name: customer.name, erp_customer_id: customer.erp_customer_id },
    amount,
    paymentDate: pod.delivered_at ?? new Date(),
    salesManagerId: manager.id,
    manager,
    note: pod.payment_method ? `Delivery collection (${pod.payment_method})` : "Delivery collection",
    createdBy,
    clientRef: `pod-${pod.id}`,
    // cash: the driver has the notes. "Other" (card / transfer; only the accountant's button makes those): she records what reached
    // the company, so it is hers, as any payment she enters herself.
    holderId: pod.payment_method === "other" ? createdBy : pod.driver_id,
    db,
  });
  if (!paymentId) throw new Error("Payment creation returned no id");
  const { rowCount } = await db.query("UPDATE pod_records SET payment_id = $1 WHERE id = $2 AND payment_id IS NULL", [paymentId, pod.id]);
  return rowCount ? paymentId : null;
}
