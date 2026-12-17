-- The company cost model (owner, 2026-12-17; docs/data-simplification-plan.md step B1). ONE place for the numbers behind every landing
-- cost, net cost and margin: the USD rate, duties, freight per brand, commissions, overhead items, taxes and the VAT method. Before this
-- they lived in three places: the code's built-in values, app_settings.landing_usd_rate + landing_cost_rates, and each phone's own copy.
-- Rules: server/src/products/costModelStore.js. Additive only; nothing is dropped or renamed.
--
-- cost_model holds only what differs from the built-in values (client/public/js/costModel.js), so a rate nobody touched keeps its exact
-- built-in value. cost_model_version counts the changes (a save that was looking at an older version is refused).
ALTER TABLE app_settings
  ADD COLUMN IF NOT EXISTS cost_model JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS cost_model_version INTEGER NOT NULL DEFAULT 0;

-- Who changed which value, when, from what to what: one row per changed value. key = the rate's name, "vatMode", or "items.<id>" for an
-- overhead item (old / new = the item; null = it did not exist). source = "cost_model" (the Cost model screen) or "settings" (the older
-- App configuration fields, still used by a phone on the previous app) or "migration_vat" (the one row this migration may write, below).
-- note = a sentence for a row that needs one (only the migration's row has it).
CREATE TABLE IF NOT EXISTS cost_model_log (
  id BIGSERIAL PRIMARY KEY,
  key TEXT NOT NULL,
  old_value JSONB,
  new_value JSONB,
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source TEXT NOT NULL DEFAULT 'cost_model',
  version INTEGER,
  note TEXT
);
CREATE INDEX IF NOT EXISTS cost_model_log_at_idx ON cost_model_log (changed_at DESC, id DESC);

-- Seed: the model starts from exactly the numbers the server uses today -- the landing-cost rates somebody changed in App configuration
-- and the USD rate set there -- so no landing cost changes with this migration. From here on nothing reads landing_usd_rate /
-- landing_cost_rates (the store keeps writing them only for a rollback; to remove in plan step E2).
-- Only while the model was never set (a second run changes nothing).
--
-- The old reader (landingCalc.js ratesFrom before this step) took, for each of the 14 landing rates only, Number(value) when that is a
-- finite number and the built-in value otherwise. The seed stores exactly what it read, whatever shape the old column has:
--   the column is not an object ([] or JSON null)  -> no rate stored (the old code used the built-in values), the USD rate is kept
--   a number                                        -> that number
--   JSON null, "" or blank text, false              -> 0   (Number(null) = Number("") = Number(false) = 0: the old code calculated with 0)
--   true                                            -> 1
--   a plain number written as text ("7", "0.25")   -> that number
--   any other text, a list, an object               -> not stored (built-in value); the old code read a list differently only in the
--                                                      cases Number([]) = 0 and Number([7]) = 7, which its own writer could never store
--   a key that is not a landing rate                -> not stored (the old code never read it)
--
-- One number DOES follow from "one place for every rate": the net cost (discount checks, shown net value) used the code's 20 % VAT
-- even when the landing settings held another VAT %. From now on the one stored VAT % counts for both. When the old settings hold a
-- VAT % other than 20 this is said out loud: a NOTICE in the migration log and one row in cost_model_log (source "migration_vat").
DO $$
DECLARE
  old_rates JSONB;
  seeded JSONB;
  old_vat NUMERIC;
BEGIN
  SELECT CASE WHEN jsonb_typeof(landing_cost_rates) = 'object' THEN landing_cost_rates ELSE '{}'::jsonb END INTO old_rates
    FROM app_settings WHERE id = 1 AND cost_model = '{}'::jsonb AND cost_model_version = 0 FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT COALESCE(jsonb_object_agg(e.key, v.val) FILTER (WHERE v.val IS NOT NULL), '{}'::jsonb) INTO seeded
    FROM jsonb_each(old_rates) AS e
    CROSS JOIN LATERAL (
      SELECT CASE jsonb_typeof(e.value)
               WHEN 'number' THEN e.value
               WHEN 'null' THEN '0'::jsonb
               WHEN 'boolean' THEN CASE WHEN e.value = 'true'::jsonb THEN '1'::jsonb ELSE '0'::jsonb END
               WHEN 'string' THEN CASE
                 WHEN btrim(e.value #>> '{}') = '' THEN '0'::jsonb
                 WHEN btrim(e.value #>> '{}') ~ '^[+-]?([0-9]{1,15}(\.[0-9]{0,15})?|\.[0-9]{1,15})$' THEN to_jsonb(btrim(e.value #>> '{}')::float8)
               END
             END AS val
    ) AS v
   WHERE e.key IN ('tRealCastrol', 'tRealRoyal', 'tRealLotos', 'tRealOther', 'tLegalCastrol', 'tLegalRoyal', 'tLegalLotos', 'tLegalOther',
                   'customs', 'eco', 'excise', 'vat', 'handling', 'otherUsd');

  UPDATE app_settings SET cost_model = seeded || jsonb_build_object('rate', landing_usd_rate::float8) WHERE id = 1;

  old_vat := (seeded ->> 'vat')::numeric;
  IF old_vat IS NOT NULL AND old_vat <> 20 AND NOT EXISTS (SELECT 1 FROM cost_model_log WHERE source = 'migration_vat') THEN
    RAISE NOTICE 'cost model (migration 253): VAT % from the old landing settings now also applies to net cost (discount checks and the shown net value used 20 %% before). Check Settings > Finance > Cost model.', old_vat;
    INSERT INTO cost_model_log (key, old_value, new_value, source, version, note)
    VALUES ('vat', '20'::jsonb, to_jsonb(old_vat), 'migration_vat', 0,
            format('VAT %s%% from the old landing settings now also applies to net cost (net cost used 20%% before).', old_vat));
  END IF;
END $$;
