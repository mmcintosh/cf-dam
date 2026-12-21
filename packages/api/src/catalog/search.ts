/**
 * Full-text index over assets (FTS5), kept in step by the application.
 *
 * Each asset's row in `search_index` has the asset's `search_id` as its rowid, so replacing or
 * removing it is a lookup, not a scan. `assets.indexed_at` is when it was last written; NULL means
 * it needs (re)writing, which the sweep does for any it finds.
 *
 * Words are found in every language cf-dam speaks, not only English (fts5-stem: Snowball stemmers, run
 * here, since D1 has none). Each row keeps its words as written and, beside each column, their stems,
 * tagged with their language: "barcos" finds "barco" in Spanish, "Häfen" finds "Hafen" in German, and an
 * exact word still ranks above a stem. A row is stemmed in the archive's language, in English (keywords
 * and camera names often are), and in the language its AI text was written in.
 *
 * Updating fts5-stem (it changes often): `npm install -w @cf-dam/api --save-exact fts5-stem@<newest>`, run the
 * tests, deploy. Nothing else: if the new version stems differently, the first request after the deploy notices
 * (ensureSearchIndex) and the sweep indexes every photo again, while words as written are still found. A new
 * language in fts5-stem, or in cf-dam's own list, is used without any change here. Only a change to COLUMNS or
 * the table's options needs SEARCH_SCHEMA bumped (a test says so).
 */
import { defineSearchTable, findLanguage, META_TABLE, type Language as Stemmer } from 'fts5-stem'
import { languages as ALL_STEMMERS } from 'fts5-stem/all'
import { LANGUAGES } from '@cf-dam/i18n'
import { siteLanguage } from '../lib/language'
import { iptcSearchText } from './iptc'
import { searchTerms } from './keywords'

const COLUMNS = ['filename', 'title', 'caption', 'tags', 'camera', 'place', 'ai'] as const

/**
 * The search table: what rows are written for and searches read. Built by migration 0072 (db/repairs.ts) and
 * kept current by ensureSearchIndex, which rebuilds it after an update of fts5-stem that stems differently.
 */
export const SEARCH_TABLE = defineSearchTable({ name: 'search_index', columns: COLUMNS })

/**
 * cf-dam's own part of the table's version: bump it whenever COLUMNS or the table's options change here (a test
 * fails until you do). With fts5-stem's analyzer version, it orders builds: see ensureSearchIndex.
 */
export const SEARCH_SCHEMA = 1

/**
 * A language's stemmer, by its code (BCP 47: `pt-BR`, `nb`), from all of fts5-stem's languages (45 now, about
 * 80 KB gzipped). Adding a language to cf-dam, or a new one to fts5-stem, needs nothing here. Null for a language
 * fts5-stem doesn't stem: its words are still found as written.
 */
export function stemmerFor(code: string | null | undefined): Stemmer | null {
  return code ? (findLanguage(code, ALL_STEMMERS) ?? null) : null
}

/** The languages a row is stemmed in: the archive's, English (keywords and camera names often are), and its AI text's. */
function rowStemmers(site: string | null, aiLanguage: string | null): Stemmer[] {
  const found = [site ?? 'en', 'en', aiLanguage].map(stemmerFor).filter((s): s is Stemmer => s !== null)
  return [...new Map(found.map((s) => [s.code, s])).values()]
}

