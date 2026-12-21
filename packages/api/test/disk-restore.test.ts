import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { askThaws, bestCopy, buildStep, diskRestoreStep, thawDays, type CopyRow } from '../src/catalog/disk-restore'
import { MAX_SIGNS, parseRange } from '../src/catalog/disk-restore-agent'
import { baseNames, dirOf, foldTarget, folderName, groupOf, numbered, outermost, safeTarget, targetBelow, versionAtLeast } from '../src/catalog/restore-paths'
import { createHarness, json, setUpAdmin, type Harness } from './harness'

// ── Paths and choices, without a database ───────────────────────────────────

describe('where each photo goes', () => {
  it("keeps a chosen folder's own name, for Docker and Mac keys", () => {
    expect(targetBelow('/photos/photo/2014/2014-06 Norway/DSC_1234.NEF', '/photos/photo/2014')).toBe('2014/2014-06 Norway/DSC_1234.NEF')
    expect(targetBelow('/Volumes/Photos/2014/DSC_1.NEF', '/Volumes/Photos')).toBe('Photos/2014/DSC_1.NEF')
    expect(targetBelow('E:/Archive/a.jpg', 'E:/')).toBe('E/Archive/a.jpg')
    expect(targetBelow('/photos/other/a.jpg', '/photos/photo')).toBeNull()
    expect(folderName('/')).toBeNull()
    expect(targetBelow('/a.jpg', '/')).toBe('a.jpg')
  })

  it('refuses hostile keys: .. or empty parts', () => {
    expect(targetBelow('/photos/photo/../etc/passwd', '/photos/photo')).toBeNull()
    expect(targetBelow('/photos/photo/a//b.jpg', '/photos/photo')).toBeNull()
    expect(targetBelow('/photos/photo/./b.jpg', '/photos/photo')).toBeNull()
    for (const bad of ['', '/abs.jpg', 'a/../b', 'a//b', 'a\\b', 'C:/x', 'a/\u0000b', '.']) expect(safeTarget(bad), bad).toBe(false)
    expect(safeTarget('2014/Ålesund/DSC 1.NEF')).toBe(true)
  })

  it('groups folders no longer indexed under their top folder', () => {
    // Below the folder the helper offers, the next one down.
    expect(groupOf('/volume1/photo/2014/june', ['/volume1'])).toBe('/volume1/photo')
    expect(groupOf('/Volumes/Photos/Old/2010', ['/Volumes/Photos', '/Users/someone/Pictures'])).toBe('/Volumes/Photos/Old')
    // Nothing offered: its first two folders.
    expect(groupOf('/photos/photo/2014', [])).toBe('/photos/photo')
    expect(groupOf('/photos', [])).toBe('/photos')
    expect(dirOf('/a/b/c.jpg')).toBe('/a/b')
    expect(dirOf('E:/c.jpg')).toBe('E:/')
  })

  it('numbers clashes and folds case and Unicode form', () => {
    expect(numbered('a/DSC_1.NEF', 2)).toBe('a/DSC_1 (2).NEF')
    expect(numbered('a/README', 3)).toBe('a/README (3)')
    expect(numbered('.hidden', 2)).toBe('.hidden (2)')
    expect(foldTarget('2014/A\u030Alesund.JPG')).toBe(foldTarget('2014/\u00E5lesund.jpg'))
    expect(outermost(['/a/b', '/a', '/c/d', '/a/b/c'])).toEqual(['/a', '/c/d'])
  })

  it('gives folders with the same name distinct names, by their first differing parent', () => {
    expect([...baseNames(['/volume2/photo', '/volume1/photo'])]).toEqual([['/volume2/photo', 'photo (volume2)']])
    expect([...baseNames(['/Volumes/A/Pictures/photo', '/Volumes/B/Pictures/photo'])]).toEqual([['/Volumes/B/Pictures/photo', 'photo (B)']])
    // Case-insensitive, as the disk is; a drive's parent is its letter; nothing to tell them apart: numbered.
    expect([...baseNames(['/a/Photo', '/b/photo', 'E:/photo'])]).toEqual([['/b/photo', 'photo (b)'], ['E:/photo', 'photo (E)']])
    expect([...baseNames(['/x/a/2014', '/y/a/2014', '/z/a/2014'])]).toEqual([['/y/a/2014', '2014 (y)'], ['/z/a/2014', '2014 (z)']])
    expect([...baseNames(['/x/photo', '/x/photo (x)', '/y/x/photo'])]).toEqual([['/y/x/photo', 'photo (y)']])
    expect([...baseNames(['/photo', '/x/photo'])]).toEqual([['/x/photo', 'photo (x)']])
    expect(baseNames(['/photos/photo', '/photos/old']).size).toBe(0)
  })

  it('compares helper versions as numbers', () => {
    expect(versionAtLeast('0.2.0', '0.2.0')).toBe(true)
    expect(versionAtLeast('0.10.0', '0.2.0')).toBe(true)
    expect(versionAtLeast('0.1.9', '0.2.0')).toBe(false)
    expect(versionAtLeast('1.0', '0.2.0')).toBe(true)
    expect(versionAtLeast('garbage', '0.2.0')).toBe(false)
    expect(versionAtLeast(null, '0.2.0')).toBe(false)
  })

  it('sizes thawing on the thaw, the download and two days', () => {
    expect(thawDays(0, 0, null)).toBe(3)
    expect(thawDays(48, 0, 10_000_000)).toBe(4)
    // A terabyte at 10 MB/s is about 1.2 days.
    expect(thawDays(48, 1e12, 10_000_000)).toBe(6)
  })

  it('reads one byte range', () => {
    expect(parseRange(undefined, 100)).toBeNull()
    expect(parseRange('bytes=10-', 100)).toEqual({ offset: 10, length: 90 })
    expect(parseRange('bytes=10-19', 100)).toEqual({ offset: 10, length: 10 })
    expect(parseRange('bytes=100-', 100)).toBe('bad')
    expect(parseRange('bytes=0-1,5-6', 100)).toBe('bad')
  })

  it('chooses R2, then warm S3, then thawed, then cold; never a NAS or a copy found missing or changed', () => {
    const now = new Date().toISOString()
    const later = new Date(Date.now() + 9 * 86_400_000).toISOString()
    const copy = (over: Partial<CopyRow>): CopyRow => ({ connection_id: 'x', provider: 's3', key: 'k', size: 1, storage_class: 'STANDARD', state: 'present', restore_expires_at: null, quick_hash: null, check_result: null, ...over })
    const nas = copy({ connection_id: 'nas-1', provider: 'nas', storage_class: 'NAS', state: 'missing' })
    const deep = copy({ connection_id: 'deep', storage_class: 'DEEP_ARCHIVE' })
    const thawed = copy({ connection_id: 'thawed', storage_class: 'DEEP_ARCHIVE', state: 'restored', restore_expires_at: later })
    const ia = copy({ connection_id: 'ia', storage_class: 'STANDARD_IA' })
    const r2 = copy({ connection_id: 'r2', provider: 'r2-binding' })
    expect(bestCopy([nas], now)).toBeNull()
    expect(bestCopy([nas, deep], now)?.connection_id).toBe('deep')
    expect(bestCopy([deep, thawed], now)?.connection_id).toBe('thawed')
    expect(bestCopy([deep, thawed, ia], now)?.connection_id).toBe('ia')
    expect(bestCopy([deep, thawed, ia, r2], now)?.connection_id).toBe('r2')
    expect(bestCopy([{ ...r2, check_result: 'missing' }, { ...ia, check_result: 'changed' }, deep], now)?.connection_id).toBe('deep')
  })
})

