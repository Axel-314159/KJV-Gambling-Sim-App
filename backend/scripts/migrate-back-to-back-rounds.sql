-- Migration: daily REGISTRATION_OPEN -> BETTING_OPEN rounds  ==>  back-to-back queued rounds,
-- queued bet slips, house bot players, and users-table default fixes.
--
-- Takes a database created by the previous setup-db-staging.sh to the current schema. Fresh databases
-- get the same schema directly from setup-db-staging.sh. Safe to re-run: on an already-migrated
-- database it changes nothing. Tolerates hand-edited databases (e.g. rounds_per_day already added,
-- duplicate rounds status checks).
--
-- Usage (stop the backend first so the scheduler doesn't tick mid-migration):
--   PGPASSWORD=... psql -h 127.0.0.1 -U kjv_game_dev_user -d kjv_game_dev -v ON_ERROR_STOP=1 \
--     -f backend/scripts/migrate-back-to-back-rounds.sql

BEGIN;

-- ---------------------------------------------------------------------------------------------
-- 1. users: defaults, username length, house bot flag
-- ---------------------------------------------------------------------------------------------
UPDATE users SET auto_register = TRUE WHERE auto_register IS NULL;

ALTER TABLE users
    ALTER COLUMN auto_register SET DEFAULT TRUE,
    ALTER COLUMN auto_register SET NOT NULL,
    ALTER COLUMN initial_grant SET DEFAULT 10000,          -- Gerahs (500 Shekels)
    ALTER COLUMN username TYPE VARCHAR(40),                -- matches signup validation
    -- House bots top rounds up to 20 players; they have no password and cannot log in
    ADD COLUMN IF NOT EXISTS is_bot BOOLEAN NOT NULL DEFAULT FALSE;

-- ---------------------------------------------------------------------------------------------
-- 2. game_config: daily open/close + one-off overrides  ==>  rounds-per-day grid + book defaults
-- ---------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'game_config' AND column_name = 'default_open_time')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'game_config' AND column_name = 'schedule_anchor_time') THEN
    ALTER TABLE game_config RENAME COLUMN default_open_time TO schedule_anchor_time;
  END IF;

  -- Book-range defaults for queued rounds: seeded once from the most recent round
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'game_config' AND column_name = 'start_book') THEN
    ALTER TABLE game_config
        ADD COLUMN start_book INT NOT NULL DEFAULT 1 CHECK (start_book BETWEEN 1 AND 66),
        ADD COLUMN end_book   INT NOT NULL DEFAULT 66 CHECK (end_book BETWEEN 1 AND 66);
    UPDATE game_config gc
    SET start_book = r.start_book, end_book = r.end_book
    FROM (SELECT start_book, end_book FROM rounds ORDER BY id DESC LIMIT 1) r
    WHERE gc.id = 1;
  END IF;
END
$$;

ALTER TABLE game_config
    ADD COLUMN IF NOT EXISTS rounds_per_day INT NOT NULL DEFAULT 1 CHECK (rounds_per_day BETWEEN 1 AND 96),
    DROP COLUMN IF EXISTS default_close_time,
    DROP COLUMN IF EXISTS pending_next_opens_at,
    DROP COLUMN IF EXISTS pending_next_closes_at;

-- ---------------------------------------------------------------------------------------------
-- 3. rounds: new status set, many rounds per day, no overlapping windows among live rounds
-- ---------------------------------------------------------------------------------------------
-- Drop every CHECK on rounds.status whatever it is named (hand-edited DBs may have duplicates
-- such as rounds_status_check1); it is re-created below.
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
ALTER TABLE rounds DROP CONSTRAINT IF EXISTS rounds_round_date_key;   -- many rounds per day now
DROP INDEX IF EXISTS idx_rounds_status;                              -- superseded by idx_rounds_status_opens

-- A round still in registration simply becomes the head of the queue (its registrations are kept)
UPDATE rounds SET status = 'QUEUED' WHERE status = 'REGISTRATION_OPEN';

-- Stale queued rounds are cancelled before the overlap rule goes on: any whose window already ended
-- (the scheduler would cancel these anyway), or that overlap the open round or an earlier queued
-- round. Their registrations go with them (no bets can exist on a queued round).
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
    DROP COLUMN IF EXISTS registration_opens_at,
    DROP CONSTRAINT IF EXISTS chk_round_window,
    DROP CONSTRAINT IF EXISTS excl_round_overlap,
    -- registered_count counts everyone incl. bots (the M in the verse cap); bot_count is the bot share,
    -- which sits outside max_registered_players
    ADD COLUMN IF NOT EXISTS bot_count INT NOT NULL DEFAULT 0;

ALTER TABLE rounds
    ADD CONSTRAINT rounds_status_check
        CHECK (status IN ('QUEUED', 'BETTING_OPEN', 'SETTLING', 'COMPLETED', 'CANCELLED')),
    ADD CONSTRAINT chk_round_window CHECK (betting_closes_at > betting_opens_at),
    -- Finished rounds are history (old dev-cli test rounds may overlap, which is harmless)
    ADD CONSTRAINT excl_round_overlap EXCLUDE USING GIST (
        tstzrange(betting_opens_at, betting_closes_at) WITH &&
    ) WHERE (status IN ('QUEUED', 'BETTING_OPEN', 'SETTLING'));

CREATE INDEX IF NOT EXISTS idx_rounds_status_opens ON rounds (status, betting_opens_at);

-- ---------------------------------------------------------------------------------------------
-- 4. round_registrations: how each player got their place
--    MANUAL: joined in-round; PRIORITY: turned away from a full round, queued for the next;
--    SLIP: saved a queued slip; AUTO: users.auto_register; BOT: house bot
-- ---------------------------------------------------------------------------------------------
ALTER TABLE round_registrations
    ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'MANUAL',
    DROP CONSTRAINT IF EXISTS round_registrations_source_check;
ALTER TABLE round_registrations
    ADD CONSTRAINT round_registrations_source_check
        CHECK (source IN ('MANUAL', 'PRIORITY', 'AUTO', 'SLIP', 'BOT'));

-- ---------------------------------------------------------------------------------------------
-- 5. Queued bet slips for future rounds (drafts only: no Gerahs move until round start)
-- ---------------------------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------------------------
-- 6. Ledgers: bot wallet top-ups, and bot winnings beyond their stake routed to the jackpot
-- ---------------------------------------------------------------------------------------------
ALTER TABLE wallet_ledger DROP CONSTRAINT IF EXISTS wallet_ledger_entry_type_check;
ALTER TABLE wallet_ledger ADD CONSTRAINT wallet_ledger_entry_type_check
    CHECK (entry_type IN (
        'INITIAL_GRANT', 'SLIP_STAKE', 'SLIP_EDIT_REFUND', 'ROUND_WINNING',
        'ROUND_NO_WINNER_REFUND', 'JACKPOT_WINNING', 'ADMIN_ADJUSTMENT', 'BOT_TOP_UP'
    ));

ALTER TABLE jackpot_ledger DROP CONSTRAINT IF EXISTS jackpot_ledger_entry_type_check;
ALTER TABLE jackpot_ledger ADD CONSTRAINT jackpot_ledger_entry_type_check
    CHECK (entry_type IN ('ROUND_DUST', 'JACKPOT_PAYOUT', 'ADMIN_ADJUSTMENT', 'BOT_WINNINGS'));

COMMIT;
