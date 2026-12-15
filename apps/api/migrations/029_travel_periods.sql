CREATE TABLE travel_periods (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- A trip already active at migration time has no recorded start.
  started_at TIMESTAMPTZ(3),
  ended_at TIMESTAMPTZ(3),
  CHECK (started_at IS NOT NULL OR ended_at IS NOT NULL),
  CHECK (ended_at >= started_at)
);

CREATE UNIQUE INDEX travel_periods_one_open ON travel_periods(user_id) WHERE ended_at IS NULL;
CREATE INDEX travel_periods_user_end ON travel_periods(user_id, ended_at);
