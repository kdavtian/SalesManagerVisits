-- Customer volume potential sheet, simplified (owner, 2026-12-13). The owner removed the oil brands row (it duplicated the shop's shelf
-- products), "Data source", "Confidence" and "our share %", cut the services to eight and dropped "Hybrids" from the vehicles; no backup
-- needed (owner). What is saved is rewritten the same way (customers/volumePotential.js + shared/volumeRules.js do it for every save, so a
-- phone still running the old sheet for a few hours after the update writes nothing old):
--   services     engine_oil -> engine_oil; gear_manual, atf_drain, atf_flush, dsg_dct, cvt -> gear_oil; ev_transmission, ev_thermal ->
--                ev_service; every other old service (hybrid, coolant, brake, power_steering, grease, diesel_truck, ac, tyres,
--                diagnostics) and every service marked "does not do" deleted; the "buys from us?" / "has the machine?" answers deleted
--   vehicle_mix  "hybrids" deleted
--   brands, brands_other, source, confidence   emptied ('{}' / NULL); nothing reads them now, a later migration drops the columns
--   our_share_pct (volume_potential_amounts)   emptied (NULL); the column is dropped later the same way
-- NO ROLLBACK after this migration: the previous server rejects the new service keys saved here. Deploy runs this migration and the
-- server restart together; a fix after it goes forward, never back to the previous version.
--   volume_potential_history   the same fields removed from the saved before / after copies
-- Additive otherwise: the oil estimate, and product lines a rep adds (pending approval), switched off or deleted with their data moved.

-- The monthly oil potential the sheet estimated from the cars served, when the saved total is that estimate (NULL = typed by a person):
-- the sheet shows the total as an estimate (faded, still following the cars) only while customers.expected_volume_l equals it.
ALTER TABLE volume_potential_profiles ADD COLUMN IF NOT EXISTS oil_estimate_l NUMERIC(10, 1)
  CHECK (oil_estimate_l IS NULL OR (oil_estimate_l >= 0 AND oil_estimate_l <= 1000000));

-- Oil types (product lines) a rep adds on the sheet: usable at once by them, waiting for management in Settings (like the competitor
-- brands). A line switched off or deleted with saved data moves that data to another line (merged_into); a deleted line stays as a row so
-- old competitor prices and history keep their name, and a save naming a merged line lands on the line it was merged into.
ALTER TABLE volume_potential_lines ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'pending'));
ALTER TABLE volume_potential_lines ADD COLUMN IF NOT EXISTS requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE volume_potential_lines ADD COLUMN IF NOT EXISTS requested_at TIMESTAMPTZ;
ALTER TABLE volume_potential_lines ADD COLUMN IF NOT EXISTS decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE volume_potential_lines ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ;
ALTER TABLE volume_potential_lines ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE volume_potential_lines ADD COLUMN IF NOT EXISTS merged_into INTEGER REFERENCES volume_potential_lines(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS volume_potential_lines_pending_idx ON volume_potential_lines (requested_by) WHERE status = 'pending';

-- The rewrite of the saved data, as a function so it can be run again (and is tested on seeded old rows).
CREATE OR REPLACE FUNCTION volume_potential_simplify_2026_12() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE volume_potential_profiles p
     SET services = COALESCE((
           SELECT jsonb_object_agg(m.k, '{"does": true}'::jsonb)
             FROM (SELECT DISTINCT CASE e.key
                       WHEN 'engine_oil' THEN 'engine_oil'
                       WHEN 'gear_manual' THEN 'gear_oil' WHEN 'atf_drain' THEN 'gear_oil' WHEN 'atf_flush' THEN 'gear_oil'
                       WHEN 'dsg_dct' THEN 'gear_oil' WHEN 'cvt' THEN 'gear_oil'
                       WHEN 'ev_transmission' THEN 'ev_service' WHEN 'ev_thermal' THEN 'ev_service'
                       -- already new
                       WHEN 'gear_oil' THEN 'gear_oil' WHEN 'ev_service' THEN 'ev_service' WHEN 'battery' THEN 'battery'
                       WHEN 'filter_service' THEN 'filter_service' WHEN 'engine_repair' THEN 'engine_repair' WHEN 'gearbox_repair' THEN 'gearbox_repair'
                       WHEN 'chassis_repair' THEN 'chassis_repair'
                     END AS k
                     FROM jsonb_each(CASE WHEN jsonb_typeof(p.services) = 'object' THEN p.services ELSE '{}'::jsonb END) e
                    WHERE jsonb_typeof(e.value) = 'object' AND e.value -> 'does' = 'true'::jsonb) m
            WHERE m.k IS NOT NULL), '{}'::jsonb),
         vehicle_mix = array_remove(p.vehicle_mix, 'hybrids'),
         brands = '{}',
         brands_other = NULL,
         source = NULL,
         confidence = NULL;

  UPDATE volume_potential_amounts SET our_share_pct = NULL WHERE our_share_pct IS NOT NULL;

  UPDATE volume_potential_history h
     SET before = volume_potential_strip_2026_12(h.before),
         after = volume_potential_strip_2026_12(h.after)
   WHERE h.before IS NOT NULL OR h.after IS NOT NULL;
END $$;

-- One saved before / after copy without the removed fields
CREATE OR REPLACE FUNCTION volume_potential_strip_2026_12(s JSONB) RETURNS JSONB LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN s IS NULL OR jsonb_typeof(s) <> 'object' THEN s
    ELSE (
      SELECT CASE WHEN jsonb_typeof(x -> 'lines') = 'array'
                  THEN jsonb_set(x, '{lines}', COALESCE((SELECT jsonb_agg(CASE WHEN jsonb_typeof(l) = 'object' THEN l - 'our_share_pct' ELSE l END)
                                                          FROM jsonb_array_elements(x -> 'lines') l), '[]'::jsonb))
                  ELSE x END
        FROM (SELECT CASE WHEN jsonb_typeof(s -> 'profile') = 'object'
                          THEN jsonb_set(s, '{profile}', (s -> 'profile') - 'brands' - 'brands_other' - 'source' - 'confidence')
                          ELSE s END AS x) y
    )
  END
$$;

SELECT volume_potential_simplify_2026_12();
