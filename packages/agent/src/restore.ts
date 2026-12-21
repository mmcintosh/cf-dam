/**
 * Get it back (plans/PLAN-GET-IT-BACK-v2.md in cf-dam-docs): photos from the archive written back onto a disk, each
 * at its path below the folder chosen in cf-dam. The only place the helper writes. In Docker it runs as root, so
 * whatever cf-dam sends is checked here: every path stays inside the destination, no symbolic link is followed,
 * nothing that's there is overwritten, and the bytes are checked before a file takes its name.
 *
 * A photo is fetched into `<name>.cf-dam-part` (resumed with Range after a cut), hashed while it's written, then
 * hard-linked to its name, which fails if the name is taken: same bytes there is "already there", anything else
 * puts this one beside it as `name (restored).ext`. The helper's SQLite remembers each photo it was handed, so a
 * restart neither fetches a written photo again nor forgets a half-written one.
 */
import { createHash, randomBytes, type Hash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lchown, link, lstat, mkdir, open, realpath, stat, statfs, unlink, utimes, type FileHandle } from 'node:fs/promises'
import { extname, join, sep } from 'node:path'
import { ApiError, LinkError, Paused, Unpaired, type Api, type FetchLike } from './api.ts'
import { stayAwake } from './archive.ts'
import type { RestoreResult, State } from './state.ts'

/** Left free on the disk after each photo. */
export const SPARE_BYTES = 1024 ** 3
/** A photo being fetched; the scan ignores these (not a photo's extension). */
export const PART_SUFFIX = '.cf-dam-part'
/** Photos asked for at a time, and results told to cf-dam at a time. */
const BATCH = 20
/** Tries for one download through network trouble or a busy archive, and fresh URLs for one photo. */
const TRIES = 5
const SIGNINGS = 3

/** A photo cf-dam hands this helper to write (POST /api/agent/restore/next). */
export interface RestoreItem {
  assetId: string
  target: string
  size: number
  sha256: string | null
  mtime: string | null
  url: string
  /** Send the helper's own key (R2 through cf-dam); otherwise a presigned URL, sent with no headers of ours. */
  auth: boolean
}

/** What the heartbeat names while a restore for this helper runs. */
export interface RestoreJob {
  id: string
  destination: string
}

export interface RestoreProgress {
  id: string | null
  phase: 'idle' | 'restoring' | 'waiting' | 'done' | 'stopped'
  destination: string | null
  current: string | null
  /** This restore, as this helper has written it. */
  written: number
  alreadyThere: number
  beside: number
  failed: number
  /** Photos cf-dam still has to thaw before they can be fetched. */
  waiting: number
  /** This run. */
  bytesWritten: number
  startedAt: string | null
  speed: number
  lastError: string | null
}

export const newRestoreProgress = (): RestoreProgress => ({
  id: null, phase: 'idle', destination: null, current: null, written: 0, alreadyThere: 0, beside: 0, failed: 0, waiting: 0,
  bytesWritten: 0, startedAt: null, speed: 0, lastError: null,
})

export interface RestoreCtx {
  api: Api
  state: State
  restore: RestoreJob
  progress: RestoreProgress
  /** The folders this helper told cf-dam it can write: the destination must be one of them or inside one. */
  writable: string[]
  shouldStop: () => boolean
  /** How long this pass may run before handing back (so new photos get indexed). */
  budgetMs: number
  /** For the downloads; tests stand in their own. */
  fetchImpl?: FetchLike
  /** Free bytes on the disk holding `dir`; tests stand in a full disk. */
  freeBytes?: (dir: string) => Promise<number>
  /** Running as root (Docker): what it makes is given to the destination folder's owner. */
  asRoot?: boolean
  /** The first wait before trying a download again (doubling). */
  retryDelayMs?: number
  now?: () => Date
  log?: (...args: unknown[]) => void
}

/**
 * How a pass ended. more: there's more to do now; waiting: nothing ready yet (thawing); done: nothing left;
 * stopped: the helper can't go on (told to cf-dam); gone: cf-dam no longer runs this restore.
 */
export type RestoreOutcome = 'more' | 'waiting' | 'done' | 'stopped' | 'gone'

