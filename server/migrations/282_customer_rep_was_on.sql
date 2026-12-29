-- Plan step D1c3 (docs/data-simplification-plan.md Phase D; owner decision 2026-12-28 "Rep on that day"): the rep a PAST payment or
-- delivery is credited to. customer_rep_on (migration 281) answers "who owns this customer on that day" for visibility and checks the
-- CURRENT flags (staff active, login active, channel active): a bank line attached days later, an old proof of delivery or anti-fraud's
-- 30-day window would lose the rep who really held the channel then once he was paused or the channel closed. This one reads only the
-- dated periods: the customer's channel on the day (customer_channel_on), the channel row of staff_assignments covering the day (the
-- later-started one, as channel_holders_on), and that staff member employed that day (start_date / end_date). -> users.id of that staff
-- member's login, or NULL (no channel, nobody held it, the holder was not employed that day or has no login). Additive only.
CREATE OR REPLACE FUNCTION customer_rep_was_on(p_customer INTEGER, p_day DATE) RETURNS INTEGER AS $$
  SELECT s.user_id
    FROM (SELECT a.staff_id
            FROM staff_assignments a
           WHERE a.channel_code IS NOT NULL AND channel_key(a.channel_code) <> ''
             AND channel_key(a.channel_code) = channel_key(customer_channel_on(p_customer, p_day))
             AND a.from_date <= p_day AND (a.to_date IS NULL OR a.to_date >= p_day)
           ORDER BY a.from_date DESC, a.id DESC
           LIMIT 1) h
    JOIN staff_members s ON s.id = h.staff_id
   WHERE (s.start_date IS NULL OR s.start_date <= p_day) AND (s.end_date IS NULL OR s.end_date >= p_day)
$$ LANGUAGE sql STABLE;
