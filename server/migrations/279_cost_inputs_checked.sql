-- A product whose pack figures a person corrected or confirmed (owner, 2026-12-28). Its calculated landing cost is then used even when it is far
-- from the Excel's old figure: the Excel had the same wrong weights, so its figure is no proof against the correction (landingCalc.js
-- decideLanding). The Excel sync clears it when it writes its own figures again. Additive.
ALTER TABLE products ADD COLUMN IF NOT EXISTS cost_inputs_checked_at timestamptz;
