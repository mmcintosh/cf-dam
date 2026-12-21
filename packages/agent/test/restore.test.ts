/**
 * Get it back, the helper's side: the restore loop against a stand-in cf-dam and archive, writing into temporary
 * folders only. Every safety rule restore.ts keeps is tried here: paths, links, never overwriting, the bytes, a full
 * disk, a cut line, an expired URL, a restart and a cancel.
 */
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Api } from '../src/api.ts'
import { Agent } from '../src/main.ts'
import { besideName, canWrite, newRestoreProgress, PART_SUFFIX, restorePass, targetRefusal, tidyRestores, type RestoreCtx, type RestoreItem } from '../src/restore.ts'
import { State } from '../src/state.ts'

const BASE = 'http://cf-dam.test'
const ARCHIVE = 'https://archive.test'
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

interface Photo {
  assetId: string
  target: string
  bytes: Buffer
  /** What cf-dam says the SHA-256 is (undefined: the bytes' own; null: unknown, size only). */
  sha256?: string | null
  size?: number
  mtime?: string | null
  auth?: boolean
}

/** cf-dam's restore routes and the archive's downloads, in memory, with faults to put in the way. */
class FakeCfDam {
  readonly photos = new Map<string, Photo & { state: string; signed: number }>()
  readonly done: { assetId: string; result: string; target: string; error?: string }[] = []
  readonly stops: string[] = []
  readonly gets: { assetId: string; range: string | null; url: string; auth: string | null }[] = []
  readonly signs: string[] = []
  waiting = 0
  /** Each asset's first download stops after this many bytes. */
  readonly cutAfter = new Map<string, number>()
  /** These downloads (by asset and signing) answer 403 ExpiredToken. */
  readonly expired = new Set<string>()
  /** Called with each chunk sent; tests stop the helper mid-file here. */
  onChunk: (() => void) | null = null

  add(...photos: Photo[]) {
    for (const p of photos) this.photos.set(p.assetId, { ...p, state: 'ready', signed: 0 })
  }

  private item(p: Photo & { signed: number }): RestoreItem {
    return {
      assetId: p.assetId,
      target: p.target,
      size: p.size ?? p.bytes.length,
      sha256: p.sha256 === undefined ? sha(p.bytes) : p.sha256,
      mtime: p.mtime === undefined ? '2014-06-01T10:00:00.000Z' : p.mtime,
      url: p.auth ? `/api/agent/restore/file/r1/${p.assetId}` : `${ARCHIVE}/${p.assetId}?signed=${p.signed}`,
      auth: Boolean(p.auth),
    }
  }

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers)
    if (url.startsWith(ARCHIVE) || url.startsWith(`${BASE}/api/agent/restore/file/`)) return this.download(url, headers)
    const path = url.slice(BASE.length)
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
    if (path === '/api/agent/restore/next') {
      const ready = [...this.photos.values()].filter((p) => p.state === 'ready').slice(0, Number(body.limit))
      for (const p of ready) p.state = 'sending'
      const sending = [...this.photos.values()].some((p) => p.state === 'sending')
      return json(200, { items: ready.map((p) => this.item(p)), waiting: this.waiting, done: ready.length === 0 && !sending && this.waiting === 0 })
    }
    if (path === '/api/agent/restore/sign') {
      const p = this.photos.get(String(body.assetId))
      this.signs.push(String(body.assetId))
      if (!p || p.state !== 'sending') return json(404, { error: 'not_found' })
      p.signed++
      return json(200, this.item(p))
    }
    if (path === '/api/agent/restore/done') {
      for (const i of body.items as { assetId: string; result: string; target: string; error?: string }[]) {
        this.done.push(i)
        const p = this.photos.get(i.assetId)
        if (p) p.state = i.result
      }
      return json(200, { ok: true })
    }
    if (path === '/api/agent/restore/stop') {
      this.stops.push(String(body.error))
      return json(200, { ok: true })
    }
    return json(404, { error: 'not_found' })
  }

  private download(url: string, headers: Headers): Response {
    const assetId = (url.startsWith(ARCHIVE) ? url.slice(ARCHIVE.length + 1) : url.split('/').at(-1)!).split('?')[0]!
    const p = this.photos.get(assetId)!
    const range = headers.get('Range')
    this.gets.push({ assetId, range, url, auth: headers.get('Authorization') })
    if (p.auth && headers.get('Authorization') !== 'Bearer helper-key') return new Response('no', { status: 401 })
    if (!p.auth && this.expired.has(`${assetId}@${new URL(url).searchParams.get('signed')}`)) {
      return new Response('<?xml version="1.0"?><Error><Code>ExpiredToken</Code><Message>The provided token has expired.</Message></Error>', { status: 403 })
    }
    const from = range ? Number(/^bytes=(\d+)-$/.exec(range)![1]) : 0
    const bytes = p.bytes.subarray(from)
    const cut = this.cutAfter.get(assetId)
    if (cut !== undefined) this.cutAfter.delete(assetId)
    const onChunk = this.onChunk
    let at = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (cut !== undefined && at >= cut) return controller.error(new Error('connection reset'))
        if (at >= bytes.length) return controller.close()
        const end = Math.min(bytes.length, at + 16 * 1024, cut ?? Infinity)
        controller.enqueue(new Uint8Array(bytes.subarray(at, end)))
        at = end
        onChunk?.()
      },
    })
    return range
      ? new Response(stream, { status: 206, headers: { 'Content-Range': `bytes ${from}-${p.bytes.length - 1}/${p.bytes.length}` } })
      : new Response(stream, { status: 200 })
  }
}

