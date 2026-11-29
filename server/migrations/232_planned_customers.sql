-- Plan 1.3 (owner, 2026-11-29): the weekly route plan counts for the "75 % of planned visits" pay rule, the Home card and the afternoon
-- reminder (field/plannedCustomers.js).

-- A one-off day plan change that waits for approval (pending) or was refused (rejected) must not empty the day: the plan in force before
-- it keeps counting. That earlier plan is kept here when the change overwrites an approved one-off list (NULL = it replaced the weekly
-- rule, which is still in visit_plan_rules). Meaningless once the row is approved.
ALTER TABLE visit_plans ADD COLUMN IF NOT EXISTS fallback_customer_ids INTEGER[];

-- A worked day's weekly-rule customers, frozen once the day is over, so a later rule change (or a route plan set switch) does not
-- rewrite days already worked and paid. plans = {"<user_id>": [customer ids]} for every person with an active rule that weekday.
CREATE TABLE IF NOT EXISTS weekly_plan_days (
  day        DATE PRIMARY KEY,
  plans      JSONB NOT NULL DEFAULT '{}',
  frozen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Days from this date count the weekly rule for pay; earlier days keep the old count (approved one-off plans only), so months already
-- paid are not recalculated. The owner can move it (Owner steps of the PR).
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS weekly_plan_pay_from DATE NOT NULL DEFAULT DATE '2026-12-01';

-- Plan 1.4 (owner, 2026-11-29): a check-in's within_range ("at the customer") forgives the phone's GPS error the same way the check-in
-- refusal does (utils/geo.js creditedDistanceMeters: up to accuracy_m, at most 100 m). The pin-move re-measure (migration 113) follows the
-- same rule; distance_meters stays the raw distance. Rows saved before this release are not rewritten (only when their pin moves).
CREATE OR REPLACE FUNCTION checkins_recompute_for_pin() RETURNS TRIGGER AS $$
DECLARE
  allowance INTEGER;
BEGIN
  SELECT checkin_radius_meters INTO allowance FROM app_settings WHERE id = 1;
  allowance := COALESCE(allowance, 300);
  UPDATE checkins ch
     SET distance_meters = d.dist,
         within_range = d.credited <= allowance
    FROM (
      SELECT x.id, x.dist, GREATEST(0, x.dist - LEAST(CASE WHEN x.accuracy_m > 0 THEN x.accuracy_m ELSE 0 END, 100)) AS credited
        FROM (
          SELECT id, accuracy_m,
                 2 * 6371000 * asin(sqrt(
                   sin(radians(NEW.lat - lat) / 2) ^ 2 +
                   cos(radians(lat)) * cos(radians(NEW.lat)) * sin(radians(NEW.lng - lng) / 2) ^ 2
                 )) AS dist
            FROM checkins
           WHERE customer_id = NEW.id
        ) x
    ) d
   WHERE ch.id = d.id
     AND (ch.distance_meters IS DISTINCT FROM d.dist OR ch.within_range IS DISTINCT FROM (d.credited <= allowance));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
