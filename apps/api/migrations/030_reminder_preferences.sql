ALTER TABLE users
  ADD COLUMN IF NOT EXISTS daily_reminder_hour SMALLINT NOT NULL DEFAULT 22
    CHECK (daily_reminder_hour BETWEEN 18 AND 23),
  ADD COLUMN IF NOT EXISTS planned_reminder_ahead BOOLEAN NOT NULL DEFAULT false;

-- A notice about tomorrow is independent of the actionable card and its snoozes.
ALTER TABLE planned_payment_reminders
  ADD COLUMN IF NOT EXISTS ahead_sent_local_date DATE;