let dirs: string[] = []
const tempDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `restore-${name}-`))
  dirs.push(dir)
  return dir
}

let fake: FakeCfDam
let disk: string
let dest: string
let data: string
let state: State
let api: Api

beforeEach(() => {
  fake = new FakeCfDam()
  disk = tempDir('disk')
  dest = join(disk, 'Restored')
  data = tempDir('data')
  state = new State(data)
  api = new Api(BASE, 'helper-key', fake.fetch, 0)
})
afterEach(() => {
  state.db.close()
  for (const d of dirs) {
    try {
      chmodSync(d, 0o755)
    } catch {
      // already gone
    }
    rmSync(d, { recursive: true, force: true })
  }
  dirs = []
})

const pass = (over: Partial<RestoreCtx> = {}) =>
  restorePass({
    api,
    state,
    restore: { id: 'r1', destination: dest },
    progress: newRestoreProgress(),
    writable: [disk],
    shouldStop: () => false,
    budgetMs: 60_000,
    fetchImpl: fake.fetch,
    freeBytes: async () => 10 * 1024 ** 4,
    retryDelayMs: 1,
    ...over,
  })

/** Every file below `dir`, relative, sorted. */
const tree = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => !e.isDirectory())
        .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
        .sort()
    : []
const result = (assetId: string) => fake.done.filter((d) => d.assetId === assetId).at(-1)