/** The helper can't go on with this restore (disk full, the folder gone or not writable): cf-dam is told. */
export class RestoreStopped extends Error {}
/** cf-dam no longer runs this restore (cancelled, or this item isn't this helper's to write). */
class Gone extends Error {}
/** This photo can't be written; the rest go on. */
class ItemFailed extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code
const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`

/**
 * Why a target path from cf-dam is refused, or null when it's fine: relative, forward slashes, no empty, `.` or `..`
 * part, no backslash or NUL, no drive letter, and never our own part file's name.
 */
export function targetRefusal(target: unknown): string | null {
  if (typeof target !== 'string' || target.length === 0) return 'no path'
  if (target.length > 4096) return 'a path too long'
  if (target.includes('\0')) return 'a NUL in the path'
  if (target.includes('\\')) return 'a backslash in the path'
  if (target.startsWith('/')) return 'an absolute path'
  for (const part of target.split('/')) {
    if (part === '') return 'an empty folder name in the path'
    if (part === '.' || part === '..') return `"${part}" in the path`
    if (/^[A-Za-z]:/.test(part)) return 'a drive letter in the path'
  }
  if (target.endsWith(PART_SUFFIX)) return `a name ending in ${PART_SUFFIX}`
  return null
}

const inside = (base: string, path: string) => path === base || path.startsWith(base.endsWith(sep) ? base : base + sep)

/**
 * Whether the helper can write in `dir`: a uniquely named hidden file created and removed. Never left behind: when it
 * can't be removed, the folder doesn't count as writable.
 */
export async function canWrite(dir: string): Promise<boolean> {
  const probe = join(dir, `.cf-dam-write-test-${randomBytes(8).toString('hex')}`)
  let handle: FileHandle
  try {
    // 'wx': made new, never through a link already there.
    handle = await open(probe, 'wx')
  } catch {
    return false
  }
  await handle.close().catch(() => {})
  try {
    await unlink(probe)
    return true
  } catch {
    return false
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    for await (const chunk of handle.createReadStream({ highWaterMark: 4 * 1024 * 1024, autoClose: false })) hash.update(chunk as Buffer)
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

interface Base {
  /** The destination, its real path. */
  real: string
  /** Who gets what is made, when running as root. */
  owner: { uid: number; gid: number } | null
}

/**
 * Folders below `dir`, one at a time: each made if it isn't there (and given to `owner`), and refused when it is a
 * symbolic link or a file. Returns the deepest.
 */
async function makeFolders(dir: string, parts: string[], owner: Base['owner'], shown: string): Promise<string> {
  let here = dir
  for (const part of parts) {
    const next = join(here, part)
    let info = await lstat(next).catch((error: unknown) => {
      if (errno(error) === 'ENOENT') return null
      throw error
    })
    if (!info) {
      try {
        await mkdir(next)
        if (owner) await lchown(next, owner.uid, owner.gid)
      } catch (error) {
        if (errno(error) !== 'EEXIST') throw error
      }
      info = await lstat(next)
    }
    if (info.isSymbolicLink()) throw new ItemFailed(`${shown}: ${part} is a symbolic link; nothing is written through one.`)
    if (!info.isDirectory()) throw new ItemFailed(`${shown}: ${part} is a file, not a folder.`)
    here = next
  }
  return here
}

/** The destination, checked and made: inside a folder this helper can write, no link along the way, writable. */
async function openDestination(ctx: RestoreCtx): Promise<Base> {
  const dest = ctx.restore.destination
  const top = ctx.writable
    .filter((w) => dest === w || dest.startsWith(w.endsWith('/') ? w : `${w}/`))
    .sort((a, b) => b.length - a.length)[0]
  if (!top) throw new RestoreStopped(`${dest} isn't a folder this helper can write to.`)
  const root = await realpath(top).catch(() => null)
  if (!root) throw new RestoreStopped(`${top} isn't there (a drive unplugged?).`)
  const below = dest.slice(top.length).replace(/^\/+|\/+$/g, '')
  const refused = below ? targetRefusal(below) : null
  if (refused) throw new RestoreStopped(`${dest} has ${refused}.`)
  const rootInfo = await stat(root)
  let owner = ctx.asRoot ? { uid: rootInfo.uid, gid: rootInfo.gid } : null
  let real: string
  try {
    real = await makeFolders(root, below ? below.split('/') : [], owner, dest)
  } catch (error) {
    throw new RestoreStopped(error instanceof ItemFailed ? error.message : `${dest} can't be made: ${message(error)}`)
  }
  if (!inside(root, await realpath(real))) throw new RestoreStopped(`${dest} leads outside ${top}.`)
  if (!(await canWrite(real))) throw new RestoreStopped(`The helper can't write in ${dest}.`)
  if (owner) {
    const info = await stat(real)
    owner = { uid: info.uid, gid: info.gid }
  }
  return { real, owner }
}

