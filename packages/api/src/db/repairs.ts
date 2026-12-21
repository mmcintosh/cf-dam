/**
 * Migrations in code, for what SQL can't do. They run in order with the SQL files (see migrate.ts).
 */
import { bitsSet, isPlain, MIN_DETAIL_BITS } from '../catalog/dhash'
import { recordHashes } from '../catalog/phash'
import { cleanKeywordName } from '../catalog/keywords'
import { SEARCH_TABLE } from '../catalog/search'
import type { Migration } from './migrate'

interface TagRow {
  id: string
  name: string
  parent_id: string | null
  path: string
  full_path: string
  name_key: string
  created_at: string
}

interface Fixed {
  id: string
  name: string
  name_key: string
  path: string
  full_path: string
  parent_id: string | null
}

/**
 * Keyword keys as the app computes them. Until now they were lower-cased by SQLite, which only folds
 * A–Z, so 'ÖSTERREICH' and 'österreich' were two keywords, and a lookup for one missed the other.
 * Names that still hold a level separator ('>', '›', '|') get '/' instead, as a rename would give.
 * Keywords that turn out to be the same are merged: the photos of each go to one of them (the one
 * already right, else the oldest), and their children with them. Search is redone for the photos.
 */
export async function repairKeywordKeys(db: D1Database): Promise<void> {
  const { results: rows } = await db.prepare('SELECT id, name, parent_id, path, full_path, name_key, created_at FROM tags').all<TagRow>()
  const byId = new Map(rows.map((r) => [r.id, r]))
  const children = new Map<string | null, TagRow[]>()
  for (const r of rows) {
    const parent = r.parent_id && byId.has(r.parent_id) ? r.parent_id : null
    children.set(parent, [...(children.get(parent) ?? []), r])
  }

  const keeperOf = new Map<string, string>() // key → id
  const fullOf = new Map<string, string>() // id → display path
  const changes: Fixed[] = []
  const merges: { from: string; into: string }[] = []

  const visit = (parentId: string | null, parentFull: string | null, newParent: string | null) => {
    const fixed = (r: TagRow) => {
      const name = cleanKeywordName(r.name) ?? r.name
      const full = parentFull === null ? name : `${parentFull}|${name}`
      return { name, full, key: full.toLowerCase() }
    }
    // The one already right keeps its id; otherwise the oldest.
    const siblings = [...(children.get(parentId) ?? [])].sort((a, b) => {
      const right = Number(fixed(b).key === b.path) - Number(fixed(a).key === a.path)
      return right || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)
    })
    for (const r of siblings) {
      const { name, full, key } = fixed(r)
      const keeper = keeperOf.get(key)
      if (keeper) {
        merges.push({ from: r.id, into: keeper })
        visit(r.id, fullOf.get(keeper)!, keeper)
        continue
      }
      keeperOf.set(key, r.id)
      fullOf.set(r.id, full)
      const want: Fixed = { id: r.id, name, name_key: name.toLowerCase(), path: key, full_path: full, parent_id: newParent }
      if (want.name !== r.name || want.name_key !== r.name_key || want.path !== r.path || want.full_path !== r.full_path || want.parent_id !== r.parent_id) changes.push(want)
      visit(r.id, full, r.id)
    }
  }
  visit(null, null, null)
  if (changes.length === 0 && merges.length === 0) return

  const touched = JSON.stringify([...changes.map((c) => c.id), ...merges.map((m) => m.from)])
  const mergeJson = JSON.stringify(merges)
  await db.batch([
    // Photos of the keywords that change are searched for by their new names: let the sweep reindex them.
    // (This runs before 0019 replaces assets_fts with search_index; 0019 leaves these unindexed.)
    db.prepare('DELETE FROM assets_fts WHERE asset_id IN (SELECT asset_id FROM asset_tags WHERE tag_id IN (SELECT value FROM json_each(?)))').bind(touched),
    // Out of the way first: paths are unique, and the new ones may be taken by rows not yet moved.
    db.prepare("UPDATE tags SET path = '~repair~' || id WHERE id IN (SELECT value FROM json_each(?))").bind(touched),
    db
      .prepare(
        `INSERT OR IGNORE INTO asset_tags (asset_id, tag_id, source, created_at)
         SELECT at.asset_id, json_extract(j.value, '$.into'), at.source, at.created_at FROM asset_tags at JOIN json_each(?) j ON at.tag_id = json_extract(j.value, '$.from')`,
      )
      .bind(mergeJson),
    db.prepare("DELETE FROM asset_tags WHERE tag_id IN (SELECT json_extract(value, '$.from') FROM json_each(?))").bind(mergeJson),
    db
      .prepare(
        `UPDATE tags SET name = json_extract(j.value, '$.name'), name_key = json_extract(j.value, '$.name_key'), path = json_extract(j.value, '$.path'),
           full_path = json_extract(j.value, '$.full_path'), parent_id = json_extract(j.value, '$.parent_id')
         FROM json_each(?) j WHERE tags.id = json_extract(j.value, '$.id')`,
      )
      .bind(JSON.stringify(changes)),
    // Merged keywords have no children left (they moved with the rest), so nothing cascades.
    db.prepare("DELETE FROM tags WHERE id IN (SELECT json_extract(value, '$.from') FROM json_each(?))").bind(mergeJson),
  ])
}