describe('target paths from cf-dam', () => {
  it('are refused unless relative, with forward slashes and real names all the way', () => {
    for (const bad of ['', '/etc/passwd', '../escape.jpg', '2014/../../escape.jpg', '2014/./a.jpg', '2014//a.jpg', '2014/', 'a\\b.jpg', 'a\0.jpg', 'C:/x.jpg', '2014/D:x.jpg', `a.jpg${PART_SUFFIX}`]) {
      expect(targetRefusal(bad), JSON.stringify(bad)).not.toBeNull()
    }
    for (const good of ['a.jpg', '2014/2014-06 Norway/DSC_1234.NEF', '.hidden.jpg', 'Photos/x..y.jpg']) expect(targetRefusal(good)).toBeNull()
  })

  it('that are hostile fail that photo only, and nothing is written outside the destination', async () => {
    const good = randomBytes(5000)
    fake.add(
      { assetId: 'a1', target: '../escape.jpg', bytes: randomBytes(100) },
      { assetId: 'a2', target: '/tmp/abs.jpg', bytes: randomBytes(100) },
      { assetId: 'a3', target: '2014//b.jpg', bytes: randomBytes(100) },
      { assetId: 'a4', target: '2014/good.jpg', bytes: good },
    )
    expect(await pass()).toBe('done')
    expect(['a1', 'a2', 'a3'].map((id) => result(id)?.result)).toEqual(['failed', 'failed', 'failed'])
    expect(result('a1')?.error).toMatch(/\.\./)
    expect(result('a4')).toMatchObject({ result: 'written', target: '2014/good.jpg' })
    expect(tree(disk)).toEqual(['Restored/2014/good.jpg'])
    // Refused before a byte was fetched.
    expect(fake.gets.map((g) => g.assetId)).toEqual(['a4'])
  })

  it('besides: name (restored).ext, then (restored 2)', () => {
    expect(besideName('DSC_1.NEF', 1)).toBe('DSC_1 (restored).NEF')
    expect(besideName('DSC_1.NEF', 2)).toBe('DSC_1 (restored 2).NEF')
    expect(besideName('README', 1)).toBe('README (restored)')
    expect(besideName('.hidden', 1)).toBe('.hidden (restored)')
  })
})

