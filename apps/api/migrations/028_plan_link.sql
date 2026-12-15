-- Pay creates an expense. Linking an existing expense must preserve it on Undo.
ALTER TABLE planned_expense_payments
  ADD COLUMN IF NOT EXISTS linked_existing BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS planned_payments_linked_expense_idx
  ON planned_expense_payments (expense_id) WHERE linked_existing;