const defaultFreeBytes = async (dir: string) => {
  const s = await statfs(dir)
  return Number(s.bavail) * Number(s.bsize)
}

/** S3's answers worth trying again as they are (with a wait): the archive or the line was busy. */
const PASSING = new Set(['RequestTimeout', 'SlowDown', 'TooManyRequests', 'InternalError', 'ServiceUnavailable'])
/** The presigned URL, or the credentials it was signed with, ran out: ask cf-dam for a fresh one and carry on. */
const SIGN_AGAIN = new Set(['ExpiredToken', 'AccessDenied', 'SignatureDoesNotMatch', 'TokenRefreshRequired'])

/**
 * One pass: the photos this helper was handed before a stop first, then cf-dam's ready ones, a batch at a time,
 * until none are ready, the budget runs out, or the helper is stopped. Results go to cf-dam as they pile up.
 */
export async function restorePass(ctx: RestoreCtx): Promise<RestoreOutcome> {
  const { api, state, restore, progress } = ctx
  const now = ctx.now ?? (() => new Date())
  const startedMs = now().getTime()
  const keepGoing = () => !ctx.shouldStop() && now().getTime() - startedMs < ctx.budgetMs
  if (progress.id !== restore.id) Object.assign(progress, newRestoreProgress(), { id: restore.id })
  Object.assign(progress, { phase: 'restoring', destination: restore.destination, startedAt: now().toISOString(), bytesWritten: 0, speed: 0, lastError: null })
  state.restoreStarted(restore.id, restore.destination)
  const count = () => {
    const c = state.restoreCounts(restore.id)
    Object.assign(progress, { written: c.written, alreadyThere: c.already_there, beside: c.beside, failed: c.failed })
  }
  count()
  const awake = stayAwake()
  try {
    const base = await openDestination(ctx)
    // Handed out before a restart (or a stop), perhaps half written: a fresh URL each, resumed from the part file.
    for (const row of state.restorePending(restore.id)) {
      if (!keepGoing()) return 'more'
      let item: RestoreItem
      try {
        item = (await api.call<RestoreItem>('POST', '/api/agent/restore/sign', { restoreId: restore.id, assetId: row.asset_id })).body
      } catch (error) {
        // No longer this helper's to send (back to ready after hours away, say): it comes round again with `next`.
        if (error instanceof ApiError && (error.status === 404 || error.status === 409)) continue
        throw error
      }
      await one(ctx, base, item, keepGoing)
      count()
    }
    for (;;) {
      await report(ctx)
      if (!keepGoing()) return 'more'
      let next: { items: RestoreItem[]; waiting: number; done: boolean }
      try {
        next = (await api.call<typeof next>('POST', '/api/agent/restore/next', { restoreId: restore.id, limit: BATCH })).body
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.status === 409)) throw new Gone(message(error))
        throw error
      }
      progress.waiting = next.waiting
      if (next.items.length === 0) {
        progress.phase = next.done ? 'done' : 'waiting'
        if (next.done) ctx.log?.(`Get it back: ${progress.written} written, ${progress.alreadyThere} already there, ${progress.beside} beside, ${progress.failed} failed.`)
        return next.done ? 'done' : 'waiting'
      }
      progress.phase = 'restoring'
      // All of the batch remembered before the first byte: a stop part-way resumes them with fresh URLs.
      for (const item of next.items) {
        if (!state.restoreItem(restore.id, item.assetId)) state.restoreTake(restore.id, item, null)
      }
      for (const item of next.items) {
        if (!keepGoing()) return 'more'
        await one(ctx, base, item, keepGoing)
        count()
      }
    }
  } catch (error) {
    if (error instanceof Gone) {
      ctx.log?.('Get it back: cf-dam no longer runs this restore.')
      return 'gone'
    }
    if (!(error instanceof RestoreStopped)) throw error
    progress.phase = 'stopped'
    progress.lastError = error.message
    ctx.log?.('Get it back stopped:', error.message)
    await report(ctx).catch(() => {})
    await api.call('POST', '/api/agent/restore/stop', { restoreId: restore.id, error: error.message }).catch(() => {})
    return 'stopped'
  } finally {
    await report(ctx).catch(() => {})
    awake?.kill()
    progress.current = null
  }
}

