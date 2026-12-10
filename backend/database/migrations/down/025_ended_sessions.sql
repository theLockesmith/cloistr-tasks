-- Reverses 025_ended_sessions.sql. Not run automatically; see
-- down/023_column_is_done.sql for how to roll back.
--   DELETE FROM migrations WHERE filename = '025_ended_sessions.sql';

DROP TABLE IF EXISTS ended_sessions;
