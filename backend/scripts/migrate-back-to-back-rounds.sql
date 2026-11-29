-- One-off migration: daily REGISTRATION_OPEN -> BETTING_OPEN rounds  ==>  back-to-back queued rounds.
-- Fresh databases get this schema from setup-db-staging.sh; run this only against an existing DB:
--   PGPASSWORD=... psql -h 127.0.0.1 -U kjv_game_dev_user -d kjv_game_dev -v ON_ERROR_STOP=1 \
--     -f backend/scripts/migrate-back-to-back-rounds.sql
-- Stop the backend first so the scheduler doesn't tick mid-migration.

BEGIN;

-- 1. game_config: daily open/close + one-off overrides -> rounds-per-day grid
ALTER TABLE game_config RENAME COLUMN default_open_time TO schedule_anchor_time;
-- rounds_per_day may already exist (added by hand on some DBs); same definition either way
ALTER TABLE game_config
    ADD COLUMN IF NOT EXISTS rounds_per_day INT NOT NULL DEFAULT 1 CHECK (rounds_per_day BETWEEN 1 AND 96),
    ADD COLUMN start_book     INT NOT NULL DEFAULT 1 CHECK (start_book BETWEEN 1 AND 66),
    ADD COLUMN end_book       INT NOT NULL DEFAULT 66 CHECK (end_book BETWEEN 1 AND 66),
    DROP COLUMN default_close_time,
    DROP COLUMN pending_next_opens_at,
    DROP COLUMN pending_next_closes_at;

-- Carry the most recent round's book range forward as the default for queued rounds
UPDATE game_config gc
SET start_book = r.start_book, end_book = r.end_book
FROM (SELECT start_book, end_book FROM rounds ORDER BY id DESC LIMIT 1) r
WHERE gc.id = 1;

-- 2. rounds: new status set, many rounds per day, no overlapping windows among live rounds
--    (finished rounds are history; old dev-cli test rounds may overlap and that's harmless)
-- Drop every CHECK on rounds.status, whatever it is named (hand-edited DBs may have duplicates
-- such as rounds_status_check1), plus the old one-round-per-day unique key if still present.
DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'rounds'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE rounds DROP CONSTRAINT %I', c.conname);
  END LOOP;
END
$$;
ALTER TABLE rounds DROP CONSTRAINT IF EXISTS rounds_round_date_key;
-- Superseded by idx_rounds_status_opens below
DROP INDEX IF EXISTS idx_rounds_status;

-- A round still in registration simply becomes the head of the queue (its registrations are kept)
UPDATE rounds SET status = 'QUEUED' WHERE status = 'REGISTRATION_OPEN';

-- Stale queued rounds left over from earlier experiments are cancelled before the overlap rule goes on:
-- any whose window already ended (the scheduler would cancel these anyway), or that overlap the open
-- round or an earlier queued round. Their registrations go with them (no bets can exist on a queued round).
UPDATE rounds q SET status = 'CANCELLED', registered_count = 0
WHERE q.status = 'QUEUED'
  AND (
    q.betting_closes_at <= NOW()
    OR EXISTS (
      SELECT 1 FROM rounds o
      WHERE o.id <> q.id
        AND (o.status IN ('BETTING_OPEN', 'SETTLING')
             OR (o.status = 'QUEUED' AND (o.betting_opens_at, o.id) < (q.betting_opens_at, q.id)))
        AND tstzrange(o.betting_opens_at, o.betting_closes_at) && tstzrange(q.betting_opens_at, q.betting_closes_at)
    )
  );
DELETE FROM round_registrations WHERE round_id IN (SELECT id FROM rounds WHERE status = 'CANCELLED');

ALTER TABLE rounds
    ADD CONSTRAINT rounds_status_check
        CHECK (status IN ('QUEUED', 'BETTING_OPEN', 'SETTLING', 'COMPLETED', 'CANCELLED')),
    DROP COLUMN registration_opens_at,
    ADD CONSTRAINT chk_round_window CHECK (betting_closes_at > betting_opens_at),
    ADD CONSTRAINT excl_round_overlap EXCLUDE USING GIST (
        tstzrange(betting_opens_at, betting_closes_at) WITH &&
    ) WHERE (status IN ('QUEUED', 'BETTING_OPEN', 'SETTLING'));

CREATE INDEX IF NOT EXISTS idx_rounds_status_opens ON rounds (status, betting_opens_at);

-- 3. round_registrations: how each player got their slot
ALTER TABLE round_registrations
    ADD COLUMN source VARCHAR(10) NOT NULL DEFAULT 'MANUAL'
        CHECK (source IN ('MANUAL', 'PRIORITY', 'AUTO', 'SLIP'));

-- 4. Queued bet slips for future rounds
CREATE TABLE IF NOT EXISTS queued_slips (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    round_id       INT NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
    user_id        UUID NOT NULL REFERENCES users(id),
    status         VARCHAR(10) NOT NULL DEFAULT 'PENDING'
                   CHECK (status IN ('PENDING', 'ACTIVATED', 'REJECTED')),
    reject_reason  VARCHAR(32),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (round_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_queued_slips_user ON queued_slips (user_id, round_id);

CREATE TABLE IF NOT EXISTS queued_slip_segments (
    id               BIGSERIAL PRIMARY KEY,
    slip_id          UUID NOT NULL REFERENCES queued_slips(id) ON DELETE CASCADE,
    start_verse_id   INT NOT NULL REFERENCES kjv_verses(verse_id),
    end_verse_id     INT NOT NULL REFERENCES kjv_verses(verse_id),
    verse_range      INT4RANGE GENERATED ALWAYS AS (int4range(start_verse_id, end_verse_id, '[]')) STORED,
    verse_length     INT GENERATED ALWAYS AS (end_verse_id - start_verse_id + 1) STORED,
    stake            BIGINT NOT NULL CHECK (stake > 0),

    CONSTRAINT chk_queued_segment_length CHECK (end_verse_id >= start_verse_id),
    CONSTRAINT excl_queued_self_overlap EXCLUDE USING GIST (
        slip_id WITH =,
        verse_range WITH &&
    )
);

CREATE INDEX IF NOT EXISTS idx_queued_slip_segments_slip ON queued_slip_segments (slip_id);

COMMIT;