describe('restoring', () => {
  it('writes each photo at its path, byte for byte, with its date, and leaves no part file', async () => {
    const a = randomBytes(200_000)
    const b = randomBytes(1234)
    fake.add({ assetId: 'a1', target: '2014/2014-06 Norway/DSC_1234.NEF', bytes: a }, { assetId: 'a2', target: 'b.jpg', bytes: b, mtime: null, auth: true })
    const progress = newRestoreProgress()
    expect(await pass({ progress })).toBe('done')
    const path = join(dest, '2014', '2014-06 Norway', 'DSC_1234.NEF')
    expect(sha(readFileSync(path))).toBe(sha(a))
    expect(statSync(path).mtime.toISOString()).toBe('2014-06-01T10:00:00.000Z')
    expect(readFileSync(join(dest, 'b.jpg')).equals(b)).toBe(true)
    expect(tree(disk)).toEqual(['Restored/2014/2014-06 Norway/DSC_1234.NEF', 'Restored/b.jpg'])
    expect(fake.done.map((d) => [d.assetId, d.result])).toEqual([['a1', 'written'], ['a2', 'written']])
    // R2 through cf-dam carries the helper's key; a presigned URL nothing of ours.
    expect(fake.gets.find((g) => g.assetId === 'a2')?.auth).toBe('Bearer helper-key')
    expect(fake.gets.find((g) => g.assetId === 'a1')?.auth).toBeNull()
    expect(progress).toMatchObject({ phase: 'done', written: 2, failed: 0, current: null })
  })

  it('as root (Docker), gives each file and folder it makes to the destination folder’s owner', async () => {
    // Run as a person here, chown to their own ids is all that can be tried; the code path is the one Docker takes.
    fake.add({ assetId: 'a1', target: '2014/06/a.jpg', bytes: randomBytes(100) }, { assetId: 'a2', target: '2014/b.jpg', bytes: randomBytes(100) })
    expect(await pass({ asRoot: true })).toBe('done')
    const owner = statSync(disk)
    for (const path of ['', '2014', '2014/06', '2014/06/a.jpg', '2014/b.jpg']) {
      expect(statSync(join(dest, path))).toMatchObject({ uid: owner.uid, gid: owner.gid })
    }
  })

  it('makes a destination that isn’t there yet, below the folder it can write, through no link', async () => {
    const deeper = join(disk, 'Restored', '2026', 'Norway')
    fake.add({ assetId: 'a1', target: 'a.jpg', bytes: randomBytes(100) })
    expect(await pass({ restore: { id: 'r1', destination: deeper } })).toBe('done')
    expect(tree(disk)).toEqual(['Restored/2026/Norway/a.jpg'])
    // A link part-way down the new path: stopped, nothing made through it.
    const outside = tempDir('outside')
    symlinkSync(outside, join(disk, 'Linked'))
    fake.add({ assetId: 'a2', target: 'b.jpg', bytes: randomBytes(100) })
    expect(await pass({ restore: { id: 'r2', destination: join(disk, 'Linked', 'New') } })).toBe('stopped')
    expect(readdirSync(outside)).toEqual([])
  })

  it('goes only into a folder this helper said it can write', async () => {
    fake.add({ assetId: 'a1', target: 'a.jpg', bytes: randomBytes(10) })
    expect(await pass({ writable: [tempDir('elsewhere')] })).toBe('stopped')
    expect(fake.stops[0]).toMatch(/isn't a folder this helper can write to/)
    expect(fake.gets).toHaveLength(0)
    expect(existsSync(dest)).toBe(false)
  })

  it('refuses a symbolic link anywhere along the path, and never writes through one', async () => {
    const outside = tempDir('outside')
    mkdirSync(dest)
    symlinkSync(outside, join(dest, '2014'))
    fake.add({ assetId: 'a1', target: '2014/a.jpg', bytes: randomBytes(100) }, { assetId: 'a2', target: '2015/b.jpg', bytes: randomBytes(100) })
    expect(await pass()).toBe('done')
    expect(result('a1')).toMatchObject({ result: 'failed' })
    expect(result('a1')?.error).toMatch(/symbolic link/)
    expect(result('a2')).toMatchObject({ result: 'written' })
    expect(readdirSync(outside)).toEqual([])
  })

  it('stops when the destination itself leads through a link', async () => {
    const outside = tempDir('outside')
    symlinkSync(outside, dest)
    fake.add({ assetId: 'a1', target: 'a.jpg', bytes: randomBytes(100) })
    expect(await pass()).toBe('stopped')
    expect(fake.stops[0]).toMatch(/symbolic link/)
    expect(readdirSync(outside)).toEqual([])
  })

  it('never writes through a link left where its part file goes', async () => {
    const outside = tempDir('outside')
    const victim = join(outside, 'victim.txt')
    writeFileSync(victim, 'keep me')
    mkdirSync(dest)
    symlinkSync(victim, join(dest, `a.jpg${PART_SUFFIX}`))
    const bytes = randomBytes(1000)
    fake.add({ assetId: 'a1', target: 'a.jpg', bytes })
    expect(await pass()).toBe('done')
    expect(readFileSync(victim, 'utf8')).toBe('keep me')
    expect(readFileSync(join(dest, 'a.jpg')).equals(bytes)).toBe(true)
  })

  it('resumes a cut download where it stopped, with Range', async () => {
    const bytes = randomBytes(300_000)
    fake.add({ assetId: 'a1', target: 'a.jpg', bytes })
    fake.cutAfter.set('a1', 100_000)
    expect(await pass()).toBe('done')
    expect(fake.gets.map((g) => g.range)).toEqual([null, 'bytes=100000-'])
    expect(sha(readFileSync(join(dest, 'a.jpg')))).toBe(sha(bytes))
    expect(result('a1')?.result).toBe('written')
  })

  it('signs an expired URL again and resumes from where it was', async () => {
    const bytes = randomBytes(300_000)
    fake.add({ assetId: 'a1', target: 'a.jpg', bytes })
    fake.cutAfter.set('a1', 50_000)
    fake.expired.add('a1@0')
    // The first URL works for a while, is cut, and has expired by the time it's tried again.
    let first = true
    const fetchImpl: typeof fake.fetch = async (url, init) => {
      if (url.startsWith(ARCHIVE) && first) {
        first = false
        fake.expired.delete('a1@0')
        const res = await fake.fetch(url, init)
        fake.expired.add('a1@0')
        return res
      }
      return fake.fetch(url, init)
    }
    expect(await pass({ fetchImpl })).toBe('done')
    expect(fake.signs).toEqual(['a1'])
    expect(fake.gets.map((g) => [new URL(g.url).searchParams.get('signed'), g.range])).toEqual([
      ['0', null],
      ['0', 'bytes=50000-'],
      ['1', 'bytes=50000-'],
    ])
    expect(sha(readFileSync(join(dest, 'a.jpg')))).toBe(sha(bytes))
  })

  it('rejects bytes that don’t match the SHA-256, after fetching them once more', async () => {
    fake.add({ assetId: 'a1', target: 'a.jpg', bytes: randomBytes(5000), sha256: sha(randomBytes(5000)) })
    expect(await pass()).toBe('done')
    expect(result('a1')).toMatchObject({ result: 'failed' })
    expect(result('a1')?.error).toMatch(/SHA-256/)
    expect(fake.gets).toHaveLength(2)
    expect(tree(disk)).toEqual([])
  })

  it('checks the size only when the SHA-256 doesn’t describe the copy, and refuses more bytes than that', async () => {
    const bytes = randomBytes(5000)
    fake.add({ assetId: 'a1', target: 'a.jpg', bytes, sha256: null }, { assetId: 'a2', target: 'b.jpg', bytes: randomBytes(5000), sha256: null, size: 4000 })
    expect(await pass()).toBe('done')
    expect(result('a1')?.result).toBe('written')
    expect(readFileSync(join(dest, 'a.jpg')).equals(bytes)).toBe(true)
    expect(result('a2')).toMatchObject({ result: 'failed' })
    expect(tree(disk)).toEqual(['Restored/a.jpg'])
  })

  it('never overwrites: the same bytes are already there, different ones go beside as (restored), then (restored 2)', async () => {
    const same = randomBytes(3000)
    const theirs = Buffer.from('a different file of theirs')
    mkdirSync(join(dest, '2014'), { recursive: true })
    writeFileSync(join(dest, '2014', 'same.jpg'), same)
    writeFileSync(join(dest, '2014', 'taken.jpg'), theirs)
    const one = randomBytes(3000)
    const two = randomBytes(3000)
    fake.add({ assetId: 'a1', target: '2014/same.jpg', bytes: same }, { assetId: 'a2', target: '2014/taken.jpg', bytes: one })
    expect(await pass()).toBe('done')
    fake.add({ assetId: 'a3', target: '2014/taken.jpg', bytes: two })
    expect(await pass()).toBe('done')
    expect(result('a1')).toMatchObject({ result: 'already_there', target: '2014/same.jpg' })
    expect(result('a2')).toMatchObject({ result: 'beside', target: '2014/taken (restored).jpg' })
    expect(result('a3')).toMatchObject({ result: 'beside', target: '2014/taken (restored 2).jpg' })
    expect(readFileSync(join(dest, '2014', 'taken.jpg')).equals(theirs)).toBe(true)
    expect(readFileSync(join(dest, '2014', 'taken (restored).jpg')).equals(one)).toBe(true)
    expect(readFileSync(join(dest, '2014', 'taken (restored 2).jpg')).equals(two)).toBe(true)
    expect(tree(dest)).toEqual(['2014/same.jpg', '2014/taken (restored 2).jpg', '2014/taken (restored).jpg', '2014/taken.jpg'])
  })

  it('stops with a clear message when the disk is full, before fetching', async () => {
    fake.add({ assetId: 'a1', target: 'a.jpg', bytes: randomBytes(5000) })
    const progress = newRestoreProgress()
    expect(await pass({ progress, freeBytes: async () => 512 * 1024 ** 2 })).toBe('stopped')
    expect(fake.stops).toHaveLength(1)
    expect(fake.stops[0]).toMatch(/disk is full/)
    expect(progress).toMatchObject({ phase: 'stopped' })
    expect(fake.gets).toHaveLength(0)
    expect(tree(disk)).toEqual([])
  })

  it('after a restart, doesn’t fetch a written photo again, and resumes a half-written one', async () => {
    const a = randomBytes(100_000)
    const b = randomBytes(400_000)
    fake.add({ assetId: 'a1', target: 'a.jpg', bytes: a }, { assetId: 'a2', target: 'b.jpg', bytes: b })
    // Stopped in the middle of the second photo.
    const progress = newRestoreProgress()
    let stop = false
    fake.onChunk = () => {
      if (progress.bytesWritten > a.length + 100_000) stop = true
    }
    expect(await pass({ progress, shouldStop: () => stop })).toBe('more')
    fake.onChunk = null
    expect(existsSync(join(dest, `b.jpg${PART_SUFFIX}`))).toBe(true)
    const have = statSync(join(dest, `b.jpg${PART_SUFFIX}`)).size
    // The helper restarts; cf-dam lost the first result and hands that photo out again.
    state.db.close()
    state = new State(data)
    fake.photos.get('a1')!.state = 'ready'
    const gets = fake.gets.length
    expect(await pass()).toBe('done')
    const again = fake.gets.slice(gets)
    expect(again.map((g) => [g.assetId, g.range])).toEqual([['a2', `bytes=${have}-`]])
    expect(fake.signs).toEqual(['a2'])
    expect(result('a1')?.result).toBe('written')
    expect(result('a2')?.result).toBe('written')
    expect(sha(readFileSync(join(dest, 'b.jpg')))).toBe(sha(b))
    expect(tree(disk)).toEqual(['Restored/a.jpg', 'Restored/b.jpg'])
  })

  it('waits while photos are still thawing', async () => {
    fake.waiting = 12
    const progress = newRestoreProgress()
    expect(await pass({ progress })).toBe('waiting')
    expect(progress).toMatchObject({ phase: 'waiting', waiting: 12 })
  })

  it('removes the leftover part files of a restore cf-dam no longer names (cancelled), and nothing else', async () => {
    const bytes = randomBytes(400_000)
    mkdirSync(dest)
    writeFileSync(join(dest, 'theirs.jpg'), 'theirs')
    fake.add({ assetId: 'a1', target: '2014/a.jpg', bytes })
    let stop = false
    fake.onChunk = () => {
      stop = true
    }
    expect(await pass({ shouldStop: () => stop })).toBe('more')
    expect(tree(dest)).toEqual([`2014/a.jpg${PART_SUFFIX}`, 'theirs.jpg'])
    // Still named: kept, to be resumed.
    expect(await tidyRestores(state, 'r1')).toBe(0)
    expect(await tidyRestores(state, null)).toBe(1)
    expect(tree(dest)).toEqual(['theirs.jpg'])
    expect(state.restores()).toEqual([])
  })
})

describe('writable folders', () => {
  it('are proved with a test file that is never left behind', async () => {
    const dir = tempDir('writable')
    expect(await canWrite(dir)).toBe(true)
    expect(readdirSync(dir)).toEqual([])
    expect(await canWrite(join(dir, 'missing'))).toBe(false)
    if (process.getuid?.() !== 0) {
      const locked = tempDir('locked')
      chmodSync(locked, 0o555)
      expect(await canWrite(locked)).toBe(false)
      expect(readdirSync(locked)).toEqual([])
    }
  })
})

describe('the helper', () => {
  /** A helper against the stand-in cf-dam; heartbeats answer what `answer` says. */
  function helper(config: { photosDir: string | null; restoreDir?: string | null }, volumes: string[] = []) {
    const sent: { path: string; body: Record<string, unknown> }[] = []
    let answer: Record<string, unknown> = { paused: false, rescan: false }
    const fetchImpl = async (url: string, init?: RequestInit) => {
      const path = url.slice(BASE.length)
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      if (path === '/api/agent/heartbeat' || path === '/api/agent/folders') {
        sent.push({ path, body })
        return new Response(JSON.stringify(path === '/api/agent/heartbeat' ? answer : { ok: true }), { headers: { 'Content-Type': 'application/json' } })
      }
      return fake.fetch(url, init)
    }
    const agent = new Agent(
      { url: BASE, dataDir: tempDir('helper-data'), port: 0, host: '127.0.0.1', workers: 1, name: 'Test', extraFolders: [], ...config },
      new Api(BASE, 'helper-key', fetchImpl, 0),
      async () => volumes.map((path, i) => ({ id: `uuid:${i}`, label: `Disk ${i}`, path, removable: true })),
    )
    agent.restoreFetch = fake.fetch
    return { agent, sent, answer: (a: Record<string, unknown>) => (answer = { paused: false, rescan: false, ...a }) }
  }

  it('in Docker, reports only its restore folder as writable, when it can write there', async () => {
    const restore = tempDir('restore')
    const photos = tempDir('photos')
    const { agent, sent } = helper({ photosDir: photos, restoreDir: restore })
    await agent.reportFolders()
    expect(sent.at(-1)?.body.writable).toEqual([restore])
    expect(readdirSync(restore)).toEqual([])
    const none = helper({ photosDir: photos, restoreDir: join(restore, 'not-mounted') })
    await none.agent.reportFolders()
    expect(none.sent.at(-1)?.body.writable).toEqual([])
    await agent.extractor.end()
    await none.agent.extractor.end()
  })

  it('on a Mac, reports each drive it offers where a test file can be made', async () => {
    const home = tempDir('home')
    const was = process.env.HOME
    process.env.HOME = home
    try {
      const drive = tempDir('drive')
      const { agent, sent } = helper({ photosDir: null }, [drive, join(drive, 'unplugged')])
      await agent.reportFolders()
      // Pictures isn't there in this home, so only the drive.
      expect(sent.at(-1)?.body.writable).toEqual([drive])
      expect(readdirSync(drive)).toEqual([])
      await agent.extractor.end()
    } finally {
      process.env.HOME = was
    }
  })

  it('writes the restore a heartbeat names, says so in the next one, and tidies up when it is cancelled', async () => {
    const { agent, sent, answer } = helper({ photosDir: tempDir('photos'), restoreDir: disk })
    await agent.reportFolders()
    answer({ restore: { id: 'r1', destination: dest } })
    await agent.heartbeat()
    fake.add({ assetId: 'a1', target: 'a.jpg', bytes: randomBytes(2000) })
    // Stopped mid-way through the second photo: cancelled in cf-dam while it was written.
    fake.add({ assetId: 'a2', target: 'b.jpg', bytes: randomBytes(400_000) })
    let cancelled = false
    fake.onChunk = () => {
      if (fake.gets.length === 2 && !cancelled) {
        cancelled = true
        answer({})
        void agent.heartbeat()
      }
    }
    expect(await agent.restoreAll()).toBe(true)
    expect(sent.filter((s) => s.path === '/api/agent/heartbeat').at(-1)?.body.restore).toEqual({ id: 'r1', status: 'running' })
    expect(agent.status().restore).toMatchObject({ id: 'r1', written: 1 })
    expect(tree(dest)).toEqual(['a.jpg', `b.jpg${PART_SUFFIX}`])
    await agent.heartbeat()
    await agent.tidyRestores()
    expect(tree(dest)).toEqual(['a.jpg'])
    expect(sent.filter((s) => s.path === '/api/agent/heartbeat').at(-1)?.body.restore).toBeUndefined()
    await agent.extractor.end()
  })
})