/** Assets the index is missing or behind on, for the sweep to repair. */
export async function unindexed(db: D1Database, limit: number): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT id FROM assets WHERE indexed_at IS NULL AND deleted_at IS NULL AND status != 'uploading' ORDER BY created_at LIMIT ?`)
    .bind(limit)
    .all<{ id: string }>()
  return results.map((r) => r.id)
}

/**
 * Leave these for the sweep to reindex (more than a request should do itself). In lists of a few thousand: a keyword
 * on 100,000 photos would be one value over D1's 2 MB limit, failing after the keyword change itself had been made.
 */
export async function markUnindexed(db: D1Database, assetIds: string[], per = 10_000): Promise<void> {
  const statements: D1PreparedStatement[] = []
  for (let i = 0; i < assetIds.length; i += per) {
    statements.push(db.prepare('UPDATE assets SET indexed_at = NULL WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(assetIds.slice(i, i + per))))
  }
  if (statements.length > 0) await db.batch(statements)
}

interface IndexRow {
  id: string
  deleted_at: string | null
  filename: string
  title: string | null
  caption: string | null
  camera_make: string | null
  camera_model: string | null
  lens: string | null
  ai_description: string | null
  ai_caption: string | null
  ai_text: string | null
  ai_language: string | null
}

/** The names of people tagged on these photos (catalog/people.ts), for the index. */
async function namesOnPhotos(db: D1Database, assetIds: string[]): Promise<Map<string, string>> {
  if (assetIds.length === 0) return new Map()
  const { results } = await db
    .prepare("SELECT ap.asset_id, GROUP_CONCAT(p.name, ' ') AS names FROM asset_people ap JOIN people p ON p.id = ap.person_id WHERE ap.asset_id IN (SELECT value FROM json_each(?)) GROUP BY ap.asset_id")
    .bind(JSON.stringify(assetIds))
    .all<{ asset_id: string; names: string }>()
  return new Map(results.map((r) => [r.asset_id, r.names]))
}

/** Assets per round of writes: their text (AI descriptions, captions) is bound as one JSON value. */
const CHUNK = 50

/** Write (or remove, for deleted assets) the index rows of these assets: three round trips per 50. */
export async function indexAssets(db: D1Database, assetIds: string[]): Promise<void> {
  const unique = [...new Set(assetIds)]
  for (let i = 0; i < unique.length; i += CHUNK) {
    const ids = unique.slice(i, i + CHUNK)
    const { results: rows } = await db
      .prepare(
        `SELECT a.id, a.deleted_at, a.filename, a.title, a.caption, a.camera_make, a.camera_model, a.lens, a.ai_description, a.ai_caption, a.ai_text, a.ai_language,
                a.headline, a.creator, a.credit, a.source, a.job_id, a.sublocation, a.city, a.state, a.country
         FROM assets a WHERE a.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(ids))
      .all<IndexRow>()
    const live = rows.filter((r) => !r.deleted_at)
    const terms = await searchTerms(db, live.map((r) => r.id))
    // People named on the photo (catalog/people.ts): "Anna" finds photos tagged with her.
    const names = await namesOnPhotos(db, live.map((r) => r.id))
    const site = await siteLanguage(db)
    const docs = live.map((row) => {
      const place = iptcSearchText(row as unknown as Record<string, unknown>)
      const text = {
        // Filenames index better with their separators as spaces: "IMG_2041-final" → "IMG 2041 final".
        filename: `${row.filename} ${row.filename.replace(/[._\-]+/g, ' ')}`,
        title: [row.title, place.extra].filter(Boolean).join(' '),
        caption: row.caption ?? '',
        // Keywords with their ancestors and synonyms: a photo tagged Bergen is found by "norway".
        tags: [terms.get(row.id), names.get(row.id)].filter(Boolean).join(' '),
        camera: [row.camera_make, row.camera_model, row.lens].filter(Boolean).join(' '),
        place: place.place,
        // What the AI saw (and any text in the picture), so "red boat at dusk" finds photos nobody has keyworded.
        ai: [row.ai_caption, row.ai_description, row.ai_text].filter(Boolean).join(' '),
      }
      // The words as written (NFC), their stems, and the row's language codes, as fts5-stem writes them.
      const [, ...values] = SEARCH_TABLE.insertParams(0, rowStemmers(site, row.ai_language), COLUMNS.map((c) => text[c]))
      return { id: row.id, values }
    })
    const list = JSON.stringify(ids)
    const field = (name: string) => `json_extract(j.value, '$.${name}')`
    await db.batch([
      // A search id for assets that have none yet: one above the highest, in list order.
      db
        .prepare(
          `UPDATE assets SET search_id = m.top + j.key + 1
           FROM json_each(?) j, (SELECT COALESCE(MAX(search_id), 0) AS top FROM assets) m
           WHERE assets.id = j.value AND assets.search_id IS NULL`,
        )
        .bind(JSON.stringify(live.map((r) => r.id))),
      db.prepare('DELETE FROM search_index WHERE rowid IN (SELECT search_id FROM assets WHERE id IN (SELECT value FROM json_each(?)))').bind(list),
      db
        .prepare(
          `INSERT INTO search_index (rowid, ${[...SEARCH_TABLE.columns, ...SEARCH_TABLE.stemColumns, SEARCH_TABLE.languageColumn].join(', ')})
           SELECT a.search_id, ${INSERTED.map((_, i) => `json_extract(j.value, '$.values[${i}]')`).join(', ')}
           FROM json_each(?) j JOIN assets a ON a.id = ${field('id')}`,
        )
        .bind(JSON.stringify(docs)),
      // The text may have changed: search by meaning checks it again (catalog/meaning.ts).
      db.prepare("UPDATE assets SET indexed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), meaning_at = NULL WHERE id IN (SELECT value FROM json_each(?))").bind(list),
    ])
  }
}

