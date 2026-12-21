-- 0073: Get it back (plans/PLAN-GET-IT-BACK-v2.md in cf-dam-docs). A helper writes a folder, or everything another
-- helper had, back onto a disk from the archive's copies. The folders a helper can write to, as it reports them.
ALTER TABLE sources ADD COLUMN writable TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS disk_restores (
  id              TEXT PRIMARY KEY,
  -- Whose photos come back, and which helper writes them (the same one or another).
  from_source_id  TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  to_source_id    TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  destination     TEXT NOT NULL,
  -- {"folders": [...]} or {"everything": true}
  scope           TEXT NOT NULL,
  tier            TEXT NOT NULL,
  -- How long thawed copies are kept.
  days            INTEGER NOT NULL,
  -- building → running → done; or cancelled (a person), stopped (the helper can't go on).
  status          TEXT NOT NULL DEFAULT 'building',
  error           TEXT,
  totals          TEXT,
  -- Where building the item list carries on from: the last NAS key and photo id done, as JSON.
  build_cursor    TEXT,
  requested_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL,
  finished_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_disk_restores_to ON disk_restores(to_source_id, created_at);
CREATE INDEX IF NOT EXISTS idx_disk_restores_status ON disk_restores(status);

CREATE TABLE IF NOT EXISTS disk_restore_items (
  restore_id     TEXT NOT NULL REFERENCES disk_restores(id) ON DELETE CASCADE,
  asset_id       TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  -- The copy it comes back from (none for 'no_copy').
  connection_id  TEXT,
  key            TEXT,
  size           INTEGER,
  -- Only when it describes this copy; otherwise the size is what's checked.
  sha256         TEXT,
  -- Relative to the destination; null when the photo's path can't be written safely.
  target         TEXT,
  -- The target case-folded and in Unicode NFC: two photos never land on one name on a case-insensitive disk.
  target_fold    TEXT,
  mtime          TEXT,
  -- waiting → thawing → ready → sending → written | already_there | beside | failed; or no_copy, expired.
  state          TEXT NOT NULL DEFAULT 'waiting',
  attempts       INTEGER NOT NULL DEFAULT 0,
  error          TEXT,
  -- When the thawed copy expires (asked for: at least until then).
  thaw_until     TEXT,
  checked_at     TEXT,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (restore_id, asset_id)
);
CREATE INDEX IF NOT EXISTS idx_disk_restore_items_state ON disk_restore_items(restore_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS idx_disk_restore_items_target ON disk_restore_items(restore_id, target_fold);