// ── Against the API ──────────────────────────────────────────────────────────

let h: Harness
let admin: string
let s3: string

const agentFetch = (key: string, path: string, init: RequestInit = {}) =>
  h.fetch(path, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${key}` } })
const call = async <T = Record<string, any>>(key: string, path: string, body: unknown) => {
  const res = await agentFetch(key, path, json(body))
  return { status: res.status, body: (await res.json()) as T }
}
const page = async <T = Record<string, any>>(path: string, body?: unknown) => {
  const res = await h.fetch(path, body === undefined ? { cookie: admin } : { ...json(body), cookie: admin })
  return { status: res.status, body: (await res.json()) as T }
}

interface Helper {
  key: string
  id: string
  connection: string
}

async function pair(name: string, version = '0.2.0', writable: string[] = ['/restore']): Promise<Helper> {
  const start = (await (await h.fetch('/api/agent/pair/start', json({ name, platform: 'linux/x64', version }))).json()) as { deviceCode: string; userCode: string }
  await h.fetch('/api/sources/pair', { ...json({ code: start.userCode }), cookie: admin })
  const done = (await (await h.fetch('/api/agent/pair/poll', json({ deviceCode: start.deviceCode }))).json()) as { apiKey: string; sourceId: string }
  expect((await agentFetch(done.apiKey, '/api/agent/folders', json({ folders: ['/photos'], writable }))).status).toBe(200)
  return { key: done.apiKey, id: done.sourceId, connection: `nas-${done.sourceId}` }
}

async function withRoot(helper: Helper, path = '/photos/photo') {
  const res = await h.fetch(`/api/sources/${helper.id}/roots`, { ...json({ path }), cookie: admin })
  expect(res.status).toBe(201)
}

interface Copy {
  connection: string
  class?: string
  key?: string
  state?: string
  size?: number
  expires?: string
  check?: string
}

let n = 0
/** A photo a helper indexed at `key` (missing from it now, unless `present`), with copies in buckets. */
async function photo(helper: Helper, key: string, options: { present?: boolean; deleted?: boolean; sha256?: string; copies?: Copy[] } = {}): Promise<string> {
  const id = `photo-${++n}`
  const now = new Date().toISOString()
  const db = h.env.DB
  await db.batch([
    db.prepare("INSERT INTO assets (id, filename, mime_type, size, sha256, quick_hash, status, created_at, updated_at, deleted_at) VALUES (?, 'x.jpg', 'image/jpeg', 1000, ?, ?, 'ready', ?, ?, ?)")
      .bind(id, options.sha256 ?? null, `q-${id}`, now, now, options.deleted ? now : null),
    db.prepare("INSERT INTO asset_locations (asset_id, connection_id, key, storage_class, state, size, mtime, quick_hash, updated_at) VALUES (?, ?, ?, 'NAS', ?, 1000, '2014-06-01T10:00:00.000Z', ?, ?)")
      .bind(id, helper.connection, key, options.present ? 'present' : 'missing', `q-${id}`, now),
    ...(options.copies ?? []).map((c) =>
      db.prepare('INSERT INTO asset_locations (asset_id, connection_id, key, storage_class, state, size, quick_hash, restore_expires_at, check_result, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, c.connection, c.key ?? `originals/${id}`, c.class ?? 'DEEP_ARCHIVE', c.state ?? 'present', c.size ?? 1000, `q-${id}`, c.expires ?? null, c.check ?? null, now),
    ),
  ])
  return id
}

const r2 = (extra: Partial<Copy> = {}): Copy => ({ connection: 'r2', class: 'STANDARD', ...extra })
const deep = (extra: Partial<Copy> = {}): Copy => ({ connection: s3, class: 'DEEP_ARCHIVE', ...extra })

/** Build the restore's list as the sweep would, all of it. */
async function build() {
  for (let i = 0; i < 20; i++) {
    const row = await h.env.DB.prepare("SELECT COUNT(*) AS n FROM disk_restores WHERE status = 'building'").first<{ n: number }>()
    if (!row?.n) return
    await buildStep(h.env.DB, () => true)
  }
}

const items = async (restoreId: string) =>
  (await h.env.DB.prepare('SELECT * FROM disk_restore_items WHERE restore_id = ? ORDER BY target').bind(restoreId).all<Record<string, unknown>>()).results
const item = async (restoreId: string, assetId: string) =>
  h.env.DB.prepare('SELECT * FROM disk_restore_items WHERE restore_id = ? AND asset_id = ?').bind(restoreId, assetId).first<Record<string, unknown>>()

const requests: string[] = []
const coldHead = () => new Response(null, { status: 200, headers: { 'Content-Length': '1000', 'x-amz-storage-class': 'DEEP_ARCHIVE' } })
const restoredUntil = (iso: string) => () =>
  new Response(null, { status: 200, headers: { 'Content-Length': '1000', 'x-amz-storage-class': 'DEEP_ARCHIVE', 'x-amz-restore': `ongoing-request="false", expiry-date="${new Date(iso).toUTCString()}"` } })

/** S3's answers: a thaw ask (202 unless `restore` says), a HEAD (as `head` says), anything else 200. */
function stubS3(head: (path: string) => Response = coldHead, restore: (path: string) => number = () => 202) {
  vi.stubGlobal('fetch', async (input: Request | string, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const url = new URL(request.url)
    requests.push(`${request.method} ${url.pathname} ${request.method === 'POST' ? await request.clone().text() : ''}`)
    if (request.method === 'POST' && url.searchParams.has('restore')) return new Response(null, { status: restore(url.pathname) })
    if (request.method === 'HEAD') return head(url.pathname)
    return new Response(null, { status: 200 })
  })
}

beforeEach(async () => {
  h = await createHarness()
  admin = await setUpAdmin(h)
  requests.length = 0
  s3 = ((await (await h.fetch('/api/connections', {
    ...json({ name: 'AWS', endpoint: 'https://s3.us-east-1.amazonaws.com', region: 'us-east-1', bucket: 'archive', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' }),
    cookie: admin,
  })).json()) as { connection: { id: string } }).connection.id
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await h.dispose()
})

describe('Get it back: folders, estimate, start', () => {
  it('lists folders with photos not on the helper, indexed or not, and keeps its writable folders', async () => {
    const nas = await pair('Studio NAS')
    await withRoot(nas)
    await photo(nas, '/photos/photo/2014/a.NEF', { copies: [r2()] })
    await photo(nas, '/photos/photo/2014/b.NEF', { copies: [deep()] })
    await photo(nas, '/photos/photo/2015/c.NEF', { present: true, copies: [deep()] })
    await photo(nas, '/photos/photo/2016/d.NEF', { deleted: true })
    // A removed folder's photos: no longer under any root.
    await photo(nas, '/photos/old/2010/x.NEF', { copies: [deep()] })
    const { body } = await page(`/api/restores/folders?from=${nas.id}`)
    expect(body).toEqual({
      truncated: false,
      roots: [
        { path: '/photos/photo', label: null, indexed: true, offlineSince: null, folders: [{ path: '/photos/photo/2014', missing: 2, bytes: 2000 }] },
        { path: '/photos/old', label: null, indexed: false, offlineSince: null, folders: [{ path: '/photos/old/2010', missing: 1, bytes: 1000 }] },
      ],
    })
    const writable = async () => (await page<{ sources: { id: string; writable: string[] }[] }>('/api/sources')).body.sources.find((s) => s.id === nas.id)?.writable
    expect(await writable()).toEqual(['/restore'])
    // A helper before 0.2.0 sends none: what it had stays.
    await agentFetch(nas.key, '/api/agent/folders', json({ folders: ['/photos'] }))
    expect(await writable()).toEqual(['/restore'])
  })

  it('estimates by source, with photos that have no copy counted apart', async () => {
    const nas = await pair('Studio NAS')
    await withRoot(nas)
    const gb = 1024 ** 3
    await photo(nas, '/photos/photo/2014/r2.NEF', { copies: [r2({ size: gb }), deep({ size: gb })] })
    await photo(nas, '/photos/photo/2014/ia.NEF', { copies: [{ connection: s3, class: 'STANDARD_IA', size: gb }] })
    await photo(nas, '/photos/photo/2014/deep.NEF', { copies: [deep({ size: 2 * gb })] })
    // Its only bucket copy was found missing by the storage check: no copy.
    await photo(nas, '/photos/photo/2014/gone.NEF', { copies: [deep({ check: 'missing' })] })
    await photo(nas, '/photos/photo/2015/other.NEF', { copies: [r2()] })
    const { status, body } = await page('/api/restores/estimate', { from: nas.id, folders: ['/photos/photo/2014'], tier: 'Bulk' })
    expect(status).toBe(200)
    expect(body).toMatchObject({ photos: 3, bytes: 4 * gb, noCopy: 1, hours: [12, 48], downloadHours: null })
    expect(body.sources.r2).toEqual({ photos: 1, bytes: gb })
    expect(body.sources.warm).toMatchObject({ photos: 1, bytes: gb })
    expect(body.sources.warm.retrieval).toBeCloseTo(0.01)
    expect(body.sources.cold).toMatchObject({ photos: 1, bytes: 2 * gb })
    expect(body.sources.cold.retrieval).toBeCloseTo(2 * 0.0025 + 0.025 / 1000)
    expect(body.sources.cold.keeping).toBeCloseTo(2 * 0.023 * (body.days / 30))
    expect(body.downloading).toBeCloseTo(3 * 0.09)
    expect(body.days).toBe(thawDays(48, 4 * gb, null))
    // The writing helper's measured speed sizes the download.
    await agentFetch(nas.key, '/api/agent/heartbeat', json({ status: { archive: { speed: 10_000_000 } } }))
    const timed = (await page('/api/restores/estimate', { from: nas.id, to: nas.id, everything: true, tier: 'Standard' })).body
    expect(timed).toMatchObject({ photos: 4, noCopy: 1, hours: [6, 12] })
    expect(timed.downloadHours).toBeCloseTo((4 * gb + 1000) / 10_000_000 / 3600)
    expect((await page('/api/restores/estimate', { from: nas.id, tier: 'Expedited', everything: true })).status).toBe(400)
  })

  it('starts only on a new enough helper, into a folder it can write, one at a time', async () => {
    const nas = await pair('Studio NAS')
    const old = await pair('Old Mac', '0.1.9')
    await withRoot(nas)
    await photo(nas, '/photos/photo/2014/a.NEF', { copies: [r2()] })
    const start = (over: Record<string, unknown>) => page('/api/restores', { from: nas.id, to: nas.id, destination: '/restore/Restored/2026', folders: ['/photos/photo/2014'], tier: 'Bulk', ...over })
    const tooOld = await start({ to: old.id })
    expect(tooOld).toMatchObject({ status: 400, body: { error: 'helper_too_old' } })
    expect(tooOld.body.message).toMatch(/0\.2\.0/)
    expect((await start({ destination: '/photos/photo' })).body).toMatchObject({ error: 'not_writable' })
    expect((await start({ destination: '/restore/../photos' })).status).toBe(400)
    expect((await start({ destination: '/restore//x' })).status).toBe(400)
    expect((await start({ folders: ['/photos/photo/2099'] })).body).toMatchObject({ error: 'nothing_to_restore' })
    const first = await start({})
    expect(first.status).toBe(201)
    const busy = await start({})
    expect(busy).toMatchObject({ status: 409, body: { error: 'busy' } })
    expect(busy.body.message).toBeTruthy()
    expect((await page(`/api/restores/${first.body.id}`)).body).toMatchObject({
      status: 'building',
      destination: '/restore/Restored/2026',
      tier: 'Bulk',
      from: { id: nas.id, name: 'Studio NAS' },
      scope: { folders: ['/photos/photo/2014'] },
    })
    expect((await page(`/api/restores?to=${nas.id}`)).body.restore.id).toBe(first.body.id)
    expect((await page(`/api/restores?to=${old.id}`)).body).toEqual({ restore: null })
  })
})

describe('Get it back: building the list', () => {
  it('brings back a photo whose NAS file is missing, from its R2 copy; leaves out present and deleted ones', async () => {
    const nas = await pair('Studio NAS')
    await withRoot(nas)
    const missing = await photo(nas, '/photos/photo/2014/a.NEF', { sha256: 'a'.repeat(64), copies: [r2({ key: 'originals/a' }), deep()] })
    await photo(nas, '/photos/photo/2014/here.NEF', { present: true, copies: [r2()] })
    await photo(nas, '/photos/photo/2014/deleted.NEF', { deleted: true, copies: [r2()] })
    const bad = await photo(nas, '/photos/photo/2014/bad.NEF', { copies: [r2({ check: 'changed' }), deep()] })
    const none = await photo(nas, '/photos/photo/2014/none.NEF')
    const { body } = await page('/api/restores', { from: nas.id, to: nas.id, destination: '/restore', everything: true, tier: 'Bulk' })
    await build()
    const list = await items(body.id)
    expect(list.map((i) => [i.asset_id, i.target, i.state, i.connection_id])).toEqual([
      [missing, 'photo/2014/a.NEF', 'ready', 'r2'],
      [bad, 'photo/2014/bad.NEF', 'waiting', s3],
      [none, 'photo/2014/none.NEF', 'no_copy', null],
    ])
    // The SHA-256 describes the copy (same fingerprint and size); the file's date comes with it.
    expect(list[0]).toMatchObject({ sha256: 'a'.repeat(64), size: 1000, mtime: '2014-06-01T10:00:00.000Z' })
    expect((await page(`/api/restores/${body.id}`)).body).toMatchObject({ status: 'running', counts: { ready: 1, waiting: 1, no_copy: 1 } })
  })

  it("counts every photo in a folder the helper can't reach, fixed when the restore starts", async () => {
    const nas = await pair('Studio NAS')
    await withRoot(nas, '/photos/photo')
    await withRoot(nas, '/photos/usb')
    const gone = await photo(nas, '/photos/photo/2014/gone.NEF', { copies: [r2()] })
    await photo(nas, '/photos/photo/2014/here.NEF', { present: true, copies: [r2()] })
    const usbA = await photo(nas, '/photos/usb/2015/a.NEF', { present: true, copies: [r2()] })
    const usbB = await photo(nas, '/photos/usb/2015/b.NEF', { present: true, copies: [r2()] })
    const db = h.env.DB
    const offline = (since: string | null) => db.prepare("UPDATE source_roots SET offline_since = ? WHERE path = '/photos/usb'").bind(since).run()

    // Reachable: only the missing photo is offered.
    let folders = (await page(`/api/restores/folders?from=${nas.id}`)).body
    expect(folders.roots.flatMap((r: any) => r.folders.map((f: any) => [f.path, f.missing]))).toEqual([['/photos/photo/2014', 1]])

    // Out of reach: all its photos are offered, the folder says since when, and the estimate names it.
    await offline('2026-12-20T08:00:00.000Z')
    folders = (await page(`/api/restores/folders?from=${nas.id}`)).body
    expect(folders.roots.find((r: any) => r.path === '/photos/usb')).toMatchObject({ indexed: true, offlineSince: '2026-12-20T08:00:00.000Z', folders: [{ path: '/photos/usb/2015', missing: 2 }] })
    expect(folders.roots.find((r: any) => r.path === '/photos/photo')).toMatchObject({ offlineSince: null })
    expect((await page('/api/restores/estimate', { from: nas.id, folders: ['/photos/photo'], tier: 'Bulk' })).body).toMatchObject({ photos: 1, offline: [] })
    expect((await page('/api/restores/estimate', { from: nas.id, folders: ['/photos/usb/2015'], tier: 'Bulk' })).body).toMatchObject({ photos: 2, offline: ['/photos/usb'] })
    expect((await page('/api/restores/estimate', { from: nas.id, everything: true, tier: 'Bulk' })).body).toMatchObject({ photos: 3, offline: ['/photos/usb'] })

    // Started while out of reach: the disk coming back before the list is built changes nothing in it.
    const { body } = await page('/api/restores', { from: nas.id, to: nas.id, destination: '/restore', everything: true, tier: 'Bulk' })
    await offline(null)
    await build()
    expect((await items(body.id)).map((i) => [i.asset_id, i.target])).toEqual([
      [gone, 'photo/2014/gone.NEF'],
      [usbA, 'usb/2015/a.NEF'],
      [usbB, 'usb/2015/b.NEF'],
    ])
  })

  it('maps removed folders under their top folder, settles name clashes and refuses hostile paths', async () => {
    const nas = await pair('Studio NAS')
    await withRoot(nas)
    const upper = await photo(nas, '/photos/photo/2014/IMG.JPG', { copies: [r2()] })
    const lower = await photo(nas, '/photos/photo/2014/img.jpg', { copies: [r2()] })
    const nfd = await photo(nas, '/photos/photo/2014/A\u030Alesund.jpg', { copies: [r2()] })
    const nfc = await photo(nas, '/photos/photo/2014/\u00C5lesund.jpg', { copies: [r2()] })
    const taken = await photo(nas, '/photos/photo/2014/IMG (2).JPG', { copies: [r2()] })
    const removed = await photo(nas, '/photos/old/2010/x.NEF', { copies: [r2()] })
    const dots = await photo(nas, '/photos/photo/../etc/passwd', { copies: [r2()] })
    const empty = await photo(nas, '/photos/photo/a//b.jpg', { copies: [r2()] })
    const { body } = await page('/api/restores', { from: nas.id, to: nas.id, destination: '/restore', everything: true, tier: 'Bulk' })
    await build()
    const target = async (id: string) => (await item(body.id, id))!
    // Keys in order: 'IMG (2).JPG', 'IMG.JPG', 'img.jpg'. The last is one name with 'IMG.JPG' on a case-insensitive
    // disk, and '(2)' is taken: it gets '(3)'.
    expect((await target(taken)).target).toBe('photo/2014/IMG (2).JPG')
    expect((await target(upper)).target).toBe('photo/2014/IMG.JPG')
    expect((await target(lower)).target).toBe('photo/2014/img (3).jpg')
    const nordic = [(await target(nfd)).target, (await target(nfc)).target]
    expect(nordic.filter((t) => String(t).endsWith(' (2).jpg'))).toHaveLength(1)
    expect((await target(removed)).target).toBe('old/2010/x.NEF')
    for (const hostile of [dots, empty]) expect(await target(hostile)).toMatchObject({ state: 'failed', target: null })
  })

  it('keeps two folders with the same name apart, and lists photos given another name', async () => {
    const nas = await pair('Studio NAS')
    await withRoot(nas, '/photos/a/photo')
    await withRoot(nas, '/photos/b/photo')
    const first = await photo(nas, '/photos/a/photo/2014/x.NEF', { copies: [r2()] })
    const second = await photo(nas, '/photos/b/photo/2014/x.NEF', { copies: [r2()] })
    const clash = await photo(nas, '/photos/b/photo/2014/X.nef', { copies: [r2()] })
    const { body } = await page('/api/restores', { from: nas.id, to: nas.id, destination: '/restore', everything: true, tier: 'Bulk' })
    await build()
    expect((await item(body.id, first))?.target).toBe('photo/2014/x.NEF')
    // In key order 'X.nef' comes first and keeps its name.
    expect((await item(body.id, clash))?.target).toBe('photo (b)/2014/X.nef')
    expect((await item(body.id, second))?.target).toBe('photo (b)/2014/x (2).NEF')
    const view = (await page(`/api/restores/${body.id}`)).body
    expect(view.scope).toEqual({ everything: true, names: { '/photos/b/photo': 'photo (b)' } })
    expect(view.counts.renamed).toBe(1)
    expect(view.renamed).toEqual([{ original: '/photos/b/photo/2014/x.NEF', target: 'photo (b)/2014/x (2).NEF' }])

    // Two chosen folders with the same name, the same rule.
    await page(`/api/restores/${body.id}/cancel`, {})
    const chosen = (await page('/api/restores', { from: nas.id, to: nas.id, destination: '/restore', folders: ['/photos/b/photo/2014', '/photos/a/photo/2014'], tier: 'Bulk' })).body
    await build()
    expect((await item(chosen.id, first))?.target).toBe('2014/x.NEF')
    expect((await item(chosen.id, clash))?.target).toBe('2014 (b)/X.nef')
  })

  it('builds a long list across several sweep runs, a page at a time', async () => {
    const nas = await pair('Studio NAS')
    await withRoot(nas)
    const now = new Date().toISOString()
    const rows = Array.from({ length: 1203 }, (_, i) => ({ id: `bulk-${String(i).padStart(4, '0')}`, key: `/photos/photo/2014/${String(i).padStart(4, '0')}.NEF` }))
    const db = h.env.DB
    await db.batch([
      db.prepare("INSERT INTO assets (id, filename, mime_type, size, status, created_at, updated_at) SELECT json_extract(value, '$.id'), 'x.NEF', 'image/x-nikon-nef', 1, 'ready', ?, ? FROM json_each(?)").bind(now, now, JSON.stringify(rows)),
      db.prepare("INSERT INTO asset_locations (asset_id, connection_id, key, storage_class, state, size, updated_at) SELECT json_extract(value, '$.id'), ?, json_extract(value, '$.key'), 'NAS', 'missing', 1, ? FROM json_each(?)").bind(nas.connection, now, JSON.stringify(rows)),
      db.prepare("INSERT INTO asset_locations (asset_id, connection_id, key, storage_class, state, size, updated_at) SELECT json_extract(value, '$.id'), 'r2', 'originals/' || json_extract(value, '$.id'), 'STANDARD', 'present', 1, ? FROM json_each(?)").bind(now, JSON.stringify(rows)),
    ])
    const { body } = await page('/api/restores', { from: nas.id, to: nas.id, destination: '/restore', folders: ['/photos/photo'], tier: 'Bulk' })
    const counts: number[] = []
    for (let run = 0; run < 3; run++) {
      let pages = 0
      await buildStep(db, () => pages++ < 1)
      counts.push((await items(body.id)).length)
    }
    expect(counts).toEqual([500, 1000, 1203])
    const restore = await db.prepare('SELECT status, totals FROM disk_restores WHERE id = ?').bind(body.id).first<{ status: string; totals: string }>()
    expect(restore?.status).toBe('running')
    expect(JSON.parse(restore!.totals)).toMatchObject({ photos: 1203, noCopy: 0 })
    expect(await buildStep(db, () => true)).toBe(0)
    expect((await page(`/api/restores/${body.id}`)).body.counts.ready).toBe(1203)
  })
})

describe('Get it back: thawing', () => {
  it("asks S3 to thaw cold copies with the restore's days, and extends one expiring too soon", async () => {
    const nas = await pair('Studio NAS')
    await withRoot(nas)
    const cold = await photo(nas, '/photos/photo/2014/cold.NEF', { copies: [deep({ key: 'originals/cold' })] })
    const soon = new Date(Date.now() + 86_400_000).toISOString()
    const expiring = await photo(nas, '/photos/photo/2014/expiring.NEF', { copies: [deep({ key: 'originals/expiring', state: 'restored', expires: soon })] })
    const lasting = new Date(Date.now() + 60 * 86_400_000).toISOString()
    const thawed = await photo(nas, '/photos/photo/2014/thawed.NEF', { copies: [deep({ key: 'originals/thawed', state: 'restored', expires: lasting })] })
    const { body } = await page('/api/restores', { from: nas.id, to: nas.id, destination: '/restore', everything: true, tier: 'Bulk' })
    await build()
    expect(await item(body.id, thawed)).toMatchObject({ state: 'ready', thaw_until: lasting })
    expect(await item(body.id, expiring)).toMatchObject({ state: 'waiting' })
    const { days } = (await page(`/api/restores/${body.id}`)).body

    // S3 answers 200 for a copy thawed already: it has extended it, and its HEAD says until when.
    const extended = new Date(Date.now() + 40 * 86_400_000).toISOString()
    stubS3((path) => (path.endsWith('expiring') ? restoredUntil(extended)() : coldHead()), (path) => (path.endsWith('expiring') ? 200 : 202))
    expect(await askThaws(h.env, 20)).toBe(2)
    const asks = requests.filter((r) => r.startsWith('POST'))
    expect(asks).toHaveLength(2)
    for (const ask of asks) expect(ask).toContain(`<Days>${days}</Days><GlacierJobParameters><Tier>Bulk</Tier>`)
    expect(await item(body.id, cold)).toMatchObject({ state: 'thawing' })
    expect(await item(body.id, expiring)).toMatchObject({ state: 'ready', thaw_until: new Date(new Date(extended).toUTCString()).toISOString() })
    const location = await h.env.DB.prepare('SELECT state FROM asset_locations WHERE asset_id = ? AND connection_id = ?').bind(cold, s3).first<{ state: string }>()
    expect(location?.state).toBe('restoring')
    // Not asked twice.
    expect(await askThaws(h.env, 20)).toBe(0)

    // The sweep's own restore check finds the copy thawed: the item is ready without the helper asking.
    await h.env.DB.prepare("UPDATE asset_locations SET state = 'restored', restore_expires_at = ? WHERE asset_id = ? AND connection_id = ?").bind(new Date(Date.now() + 90 * 86_400_000).toISOString(), cold, s3).run()
    await diskRestoreStep(h.env, () => true)
    expect(await item(body.id, cold)).toMatchObject({ state: 'ready' })
  })

  it('gives up thawing a copy after three failures', async () => {
    const nas = await pair('Studio NAS')
    await withRoot(nas)
    const cold = await photo(nas, '/photos/photo/2014/cold.NEF', { copies: [deep()] })
    const { body } = await page('/api/restores', { from: nas.id, to: nas.id, destination: '/restore', everything: true, tier: 'Standard' })
    await build()
    vi.stubGlobal('fetch', async () => new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 }))
    for (let i = 0; i < 3; i++) {
      await askThaws(h.env, 20)
      await h.env.DB.prepare('UPDATE disk_restore_items SET checked_at = NULL').run()
    }
    expect(await item(body.id, cold)).toMatchObject({ state: 'failed', attempts: 3 })
    expect((await item(body.id, cold))?.error).toMatch(/AccessDenied/)
  })
})

describe('Get it back: the helper', () => {
  async function running() {
    const nas = await pair('Studio NAS')
    const other = await pair('Other NAS')
    await withRoot(nas)
    const inR2 = await photo(nas, '/photos/photo/2014/a.NEF', { copies: [r2({ key: 'originals/a', size: 26 })] })
    await h.env.MEDIA_BUCKET!.put('originals/a', 'abcdefghijklmnopqrstuvwxyz')
    const warm = await photo(nas, '/photos/photo/2014/b.NEF', { copies: [{ connection: s3, class: 'STANDARD', key: 'originals/b' }] })
    const cold = await photo(nas, '/photos/photo/2014/c.NEF', { copies: [deep({ key: 'originals/c' })] })
    const { body } = await page('/api/restores', { from: nas.id, to: nas.id, destination: '/restore', everything: true, tier: 'Bulk' })
    await build()
    return { nas, other, restoreId: body.id as string, inR2, warm, cold }
  }

  it('names the running restore in the heartbeat, hands out ready items, checks thawing ones, and finishes', async () => {
    const { nas, other, restoreId, inR2, warm, cold } = await running()
    expect((await call(nas.key, '/api/agent/heartbeat', {})).body.restore).toEqual({ id: restoreId, destination: '/restore' })
    expect((await call(other.key, '/api/agent/heartbeat', {})).body.restore).toBeUndefined()
    stubS3()
    await askThaws(h.env, 20)

    // Another helper, or another restore id, is refused; a bad limit is a 400.
    expect((await call(other.key, '/api/agent/restore/next', { restoreId, limit: 10 })).status).toBe(404)
    expect((await call(nas.key, '/api/agent/restore/next', { restoreId: 'nope', limit: 10 })).status).toBe(404)
    expect((await call(nas.key, '/api/agent/restore/next', { restoreId, limit: 51 })).status).toBe(400)

    const first = await call<{ items: Record<string, any>[]; waiting: number; done: boolean }>(nas.key, '/api/agent/restore/next', { restoreId, limit: 20 })
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ waiting: 1, done: false })
    const byId = new Map(first.body.items.map((i) => [i.assetId as string, i]))
    expect([...byId.keys()].sort()).toEqual([inR2, warm].sort())
    expect(byId.get(inR2)).toMatchObject({ target: 'photo/2014/a.NEF', size: 26, auth: true, url: `http://localhost/api/agent/restore/file/${restoreId}/${inR2}` })
    expect(byId.get(warm)).toMatchObject({ target: 'photo/2014/b.NEF', size: 1000, auth: false, mtime: '2014-06-01T10:00:00.000Z' })
    expect(byId.get(warm)!.url).toMatch(/^https:\/\/archive\.s3\.us-east-1\.amazonaws\.com\/originals\/b\?.*X-Amz-Expires=3600/)

    // The R2 copy through the Worker, whole or from a byte on.
    const file = byId.get(inR2)!.url.replace('http://localhost', '')
    const whole = await agentFetch(nas.key, file)
    expect([whole.status, await whole.text()]).toEqual([200, 'abcdefghijklmnopqrstuvwxyz'])
    const rest = await agentFetch(nas.key, file, { headers: { Range: 'bytes=20-' } })
    expect([rest.status, rest.headers.get('Content-Range'), await rest.text()]).toEqual([206, 'bytes 20-25/26', 'uvwxyz'])
    const middle = await agentFetch(nas.key, file, { headers: { Range: 'bytes=2-4' } })
    expect([middle.status, await middle.text()]).toEqual([206, 'cde'])
    expect((await agentFetch(nas.key, file, { headers: { Range: 'bytes=26-' } })).status).toBe(416)
    expect((await agentFetch(other.key, file)).status).toBe(404)
    expect((await agentFetch(nas.key, `/api/agent/restore/file/${restoreId}/${cold}`)).status).toBe(404)

    // A fresh URL for one being fetched; not for one that isn't, nor for another helper.
    expect((await call(nas.key, '/api/agent/restore/sign', { restoreId, assetId: warm })).body).toMatchObject({ assetId: warm, auth: false })
    expect((await call(nas.key, '/api/agent/restore/sign', { restoreId, assetId: cold })).status).toBe(404)
    expect((await call(other.key, '/api/agent/restore/sign', { restoreId, assetId: warm })).status).toBe(404)

    // Results: another helper's are refused, items not being fetched ignored, a beside name kept.
    expect((await call(other.key, '/api/agent/restore/done', { restoreId, items: [{ assetId: inR2, result: 'written', target: 'photo/2014/a.NEF' }] })).status).toBe(404)
    expect((await call(nas.key, '/api/agent/restore/done', { restoreId, items: [{ assetId: inR2, result: 'nope' }] })).status).toBe(400)
    const results = [
      { assetId: inR2, result: 'written', target: 'photo/2014/a.NEF' },
      { assetId: warm, result: 'beside', target: 'photo/2014/b (restored).NEF' },
      { assetId: cold, result: 'written', target: 'photo/2014/c.NEF' },
      { assetId: 'someone-else', result: 'written', target: 'x' },
    ]
    expect(await call(nas.key, '/api/agent/restore/done', { restoreId, items: results })).toMatchObject({ status: 200, body: { done: false } })
    // Sent again: nothing changes.
    expect((await call(nas.key, '/api/agent/restore/done', { restoreId, items: results })).status).toBe(200)
    expect(await item(restoreId, cold)).toMatchObject({ state: 'thawing' })
    expect(await item(restoreId, warm)).toMatchObject({ state: 'beside', target: 'photo/2014/b (restored).NEF' })

    // Looked at a moment ago: not again for a quarter of an hour.
    stubS3(restoredUntil(new Date(Date.now() + 10 * 86_400_000).toISOString()))
    expect((await call(nas.key, '/api/agent/restore/next', { restoreId, limit: 20 })).body).toMatchObject({ items: [], waiting: 1 })
    // Later, the cold copy is thawed: `next` looks, finds it ready, and hands it out.
    await h.env.DB.prepare('UPDATE disk_restore_items SET checked_at = ?').bind(new Date(Date.now() - 16 * 60_000).toISOString()).run()
    stubS3(restoredUntil(new Date(Date.now() + 10 * 86_400_000).toISOString()))
    const second = await call<{ items: Record<string, any>[]; waiting: number; done: boolean }>(nas.key, '/api/agent/restore/next', { restoreId, limit: 20 })
    expect(second.body).toMatchObject({ waiting: 0, done: false })
    expect(second.body.items.map((i) => i.assetId)).toEqual([cold])
    await call(nas.key, '/api/agent/restore/done', { restoreId, items: [{ assetId: cold, result: 'failed', target: 'photo/2014/c.NEF', error: 'Wrong bytes.' }] })
    const view = (await page(`/api/restores/${restoreId}`)).body
    expect(view).toMatchObject({
      status: 'done',
      counts: { written: 1, beside: 1, failed: 1, waiting: 0, sending: 0 },
      bytes: { total: 1026, written: 1026 },
      failures: [{ assetId: cold, target: 'photo/2014/c.NEF', error: 'Wrong bytes.' }],
      beside: [{ target: 'photo/2014/b (restored).NEF' }],
    })
    expect(view.finishedAt).toBeTruthy()
    expect((await call(nas.key, '/api/agent/heartbeat', {})).body.restore).toBeUndefined()
    expect((await call(nas.key, '/api/agent/restore/next', { restoreId, limit: 10 })).status).toBe(404)
  })

  it('puts items handed out three hours ago back, and expires thawed copies not fetched in time', async () => {
    const { nas, restoreId, inR2, cold } = await running()
    await call(nas.key, '/api/agent/restore/next', { restoreId, limit: 1 })
    const old = new Date(Date.now() - 4 * 60 * 60_000).toISOString()
    await h.env.DB.prepare("UPDATE disk_restore_items SET updated_at = ? WHERE state = 'sending'").bind(old).run()
    await h.env.DB.prepare("UPDATE disk_restore_items SET state = 'ready', thaw_until = ? WHERE asset_id = ?").bind(new Date(Date.now() + 60_000).toISOString(), cold).run()
    stubS3()
    await diskRestoreStep(h.env, () => true)
    expect(await item(restoreId, inR2)).toMatchObject({ state: 'ready' })
    expect(await item(restoreId, cold)).toMatchObject({ state: 'expired' })
    // Thawing again is a person's click; it waits for S3 again.
    expect((await page(`/api/restores/${restoreId}/thaw-again`, {})).body.counts).toMatchObject({ expired: 0, waiting: 1 })
  })

  it('a copy gone from R2 fails its item (410); signing again is limited and doesn\'t keep an item from going back', async () => {
    const { nas, restoreId, inR2, warm } = await running()
    await call(nas.key, '/api/agent/restore/next', { restoreId, limit: 20 })
    await h.env.MEDIA_BUCKET!.delete('originals/a')
    const gone = await agentFetch(nas.key, `/api/agent/restore/file/${restoreId}/${inR2}`)
    expect(gone.status).toBe(410)
    expect(await item(restoreId, inR2)).toMatchObject({ state: 'failed', error: 'The copy in the archive is gone.' })
    // Now it isn't being fetched: 404.
    expect((await agentFetch(nas.key, `/api/agent/restore/file/${restoreId}/${inR2}`)).status).toBe(404)

    // Signing isn't progress: an item handed out three hours ago still goes back to ready.
    const old = new Date(Date.now() - 4 * 60 * 60_000).toISOString()
    await h.env.DB.prepare('UPDATE disk_restore_items SET updated_at = ? WHERE asset_id = ?').bind(old, warm).run()
    expect((await call(nas.key, '/api/agent/restore/sign', { restoreId, assetId: warm })).status).toBe(200)
    await diskRestoreStep(h.env, () => true)
    expect(await item(restoreId, warm)).toMatchObject({ state: 'ready' })

    // Handed out again, then signed at most MAX_SIGNS times; after that the item fails (409).
    await call(nas.key, '/api/agent/restore/next', { restoreId, limit: 20 })
    await h.env.DB.prepare('UPDATE disk_restore_items SET attempts = 1 WHERE asset_id = ?').bind(warm).run()
    for (let i = 0; i < MAX_SIGNS; i++) expect((await call(nas.key, '/api/agent/restore/sign', { restoreId, assetId: warm })).status).toBe(200)
    expect((await call(nas.key, '/api/agent/restore/sign', { restoreId, assetId: warm })).status).toBe(409)
    expect(await item(restoreId, warm)).toMatchObject({ state: 'failed' })
    expect((await call(nas.key, '/api/agent/restore/sign', { restoreId, assetId: warm })).status).toBe(404)
  })

  it('a thaw that ran out mid-download comes back expired, from the helper or after three hours', async () => {
    const { nas, restoreId, inR2, warm } = await running()
    await call(nas.key, '/api/agent/restore/next', { restoreId, limit: 20 })
    expect((await call(nas.key, '/api/agent/restore/done', { restoreId, items: [{ assetId: inR2, result: 'expired', target: 'photo/2014/a.NEF' }] })).status).toBe(200)
    expect(await item(restoreId, inR2)).toMatchObject({ state: 'expired' })
    // Never reported, and its thawed copy has run out: expired, not ready.
    await h.env.DB.prepare('UPDATE disk_restore_items SET updated_at = ?, thaw_until = ? WHERE asset_id = ?')
      .bind(new Date(Date.now() - 4 * 60 * 60_000).toISOString(), new Date(Date.now() - 60_000).toISOString(), warm)
      .run()
    await diskRestoreStep(h.env, () => true)
    expect(await item(restoreId, warm)).toMatchObject({ state: 'expired' })
    // Both wait to be thawed again, with the cold copy never asked for.
    expect((await page(`/api/restores/${restoreId}/thaw-again`, {})).body.counts).toMatchObject({ expired: 0, waiting: 3 })
  })

  it('the helper stops: the page shows why, and another restore can start', async () => {
    const { nas, restoreId } = await running()
    expect((await call(nas.key, '/api/agent/restore/stop', { restoreId, error: 'The disk is full.' })).status).toBe(200)
    expect((await page(`/api/restores/${restoreId}`)).body).toMatchObject({ status: 'stopped', error: 'The disk is full.' })
    expect((await call(nas.key, '/api/agent/heartbeat', {})).body.restore).toBeUndefined()
    expect((await page('/api/restores', { from: nas.id, to: nas.id, destination: '/restore', everything: true, tier: 'Bulk' })).status).toBe(201)
  })

  it('cancel: the heartbeat no longer names it, next is refused, late results are ignored', async () => {
    const { nas, restoreId, inR2 } = await running()
    await call(nas.key, '/api/agent/restore/next', { restoreId, limit: 10 })
    expect((await page(`/api/restores/${restoreId}/cancel`, {})).body).toMatchObject({ status: 'cancelled' })
    expect((await call(nas.key, '/api/agent/heartbeat', {})).body.restore).toBeUndefined()
    expect((await call(nas.key, '/api/agent/restore/next', { restoreId, limit: 10 })).status).toBe(404)
    expect((await call(nas.key, '/api/agent/restore/done', { restoreId, items: [{ assetId: inR2, result: 'written', target: 'photo/2014/a.NEF' }] })).body).toEqual({ updated: 0, done: true })
    expect(await item(restoreId, inR2)).toMatchObject({ state: 'sending' })
    expect((await call(nas.key, '/api/agent/restore/stop', { restoreId, error: 'x' })).body).toEqual({ stopped: false })
  })

  it('revoking the helper that writes cancels its restore', async () => {
    const { nas, restoreId } = await running()
    expect((await h.fetch(`/api/sources/${nas.id}`, { method: 'DELETE', cookie: admin })).status).toBe(204)
    expect((await page(`/api/restores/${restoreId}`)).body).toMatchObject({ status: 'cancelled' })
  })
})
