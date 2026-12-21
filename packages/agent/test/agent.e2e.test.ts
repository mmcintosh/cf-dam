/**
 * The real agent against the real API (in-process, as the API's own tests run it): pair, index a
 * folder, stop halfway and resume without duplicates, recognise a rename, report a deletion.
 */
import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHarness, json, setUpAdmin, type Harness } from '../../api/test/harness.ts'
import { Api, ApiError, LinkError, Unpaired } from '../src/api.ts'
import { Agent } from '../src/main.ts'
import { checkStep, remakeStep, startPreviewCheck } from '../../api/src/catalog/previews.ts'
import type { Volume } from '../src/volumes.ts'

const placesGz = readFileSync(new URL('../../../public/places/cities1000.tsv.gz', import.meta.url))
const ASSETS = { fetch: async () => new Response(placesGz) } as unknown as Fetcher
const BASE = 'http://localhost'

let h: Harness
let admin: string
let photos: string
let data: string
const calls: string[] = []

beforeEach(async () => {
  h = await createHarness({ ASSETS })
  admin = await setUpAdmin(h)
  photos = mkdtempSync(join(tmpdir(), 'nas-photos-'))
  data = mkdtempSync(join(tmpdir(), 'nas-data-'))
  calls.length = 0
  volumes = []
  fault = null
})
afterEach(async () => {
  await h.dispose()
  rmSync(photos, { recursive: true, force: true })
  rmSync(data, { recursive: true, force: true })
})

let volumes: Volume[] = []

/** Trouble on the line: return a response (or throw) instead of reaching cf-dam. */
let fault: ((path: string) => Response | null) | null = null

function newAgent(options: { thumbsFirstOver?: number } = {}): Agent {
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const path = url.slice(BASE.length)
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    const injected = fault?.(path)
    if (injected) return injected
    return h.fetch(path, init as RequestInit & { cookie?: string })
  }
  return new Agent({ url: BASE, dataDir: data, photosDir: photos, port: 0, host: '127.0.0.1', workers: 2, name: 'Test NAS', extraFolders: [], ...options }, new Api(BASE, null, fetchImpl, 1), async () => volumes)
}

async function photo(rel: string, seed: number) {
  const path = join(photos, rel)
  mkdirSync(join(path, '..'), { recursive: true })
  await sharp({ create: { width: 1600, height: 1000, channels: 3, background: { r: (seed * 53) % 256, g: (seed * 97) % 256, b: (seed * 31) % 256 } } })
    .composite([{ input: Buffer.from(`<svg width="1600" height="1000"><circle cx="${200 + ((seed * 137) % 1200)}" cy="500" r="${100 + (seed % 7) * 40}" fill="#fff"/></svg>`) }])
    .jpeg({ quality: 80 })
    .withExif({ IFD0: { Make: 'Nikon', Model: 'Z 8' }, IFD2: { DateTimeOriginal: `2023:05:${String(1 + (seed % 28)).padStart(2, '0')} 12:00:00` } })
    .toFile(path)
}

const list = async (query = '') =>
  (await (await h.fetch(`/api/assets?limit=200${query}`, { cookie: admin })).json()) as { total: number; assets: { id: string; filename: string; status: string; renditions: string[]; storage: { storageClass: string } | null }[] }

async function pairAndAddRoot(agent: Agent): Promise<void> {
  const pairing = agent.pair()
  while (!agent.status().pairingCode) await new Promise((r) => setTimeout(r, 20))
  const res = await h.fetch('/api/sources/pair', { ...json({ code: agent.status().pairingCode }), cookie: admin })
  expect(res.status).toBe(201)
  const { source } = (await res.json()) as { source: { id: string } }
  await pairing
  await agent.reportFolders()
  const sources = (await (await h.fetch('/api/sources', { cookie: admin })).json()) as { sources: { folders: string[] }[] }
  expect(sources.sources[0]!.folders).toContain(join(photos, '2023'))
  expect((await h.fetch(`/api/sources/${source.id}/roots`, { ...json({ path: photos }), cookie: admin })).status).toBe(201)
}

