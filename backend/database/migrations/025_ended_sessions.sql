-- 025_ended_sessions.sql
--
-- Sessions the user has signed out of. Tokens are self-contained, so signing
-- out records the session's id here and every authenticated request checks it.
-- A row is kept until no token of that session could still be used or
-- refreshed. It lives in Postgres so it holds across backend replicas.
--
-- Down: database/migrations/down/025_ended_sessions.sql

CREATE TABLE IF NOT EXISTS ended_sessions (
    session_id  TEXT PRIMARY KEY,
    expires_at  TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ended_sessions_expires
    ON ended_sessions (expires_at);
