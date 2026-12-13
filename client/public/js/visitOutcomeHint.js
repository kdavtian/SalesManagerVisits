// Check-in > Visit outcome (owner, 2026-12-13): the tiles that fit today's plan with this customer get a subtle accent and a short reason
// ("Overdue debt"), never a pre-selection. Only what the check-in already loads (GET /customers/:id), no extra request:
//   payment_collected     overdue debt to collect: the same rule as the card's "Today" line (customerToday.js overdueToCollect)
//   customer_unavailable  ("Products delivered") an order of this customer is packed or on today's delivery route (delivery_due,
//                         server field/checkinDelivery.js DELIVERY_DUE_SQL)
//   order_placed          the reorder rhythm says an order is due or late (reorder_state, customerToday.js reorderDue)
// Nothing for the office check-in, a closed customer or a competitor. Pure (no texts, no DOM): server/test/visitOutcomeHint.test.js.
import { overdueToCollect, reorderDue } from "./customerToday.js";

// -> { [outcome value]: reason } ; reason = "debt_overdue" | "delivery_due" | "order_due" | "order_late" (the i18n key is ci_hint_<reason>)
export function outcomeHints(customer) {
  const hints = {};
  if (!customer || customer.checkin_for_all || customer.closed_at || customer.customer_tier === "competitor") return hints;
  if (overdueToCollect(customer)) hints.payment_collected = "debt_overdue";
  if (customer.delivery_due === true) hints.customer_unavailable = "delivery_due";
  const reorder = reorderDue(customer);
  if (reorder) hints.order_placed = reorder === "late" ? "order_late" : "order_due";
  return hints;
}