describe('the agent, end to end', () => {
  it('sends again the photos a restored catalog no longer has, once paired again as the same helper, but not deleted ones', async () => {
    for (let i = 0; i < 3; i++) await photo(`2023/IMG_${2000 + i}.jpg`, i)
    const agent = newAgent()
    await pairAndAddRoot(agent)
    await agent.scanAll()
    const before = (await list()).assets
    expect(before).toHaveLength(3)
    const lost = before.find((a) => a.filename === 'IMG_2000.jpg')!
    const deleted = before.find((a) => a.filename === 'IMG_2001.jpg')!
    // Restored from a backup taken before IMG_2000 was sent: the catalog has no record of it. IMG_2001 was deleted here.
    const db = h.env.DB
    const tables = (await db.prepare("SELECT m.name FROM sqlite_master m WHERE m.type = 'table' AND m.name NOT LIKE '\\_%' ESCAPE '\\' AND m.name NOT LIKE 'sqlite%' AND m.name != 'assets'").all<{ name: string }>()).results
    for (const { name } of tables) {
      const cols = (await db.prepare(`SELECT name FROM pragma_table_info('${name}')`).all<{ name: string }>()).results.map((c) => c.name)
      if (cols.includes('asset_id')) await db.prepare(`DELETE FROM ${name} WHERE asset_id = ?`).bind(lost.id).run()
    }
    await db.prepare('DELETE FROM assets WHERE id = ?').bind(lost.id).run()
    await db.prepare("UPDATE assets SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").bind(deleted.id).run()
    expect((await list()).assets).toHaveLength(1)

    // Unchanged on disk, so a scan alone sends nothing.
    await agent.scanAll()
    expect((await list()).assets).toHaveLength(1)
    // Paired again as the same helper: it asks which photos cf-dam still has, and sends the one it doesn't.
    const saved = agent.state.credentials(BASE)!
    agent.state.saveCredentials({ url: BASE, apiKey: saved.apiKey, sourceId: saved.sourceId })
    calls.length = 0
    await agent.scanAll()
    expect(calls.filter((c) => c === 'POST /api/agent/known')).toHaveLength(1)
    expect((await list()).assets.map((a) => a.filename).sort()).toEqual(['IMG_2000.jpg', 'IMG_2002.jpg'])
    // Asked once: the next scan doesn't ask again.
    calls.length = 0
    await agent.scanAll()
    expect(calls.filter((c) => c === 'POST /api/agent/known')).toEqual([])
  })

  it('sends a photo again when cf-dam has lost its previews', async () => {
    for (let i = 0; i < 3; i++) await photo(`2023/IMG_${1000 + i}.jpg`, i)
    const agent = newAgent()
    await pairAndAddRoot(agent)
    await agent.scanAll()
    const [lost, ...rest] = (await list()).assets
    // Gone from R2 (a restore into a new account, say); found by the check.
    await h.env.MEDIA_BUCKET!.delete([`renditions/${lost!.id}/thumb.webp`, `renditions/${lost!.id}/preview.webp`])
    await startPreviewCheck(h.env.DB)
    await checkStep(h.env, () => true)
    expect((await list()).assets.find((a) => a.id === lost!.id)!.renditions).toEqual([])

    // The heartbeat hands it to the agent, whose next scan sends that one file again, and nothing else.
    calls.length = 0
    await agent.heartbeat()
    await agent.scanAll()
    const puts = calls.filter((c) => c.startsWith('PUT') && c.includes('/renditions/'))
    expect(puts.sort()).toEqual([`PUT /api/agent/assets/${lost!.id}/renditions/preview`, `PUT /api/agent/assets/${lost!.id}/renditions/thumb`])
    expect((await list()).assets.find((a) => a.id === lost!.id)!.renditions.sort()).toEqual(['preview', 'thumb'])
    expect((await h.env.MEDIA_BUCKET!.list({ prefix: `renditions/${lost!.id}/` })).objects).toHaveLength(2)
    expect(rest.length).toBe(2)
    // Tidied: nothing left to make, and a further scan sends nothing.
    await remakeStep(h.env, () => true)
    expect((await h.env.DB.prepare('SELECT COUNT(*) AS n FROM preview_requests').first<{ n: number }>())!.n).toBe(0)
    calls.length = 0
    await agent.heartbeat()
    await agent.scanAll()
    expect(calls.filter((c) => c.includes('/assets/'))).toEqual([])
  }, 120_000)

  it('on a big scan, sends every thumb first and the previews after, and finishes them after a cut', async () => {
    for (let i = 0; i < 4; i++) await photo(`2023/IMG_${2000 + i}.jpg`, i + 40)
    const agent = newAgent({ thumbsFirstOver: 2 })
    await pairAndAddRoot(agent)
    // The link drops when the first preview goes: every photo is in cf-dam by then, with its thumb.
    fault = (path) => (path.endsWith('/renditions/preview') ? Response.json({ error: 'internal' }, { status: 503 }) : null)
    await expect(agent.scanAll()).rejects.toBeInstanceOf(ApiError)
    let all = await list()
    expect(all.total).toBe(4)
    expect(all.assets.every((a) => a.status === 'ready' && a.renditions.join() === 'thumb')).toBe(true)
    expect(agent.status().previewsLater).toBe(4)
    const thumbs = (await h.env.DB.prepare("SELECT width FROM renditions WHERE name = 'thumb'").all<{ width: number }>()).results
    expect(thumbs.every((t) => t.width === 480)).toBe(true)

    // The next scan sends nothing but the previews.
    fault = null
    calls.length = 0
    await agent.scanAll()
    expect(calls.filter((c) => c.includes('/assets/')).every((c) => c.startsWith('PUT') && c.endsWith('/renditions/preview'))).toBe(true)
    expect(calls.filter((c) => c.endsWith('/renditions/preview'))).toHaveLength(4)
    all = await list()
    expect(all.assets.every((a) => a.renditions.sort().join() === 'preview,thumb')).toBe(true)
    expect(agent.status().previewsLater).toBe(0)

    // A small scan goes in one pass.
    await photo('2023/IMG_2999.jpg', 77)
    calls.length = 0
    await agent.scanAll()
    const puts = calls.filter((c) => c.startsWith('PUT'))
    expect(puts.map((c) => c.split('/').pop()).sort()).toEqual(['preview', 'thumb'])
    expect(agent.status().previewsLater).toBe(0)
  }, 120_000)

  it('reads what Lightroom wrote in a photo’s sidecar, on top of what was in the file', async () => {
    mkdirSync(join(photos, '2023'))
    copyFileSync(new URL('../../api/test/fixtures/iptc.jpg', import.meta.url).pathname, join(photos, '2023', 'boats.jpg'))
    copyFileSync(new URL('./fixtures/lightroom.xmp', import.meta.url).pathname, join(photos, '2023', 'boats.jpg.xmp'))
    const agent = newAgent()
    await pairAndAddRoot(agent)
    await agent.scanAll()
    const boats = (await list()).assets.find((a) => a.filename === 'boats.jpg')!
    const withSidecar = (await (await h.fetch(`/api/assets/${boats.id}`, { cookie: admin })).json()) as { caption: string; rating: number; tags: { path: string }[]; iptc: Record<string, string> }
    expect(withSidecar).toMatchObject({ caption: 'Fishing boats at dawn', rating: 5 })
    expect(withSidecar.tags.map((t) => t.path).sort()).toEqual(['Boats', 'Places › Norway › Ålesund'])
    expect(withSidecar.iptc).toMatchObject({ city: 'Ålesund', creator: 'Mark Photographer' })
  }, 120_000)

  it('makes another photo saved under a known name a new photo, and the first one missing', async () => {
    // Pictures with detail enough to tell apart (one circle on a plain ground is too plain to judge): a grid of
    // grey blocks, laid out differently for each picture.
    const blocks = async (day: number, seed: number, quality = 80) => {
      const cells = Array.from({ length: 72 }, (_, i) => {
        const [x, y] = [i % 9, Math.floor(i / 9)]
        const grey = ((x * 7 + y * 13 + seed * 29 + x * y * seed) % 11) * 23
        return `<rect x="${Math.round((x * 1600) / 9)}" y="${y * 125}" width="${Math.ceil(1600 / 9)}" height="125" fill="rgb(${grey},${grey},${grey})"/>`
      }).join('')
      await sharp({ create: { width: 1600, height: 1000, channels: 3, background: { r: 0, g: 0, b: 0 } } })
        .composite([{ input: Buffer.from(`<svg width="1600" height="1000">${cells}</svg>`) }])
        .jpeg({ quality })
        .withExif({ IFD0: { Make: 'Nikon', Model: 'Z 8' }, IFD2: { DateTimeOriginal: `2023:05:${String(day).padStart(2, '0')} 12:00:00` } })
        .toFile(join(photos, '2023', 'IMG_0001.jpg'))
    }
    mkdirSync(join(photos, '2023'))
    await blocks(1, 1)
    const agent = newAgent()
    await pairAndAddRoot(agent)
    await agent.scanAll()
    const first = (await list()).assets[0]!
    // Saved again (here, at another quality): the same photo.
    await blocks(1, 1, 60)
    await agent.scanAll()
    expect((await list()).assets.map((a) => a.id)).toEqual([first.id])
    // The card's numbers started again: another picture, taken on another day, under the same name.
    await blocks(9, 4)
    await agent.scanAll()
    const after = await list()
    expect(after.total).toBe(2)
    const now = after.assets.find((a) => a.id !== first.id)!
    expect(now).toMatchObject({ filename: 'IMG_0001.jpg', status: 'ready' })
    const was = (await (await h.fetch(`/api/assets/${first.id}`, { cookie: admin })).json()) as { locations: { state: string }[] }
    expect(was.locations[0]!.state).toBe('missing')
    // Nothing changed since: nothing sent.
    calls.length = 0
    await agent.scanAll()
    expect(calls.filter((c) => c.includes('/assets/'))).toEqual([])
  }, 120_000)

  it('picks up a sidecar saved again in Lightroom, without reading the photo again', async () => {
    mkdirSync(join(photos, '2023'))
    copyFileSync(new URL('../../api/test/fixtures/iptc.jpg', import.meta.url).pathname, join(photos, '2023', 'boats.jpg'))
    const xmp = join(photos, '2023', 'boats.jpg.xmp')
    const original = readFileSync(new URL('./fixtures/lightroom.xmp', import.meta.url), 'utf8')
    writeFileSync(xmp, original)
    utimesSync(xmp, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000))
    const agent = newAgent()
    await pairAndAddRoot(agent)
    await agent.scanAll()
    const boats = (await list()).assets.find((a) => a.filename === 'boats.jpg')!
    const detail = async () => (await (await h.fetch(`/api/assets/${boats.id}`, { cookie: admin })).json()) as { caption: string; rating: number; tags: { path: string }[] }

    // Saved again in Lightroom: a new caption and rating, Boats taken off and Harbour added.
    writeFileSync(xmp, original.replace('Fishing boats at dawn', 'Boats leaving Ålesund').replace('xmp:Rating="5"', 'xmp:Rating="4"').replace('<rdf:li>Boats</rdf:li>', '<rdf:li>Harbour</rdf:li>'))
    calls.length = 0
    await agent.scanAll()
    expect(await detail()).toMatchObject({ caption: 'Boats leaving Ålesund', rating: 4 })
    expect((await detail()).tags.map((t) => t.path).sort()).toEqual(['Harbour', 'Places › Norway › Ålesund'])
    // Its metadata only: no previews made or sent again.
    expect(calls.filter((c) => c.startsWith('PUT'))).toEqual([])
    const history = (await (await h.fetch(`/api/assets/${boats.id}/history`, { cookie: admin })).json()) as { history: { field: string; value: string }[] }
    expect(history.history).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'caption', value: 'Fishing boats at dawn' }), expect.objectContaining({ field: 'keywords', value: 'Boats' })]))

    // Nothing saved since: nothing sent.
    calls.length = 0
    await agent.scanAll()
    expect(calls.filter((c) => c.includes('/assets/'))).toEqual([])
  }, 120_000)

  it('indexes a folder in place, resumes after being stopped, and recognises renames and deletions', async () => {
    for (let i = 0; i < 4; i++) await photo(`2023/IMG_${1000 + i}.jpg`, i)
    copyFileSync(new URL('../../api/test/fixtures/iptc.jpg', import.meta.url).pathname, join(photos, '2023', 'bergen.jpg'))
    mkdirSync(join(photos, '2023', '@eaDir'))
    await photo('2023/@eaDir/SYNOPHOTO_THUMB_XL.jpg', 99)

    const agent = newAgent()
    await pairAndAddRoot(agent)
    await agent.scanAll()

    let all = await list()
    expect(all.total).toBe(5)
    expect(all.assets.every((a) => a.renditions.includes('thumb') && a.renditions.includes('preview') && a.storage?.storageClass === 'NAS')).toBe(true)
    const bergen = all.assets.find((a) => a.filename === 'bergen.jpg')!
    const detail = (await (await h.fetch(`/api/assets/${bergen.id}`, { cookie: admin })).json()) as { iptc: Record<string, string>; tags: { path: string }[]; label: string }
    expect(detail.iptc).toMatchObject({ creator: 'Mark Photographer', city: 'Bergen' })
    expect(detail.tags.map((t) => t.path)).toEqual(['Places › Norway › Bergen'])
    expect(detail.label).toBe('red')

    // Nothing changed: a rescan sends nothing.
    calls.length = 0
    await agent.scanAll()
    expect(calls.filter((c) => c.includes('/assets/'))).toEqual([])

    // Thirty more, and the agent is stopped after its first batch of twenty…
    for (let i = 10; i < 40; i++) await photo(`2024/IMG_${2000 + i}.jpg`, i)
    const interrupted = newAgent()
    await interrupted.pair()
    const stopper = setInterval(() => calls.some((c) => c.endsWith('/assets/complete')) && interrupted.stop(), 5)
    await interrupted.scanAll()
    clearInterval(stopper)
    const partial = (await list()).total
    expect(partial).toBeGreaterThan(5)
    expect(partial).toBeLessThan(35)
    // …and a fresh start finishes the job without duplicating anything.
    const resumed = newAgent()
    await resumed.pair()
    await resumed.scanAll()
    all = await list()
    expect(all.total).toBe(35)
    expect(new Set(all.assets.map((a) => a.filename)).size).toBe(35)

    // Renamed on the NAS: same photo, new name. Deleted: marked missing, still in the catalogue.
    const before = all.assets.find((a) => a.filename === 'IMG_1001.jpg')!
    renameSync(join(photos, '2023', 'IMG_1001.jpg'), join(photos, '2023', 'Wedding-0001.jpg'))
    rmSync(join(photos, '2023', 'IMG_1002.jpg'))
    await resumed.scanAll()
    all = await list()
    expect(all.total).toBe(35)
    expect(all.assets.find((a) => a.id === before.id)?.filename).toBe('Wedding-0001.jpg')
    const deleted = all.assets.find((a) => a.filename === 'IMG_1002.jpg')!
    const gone = (await (await h.fetch(`/api/assets/${deleted.id}`, { cookie: admin })).json()) as { locations: { state: string }[] }
    expect(gone.locations[0]!.state).toBe('missing')
  }, 180_000) // 35 photos through the local D1, at ~25 ms a query

  it('treats an unplugged drive as offline, and finds it again at a new mount point', async () => {
    // A USB drive, seen by the agent as a volume mounted at <photos>/Drive.
    const mount = join(photos, 'Drive')
    for (let i = 0; i < 3; i++) await photo(`Drive/2014/IMG_${3000 + i}.jpg`, i + 50)
    volumes = [{ id: 'uuid:ARCHIVE-2014-B', label: 'Archive 2014-B', path: mount, removable: true }]
    const agent = newAgent()
    const pairing = agent.pair()
    while (!agent.status().pairingCode) await new Promise((r) => setTimeout(r, 20))
    const { source } = (await (await h.fetch('/api/sources/pair', { ...json({ code: agent.status().pairingCode }), cookie: admin })).json()) as { source: { id: string } }
    await pairing
    await agent.reportFolders()
    const added = (await (await h.fetch(`/api/sources/${source.id}/roots`, { ...json({ path: mount }), cookie: admin })).json()) as { root: { id: string; volume: { label: string } | null; label: string } }
    expect(added.root).toMatchObject({ label: 'Archive 2014-B', volume: { label: 'Archive 2014-B' } })
    await agent.scanAll()
    expect((await list()).total).toBe(3)

    // Unplugged: the folder is unreachable. Offline, and nothing goes missing. Another card that
    // mounts where it used to be, with the same name, is not it: nothing is imported from it.
    const elsewhere = join(photos, 'Drive 1')
    renameSync(mount, elsewhere)
    volumes = []
    await photo('Drive/DCIM/IMG_9000.jpg', 77)
    await agent.scanAll()
    expect((await list()).total).toBe(3)
    const sources = (await (await h.fetch('/api/sources', { cookie: admin })).json()) as { sources: { roots: { offlineSince: string | null }[]; photos: { missing: number } }[] }
    expect(sources.sources[0]!.roots[0]!.offlineSince).not.toBeNull()
    expect(sources.sources[0]!.photos.missing).toBe(0)
    const one = (await list()).assets[0]!
    const page = (await (await h.fetch(`/api/assets/${one.id}`, { cookie: admin })).json()) as { locations: { state: string }[] }
    expect(page.locations[0]!.state).toBe('present')

    // Plugged back in, mounted as "Drive 1" this time, with a photo added meanwhile: found by its id,
    // only the new photo sent (read from where the drive is now), online again.
    volumes = [{ id: 'uuid:ARCHIVE-2014-B', label: 'Archive 2014-B', path: elsewhere, removable: true }]
    await photo('Drive 1/2014/IMG_3003.jpg', 60)
    calls.length = 0
    await agent.scanAll()
    expect(calls.filter((c) => c.includes('/assets/batch'))).toHaveLength(1)
    const after = (await (await h.fetch('/api/sources', { cookie: admin })).json()) as { sources: { roots: { offlineSince: string | null }[]; photos: { total: number; missing: number } }[] }
    expect(after.sources[0]!.roots[0]!.offlineSince).toBeNull()
    expect(after.sources[0]!.photos).toMatchObject({ total: 4, missing: 0 })
    const newcomer = (await list()).assets.find((a) => a.filename === 'IMG_3003.jpg')
    expect(newcomer?.renditions).toContain('thumb')
  })

  it('accepts a folder really emptied: after three empty scans over a day, or at once when its patterns changed', async () => {
    type Sources = { sources: { id: string; roots: { id: string; offlineSince: string | null }[]; photos: { missing: number } }[] }
    const sources = async () => ((await (await h.fetch('/api/sources', { cookie: admin })).json()) as Sources).sources[0]!
    for (let i = 0; i < 3; i++) await photo(`2023/IMG_${5000 + i}.jpg`, i + 80)
    const agent = newAgent()
    await pairAndAddRoot(agent)
    await agent.scanAll()
    expect((await list()).total).toBe(3)

    // Everything deleted, the folder left bare: just what an unmounted share looks like. Offline,
    // nothing missing, however many scans, until it has stayed that way for a day.
    rmSync(join(photos, '2023'), { recursive: true })
    for (let i = 0; i < 3; i++) await agent.scanAll()
    expect(await sources()).toMatchObject({ roots: [{ offlineSince: expect.any(String) }], photos: { missing: 0 } })
    agent.state.db.prepare("UPDATE meta SET value = json_set(value, '$.since', ?) WHERE name LIKE 'empty:%'").run(Date.now() - 25 * 3600_000)
    await agent.scanAll()
    expect(await sources()).toMatchObject({ roots: [{ offlineSince: null }], photos: { missing: 3 } })
    expect(agent.state.counts().done).toBe(0)

    // New photos, then a pattern that leaves none of them in: believable straight away.
    for (let i = 0; i < 2; i++) await photo(`2024/IMG_${6000 + i}.jpg`, i + 90)
    await agent.scanAll()
    expect(await sources()).toMatchObject({ photos: { missing: 3 } })
    const { id, roots } = await sources()
    expect((await h.fetch(`/api/sources/${id}/roots/${roots[0]!.id}`, { ...json({ exclude: ['2024'] }), method: 'PATCH', cookie: admin })).status).toBe(200)
    await agent.scanAll()
    expect(await sources()).toMatchObject({ roots: [{ offlineSince: null }], photos: { missing: 5 } })
  })

  it('finishes photos a broken scan left half-sent, and keeps one bad file from stopping the rest', async () => {
    for (let i = 0; i < 3; i++) await photo(`2023/IMG_${4000 + i}.jpg`, i + 20)
    writeFileSync(join(photos, '2023', 'broken.jpg'), randomBytes(5000))
    const agent = newAgent()
    await pairAndAddRoot(agent)
    // The link drops just as the batch is to be finished: the scan stops, nothing is recorded…
    fault = (path) => (path === '/api/agent/assets/complete' ? Response.json({ error: 'internal' }, { status: 503 }) : null)
    await expect(agent.scanAll()).rejects.toBeInstanceOf(ApiError)
    expect((await list()).assets.filter((a) => a.status === 'processing')).toHaveLength(3)
    // …so the next scan sends those photos again, and cf-dam finishes them: no duplicates.
    fault = null
    await agent.scanAll()
    const all = await list()
    expect(all.total).toBe(3)
    expect(all.assets.every((a) => a.status === 'ready')).toBe(true)
    // The broken file is recorded against itself, and left alone after three tries.
    expect(agent.status().failed).toBe(1)
    calls.length = 0
    await agent.scanAll()
    await agent.scanAll()
    await agent.scanAll()
    expect(calls.filter((c) => c.includes('/assets/'))).toEqual([])
  })

  it('after dying mid-read, blames that file once, reads it on its own, and finishes it', async () => {
    for (let i = 0; i < 3; i++) await photo(`2023/IMG_${5000 + i}.jpg`, i + 40)
    const agent = newAgent()
    await pairAndAddRoot(agent)
    await agent.scanAll()
    expect((await list()).total).toBe(3)
    // The photo is edited, and the agent is killed (out of memory, say) while reading it.
    await photo('2023/IMG_5001.jpg', 99)
    const { root_id: rootId } = agent.state.db.prepare('SELECT root_id FROM files LIMIT 1').get() as { root_id: string }
    agent.state.reading(rootId, '2023/IMG_5001.jpg', { size: 1, mtimeMs: 1, quickHash: 'x' })
    agent.state.db.close()
    // Started again: it shows as failed, is tried again, and this time goes through.
    const again = newAgent()
    expect(again.status().failed).toBe(1)
    await again.pair() // the saved key
    calls.length = 0
    await again.scanAll()
    expect(again.status()).toMatchObject({ failed: 0, done: 3 })
    expect(calls.filter((c) => c.startsWith('POST /api/agent/assets/batch'))).toHaveLength(1)
    expect((await list()).total).toBe(3)
  })

  it('recognises a photo moved between two indexed folders, whichever is scanned first', async () => {
    await photo('B/2019/IMG_5000.jpg', 31)
    await photo('B/2019/IMG_5001.jpg', 32)
    const agent = newAgent()
    const pairing = agent.pair()
    while (!agent.status().pairingCode) await new Promise((r) => setTimeout(r, 20))
    const { source } = (await (await h.fetch('/api/sources/pair', { ...json({ code: agent.status().pairingCode }), cookie: admin })).json()) as { source: { id: string } }
    await pairing
    await agent.reportFolders()
    for (const dir of ['A', 'B']) {
      mkdirSync(join(photos, dir), { recursive: true })
      expect((await h.fetch(`/api/sources/${source.id}/roots`, { ...json({ path: join(photos, dir) }), cookie: admin })).status).toBe(201)
    }
    await agent.scanAll()
    const before = (await list()).assets.find((a) => a.filename === 'IMG_5000.jpg')!
    // Moved from B to A; A comes first in the scan.
    mkdirSync(join(photos, 'A', 'sorted'))
    renameSync(join(photos, 'B', '2019', 'IMG_5000.jpg'), join(photos, 'A', 'sorted', 'IMG_5000.jpg'))
    await agent.scanAll()
    const all = await list()
    expect(all.total).toBe(2)
    const after = (await (await h.fetch(`/api/assets/${before.id}`, { cookie: admin })).json()) as { locations: { state: string }[] }
    expect(after.locations).toEqual([expect.objectContaining({ state: 'present' })])
    expect((await list('&missing=1')).total).toBe(0)

    // A folder switched off and on again isn't re-read from scratch.
    const sources = (await (await h.fetch('/api/sources', { cookie: admin })).json()) as { sources: { roots: { id: string }[] }[] }
    const rootB = sources.sources[0]!.roots[1]!.id
    await h.fetch(`/api/sources/${source.id}/roots/${rootB}`, { method: 'PATCH', body: JSON.stringify({ enabled: false }), cookie: admin })
    await agent.scanAll()
    await h.fetch(`/api/sources/${source.id}/roots/${rootB}`, { method: 'PATCH', body: JSON.stringify({ enabled: true }), cookie: admin })
    calls.length = 0
    await agent.scanAll()
    expect(calls.filter((c) => c.includes('/assets/'))).toEqual([])
  })

  it('keeps its key and its file list when a firewall, not cf-dam, says 403', async () => {
    await photo('2023/IMG_6000.jpg', 40)
    const agent = newAgent()
    await pairAndAddRoot(agent)
    await agent.scanAll()
    const blocked = () => new Response('<html><body>Sorry, you have been blocked</body></html>', { status: 403, headers: { 'Content-Type': 'text/html' } })
    fault = blocked
    await expect(agent.scanAll()).rejects.toBeInstanceOf(ApiError)
    expect(agent.state.credentials(BASE)).not.toBeNull()
    // cf-dam's own refusal is the key gone.
    fault = () => Response.json({ error: 'unauthenticated' }, { status: 401 })
    await expect(agent.scanAll()).rejects.toBeInstanceOf(Unpaired)
    // No network at all is the link.
    fault = () => {
      throw new TypeError('fetch failed')
    }
    await expect(agent.scanAll()).rejects.toBeInstanceOf(LinkError)
    fault = null

    // Losing the key keeps the file list; pairing again as the same source keeps it, as a new one clears it.
    const saved = agent.state.credentials(BASE)!
    agent.state.clearCredentials()
    expect(agent.state.counts().done).toBe(1)
    agent.state.saveCredentials(saved)
    expect(agent.state.counts().done).toBe(1)
    agent.state.saveCredentials({ ...saved, sourceId: 'another' })
    expect(agent.state.counts().done).toBe(0)
  })
})
