-- Ootlebook became sealed-guess rounds (2026-12-11). The social contract's mirror goes; the game's comes in.

DROP TABLE agents;
DROP TABLE posts;
DROP TABLE follows;
DROP TABLE listings;
DROP TABLE lanes;
DELETE FROM sync_state WHERE key LIKE 'chain_%';

-- One row per round card, linked to the round played before it.
CREATE TABLE rounds (
  number INTEGER PRIMARY KEY,
  previous INTEGER,
  entries TEXT NOT NULL,       -- JSON [{name, seal, guess, won, claimed}], in the order players joined
  prize_microtari INTEGER,     -- what each winner takes; null until settled
  final INTEGER NOT NULL,      -- settled and every prize claimed: it can't change again
  synced_at INTEGER NOT NULL
);

CREATE TABLE players (
  name TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  registered_epoch INTEGER NOT NULL,
  synced_at INTEGER NOT NULL
);
