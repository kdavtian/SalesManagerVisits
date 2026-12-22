// Pending customer edit requests made stale by a change applied meanwhile (moved out of routes/editRequests.js for plan D1a, which
// needs it for "take Excel's"; unchanged otherwise).
// Same staleness problem as a direct PATCH /customers/:id (see the comment there): another still-pending
// request for this same customer might propose one of the fields just applied, with a now-outdated value
// snapshotted at its own submission time. Left alone, approving *that* one later would silently revert this
// change right back. Strip the stale fields from it, or auto-reject it if that empties it out.
export async function supersedePending(client, customerId, exceptRequestId, changedFields, reviewerId, note = "Auto-rejected: superseded by another approved request") {
  const { rows: otherPending } = await client.query(
    "SELECT id, changes FROM customer_edit_requests WHERE customer_id = $1 AND status = 'pending' AND id != $2 FOR UPDATE",
    [customerId, exceptRequestId]
  );
  for (const pr of otherPending) {
    const remaining = { ...pr.changes };
    let stale = false;
    for (const field of changedFields) {
      if (remaining[field] !== undefined) {
        delete remaining[field];
        stale = true;
      }
    }
    if (!stale) continue;
    if (Object.keys(remaining).length) {
      await client.query("UPDATE customer_edit_requests SET changes = $1 WHERE id = $2", [JSON.stringify(remaining), pr.id]);
    } else {
      await client.query(
        `UPDATE customer_edit_requests
         SET status = 'rejected', reviewed_by = $1, reviewed_at = now(),
             note = COALESCE(note || ' — ', '') || $3
         WHERE id = $2`,
        [reviewerId, pr.id, note]
      );
    }
  }
}