/**
 * Hashes too plain to compare (MIN_DETAIL_BITS) stop being paired: their bands go, and so do the
 * look-alike pairs they made that nobody has dismissed. SQLite can't count bits, so it's done here,
 * a few thousand ids per statement.
 */
export async function unpairPlainHashes(db: D1Database): Promise<void> {
  const { results } = await db.prepare('SELECT id, phash FROM assets WHERE phash IS NOT NULL').all<{ id: string; phash: string }>()
  const plain = results.filter((r) => bitsSet(r.phash) < MIN_DETAIL_BITS).map((r) => r.id)
  const statements: D1PreparedStatement[] = []
  for (let i = 0; i < plain.length; i += 5000) {
    const list = JSON.stringify(plain.slice(i, i + 5000))
    statements.push(
      db.prepare('DELETE FROM asset_hash_bands WHERE asset_id IN (SELECT value FROM json_each(?))').bind(list),
      db.prepare('DELETE FROM similar_pairs WHERE dismissed = 0 AND (a IN (SELECT value FROM json_each(?)) OR b IN (SELECT value FROM json_each(?)))').bind(list, list),
    )
  }
  if (statements.length > 0) await db.batch(statements)
}

/**
 * Plain photos already hashed get their pairs (same hash, same size: see isPlain). recordHashes writes
 * the hash back unchanged and only adds pairs (INSERT OR IGNORE, dismissed ones stay dismissed), so a
 * run cut short, or racing another isolate, is simply run again.
 */
export async function pairPlainHashes(db: D1Database): Promise<void> {
  // A page at a time: at 1.4M photos all the hashes at once are a 70 MB answer.
  for (let after = 0; ; ) {
    const { results } = await db
      .prepare("SELECT rowid AS r, id, phash FROM assets WHERE rowid > ? AND phash IS NOT NULL AND deleted_at IS NULL AND mime_type NOT LIKE 'video/%' ORDER BY rowid LIMIT 20000")
      .bind(after)
      .all<{ r: number; id: string; phash: string }>()
    const plain = results.filter((r) => isPlain(r.phash)).map((r) => ({ id: r.id, hash: r.phash }))
    for (let i = 0; i < plain.length; i += 1000) await recordHashes(db, plain.slice(i, i + 1000))
    if (results.length < 20000) return
    after = results.at(-1)!.r
  }
}

/**
 * Search in every language cf-dam speaks (catalog/search.ts): the search table again, with a stem column beside
 * each text column, and every photo left for the sweep to index again. Racing isolates converge: each batch
 * drops what is there, creates the table and leaves every photo to index.
 */
async function multilingualSearch(db: D1Database): Promise<void> {
  const table = await db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(SEARCH_TABLE.name).first<{ sql: string }>()
  if (table?.sql.includes(SEARCH_TABLE.stemColumns[0]!)) return
  const fingerprint = SEARCH_TABLE.writeFingerprint()
  await db.batch([
    db.prepare(SEARCH_TABLE.dropSql()),
    ...SEARCH_TABLE.migrationSql().map((sql) => db.prepare(sql)),
    db.prepare(fingerprint.sql).bind(...fingerprint.params),
    db.prepare('UPDATE assets SET indexed_at = NULL WHERE deleted_at IS NULL'),
  ])
}

export const CODE_MIGRATIONS: Migration[] = [
  { name: '0018_keyword_keys', run: repairKeywordKeys },
  { name: '0022_plain_hashes', run: unpairPlainHashes },
  { name: '0038_plain_pairs', run: pairPlainHashes },
  { name: '0072_multilingual_search', run: multilingualSearch },
]
