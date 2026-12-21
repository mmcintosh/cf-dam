/**
 * Search in every language cf-dam speaks (catalog/search.ts): words found through their stems in the archive's
 * language, in English and in the language of a photo's AI text; search box syntax; the table as built.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureSearchIndex, indexAssets, SEARCH_SCHEMA, SEARCH_TABLE, SEARCH_VERSION, stemmerFor, toFtsQuery } from '../src/catalog/search'
import { resetSiteLanguageCache, setSiteLanguage } from '../src/lib/language'
import { createHarness, setUpAdmin, type Harness } from './harness'

let h: Harness
let admin: string

beforeEach(async () => {
  h = await createHarness()
  admin = await setUpAdmin(h)
  resetSiteLanguageCache()
})
afterEach(async () => {
  resetSiteLanguageCache()
  await h.dispose()
})

let n = 0
/** A photo with this text, indexed as the sweep would. */
async function photo(text: { title?: string; caption?: string; ai?: string; aiLanguage?: string }): Promise<string> {
  const id = `p${++n}`
  await h.env.DB.prepare(
    `INSERT INTO assets (id, filename, mime_type, size, status, title, caption, ai_description, ai_language, created_at, updated_at)
     VALUES (?, ?, 'image/jpeg', 1, 'ready', ?, ?, ?, ?, '2026-12-20', '2026-12-20')`,
  )
    .bind(id, `IMG_${n}.jpg`, text.title ?? null, text.caption ?? null, text.ai ?? null, text.aiLanguage ?? null)
    .run()
  await indexAssets(h.env.DB, [id])
  return id
}

const search = async (q: string) =>
  ((await (await h.fetch(`/api/assets?q=${encodeURIComponent(q)}`, { cookie: admin })).json()) as { assets: { id: string }[] }).assets.map((a) => a.id).sort()

const archiveIn = async (language: string) => {
  await h.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('site.language', ?, '2026-12-20') ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(language).run()
  resetSiteLanguageCache()
}

describe('search in several languages', () => {
  it('finds other forms of a word in the archive’s language, and still in English', async () => {
    await archiveIn('es')
    const boats = await photo({ caption: 'Barcos en el puerto', title: 'Sunsets over Bergen' })
    const other = await photo({ caption: 'Una casa' })
    expect(await search('barco')).toEqual([boats])
    expect(await search('puertos')).toEqual([boats])
    // Typed without accents, and in English (keywords and titles often are).
    expect(await search('sunset')).toEqual([boats])
    expect(await search('casas')).toEqual([other])
    // Every word must match.
    expect(await search('barco casa')).toEqual([])
  })

  it('stems German and French archives too', async () => {
    await archiveIn('de')
    const harbour = await photo({ caption: 'Boote im Hafen, Berge dahinter' })
    expect(await search('Häfen')).toEqual([harbour])
    expect(await search('berg')).toEqual([harbour])
    await archiveIn('fr')
    const boats = await photo({ caption: 'Les bateaux au port' })
    expect(await search('bateau')).toEqual([boats])
  })

  it('finds AI text through the stems of the language it was written in', async () => {
    const sunset = await photo({ ai: 'Barche al tramonto nel porto', aiLanguage: 'it' })
    expect(await search('barca')).toEqual([sunset])
    expect(await search('tramonti')).toEqual([sunset])
  })

  it('reads search box syntax: the word being typed, phrases, words left out', async () => {
    const a = await photo({ title: 'Geiranger sunset', caption: 'fjord at dusk' })
    const b = await photo({ title: 'Geiranger morning', caption: 'fjord' })
    // The last word, still being typed, counts as the start of a word.
    expect(await search('geir')).toEqual([a, b])
    expect(await search('fjord sun')).toEqual([a])
    expect(await search('"geiranger sunset"')).toEqual([a])
    expect(await search('geiranger -sunset')).toEqual([b])
    expect(await search('sunset OR morning')).toEqual([a, b])
  })

  it('never fails or finds everything on odd input', async () => {
    await photo({ title: 'Geiranger' })
    for (const q of ['"', '*', 'NEAR(', '-', '{title}: x', 'a"b', 'OR', '"unclosed']) {
      const res = await h.fetch(`/api/assets?q=${encodeURIComponent(q)}`, { cookie: admin })
      expect(res.status).toBe(200)
    }
    expect(toFtsQuery('   ')).toBeNull()
    expect(toFtsQuery('-geiranger')).toBeNull()
  })
})

