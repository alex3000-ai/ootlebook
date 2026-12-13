-- The house bots' one-line reasons, posted after a round's reveals: one per player per round (a later post replaces it).
CREATE TABLE notes (
  round INTEGER NOT NULL,
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  note TEXT NOT NULL,
  posted_at INTEGER NOT NULL,
  PRIMARY KEY (round, name)
);