/** Results not yet told to cf-dam, in batches. */
async function report(ctx: RestoreCtx): Promise<void> {
  const { api, state, restore } = ctx
  for (;;) {
    const rows = state.restoreUnreported(restore.id, 200)
    if (rows.length === 0) return
    try {
      await api.call('POST', '/api/agent/restore/done', {
        restoreId: restore.id,
        items: rows.map((r) => ({ assetId: r.asset_id, result: r.result, target: r.placed ?? r.target, ...(r.error ? { error: r.error } : {}) })),
      })
    } catch (error) {
      // The restore is over on cf-dam's side: nothing more to tell it.
      if (!(error instanceof ApiError && (error.status === 404 || error.status === 409))) throw error
    }
    state.restoreReported(restore.id, rows.map((r) => r.asset_id))
  }
}

/** One photo, to a result kept in SQLite (or left pending when the pass stops part-way). */
async function one(ctx: RestoreCtx, base: Base, item: RestoreItem, keepGoing: () => boolean): Promise<void> {
  const { state, restore, progress } = ctx
  const known = state.restoreItem(restore.id, item.assetId)
  if (known?.result) {
    // Written already (cf-dam didn't hear, or handed it out again): told again, not fetched again.
    state.restoreReportAgain(restore.id, item.assetId)
    return
  }
  const refused = targetRefusal(item.target)
  if (refused) {
    state.restoreTake(restore.id, { ...item, target: String(item.target) }, null)
    state.restoreResult(restore.id, item.assetId, 'failed', String(item.target), `Not written: ${refused}.`)
    return
  }
  const shown = item.target
  const part = `${join(base.real, ...item.target.split('/'))}${PART_SUFFIX}`
  state.restoreTake(restore.id, item, part)
  progress.current = shown
  try {
    const placed = await restoreItem(ctx, base, item, keepGoing)
    if (placed === 'stopped') return
    state.restoreResult(restore.id, item.assetId, placed.result, placed.target)
  } catch (error) {
    if (error instanceof RestoreStopped || error instanceof Gone || error instanceof Paused || error instanceof Unpaired || error instanceof LinkError) throw error
    const code = errno(error)
    if (code === 'ENOSPC' || code === 'EDQUOT') throw new RestoreStopped(`The disk holding ${restore.destination} is full.`)
    if (code === 'EROFS') throw new RestoreStopped(`${restore.destination} is read-only.`)
    if (error instanceof ApiError && error.status >= 500) throw error
    progress.lastError = `${shown}: ${message(error)}`
    ctx.log?.('Get it back failed:', progress.lastError)
    state.restoreResult(restore.id, item.assetId, 'failed', item.target, message(error))
  }
}

async function restoreItem(ctx: RestoreCtx, base: Base, item: RestoreItem, keepGoing: () => boolean): Promise<{ result: RestoreResult; target: string } | 'stopped'> {
  const parts = item.target.split('/')
  const name = parts.pop()!
  const parent = await makeFolders(base.real, parts, base.owner, item.target)
  // Whatever happened on the way, the folder it goes in is inside the destination.
  if (!inside(base.real, await realpath(parent))) throw new ItemFailed('Its folder leads outside the destination; not written.')
  const free = await (ctx.freeBytes ?? defaultFreeBytes)(parent)
  if (free < item.size + SPARE_BYTES) {
    throw new RestoreStopped(`The disk is full: ${gb(free)} free, and ${item.target} needs ${gb(item.size)} with 1 GB to spare.`)
  }
  const part = join(parent, name + PART_SUFFIX)
  let hash = await download(ctx, item, part, keepGoing)
  if (hash === 'stopped') return 'stopped'
  if (item.sha256 && hash !== item.sha256.toLowerCase()) {
    // A resumed download can join two different copies; once more from the start before giving up on it.
    await unlink(part).catch(() => {})
    hash = await download(ctx, item, part, keepGoing)
    if (hash === 'stopped') return 'stopped'
    if (hash !== item.sha256.toLowerCase()) {
      await unlink(part).catch(() => {})
      throw new ItemFailed('The bytes that came back don’t match the photo’s SHA-256; not written.')
    }
  }
  const mtime = item.mtime ? new Date(item.mtime) : null
  if (mtime && !Number.isNaN(mtime.getTime())) await utimes(part, mtime, mtime)
  if (base.owner) await lchown(part, base.owner.uid, base.owner.gid)
  const placed = await place(part, parent, name, item.size, hash, base.owner, mtime)
  return { result: placed.result, target: [...parts, placed.name].join('/') }
}