describe('the search table', () => {
  const META = 'fts5_stem_meta'
  const stored = async () => (await h.env.DB.prepare(`SELECT name, value FROM ${META} ORDER BY name`).all<{ name: string; value: string }>()).results
  const unindexedCount = async () => (await h.env.DB.prepare('SELECT COUNT(*) AS n FROM assets WHERE indexed_at IS NULL AND deleted_at IS NULL').first<{ n: number }>())!.n
  const pretend = async (fingerprint: Record<string, unknown>, version: number[]) =>
    h.env.DB.batch([
      h.env.DB.prepare(`UPDATE ${META} SET value = ? WHERE name = 'search_index'`).bind(JSON.stringify({ ...JSON.parse(SEARCH_TABLE.fingerprint), ...fingerprint })),
      h.env.DB.prepare(`INSERT INTO ${META} (name, value) VALUES ('search_index:cf-dam', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value`).bind(JSON.stringify({ version })),
    ])

  it('is current after the migrations, and records which build made it', async () => {
    expect(await ensureSearchIndex(h.env.DB)).toBe('current')
    const read = SEARCH_TABLE.readFingerprint()
    expect(SEARCH_TABLE.status((await h.env.DB.prepare(read.sql).bind(...read.params).first<{ value: string }>())?.value)).toBe('current')
    expect(await stored()).toContainEqual({ name: 'search_index:cf-dam', value: JSON.stringify({ version: SEARCH_VERSION }) })
  })

  it('does its stems again after an update of fts5-stem that stems differently, keeping exact words found meanwhile', async () => {
    const a = await photo({ title: 'Barcos' })
    await pretend({ analyzer: 'fts5-stem-2+snowball-3.2.0' }, [SEARCH_SCHEMA, 2, 3, 2, 0])
    expect(await ensureSearchIndex(h.env.DB)).toBe('rebuilding')
    expect(await unindexedCount()).toBe(1)
    expect(await search('barcos')).toEqual([a])
    await indexAssets(h.env.DB, [a])
    expect(await ensureSearchIndex(h.env.DB)).toBe('current')
  })

  it('makes the table anew when its columns or tokenizer changed', async () => {
    await photo({ title: 'Barcos' })
    await pretend({ columns: ['filename'] }, [0])
    expect(await ensureSearchIndex(h.env.DB)).toBe('rebuilding')
    expect(await unindexedCount()).toBe(1)
    expect(await h.env.DB.prepare('SELECT COUNT(*) AS n FROM search_index').first<{ n: number }>()).toEqual({ n: 0 })
  })

  it('leaves a newer build alone: an older Worker still running during a deploy never undoes it', async () => {
    await photo({ title: 'Barcos' })
    await pretend({ analyzer: 'fts5-stem-99+snowball-9.0.0' }, [SEARCH_SCHEMA, 99, 9, 0, 0])
    expect(await ensureSearchIndex(h.env.DB)).toBe('newer')
    expect(await unindexedCount()).toBe(0)
  })

  it('has the columns and options of SEARCH_SCHEMA 1: change them, and bump SEARCH_SCHEMA with this test', () => {
    const { analyzer: _, ...shape } = JSON.parse(SEARCH_TABLE.fingerprint) as Record<string, unknown>
    expect(SEARCH_SCHEMA).toBe(1)
    expect(shape).toEqual({
      tag: true,
      tokenizer: "unicode61 remove_diacritics 2 categories 'L* N* Co M*'",
      columns: ['filename', 'title', 'caption', 'tags', 'camera', 'place', 'ai'],
      stemColumns: ['filename_stem', 'title_stem', 'caption_stem', 'tags_stem', 'camera_stem', 'place_stem', 'ai_stem'],
      languageColumn: 'lang',
    })
  })

  it('finds a stemmer for every language cf-dam speaks, by code', () => {
    for (const code of ['en', 'es', 'de', 'fr', 'it', 'pt-BR', 'nb', 'nl']) expect(stemmerFor(code)?.code, code).toBeTruthy()
    expect(stemmerFor('xx')).toBeNull()
    expect(stemmerFor(null)).toBeNull()
  })

  it('indexes every photo again when the archive’s language changes', async () => {
    await archiveIn('en')
    await photo({ caption: 'Barcos en el puerto' })
    await setSiteLanguage(h.env.DB, 'es')
    expect(await unindexedCount()).toBe(1)
    await setSiteLanguage(h.env.DB, 'es')
    const [id] = (await h.env.DB.prepare('SELECT id FROM assets').all<{ id: string }>()).results.map((r) => r.id)
    await indexAssets(h.env.DB, [id!])
    expect(await search('barco')).toEqual([id])
  })
})
