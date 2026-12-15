ALTER TABLE users ADD COLUMN IF NOT EXISTS travel_currency TEXT
  CHECK (travel_currency ~ '^[A-Z]{3}$');