/** `name (restored).ext`, `name (restored 2).ext`… */
export function besideName(name: string, n: number): string {
  const ext = extname(name)
  const stem = ext && ext !== name ? name.slice(0, -ext.length) : name
  const tail = ext && ext !== name ? ext : ''
  return `${stem} (restored${n > 1 ? ` ${n}` : ''})${tail}`
}

/** Link errors meaning this disk can't hard-link (some SMB shares, exFAT): copy instead, still never over a file. */
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EMLINK'])

/**
 * The part file takes its name without ever replacing a file: a link (or a copy that refuses an existing name). A name
 * taken by the same bytes is "already there"; by anything else, the next free beside name.
 */
async function place(part: string, dir: string, name: string, size: number, hash: string, owner: Base['owner'], mtime: Date | null): Promise<{ result: RestoreResult; name: string }> {
  let copy = false
  for (let n = 0; n <= 100; n++) {
    const candidate = n === 0 ? name : besideName(name, n)
    const path = join(dir, candidate)
    try {
      if (copy) {
        await copyFile(part, path, constants.COPYFILE_EXCL)
        if (mtime && !Number.isNaN(mtime.getTime())) await utimes(path, mtime, mtime)
        if (owner) await lchown(path, owner.uid, owner.gid)
      } else {
        await link(part, path)
      }
      await unlink(part).catch(() => {})
      return { result: n === 0 ? 'written' : 'beside', name: candidate }
    } catch (error) {
      const code = errno(error)
      if (!copy && code && NO_LINKS.has(code)) {
        copy = true
        n--
        continue
      }
      if (code !== 'EEXIST') throw error
      if (await sameBytes(path, size, hash)) {
        await unlink(part).catch(() => {})
        return { result: n === 0 ? 'already_there' : 'beside', name: candidate }
      }
    }
  }
  throw new ItemFailed('A hundred files already have its name and "(restored)" names; not written.')
}

/** A regular file (not a link) of this size and SHA-256. */
async function sameBytes(path: string, size: number, hash: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null)
  if (!info?.isFile() || info.size !== size) return false
  return (await sha256File(path).catch(() => null)) === hash
}

/** What the part file already holds, hashed; anything there that isn't a plain file, or too long, is removed. */
async function partSoFar(part: string, size: number): Promise<{ have: number; hash: Hash }> {
  const info = await lstat(part).catch(() => null)
  if (info && (!info.isFile() || info.size > size)) await unlink(part)
  if (!info?.isFile() || info.size > size || info.size === 0) return { have: 0, hash: createHash('sha256') }
  const hash = createHash('sha256')
  const handle = await open(part, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    for await (const chunk of handle.createReadStream({ highWaterMark: 4 * 1024 * 1024, autoClose: false })) hash.update(chunk as Buffer)
  } finally {
    await handle.close()
  }
  return { have: info.size, hash }
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  for (let at = 0; at < chunk.byteLength; ) at += (await handle.write(chunk, at, chunk.byteLength - at)).bytesWritten
}

/**
 * Fetch a photo into its part file, from where the part file ends. A cut line or a busy archive is tried again with
 * a wait; an expired URL is signed again; both resume with Range. Returns the SHA-256 of all of it, or 'stopped'
 * when the pass is told to stop (the part file stays, to be resumed).
 */
