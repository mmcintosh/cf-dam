/**
 * Search in every language cf-dam speaks (catalog/search.ts): words found through their stems in the archive's
 * language, in English and in the language of a photo's AI text; search box syntax; the table as built.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { indexAssets, SEARCH_TABLE, toFtsQuery } from '../src/catalog/search'
import { resetSiteLanguageCache } from '../src/lib/language'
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
  it('is the one this version of fts5-stem writes for: a new version that stems differently needs a migration', async () => {
    const stored = await h.env.DB.prepare(SEARCH_TABLE.readFingerprint().sql).bind(...SEARCH_TABLE.readFingerprint().params).first<{ value: string }>()
    // If this fails after updating fts5-stem: add a migration that rebuilds the index (see 0072 in db/repairs.ts).
    expect(SEARCH_TABLE.status(stored?.value)).toBe('current')
  })
})
