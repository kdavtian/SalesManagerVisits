-- Fill the truck (owner, 2026-12-10, idea 3): each supplier card of Purchase suggestions shows the order's weight and how full a truck it
-- makes; below the threshold it offers "Room for X kg more" and "Fill the truck". App-configuration settings (On/Off + units):
-- the switch, the truck capacity in kg, the weight of a pallet in kg (0 = pallets not shown) and the threshold in percent.
ALTER TABLE app_settings
  ADD COLUMN IF NOT EXISTS truck_fill_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS truck_capacity_kg integer NOT NULL DEFAULT 20000 CHECK (truck_capacity_kg BETWEEN 100 AND 100000),
  ADD COLUMN IF NOT EXISTS truck_pallet_kg integer NOT NULL DEFAULT 800 CHECK (truck_pallet_kg BETWEEN 0 AND 5000),
  ADD COLUMN IF NOT EXISTS truck_hint_below_pct integer NOT NULL DEFAULT 80 CHECK (truck_hint_below_pct BETWEEN 1 AND 100);
