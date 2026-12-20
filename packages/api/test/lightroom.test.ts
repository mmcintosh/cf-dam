/**
 * Edits made in Lightroom, sent by a helper as what a photo's sidecar says, against edits made in cf-dam: the newer edit
 * wins, field by field, and the value that loses is kept (catalog/lightroom.ts).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHarness, json, setUpAdmin, type Harness } from './harness'

let h: Harness
let admin: string
let key: string
let root: string

const agentFetch = (path: string, init: RequestInit = {}) => h.fetch(path, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${key}` } })

beforeEach(async () => {
  h = await createHarness()
  admin = await setUpAdmin(h)
  const start = (await (await h.fetch('/api/agent/pair/start', json({ name: 'Studio NAS', platform: 'linux/amd64', version: '1.0.0' }))).json()) as { deviceCode: string; userCode: string }
  expect((await h.fetch('/api/sources/pair', { ...json({ code: start.userCode }), cookie: admin })).status).toBe(201)
  const done = (await (await h.fetch('/api/agent/pair/poll', json({ deviceCode: start.deviceCode }))).json()) as { apiKey: string; sourceId: string }
  key = done.apiKey
  await agentFetch('/api/agent/folders', json({ folders: ['/photos'] }))
  const res = await h.fetch(`/api/sources/${done.sourceId}/roots`, { ...json({ path: '/photos/photo', label: 'Photo' }), cookie: admin })
  root = ((await res.json()) as { root: { id: string } }).root.id
})
afterEach(async () => h.dispose())

interface Fields {
  title?: string | null
  caption?: string | null
  rating?: number | null
  label?: string | null
  keywords?: string[]
  iptc?: Record<string, string | null>
}

const HASH = 'a'.repeat(64)
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
const tick = () => new Promise((r) => setTimeout(r, 5))

/** The helper sending the photo: its metadata (the file's with the sidecar's on top) and, if given, the sidecar's own. */
async function send(metadata: Fields, sidecar?: Fields & { modifiedAt: string }): Promise<string> {
  const item = { root, path: 'boats.CR3', size: 1000, quickHash: HASH, mtime: ago(600), metadata: { keywords: [], iptc: {}, ...metadata }, ...(sidecar ? { sidecar: { keywords: [], iptc: {}, ...sidecar } } : {}) }
  const res = await agentFetch('/api/agent/assets/batch', json({ items: [item] }))
  expect(res.status).toBe(200)
  return ((await res.json()) as { results: { assetId: string }[] }).results[0]!.assetId
}

const photo = async (id: string) =>
  (await (await h.fetch(`/api/assets/${id}`, { cookie: admin })).json()) as { title: string | null; caption: string | null; rating: number | null; label: string | null; tags: { path: string }[]; iptc: Record<string, string | null> }
const history = async (id: string) => ((await (await h.fetch(`/api/assets/${id}/history`, { cookie: admin })).json()) as { history: { field: string; value: string; source: string; reason: string }[] }).history
const edit = (id: string, patch: Record<string, unknown>) => h.fetch(`/api/assets/${id}`, { ...json(patch), method: 'PATCH', cookie: admin })

