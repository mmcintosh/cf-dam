-- 0071: when Lightroom and cf-dam have both changed a photo's description, the newer edit wins, field by field, and the
-- value that loses is kept (catalog/lightroom.ts).

-- What each photo's XMP sidecar said when a helper last read it: the fields Lightroom writes, as JSON, and the sidecar's
-- date. A field that differs from this next time was changed in Lightroom.
CREATE TABLE IF NOT EXISTS asset_sidecars (
  asset_id    TEXT PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
  fields      TEXT NOT NULL,
  modified_at TEXT NOT NULL,
  read_at     TEXT NOT NULL
);

-- When each field last changed in cf-dam: by a person, a preset, AI accepted, the GPS lookup or a file read. Kept by the
-- trigger below, so every way of writing a field counts, including ones added later.
CREATE TABLE IF NOT EXISTS asset_field_edits (
  asset_id  TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  field     TEXT NOT NULL,
  edited_at TEXT NOT NULL,
  PRIMARY KEY (asset_id, field)
);

-- Values that lost: cf-dam's replaced by a newer Lightroom edit, or Lightroom's not taken because cf-dam's was newer.
-- `source` is whose value it is; `reason` is replaced, not_taken, removed (a keyword) or not_removed.
CREATE TABLE IF NOT EXISTS asset_field_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id    TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  field       TEXT NOT NULL,
  value       TEXT,
  source      TEXT NOT NULL,
  reason      TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_asset_field_history_asset ON asset_field_history(asset_id, id);

-- One statement in the body: the migration runner splits at a ';' that ends a line.
CREATE TRIGGER IF NOT EXISTS assets_field_edits AFTER UPDATE OF
  title, caption, rating, label, headline, creator, creator_title, credit, source, copyright, usage_terms, copyright_url,
  contact_email, contact_phone, contact_url, job_id, instructions, sublocation, city, state, country, country_code
ON assets BEGIN
  -- The names of the fields that changed, as a JSON list (nulls for the rest): D1 allows few terms in a compound SELECT.
  INSERT OR REPLACE INTO asset_field_edits (asset_id, field, edited_at)
  SELECT new.id, j.value, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM json_each(json_array(
    CASE WHEN old.title IS NOT new.title THEN 'title' END,
    CASE WHEN old.caption IS NOT new.caption THEN 'caption' END,
    CASE WHEN old.rating IS NOT new.rating THEN 'rating' END,
    CASE WHEN old.label IS NOT new.label THEN 'label' END,
    CASE WHEN old.headline IS NOT new.headline THEN 'headline' END,
    CASE WHEN old.creator IS NOT new.creator THEN 'creator' END,
    CASE WHEN old.creator_title IS NOT new.creator_title THEN 'creatorTitle' END,
    CASE WHEN old.credit IS NOT new.credit THEN 'credit' END,
    CASE WHEN old.source IS NOT new.source THEN 'source' END,
    CASE WHEN old.copyright IS NOT new.copyright THEN 'copyright' END,
    CASE WHEN old.usage_terms IS NOT new.usage_terms THEN 'usageTerms' END,
    CASE WHEN old.copyright_url IS NOT new.copyright_url THEN 'copyrightUrl' END,
    CASE WHEN old.contact_email IS NOT new.contact_email THEN 'contactEmail' END,
    CASE WHEN old.contact_phone IS NOT new.contact_phone THEN 'contactPhone' END,
    CASE WHEN old.contact_url IS NOT new.contact_url THEN 'contactUrl' END,
    CASE WHEN old.job_id IS NOT new.job_id THEN 'jobId' END,
    CASE WHEN old.instructions IS NOT new.instructions THEN 'instructions' END,
    CASE WHEN old.sublocation IS NOT new.sublocation THEN 'sublocation' END,
    CASE WHEN old.city IS NOT new.city THEN 'city' END,
    CASE WHEN old.state IS NOT new.state THEN 'state' END,
    CASE WHEN old.country IS NOT new.country THEN 'country' END,
    CASE WHEN old.country_code IS NOT new.country_code THEN 'countryCode' END
  )) j WHERE j.type = 'text'; END;
