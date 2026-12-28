-- Plan step D1c1 (docs/data-simplification-plan.md, Phase D; owner decisions 2026-12-24): ONE rule for "whose customer is this on a day".
-- The rep of a customer on a day = the person holding the customer's channel that day: customer_channel_on (migration 263) -> the
-- channel row of staff_assignments covering the day (channel_key match; two rows on one day exist only from before the one-rep rule:
-- the later-started one holds it) -> that staff member (active) -> their login (users.status 'active'). The channel itself must be an
-- active sales_channels code. A customer with no channel, an unknown or closed channel, a channel nobody holds, or a holder without an
-- active login has NO owner (reps do not see it; everyone who sees all activity still does). Derived, never stored.
-- Behaviour changes only when app_settings.channel_owner_live is switched on (Channels & reps screen, admin / CEO); until then nothing
-- reads these functions for visibility. Additive only.

-- ---- 1. the switch, and its log ---------------------------------------------------------------------------------------------------
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS channel_owner_live BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE sales_channel_changes DROP CONSTRAINT IF EXISTS sales_channel_changes_kind_check;
ALTER TABLE sales_channel_changes ADD CONSTRAINT sales_channel_changes_kind_check
  CHECK (kind IN ('create', 'rename', 'merge', 'close', 'reopen', 'delete', 'give', 'move_customers', 'owner_live_on', 'owner_live_off'));

-- ---- 1b. the comparison rule names its whitespace -------------------------------------------------------------------------------
-- channel_key (migration 263) collapsed '\s+', whose meaning follows the database's locale (C.UTF-8 leaves a no-break space alone, other
-- locales may not), while JavaScript's \s always includes it: the two could give different keys for the same text. Both now collapse
-- exactly space, tab, CR and LF, and trim only spaces (channelHistoryRules.js sameChannelKey is the same). No index or stored value used
-- channel_key before this migration, so nothing needs rebuilding.
CREATE OR REPLACE FUNCTION channel_key(p TEXT) RETURNS TEXT AS $$
  SELECT lower(btrim(regexp_replace(COALESCE(p, ''), '[ \t\r\n]+', ' ', 'g'), ' '))
$$ LANGUAGE sql IMMUTABLE;

-- ---- 2. who holds each channel on a day ------------------------------------------------------------------------------------------
-- One row per channel key that has a channel row covering the day: the holding row (later-started wins), its staff member, and
-- owner_user_id = the login that owns the channel's customers under the rule above (NULL when the staff member is inactive or not
-- employed that day (start_date / end_date, the same period rule as team/channelOwners.js), has no
-- login, the login is not active, or the channel is not an active sales_channels code). The few dozen channel rows make this cheap; a
-- list joins it once (LEFT JOIN channel_holders_on(day) h ON h.channel_key = channel_key(c.sales_channel)).
CREATE OR REPLACE FUNCTION channel_holders_on(p_day DATE)
RETURNS TABLE (channel_key TEXT, assignment_id INTEGER, staff_id INTEGER, owner_user_id INTEGER) AS $$
  SELECT h.k, h.id, h.staff_id,
         CASE WHEN s.active AND (s.start_date IS NULL OR s.start_date <= p_day) AND (s.end_date IS NULL OR s.end_date >= p_day)
                   AND u.status = 'active'
                   AND EXISTS (SELECT 1 FROM sales_channels sc WHERE sc.active AND channel_key(sc.code) = h.k)
              THEN u.id END
    FROM (SELECT DISTINCT ON (channel_key(a.channel_code)) channel_key(a.channel_code) AS k, a.id, a.staff_id
            FROM staff_assignments a
           WHERE a.channel_code IS NOT NULL AND channel_key(a.channel_code) <> '' AND a.from_date <= p_day AND (a.to_date IS NULL OR a.to_date >= p_day)
           ORDER BY channel_key(a.channel_code), a.from_date DESC, a.id DESC) h
    JOIN staff_members s ON s.id = h.staff_id
    LEFT JOIN users u ON u.id = s.user_id
$$ LANGUAGE sql STABLE;

-- The rep (users.id) of one customer on a day, or NULL (no owner). For a card or a check; lists use channel_holders_on / the keys below.
CREATE OR REPLACE FUNCTION customer_rep_on(p_customer INTEGER, p_day DATE) RETURNS INTEGER AS $$
  SELECT h.owner_user_id FROM channel_holders_on(p_day) h
   WHERE h.channel_key = channel_key(customer_channel_on(p_customer, p_day))
$$ LANGUAGE sql STABLE;

-- The channel keys a login owns on a day ('{}' = none): a rep's customers are those whose channel_key(sales_channel) is in it (today).
CREATE OR REPLACE FUNCTION rep_channel_keys_on(p_user INTEGER, p_day DATE) RETURNS TEXT[] AS $$
  SELECT COALESCE(array_agg(h.channel_key ORDER BY h.channel_key), '{}'::text[]) FROM channel_holders_on(p_day) h WHERE h.owner_user_id = p_user
$$ LANGUAGE sql STABLE;

-- ---- 3. indexes ------------------------------------------------------------------------------------------------------------------
-- channel rows compared by channel_key (the holder lookup above and the one-rep trigger)
CREATE INDEX IF NOT EXISTS staff_assignments_channel_key_idx ON staff_assignments (channel_key(channel_code)) WHERE channel_code IS NOT NULL;
-- a rep's customer list: channel_key(c.sales_channel) = ANY(<my keys>)
CREATE INDEX IF NOT EXISTS customers_channel_key_idx ON customers (channel_key(sales_channel));
-- ... OR c.checkin_for_all (the offices every rep reaches): with this the two halves use an index each (BitmapOr) instead of a scan
-- computing channel_key for every customer (20k made-up customers: 20-55 ms -> 4 ms)
CREATE INDEX IF NOT EXISTS customers_office_idx ON customers (id) WHERE checkin_for_all;