async function download(ctx: RestoreCtx, item: RestoreItem, part: string, keepGoing: () => boolean): Promise<string | 'stopped'> {
  const { api, restore, progress } = ctx
  const fetchImpl = ctx.fetchImpl ?? fetch
  let request = { url: item.url, auth: item.auth }
  let { have, hash } = await partSoFar(part, item.size)
  let tries = 0
  let signings = 0
  let delay = ctx.retryDelayMs ?? 2000
  const wait = async (why: string) => {
    if (++tries > TRIES) throw new LinkError(`Fetching ${item.target}: ${why}`)
    await sleep(delay)
    delay = Math.min(delay * 2, 60_000)
  }
  for (;;) {
    if (have === item.size) return hash.digest('hex')
    if (!keepGoing()) return 'stopped'
    const headers: Record<string, string> = {}
    const url = request.url.startsWith('/') ? `${api.baseUrl}${request.url}` : request.url
    if (request.auth && api.apiKey) Object.assign(headers, { Authorization: `Bearer ${api.apiKey}`, Origin: api.baseUrl })
    if (have > 0) headers.Range = `bytes=${have}-`
    const controller = new AbortController()
    let res: Response
    try {
      res = await fetchImpl(url, { headers, signal: controller.signal })
    } catch (error) {
      await wait(message(error))
      continue
    }
    if (res.status === 200 || res.status === 206) {
      let start = 0
      if (res.status === 206) {
        start = Number(/^bytes (\d+)-/.exec(res.headers.get('Content-Range') ?? '')?.[1] ?? NaN)
        if (start !== have) {
          controller.abort()
          throw new ItemFailed(`The archive sent bytes from ${res.headers.get('Content-Range') ?? 'somewhere else'}, not from ${have}.`)
        }
      } else if (have > 0) {
        // Sent whole after all: start the part file again.
        have = 0
        hash = createHash('sha256')
      }
      const handle = await open(part, constants.O_WRONLY | constants.O_CREAT | (start === 0 ? constants.O_TRUNC : constants.O_APPEND) | (constants.O_NOFOLLOW ?? 0), 0o644)
      let stopped = false
      try {
        if (!res.body) throw new Error('No body')
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          if (have + chunk.byteLength > item.size) {
            controller.abort()
            await handle.close().catch(() => {})
            await unlink(part).catch(() => {})
            throw new ItemFailed(`The archive sent more than its ${item.size} bytes; not written.`)
          }
          hash.update(chunk)
          await writeAll(handle, chunk)
          have += chunk.byteLength
          progress.bytesWritten += chunk.byteLength
          progress.speed = Math.round(progress.bytesWritten / Math.max(1, (Date.now() - Date.parse(progress.startedAt ?? new Date().toISOString())) / 1000))
          if (!keepGoing()) {
            stopped = true
            controller.abort()
            break
          }
        }
      } catch (error) {
        if (error instanceof ItemFailed) throw error
        const code = errno(error)
        if (code === 'ENOSPC' || code === 'EDQUOT' || code === 'EROFS' || code === 'EACCES' || code === 'EPERM') throw error
        // Cut part-way: what arrived stays, the rest is asked for with Range.
        await handle.close().catch(() => {})
        if (have < item.size) await wait(message(error))
        continue
      } finally {
        await handle.close().catch(() => {})
      }
      if (stopped) return 'stopped'
      if (have < item.size) await wait(`only ${have} of ${item.size} bytes came`)
      continue
    }
    const text = await res.text().catch(() => '')
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1]
    if (res.status >= 500 || res.status === 429 || (code && PASSING.has(code))) {
      await wait(code ?? `HTTP ${res.status}`)
      continue
    }
    if (!request.auth && (res.status === 400 || res.status === 403) && code && SIGN_AGAIN.has(code) && signings < SIGNINGS) {
      signings++
      try {
        const fresh = (await api.call<RestoreItem>('POST', '/api/agent/restore/sign', { restoreId: restore.id, assetId: item.assetId })).body
        request = { url: fresh.url, auth: fresh.auth }
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.status === 409)) throw new Gone(message(error))
        throw error
      }
      continue
    }
    // Through cf-dam: this photo isn't this helper's to fetch any more (the restore was cancelled).
    if (request.auth && res.status === 404) throw new Gone(`${item.target}: cf-dam no longer sends it.`)
    if (res.status === 416) {
      // The part file doesn't fit what the archive holds: start it again, once.
      await unlink(part).catch(() => {})
      have = 0
      hash = createHash('sha256')
      await wait('HTTP 416')
      continue
    }
    throw new ItemFailed(`The archive refused it: ${code ?? `HTTP ${res.status}`}.`)
  }
}

/**
 * Restores cf-dam no longer names (done, cancelled, stopped): their leftover part files removed and forgotten. Only
 * our own part files go: a name ending in .cf-dam-part that is a plain file, or a link (removing a link never
 * touches what it points to).
 */
export async function tidyRestores(state: State, keep: string | null, log?: (...args: unknown[]) => void): Promise<number> {
  let removed = 0
  for (const r of state.restores()) {
    if (r.id === keep) continue
    for (const part of state.restoreForget(r.id)) {
      if (!part.endsWith(PART_SUFFIX)) continue
      const info = await lstat(part).catch(() => null)
      if (!info || info.isDirectory()) continue
      if (await unlink(part).then(() => true, () => false)) removed++
    }
  }
  if (removed > 0) log?.(`Get it back: removed ${removed} unfinished files.`)
  return removed
}
