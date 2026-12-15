-- One outstanding quote and at most one scheduled change per owner. The ordered
-- history contains the terms that expired at each local month boundary.
ALTER TABLE users
  ADD COLUMN currency_preview jsonb,
  ADD COLUMN pending_currency_change jsonb,
  ADD COLUMN previous_monthly_budgets jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN currency_history jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Preserve estimates for historical reports. Payments remain separate facts.
ALTER TABLE planned_expenses
  ADD COLUMN previous_base_amounts jsonb NOT NULL DEFAULT '{}'::jsonb;
