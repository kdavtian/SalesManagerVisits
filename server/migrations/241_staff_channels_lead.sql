-- Staff roadmap point 5 (docs/staff-roadmap.md; owner, 2026-12-07: "1 yes" -- the Staff list wins, after a one-time check of every place
-- that disagrees). Until an admin finishes that check the old fields keep working as they did; from then on the channel's owner
-- (sales_channels.manager_user_id) and a sales rep's admin "Sales channel" (users.position) follow the Staff "Channels & clients" list
-- (team/channelOwners.js) and are no longer typed anywhere else.
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS staff_channels_lead BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS staff_channels_lead_at TIMESTAMPTZ;
ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS staff_channels_lead_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