describe('edits from Lightroom', () => {
  it('takes a field changed in Lightroom that nobody changed in cf-dam, and keeps the old value', async () => {
    const first = { title: 'Boats', caption: 'At dawn', rating: 3, keywords: ['Sea'] }
    const id = await send(first, { ...first, modifiedAt: ago(60) })
    await send(first, { ...first, title: 'Fishing boats', rating: 5, modifiedAt: ago(1) })
    expect(await photo(id)).toMatchObject({ title: 'Fishing boats', caption: 'At dawn', rating: 5 })
    expect(await history(id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'title', value: 'Boats', source: 'lightroom', reason: 'replaced' }),
        expect.objectContaining({ field: 'rating', value: '3', source: 'lightroom', reason: 'replaced' }),
      ]),
    )
  })

  it('does nothing when the sidecar says what it said before, even after a cf-dam edit', async () => {
    const first = { title: 'Boats', caption: 'At dawn' }
    const id = await send(first, { ...first, modifiedAt: ago(60) })
    expect((await edit(id, { caption: 'Typed in cf-dam' })).status).toBe(200)
    await send(first, { ...first, modifiedAt: ago(0) })
    expect((await photo(id)).caption).toBe('Typed in cf-dam')
    expect(await history(id)).toEqual([])
  })

  it('when both changed a field, the newer edit wins and the other is kept', async () => {
    const first = { caption: 'At dawn', iptc: { headline: 'Harbour' } }
    const id = await send(first, { ...first, modifiedAt: ago(60) })
    await edit(id, { caption: 'Edited in cf-dam', iptc: { headline: 'Edited headline' } })
    // Saved in Lightroom before the cf-dam edit: cf-dam's stands.
    await send(first, { caption: 'Lightroom, earlier', iptc: { headline: 'Harbour' }, modifiedAt: ago(30) })
    expect((await photo(id)).caption).toBe('Edited in cf-dam')
    // Saved in Lightroom after it: Lightroom's wins. The headline Lightroom didn't touch stays cf-dam's.
    await tick()
    await send(first, { caption: 'Lightroom, later', iptc: { headline: 'Harbour' }, modifiedAt: new Date().toISOString() })
    const after = await photo(id)
    expect(after.caption).toBe('Lightroom, later')
    expect(after.iptc.headline).toBe('Edited headline')
    expect(await history(id)).toEqual([
      expect.objectContaining({ field: 'caption', value: 'Edited in cf-dam', source: 'cf-dam', reason: 'replaced' }),
      expect.objectContaining({ field: 'caption', value: 'Lightroom, earlier', source: 'lightroom', reason: 'not_taken' }),
    ])
  })

  it('applies keywords added and taken off in Lightroom, and keeps one added in cf-dam since', async () => {
    const first = { keywords: ['Sea', 'Places|Norway|Bergen'] }
    const id = await send(first, { ...first, modifiedAt: ago(60) })
    await edit(id, { tags: ['Sea', 'Places > Norway > Bergen', 'Gulls'], tagsBefore: ['Sea', 'Places › Norway › Bergen'] })
    // Lightroom, before that edit: Boats added, Sea and Bergen taken off.
    await send(first, { keywords: ['Boats'], modifiedAt: ago(30) })
    expect((await photo(id)).tags.map((t) => t.path).sort()).toEqual(['Boats', 'Gulls'])
    // Gulls was never in Lightroom; taking it off there later (it isn't there) changes nothing.
    await send(first, { keywords: ['Boats'], modifiedAt: ago(0) })
    expect((await photo(id)).tags.map((t) => t.path).sort()).toEqual(['Boats', 'Gulls'])
    expect(await history(id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'keywords', value: 'Sea', reason: 'removed' }),
        expect.objectContaining({ field: 'keywords', value: 'Places|Norway|Bergen', reason: 'removed' }),
      ]),
    )
  })

  it('keeps a keyword typed in cf-dam after Lightroom took it off', async () => {
    const first = { keywords: ['Sea'] }
    const id = await send(first, { ...first, modifiedAt: ago(60) })
    // Typed again in cf-dam: the row is the person's own, made now.
    await h.env.DB.prepare("UPDATE asset_tags SET source = 'user', created_at = ? WHERE asset_id = ?").bind(ago(0), id).run()
    await send(first, { keywords: [], title: 'Sea gone', modifiedAt: ago(10) })
    expect((await photo(id)).tags.map((t) => t.path)).toEqual(['Sea'])
    expect(await history(id)).toEqual([expect.objectContaining({ field: 'keywords', value: 'Sea', source: 'lightroom', reason: 'not_removed' })])
  })

  it('a photo read before sidecars were weighed keeps its values; Lightroom’s go to the history', async () => {
    const id = await send({ title: 'From the file' })
    // Set before migration 0071: no date known for it.
    await h.env.DB.prepare('DELETE FROM asset_field_edits WHERE asset_id = ?').bind(id).run()
    await send({ title: 'From the file' }, { title: 'From Lightroom', caption: 'New in Lightroom', modifiedAt: ago(5) })
    expect(await photo(id)).toMatchObject({ title: 'From the file', caption: 'New in Lightroom' })
    expect(await history(id)).toEqual([expect.objectContaining({ field: 'title', value: 'From Lightroom', source: 'lightroom', reason: 'not_taken' })])
  })

  it('a sidecar first seen later wins over a value read before it was saved', async () => {
    const id = await send({ title: 'From the file' })
    await tick()
    await send({ title: 'From the file' }, { title: 'From Lightroom', modifiedAt: new Date().toISOString() })
    expect((await photo(id)).title).toBe('From Lightroom')
  })

  it('a place filled in from GPS is no one’s edit: Lightroom’s place replaces it', async () => {
    const first = { iptc: { city: 'Bergen' } }
    const id = await send(first, { ...first, modifiedAt: ago(60) })
    await h.env.DB.prepare("UPDATE assets SET city = 'Os', place_gps = 1 WHERE id = ?").bind(id).run()
    await send(first, { iptc: { city: 'Ålesund' }, modifiedAt: ago(30) })
    expect((await photo(id)).iptc.city).toBe('Ålesund')
  })

  it('takes a label by its name, and ignores a sidecar that says nothing', async () => {
    const id = await send({ label: 'Red' }, { label: 'Red', modifiedAt: ago(60) })
    expect((await photo(id)).label).toBe('red')
    await send({ label: 'Red' }, { modifiedAt: ago(0) })
    expect((await photo(id)).label).toBe('red')
    await send({ label: 'Red' }, { label: 'Green', modifiedAt: ago(0) })
    expect((await photo(id)).label).toBe('green')
  })
})
