-- One-off migration: align the users table with setup-db-staging.sh
--   * auto_register: DEFAULT TRUE, NOT NULL (existing NULLs become TRUE)
--   * initial_grant: DEFAULT 10000 Gerahs (500 Shekels); existing users keep their recorded grant
--   * username: up to 40 characters (matches signup validation)
-- Usage:
--   PGPASSWORD=... psql -h 127.0.0.1 -U kjv_game_dev_user -d kjv_game_dev -v ON_ERROR_STOP=1 \
--     -f backend/scripts/migrate-users-defaults.sql

BEGIN;

UPDATE users SET auto_register = TRUE WHERE auto_register IS NULL;

ALTER TABLE users
    ALTER COLUMN auto_register SET DEFAULT TRUE,
    ALTER COLUMN auto_register SET NOT NULL,
    ALTER COLUMN initial_grant SET DEFAULT 10000,
    ALTER COLUMN username TYPE VARCHAR(40);

COMMIT;
