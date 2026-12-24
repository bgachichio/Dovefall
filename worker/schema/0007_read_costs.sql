-- Two lookups any visitor can trigger were reading every player: the check that
-- a suggested name is free, and the streak board whenever its scores tie. At
-- 5,000 players a few hundred requests used up a day of free-tier reads.

CREATE INDEX IF NOT EXISTS players_name ON players(name);

DROP INDEX IF EXISTS players_daily_streak;
CREATE INDEX IF NOT EXISTS players_streak_board ON players(daily_best DESC, created_at)
  WHERE daily_best > 0;