/** The inserted columns after the rowid, in insertParams' order. */
const INSERTED = [...SEARCH_TABLE.columns, ...SEARCH_TABLE.stemColumns, SEARCH_TABLE.languageColumn]

export const indexAsset = (db: D1Database, assetId: string) => indexAssets(db, [assetId])

/** SQL: asset `a` matches a search (see toFtsQuery). */
export const SEARCH_MATCH = 'a.search_id IN (SELECT rowid FROM search_index WHERE search_index MATCH ?)'

/**
 * Searches are stemmed in every language cf-dam speaks (the list in @cf-dam/i18n: a language added there is
 * searched in at once). Each row's stems are tagged with the languages it was
 * written in, so a word only finds a row through a stem of that row's languages, and everyone (a saved search's
 * count, a bulk action, the person searching) gets the same photos for the same words.
 */
const QUERY_STEMMERS = [...new Map(LANGUAGES.map((l) => stemmerFor(l.code)).filter((s): s is Stemmer => s !== null).map((s) => [s.code, s])).values()]

/**
 * What a person typed as a safe FTS5 query, or null when there is nothing to look for. Search box syntax: "a
 * phrase", -left out, OR. Every word must match, as itself or through its stems; the last word, while it is
 * being typed (nothing after it), also as the start of a word, from 3 letters. Nothing typed can break or
 * widen the query: words are always quoted.
 */
export function toFtsQuery(input: string): string | null {
  return SEARCH_TABLE.match(input, QUERY_STEMMERS, { prefix: true, maxWords: 12 })
}

/** The order of two builds' versions: schema first, then each number of the analyzer's version in turn. */
function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/** This Worker's build version: [schema, ...the numbers in fts5-stem's analyzer version, e.g. fts5-stem-3+snowball-3.2.1]. */
export const SEARCH_VERSION: readonly number[] = [SEARCH_SCHEMA, ...(JSON.parse(SEARCH_TABLE.fingerprint) as { analyzer: string }).analyzer.match(/\d+/g)!.map(Number)]

/** Where the version of the build in place is kept, next to fts5-stem's fingerprint (left out of backups). */
const BUILT = `${SEARCH_TABLE.name}:cf-dam`

/**
 * Keeps the search table in step with this Worker's fts5-stem, once per isolate, after the migrations (db/migrate.ts).
 * fts5-stem says whether the stored table is current, needs its stems again (`stems`: the analyzer changed) or a new
 * table (`table`: the tokenizer or columns changed). Then every photo is left for the sweep to index again: with
 * `stems` the table stays, so words as written are still found meanwhile; with `table` it is made anew.
 *
 * During a deploy, Workers of the old and new versions run side by side: a build is replaced only by a newer one,
 * never by an older Worker, so they can't undo each other's rebuild.
 */
export async function ensureSearchIndex(db: D1Database): Promise<'current' | 'rebuilding' | 'newer'> {
  const read = SEARCH_TABLE.readFingerprint()
  const [fingerprint, built] = await db.batch<{ value: string }>([
    db.prepare(read.sql).bind(...read.params),
    db.prepare(read.sql).bind(BUILT),
  ])
  const status = SEARCH_TABLE.status(fingerprint?.results[0]?.value)
  const stored = (() => {
    try {
      return (JSON.parse(built?.results[0]?.value ?? 'null') as { version?: number[] } | null)?.version ?? null
    } catch {
      return null
    }
  })()
  if (stored && compareVersions(SEARCH_VERSION, stored) < 0) return 'newer'
  const record = db
    .prepare(`INSERT INTO ${META_TABLE} (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value`)
    .bind(BUILT, JSON.stringify({ version: SEARCH_VERSION }))
  if (status === 'current') {
    if (!stored || compareVersions(SEARCH_VERSION, stored) !== 0) await record.run()
    return 'current'
  }
  const write = SEARCH_TABLE.writeFingerprint()
  await db.batch([
    ...(status === 'table' ? [db.prepare(SEARCH_TABLE.dropSql()), ...SEARCH_TABLE.createSql().map((sql) => db.prepare(sql))] : []),
    db.prepare(write.sql).bind(...write.params),
    record,
    db.prepare('UPDATE assets SET indexed_at = NULL WHERE deleted_at IS NULL'),
  ])
  console.log(`[search] index ${status === 'table' ? 'made anew' : 'stems to redo'} for ${SEARCH_VERSION.join('.')}; every photo is indexed again by the sweep`)
  return 'rebuilding'
}
