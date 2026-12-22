-- Plan step D1a follow-up (Codex review of #820): a channel change made by the customer edit (PATCH) or an approved edit request is a
-- plain UPDATE of customers.sales_channel, so the history trigger had no actor. Those writers now set the transaction-local setting
-- app.actor_id (set_config(..., true): it ends with the transaction, so it can never leak to another request on the same connection);
-- the trigger reads it. Without it (raw SQL, the seed) the actor stays empty, as before.
CREATE OR REPLACE FUNCTION customers_channel_history_sync() RETURNS trigger AS $$
DECLARE
  v_today DATE := (now() AT TIME ZONE 'Asia/Yerevan')::date;
  v_new TEXT := CASE WHEN btrim(COALESCE(NEW.sales_channel, '')) = '' THEN NULL ELSE NEW.sales_channel END;
  v_set TEXT := NULLIF(current_setting('app.actor_id', true), '');
  v_actor INTEGER := CASE WHEN v_set ~ '^[0-9]+$' THEN v_set::integer END;
BEGIN
  IF customer_channel_on(NEW.id, v_today) IS NOT DISTINCT FROM v_new THEN RETURN NULL; END IF;
  PERFORM customer_channel_set(NEW.id, v_new, v_today, CASE TG_OP WHEN 'INSERT' THEN 'created' ELSE 'edited' END,
                               COALESCE(v_actor, CASE TG_OP WHEN 'INSERT' THEN NEW.created_by END));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
