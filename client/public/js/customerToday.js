// The customer card's "Today" line (owner, 2026-12-07, plan G): the ONE next thing to do with this customer, first match wins:
//   1. collect the overdue debt (some unpaid invoice is past its credit term; not for a customer whose Excel debt is a data error, nor
//      for a direction whose debt is never chased, KF / CAS; a "call" direction is asked by phone, not at a visit);
//   2. take an order (the usual gap between orders has passed: customer_order_rhythm, the same rule as the list's "Reorder due" chip);
//   3. visit (planned for today, or the visit rhythm is late);
//   otherwise nothing, so the card shows no empty line.
// Only what the card already loads (GET /customers/:id + the visit schedule). The debt block keeps the numbers; this says the action.
// Pure (no texts, no DOM): server/test/customerToday.test.js checks the rule.
// The overdue debt to collect (rule 1), or null: also the check-in's "Payment received" hint (visitOutcomeHint.js).
export function overdueToCollect(customer) {
  const summary = customer?.debt_summary;
  const dataError = customer?.erp_aging_bucket === "Data error - review";
  if (dataError || customer?.debt_mode === "none" || !summary || !(Number(summary.overdue_amd) > 0) || !(Number(summary.oldest_due_days) > 0)) return null;
  return { byCall: customer.debt_mode === "call", overdueAmd: Number(summary.overdue_amd), lateDays: Number(summary.oldest_due_days) };
}

// The reorder rhythm says an order is due (rule 2): "due" | "late" | null.
export const reorderDue = (customer) => (customer?.reorder_state === "due" || customer?.reorder_state === "late" ? customer.reorder_state : null);

export function todayAction(customer, visitSchedule) {
  if (!customer || customer.closed_at || customer.customer_tier === "competitor") return null;
  const usualAmd = Number(customer.usual_order_amd) > 0 ? Math.round(Number(customer.usual_order_amd)) : null;
  const debt = overdueToCollect(customer);
  if (debt) return { kind: "collect", ...debt, usualAmd };
  if (reorderDue(customer)) {
    return { kind: "order", late: customer.reorder_state === "late", daysSince: Number(customer.reorder_days_since), gapDays: Number(customer.reorder_gap_days), usualAmd };
  }
  if (customer.requires_visit === false || visitSchedule?.no_visit || visitSchedule?.visited_today) return null;
  if (visitSchedule?.planned_today) return { kind: "visit", planned: true, usualAmd };
  const cadence = visitSchedule?.cadence;
  if (cadence ? cadence.overdue : customer.overdue) return { kind: "visit", planned: false, usualAmd };
  return null;
}
