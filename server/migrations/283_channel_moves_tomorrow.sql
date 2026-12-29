-- Plan step D1c4 "moves" (docs/data-simplification-plan.md Phase D; owner decision 2026-12-28 "Starts tomorrow", items (a) follow-up and (f)).
-- 1. A move of customers to another channel, or a merge of two channels, that starts TOMORROW is kept here until the day comes:
--    customers.sales_channel is by definition today's channel, so it cannot be written before. The job "customer-moves" (jobs/index.js,
--    every minute) applies what is due just after Yerevan midnight, with from_date as the day in the history however late it runs
--    (server/src/customers/channelMoves.js).
-- 2. Open automatic tasks follow the customer's rep while "owner by channel" is on (server/src/team/autoTaskHandover.js).
-- Additive only.

-- ---- 1. planned moves ------------------------------------------------------------------------------------------------------------
-- kind 'move' = the customers listed in channel_move_customers; kind 'merge' = everybody in from_channel_id on the day. Channels by id, so
-- a rename in between changes nothing; no foreign key (as sales_channel_changes): a channel is never deleted while a planned move names it
-- (channelArrange.js removeChannel). to_channel_id NULL = to no channel. The codes are how they read when it was planned.
-- set_manager: the card's change named another assigned rep too (the rep while owner by channel is off): it waits with the channel, so the
-- old rep keeps today; applied only if the assigned rep is still from_manager_id.
CREATE TABLE IF NOT EXISTS channel_moves (
  id               SERIAL PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('move', 'merge')),
  source           TEXT NOT NULL CHECK (source IN ('channels', 'customer_card', 'edit_request')),
  from_channel_id  INTEGER,
  from_code        TEXT,
  to_channel_id    INTEGER,
  to_code          TEXT,
  from_date        DATE NOT NULL,
  reason           TEXT,
  set_manager      BOOLEAN NOT NULL DEFAULT false,
  from_manager_id  INTEGER,
  to_manager_id    INTEGER,
  state            TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'cancelled', 'superseded', 'failed')),
  problem          TEXT,      -- failed: why ('target_inactive', 'target_not_found')
  counts           JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  closed_at        TIMESTAMPTZ,
  CHECK (kind <> 'merge' OR (from_channel_id IS NOT NULL AND to_channel_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS channel_moves_pending_idx ON channel_moves (from_date) WHERE state = 'pending';
-- one planned merge per channel: a later one replaces it
CREATE UNIQUE INDEX IF NOT EXISTS channel_moves_one_merge_uq ON channel_moves (from_channel_id) WHERE state = 'pending' AND kind = 'merge';

CREATE TABLE IF NOT EXISTS channel_move_customers (
  move_id      INTEGER NOT NULL REFERENCES channel_moves(id) ON DELETE CASCADE,
  customer_id  INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  state        TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'cancelled', 'superseded', 'failed')),
  PRIMARY KEY (move_id, customer_id)
);
-- one planned move per customer: a later one replaces it
CREATE UNIQUE INDEX IF NOT EXISTS channel_move_customers_one_uq ON channel_move_customers (customer_id) WHERE state = 'pending';

-- A customer whose channel is really changed while a move is planned (the card, "take Excel's", a move from today, raw SQL): the newer
-- decision stands and the planned one is dropped. Not for a rename (the same channel under another code), nor inside a transaction that
-- keeps the plans (app.keep_channel_moves: a merge from today, and the job itself).
CREATE OR REPLACE FUNCTION customers_drop_planned_move() RETURNS trigger AS $$
BEGIN
  IF COALESCE(current_setting('app.keep_channel_moves', true), '') <> '' OR COALESCE(current_setting('app.channel_rename', true), '') <> '' THEN
    RETURN NULL;
  END IF;
  UPDATE channel_move_customers SET state = 'superseded' WHERE customer_id = NEW.id AND state = 'pending';
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS customers_drop_planned_move ON customers;
CREATE TRIGGER customers_drop_planned_move AFTER UPDATE OF sales_channel ON customers
  FOR EACH ROW WHEN (channel_key(NEW.sales_channel) IS DISTINCT FROM channel_key(OLD.sales_channel)) EXECUTE FUNCTION customers_drop_planned_move();

-- ---- 2. automatic tasks follow the customer's rep ----------------------------------------------------------------------------------
-- follows_rep: NULL = by its kind (debt, reorder, unsigned document ... follow; the rest do not); true = it does although it has no
-- auto_kind (a market-gap task: made for "the shop's rep"); false = a manager gave this one to somebody by hand, it stays with that person.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS follows_rep BOOLEAN;
UPDATE tasks SET follows_rep = true WHERE status = 'open' AND auto_kind IS NULL AND customer_id IS NOT NULL AND title LIKE 'Առաջարկիր Castrol%';

-- Who had a task before, when it was handed on and why (the task's sheet says it). Names are kept as they were.
CREATE TABLE IF NOT EXISTS task_handovers (
  id          SERIAL PRIMARY KEY,
  task_id     INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  from_user   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  from_name   TEXT,
  to_user     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  to_name     TEXT,
  why         TEXT NOT NULL CHECK (why IN ('rep_changed', 'no_rep', 'switch')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS task_handovers_task_idx ON task_handovers (task_id, id);
