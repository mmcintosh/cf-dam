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
 */
import { defineSearchTable, type Language as Stemmer } from 'fts5-stem'
import { german } from 'fts5-stem/de'
import { english } from 'fts5-stem/en'
import { spanish } from 'fts5-stem/es'
import { french } from 'fts5-stem/fr'
import { italian } from 'fts5-stem/it'
import { asLanguage, type Language } from '@cf-dam/i18n'
import { siteLanguage } from '../lib/language'
import { iptcSearchText } from './iptc'
import { searchTerms } from './keywords'

const COLUMNS = ['filename', 'title', 'caption', 'tags', 'camera', 'place', 'ai'] as const

/**
 * The search table: what the migration creates (db/repairs.ts) and what rows and queries are written for.
 * A new fts5-stem whose stems differ changes its fingerprint; a test then asks for a migration to rebuild.
 */
export const SEARCH_TABLE = defineSearchTable({ name: 'search_index', columns: COLUMNS })

const STEMMERS: Record<Language, Stemmer> = { en: english, es: spanish, de: german, fr: french, it: italian }

/** The languages a row is stemmed in: the archive's, English, and its AI text's. */
function rowStemmers(site: Language | null, aiLanguage: string | null): Stemmer[] {
  const codes = new Set<Language>([site ?? 'en', 'en'])
  const ai = asLanguage(aiLanguage)
  if (ai && ai !== 'en-XA') codes.add(ai as Language)
  return [...codes].map((code) => STEMMERS[code])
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
 * Searches are stemmed in every language cf-dam speaks. Each row's stems are tagged with the languages it was
 * written in, so a word only finds a row through a stem of that row's languages, and everyone (a saved search's
 * count, a bulk action, the person searching) gets the same photos for the same words.
 */
const QUERY_STEMMERS = Object.values(STEMMERS)

/**
 * What a person typed as a safe FTS5 query, or null when there is nothing to look for. Search box syntax: "a
 * phrase", -left out, OR. Every word must match, as itself or through its stems; the last word, while it is
 * being typed (nothing after it), also as the start of a word, from 3 letters. Nothing typed can break or
 * widen the query: words are always quoted.
 */
export function toFtsQuery(input: string): string | null {
  return SEARCH_TABLE.match(input, QUERY_STEMMERS, { prefix: true, maxWords: 12 })
}
