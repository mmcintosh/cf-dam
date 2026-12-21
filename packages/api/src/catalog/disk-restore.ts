/**
 * Get it back (plans/PLAN-GET-IT-BACK-v2.md in cf-dam-docs): a helper writes a folder, or everything another helper
 * had, back onto a disk, each file at its path below the folder it was indexed from. Only photos whose file isn't on
 * the helper now come back, from the archive's own copies.
 *
 * Which copy (section 3): only copies in a bucket, never a NAS (a missing NAS file is exactly what is being
 * restored), and not copies the storage check found missing or changed. R2 first (no egress fee), then warm S3, then
 * a thawed copy, then a cold one, which is thawed first.
 *
 * The page asks for a restore; the sweep builds its item list a few thousand photos a run (target paths and name
 * clashes are settled then), thaws cold copies (the work queue helps), and notices thawed ones. The helper takes ready
 * items a few at a time (catalog/disk-restore-agent.ts), downloads, checks and writes them, and reports back.
 */
import type { DamBindings } from '../env'
import { randomId } from '../lib/crypto'
import { nowIso } from '../lib/time'
import { getConnection, providerFor, type Connection } from '../storage/connections'
import { ARCHIVE_CLASSES, type StorageProvider } from '../storage/types'
import { AgentError, cleanAgentPath, getSource, listRoots, within, type SourceRow } from './agents'
import { SOUND } from './archive'
import { DOWNLOAD_GB, RESTORE_PRICES, STANDARD_GB_MONTH } from './job-storage'
import { baseNames, deepest, dirOf, folderName, foldTarget, groupOf, keyRanges, numbered, outermost, targetBelow, versionAtLeast } from './restore-paths'
import { nudge } from './work'

/** Helpers older than this can't write files back. */
export const RESTORE_HELPER_VERSION = '0.2.0'
export const DISK_RESTORE_TIERS = ['Bulk', 'Standard'] as const
export type DiskRestoreTier = (typeof DISK_RESTORE_TIERS)[number]
/**
 * What comes back: some folders, or everything. With everything, `names` holds the folders that take another name in
 * the destination so two with the same name don't merge (restore-paths.ts baseNames), fixed when the restore starts.
 * `offline` holds the indexed folders the helper couldn't reach when it started (a dead or unplugged disk): their
 * photos come back too, though cf-dam still counts them as on the helper.
 */
export type Scope = ({ folders: string[] } | { everything: true; names?: Record<string, string> }) & { offline?: string[] }

/** Item states that still have work to do; a restore with none left is done. */
const OPEN_STATES = "('waiting', 'thawing', 'ready', 'sending')"
const COLD_LIST = `(${[...ARCHIVE_CLASSES].map((c) => `'${c}'`).join(', ')})`
/** S3 retrieval, USD a GB, for warm classes that charge one (AWS list prices, us-east-1). */
const WARM_RETRIEVAL_GB: Record<string, number> = { STANDARD_IA: 0.01, ONEZONE_IA: 0.01, GLACIER_IR: 0.03 }
/** When the helper's speed isn't known, days are sized on this (bytes a second, about 16 Mbit/s): too long costs little. */
const ASSUMED_SPEED = 2_000_000
const GB = 1024 ** 3
const DAY_MS = 86_400_000
/** Building: NAS rows read per page. */
const BUILD_PAGE = 500
/** A thaw ask is given up after this many failures. */
const MAX_ASKS = 3
/** A claimed ask not finished in this long is taken again. */
const ASK_LEASE_MS = 10 * 60_000
/** An item handed to the helper and not reported in this long goes back to ready. */
export const SENDING_STALE_MS = 3 * 60 * 60_000
/** A thawed copy expiring within this long is too late to send: it is expired. */
export const EXPIRY_MARGIN_MS = 60 * 60_000
/** Thaw asks per sweep run (the work queue does the rest). */
const ASKS_PER_RUN = 20

export class RestoreError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
    readonly code = 'invalid_request',
  ) {
    super(message)
  }
}

export interface DiskRestoreRow {
  id: string
  from_source_id: string
  to_source_id: string
  destination: string
  scope: string
  tier: DiskRestoreTier
  days: number
  status: 'building' | 'running' | 'done' | 'cancelled' | 'stopped'
  error: string | null
  totals: string | null
  build_cursor: string | null
  requested_by: string | null
  created_at: string
  finished_at: string | null
}

const parse = <T>(value: string | null | undefined, fallback: T): T => {
  try {
    return value ? (JSON.parse(value) as T) : fallback
  } catch {
    return fallback
  }
}

// ── Scope and copies ─────────────────────────────────────────────────────────

/** The scope a person sent: some folders (at most 1,000), or everything. */
export function parseScope(body: Record<string, unknown>): Scope {
  if (body.everything === true) {
    if (body.folders !== undefined && !(Array.isArray(body.folders) && body.folders.length === 0)) throw new RestoreError('Send folders or everything, not both.')
    return { everything: true }
  }
  const folders = body.folders
  if (!Array.isArray(folders) || folders.length === 0 || folders.length > 1000) throw new RestoreError('folders is a list of 1 to 1,000 folders, or send everything: true.')
  try {
    return { folders: outermost(folders.map(cleanAgentPath)) }
  } catch (error) {
    if (error instanceof AgentError) throw new RestoreError(error.message)
    throw error
  }
}

export function parseTier(value: unknown): DiskRestoreTier {
  if (!(DISK_RESTORE_TIERS as readonly unknown[]).includes(value)) throw new RestoreError('tier is Bulk or Standard.')
  return value as DiskRestoreTier
}

/**
 * SQL for the photos a scope covers on the from helper's connection (`n`): not on it now, or in a folder it can't
 * reach (`offlineParam`, bound to `offlineRangesOf`), and not deleted.
 */
function wantedSql(scope: Scope, param: string, offlineParam?: string): string {
  const inRanges = (p: string) => `EXISTS (SELECT 1 FROM json_each(${p}) f WHERE n.key >= json_extract(f.value, '$[0]') AND n.key < json_extract(f.value, '$[1]'))`
  const inScope = 'folders' in scope ? `AND ${inRanges(param)}` : ''
  // Always written when bound (an empty list matches nothing): a value bound and not used is an error in D1.
  const there = offlineParam ? `(n.state != 'present' OR ${inRanges(offlineParam)})` : "n.state != 'present'"
  return `FROM asset_locations n JOIN assets a ON a.id = n.asset_id AND a.deleted_at IS NULL
          WHERE n.connection_id = ?1 AND n.storage_class = 'NAS' AND ${there} ${inScope}`
}
const rangesOf = (scope: Scope) => ('folders' in scope ? JSON.stringify(keyRanges(scope.folders)) : null)
const offlineRangesOf = (scope: Scope) => JSON.stringify(keyRanges(scope.offline ?? []))

/** The helper's indexed folders it can't reach now: their photos can come back though cf-dam counts them as there. */
async function offlineRoots(db: D1Database, sourceId: string): Promise<string[]> {
  return (await listRoots(db, sourceId)).filter((r) => r.offline_since).map((r) => r.path)
}

/** Of the folders the helper can't reach, those a scope touches (a chosen folder inside one, or one inside it). */
export function offlineInScope(scope: Scope, offline: readonly string[]): string[] {
  if ('everything' in scope) return [...offline]
  return offline.filter((root) => scope.folders.some((f) => within(f, root) || within(root, f)))
}

/**
 * How good a copy is to come back from, lowest first: R2 (no egress fee), warm S3, warm S3 with a retrieval fee, a
 * thawed copy, then a cold one (Glacier Flexible before Deep Archive). The same order as `copyRank` below.
 */
const RANK_SQL = `CASE WHEN c.provider = 'r2-binding' THEN 0
  WHEN l.storage_class IN ${COLD_LIST} THEN CASE WHEN l.state = 'restored' AND l.restore_expires_at > ?3 THEN 4 WHEN l.storage_class = 'GLACIER' THEN 5 ELSE 6 END
  WHEN l.storage_class = 'GLACIER_IR' THEN 3
  WHEN l.storage_class IN ('STANDARD_IA', 'ONEZONE_IA') THEN 2
  ELSE 1 END`
/** A bucket copy that can come back: not on a NAS, there, and not found missing or changed by the storage check. */
const COPY_SQL = `c.provider != 'nas' AND l.storage_class != 'NAS' AND l.state NOT IN ('pending', 'gone') AND ${SOUND}`

export interface CopyRow {
  connection_id: string
  provider: string
  key: string
  size: number | null
  storage_class: string
  state: string
  restore_expires_at: string | null
  quick_hash: string | null
  check_result: string | null
}

export function copyRank(c: CopyRow, now: string): number {
  if (c.provider === 'r2-binding') return 0
  if (ARCHIVE_CLASSES.has(c.storage_class)) return c.state === 'restored' && (c.restore_expires_at ?? '') > now ? 4 : c.storage_class === 'GLACIER' ? 5 : 6
  if (c.storage_class === 'GLACIER_IR') return 3
  if (c.storage_class === 'STANDARD_IA' || c.storage_class === 'ONEZONE_IA') return 2
  return 1
}

/** The copy a photo comes back from, of its copies: never a NAS, never one the check found missing or changed. */
export function bestCopy(copies: CopyRow[], now: string): CopyRow | null {
  const usable = copies.filter(
    (c) => c.provider !== 'nas' && c.storage_class !== 'NAS' && c.state !== 'pending' && c.state !== 'gone' && c.check_result !== 'missing' && c.check_result !== 'changed',
  )
  return usable.sort((a, b) => copyRank(a, now) - copyRank(b, now) || a.connection_id.localeCompare(b.connection_id))[0] ?? null
}

// ── Folders ──────────────────────────────────────────────────────────────────

export const MAX_FOLDERS = 5000

interface FolderGroup {
  path: string
  label: string | null
  indexed: boolean
  /** Since when the helper can't reach this folder; null when it can (or it is no longer indexed). */
  offlineSince: string | null
  folders: { path: string; missing: number; bytes: number }[]
}

/** What a folder no longer indexed is grouped under: the folders the helper offers, and drives it reported. */
const anchorsOf = (source: SourceRow) => [...parse<string[]>(source.folders, []), ...parse<{ path: string }[]>(source.volumes, []).map((v) => v.path)]

/**
 * Every folder of the helper holding photos whose file isn't on it now, with how many are directly in it (the page
 * adds up subtrees), grouped by the folder they are indexed from. Folders no longer indexed (a removed folder's photos
 * were marked missing) come grouped by their top folder, `indexed: false`. A folder the helper can't reach counts
 * all its photos, with `offlineSince` set: the disk may be dead, or only unplugged.
 */
export async function restoreFolders(db: D1Database, sourceId: string): Promise<{ roots: FolderGroup[]; truncated: boolean }> {
  const source = await getSource(db, sourceId)
  if (!source) throw new RestoreError('No such helper.', 404, 'not_found')
  const roots = await listRoots(db, source.id)
  const scope: Scope = { everything: true, offline: roots.filter((r) => r.offline_since).map((r) => r.path) }
  const { results } = await db
    .prepare(
      // rtrim(key, key without its slashes) cuts the file name off: what is left ends at the last '/'.
      `SELECT rtrim(n.key, replace(n.key, '/', '')) AS dir, COUNT(*) AS missing, SUM(COALESCE(n.size, 0)) AS bytes
       ${wantedSql(scope, '?2', '?3')} GROUP BY dir ORDER BY dir LIMIT ?2`,
    )
    .bind(source.connection_id, MAX_FOLDERS + 1, offlineRangesOf(scope))
    .all<{ dir: string; missing: number; bytes: number }>()
  const truncated = results.length > MAX_FOLDERS
  const groups = new Map<string, FolderGroup>(roots.map((r) => [r.path, { path: r.path, label: r.label, indexed: true, offlineSince: r.offline_since, folders: [] }]))
  const rootPaths = roots.map((r) => r.path)
  const anchors = anchorsOf(source)
  for (const row of results.slice(0, MAX_FOLDERS)) {
    const dir = dirOf(`${row.dir}x`)
    const root = rootPaths.filter((r) => within(dir, r)).sort((a, b) => b.length - a.length)[0]
    const groupPath = root ?? groupOf(dir, anchors)
    let group = groups.get(groupPath)
    if (!group) groups.set(groupPath, (group = { path: groupPath, label: null, indexed: false, offlineSince: null, folders: [] }))
    group.folders.push({ path: dir, missing: row.missing, bytes: row.bytes })
  }
  const all = [...groups.values()].sort((a, b) => Number(b.indexed) - Number(a.indexed) || a.path.localeCompare(b.path))
  return { roots: all, truncated }
}

// ── Estimate ─────────────────────────────────────────────────────────────────

export interface DiskRestoreEstimate {
  photos: number
  bytes: number
  noCopy: number
  sources: {
    r2: { photos: number; bytes: number }
    warm: { photos: number; bytes: number; retrieval: number }
    cold: { photos: number; bytes: number; retrieval: number; keeping: number }
  }
  downloading: number
  hours: [number, number]
  downloadHours: number | null
  days: number
  /** Folders the helper can't reach whose photos are counted: if a disk is only unplugged, plugging it in is free. */
  offline: string[]
}

/** The helper's measured speed, bytes a second: its archive's last pass (status.archive.speed), if it has one. */
export function speedOf(source: Pick<SourceRow, 'status'> | null): number | null {
  const speed = parse<{ archive?: { speed?: unknown } }>(source?.status, {}).archive?.speed
  return typeof speed === 'number' && speed > 0 ? speed : null
}

/**
 * How long thawed copies are kept: the longest thaw, plus the download at the helper's speed, plus two days; at least
 * three. A copy that expires before it is downloaded has to be thawed (and paid for) again.
 */
export function thawDays(maxThawHours: number, bytes: number, speed: number | null): number {
  const downloadDays = bytes / (speed ?? ASSUMED_SPEED) / 86_400
  return Math.max(3, Math.ceil(maxThawHours / 24 + downloadDays) + 2)
}

/** Cost and time before starting, counted in SQL without building the item list. Money in USD. */
export async function estimateDiskRestore(db: D1Database, from: SourceRow, scope: Scope, tier: DiskRestoreTier, to: SourceRow | null): Promise<DiskRestoreEstimate> {
  const now = nowIso()
  scope.offline ??= offlineInScope(scope, await offlineRoots(db, from.id))
  const { results } = await db
    .prepare(
      `WITH wanted AS (SELECT n.asset_id ${wantedSql(scope, '?2', '?4')}),
       copies AS (
         SELECT w.asset_id, l.storage_class, COALESCE(l.size, a.size, 0) AS size, ${RANK_SQL} AS rank,
           ROW_NUMBER() OVER (PARTITION BY w.asset_id ORDER BY ${RANK_SQL}, l.connection_id) AS n
         FROM wanted w JOIN assets a ON a.id = w.asset_id JOIN asset_locations l ON l.asset_id = w.asset_id
         JOIN storage_connections c ON c.id = l.connection_id WHERE ${COPY_SQL})
       SELECT COALESCE(b.rank, -1) AS rank, b.storage_class, COUNT(*) AS photos, SUM(COALESCE(b.size, 0)) AS bytes
       FROM wanted w LEFT JOIN copies b ON b.asset_id = w.asset_id AND b.n = 1 GROUP BY 1, 2`,
    )
    .bind(from.connection_id, rangesOf(scope), now, offlineRangesOf(scope))
    .all<{ rank: number; storage_class: string | null; photos: number; bytes: number }>()

  const e: DiskRestoreEstimate = {
    photos: 0,
    bytes: 0,
    noCopy: 0,
    sources: { r2: { photos: 0, bytes: 0 }, warm: { photos: 0, bytes: 0, retrieval: 0 }, cold: { photos: 0, bytes: 0, retrieval: 0, keeping: 0 } },
    downloading: 0,
    hours: [0, 0],
    downloadHours: null,
    days: 3,
    offline: [...scope.offline],
  }
  let thawing = false
  for (const r of results) {
    if (r.rank < 0) {
      e.noCopy += r.photos
      continue
    }
    e.photos += r.photos
    e.bytes += r.bytes
    const gb = r.bytes / GB
    if (r.rank === 0) {
      e.sources.r2.photos += r.photos
      e.sources.r2.bytes += r.bytes
    } else if (r.rank <= 3) {
      e.sources.warm.photos += r.photos
      e.sources.warm.bytes += r.bytes
      e.sources.warm.retrieval += gb * (WARM_RETRIEVAL_GB[r.storage_class ?? ''] ?? 0)
    } else {
      e.sources.cold.photos += r.photos
      e.sources.cold.bytes += r.bytes
      // A copy thawed already costs nothing more to ask for: it is only kept longer.
      if (r.rank >= 5) {
        const price = RESTORE_PRICES[r.storage_class as keyof typeof RESTORE_PRICES][tier]
        e.sources.cold.retrieval += gb * price.gb + (r.photos * price.thousand) / 1000
        e.hours = thawing ? [Math.min(e.hours[0], price.hours[0]), Math.max(e.hours[1], price.hours[1])] : [price.hours[0], price.hours[1]]
        thawing = true
      }
    }
  }
  // The helper that would write: its speed says how long the download takes. Not known: the page says it depends.
  const speed = speedOf(to)
  const downloaded = e.sources.warm.bytes + e.sources.cold.bytes
  e.downloading = (downloaded / GB) * DOWNLOAD_GB
  e.downloadHours = speed ? e.bytes / speed / 3600 : null
  e.days = thawDays(e.hours[1], e.bytes, speed)
  e.sources.cold.keeping = (e.sources.cold.bytes / GB) * STANDARD_GB_MONTH * (e.days / 30)
  return e
}

// ── Starting ─────────────────────────────────────────────────────────────────

/** A helper's writable folders, as it reported them. */
export const writableOf = (source: Pick<SourceRow, 'writable'>) => parse<string[]>(source.writable, [])

/** Start a restore: checked, its days sized, and left for the sweep to build. */
export async function startDiskRestore(db: D1Database, input: Record<string, unknown>, actorId: string | null): Promise<{ id: string; estimate: DiskRestoreEstimate }> {
  const from = typeof input.from === 'string' ? await getSource(db, input.from) : null
  if (!from) throw new RestoreError('from must be a helper.', 400)
  const to = typeof input.to === 'string' ? await getSource(db, input.to) : null
  if (!to || to.revoked_at) throw new RestoreError('to must be a connected helper.', 400)
  if (!versionAtLeast(to.version, RESTORE_HELPER_VERSION)) {
    throw new RestoreError(`${to.name} needs helper version ${RESTORE_HELPER_VERSION} or later to write files back; it has ${to.version ?? 'an unknown version'}.`, 400, 'helper_too_old')
  }
  let destination: string
  try {
    // A new folder below one it can write to is fine (the helper makes it); empty parts are not.
    if (typeof input.destination === 'string' && /\/\//.test(input.destination.replace(/\/+$/, ''))) throw new AgentError('Paths may not have empty parts.')
    destination = cleanAgentPath(input.destination)
  } catch (error) {
    if (error instanceof AgentError) throw new RestoreError(`destination: ${error.message}`, 400, 'not_writable')
    throw error
  }
  if (!writableOf(to).some((w) => within(destination, w))) throw new RestoreError(`${to.name} can't write to ${destination}: choose one of the folders it can write to.`, 400, 'not_writable')
  const scope = parseScope(input)
  const tier = parseTier(input.tier)
  // Fixed now, with the restore: a disk plugged back in while the list is built changes nothing in it.
  const estimate = await estimateDiskRestore(db, from, scope, tier, to)
  if (scope.offline?.length === 0) delete scope.offline
  if ('everything' in scope) {
    const names = await everythingNames(db, from)
    if (Object.keys(names).length > 0) scope.names = names
  }
  if (estimate.photos + estimate.noCopy === 0) throw new RestoreError('Nothing to get back there: every photo in it is on the helper.', 400, 'nothing_to_restore')

  const id = randomId()
  // One at a time per helper, checked in the insert itself, so two people starting at once can't both.
  const inserted = await db
    .prepare(
      `INSERT INTO disk_restores (id, from_source_id, to_source_id, destination, scope, tier, days, status, requested_by, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 'building', ?, ? WHERE NOT EXISTS (SELECT 1 FROM disk_restores WHERE to_source_id = ? AND status IN ('building', 'running'))`,
    )
    .bind(id, from.id, to.id, destination, JSON.stringify(scope), tier, estimate.days, actorId, nowIso(), to.id)
    .run()
  if (inserted.meta.changes !== 1) throw new RestoreError(`${to.name} is already getting photos back. Wait for it to finish, or cancel it.`, 409, 'busy')
  return { id, estimate }
}

/**
 * For everything: the folders whose name changes in the destination, among the helper's roots and the top folders of
 * photos no longer under any root (the groups `restoreFolders` lists).
 */
async function everythingNames(db: D1Database, source: SourceRow): Promise<Record<string, string>> {
  const roots = (await listRoots(db, source.id)).map((r) => r.path)
  const { results } = await db
    .prepare(
      `SELECT DISTINCT rtrim(n.key, replace(n.key, '/', '')) AS dir ${wantedSql({ everything: true }, '?2')}
       AND NOT EXISTS (SELECT 1 FROM json_each(?2) f WHERE n.key >= json_extract(f.value, '$[0]') AND n.key < json_extract(f.value, '$[1]'))`,
    )
    .bind(source.connection_id, JSON.stringify(keyRanges(roots)))
    .all<{ dir: string }>()
  const anchors = anchorsOf(source)
  return Object.fromEntries(baseNames([...roots, ...results.map((r) => groupOf(dirOf(`${r.dir}x`), anchors))]))
}

// ── Building the item list ───────────────────────────────────────────────────

interface PageRow {
  asset_id: string
  nas_key: string
  nas_mtime: string | null
  nas_hash: string | null
  sha256: string | null
  sha256_verified: number
  asset_hash: string | null
  asset_size: number | null
}

interface NewItem {
  a: string
  c: string | null
  k: string | null
  s: number | null
  h: string | null
  t: string | null
  f: string | null
  m: string | null
  st: string
  e: string | null
  u: string | null
}

/**
 * Whether the photo's SHA-256 describes this copy: the copy is the file as the photo is now (same fingerprint and
 * size, which archiving records with the SHA-256), or, for a copy with no fingerprint, the SHA-256 was proved by
 * reading it back. Otherwise the helper checks the size, and the bucket its own checksum.
 */
function shaFor(photo: PageRow, copy: CopyRow): string | null {
  if (!photo.sha256 || copy.size === null || copy.size !== photo.asset_size) return null
  if (copy.quick_hash) return copy.quick_hash === photo.asset_hash ? photo.sha256 : null
  return photo.sha256_verified === 1 ? photo.sha256 : null
}

/** What one photo becomes in the list (its target name is settled after, against the others). */
function itemOf(photo: PageRow, copies: CopyRow[], base: { path: string; name: string | null } | null, needUntil: string, now: string): NewItem {
  const target = base ? targetBelow(photo.nas_key, base.path, base.name) : null
  const item: NewItem = { a: photo.asset_id, c: null, k: null, s: null, h: null, t: target, f: target ? foldTarget(target) : null, m: null, st: 'no_copy', e: null, u: null }
  if (!target) return { ...item, st: 'failed', e: "This photo's path can't be written safely below the destination." }
  const copy = bestCopy(copies, now)
  if (!copy) return item
  const rank = copyRank(copy, now)
  const thawed = rank === 4 && (copy.restore_expires_at ?? '') > needUntil
  // The file's date as the helper saw it, when the copy is that file (archiving labels the copy with the same date).
  const sameFile = !copy.quick_hash || copy.quick_hash === photo.nas_hash
  return {
    ...item,
    c: copy.connection_id,
    k: copy.key,
    s: copy.size,
    h: shaFor(photo, copy),
    m: sameFile ? photo.nas_mtime : null,
    // R2 and warm S3 now; a thawed copy that lasts long enough now; anything else is thawed (or thawed for longer) first.
    st: rank <= 3 || thawed ? 'ready' : 'waiting',
    u: thawed ? copy.restore_expires_at : null,
  }
}

/** Settle name clashes (after case folding and NFC) against the restore's items and each other: 'name (2).ext'. */
async function settleClashes(db: D1Database, restoreId: string, items: NewItem[]): Promise<void> {
  const named = items.filter((i) => i.f !== null)
  if (named.length === 0) return
  const takenIn = async (folds: string[]) => {
    const found = new Set<string>()
    for (let i = 0; i < folds.length; i += 400) {
      const { results } = await db
        .prepare('SELECT target_fold FROM disk_restore_items WHERE restore_id = ? AND target_fold IN (SELECT value FROM json_each(?))')
        .bind(restoreId, JSON.stringify(folds.slice(i, i + 400)))
        .all<{ target_fold: string }>()
      for (const r of results) found.add(r.target_fold)
    }
    return found
  }
  const taken = await takenIn([...new Set(named.map((i) => i.f!))])
  const clashing: NewItem[] = []
  for (const item of named) {
    if (taken.has(item.f!)) clashing.push(item)
    else taken.add(item.f!)
  }
  // Each clash tries the next names, a few at a time, until one is free here and in the restore.
  for (let from = 2; clashing.length > 0; from += 10) {
    const candidates = clashing.flatMap((item) => Array.from({ length: 10 }, (_, n) => foldTarget(numbered(item.t!, from + n))))
    const inDb = await takenIn([...new Set(candidates)])
    const left: NewItem[] = []
    for (const item of clashing) {
      const free = Array.from({ length: 10 }, (_, n) => numbered(item.t!, from + n)).find((t) => !taken.has(foldTarget(t)) && !inDb.has(foldTarget(t)))
      if (free === undefined) left.push(item)
      else {
        Object.assign(item, { t: free, f: foldTarget(free) })
        taken.add(item.f!)
      }
    }
    clashing.splice(0, clashing.length, ...left)
    if (from > 10_000) throw new Error('Too many photos would land on one name.')
  }
}

/**
 * The sweep: carry on building the oldest restore's item list, a page of photos at a time, while the run's slice
 * allows. Each page goes in with the cursor that says so, and only if the cursor is still where this run found it, so
 * two overlapping runs can't add a page twice. Returns how many photos were added.
 */
export async function buildStep(db: D1Database, more: () => boolean): Promise<number> {
  const restore = await db.prepare("SELECT * FROM disk_restores WHERE status = 'building' ORDER BY created_at LIMIT 1").first<DiskRestoreRow>()
  if (!restore) return 0
  const from = await getSource(db, restore.from_source_id)
  if (!from) return 0
  const scope = parse<Scope>(restore.scope, { everything: true })
  const rootPaths = 'everything' in scope ? (await listRoots(db, from.id)).map((r) => r.path) : []
  const anchors = anchorsOf(from)
  const names = 'folders' in scope ? baseNames(scope.folders) : new Map(Object.entries(scope.names ?? {}))
  const baseOf = (key: string) => {
    const path = 'folders' in scope ? deepest(key, scope.folders) : (deepest(key, rootPaths) ?? groupOf(dirOf(key), anchors))
    return path === null ? null : { path, name: names.get(path) ?? folderName(path) }
  }
  let cursor = restore.build_cursor
  let added = 0
  while (more()) {
    const [afterKey, afterId] = parse<[string, string]>(cursor, ['', ''])
    const now = nowIso()
    const needUntil = new Date(Date.now() + restore.days * DAY_MS).toISOString()
    const { results: page } = await db
      .prepare(
        `SELECT n.asset_id, n.key AS nas_key, n.mtime AS nas_mtime, n.quick_hash AS nas_hash,
           a.sha256, a.sha256_verified, a.quick_hash AS asset_hash, a.size AS asset_size ${wantedSql(scope, '?2', '?6')}
           AND (n.key > ?3 OR (n.key = ?3 AND n.asset_id > ?4)) ORDER BY n.key, n.asset_id LIMIT ?5`,
      )
      .bind(from.connection_id, rangesOf(scope), afterKey, afterId, BUILD_PAGE, offlineRangesOf(scope))
      .all<PageRow>()
    const copies = new Map<string, CopyRow[]>()
    if (page.length > 0) {
      const { results } = await db
        .prepare(
          `SELECT l.asset_id, l.connection_id, c.provider, l.key, l.size, l.storage_class, l.state, l.restore_expires_at, l.quick_hash, l.check_result
           FROM asset_locations l JOIN storage_connections c ON c.id = l.connection_id
           WHERE l.asset_id IN (SELECT value FROM json_each(?)) AND c.provider != 'nas' AND l.storage_class != 'NAS'`,
        )
        .bind(JSON.stringify(page.map((p) => p.asset_id)))
        .all<CopyRow & { asset_id: string }>()
      for (const c of results) copies.set(c.asset_id, [...(copies.get(c.asset_id) ?? []), c])
    }
    const items = page.map((p) => itemOf(p, copies.get(p.asset_id) ?? [], baseOf(p.nas_key), needUntil, now))
    await settleClashes(db, restore.id, items)

    const last = page.at(-1)
    const next = last ? JSON.stringify([last.nas_key, last.asset_id]) : cursor
    const finished = page.length < BUILD_PAGE
    const statements: D1PreparedStatement[] = []
    for (let i = 0; i < items.length; i += 100) {
      statements.push(
        db
          .prepare(
            `INSERT INTO disk_restore_items (restore_id, asset_id, connection_id, key, size, sha256, target, target_fold, mtime, state, error, thaw_until, updated_at)
             SELECT ?1, json_extract(j.value, '$.a'), json_extract(j.value, '$.c'), json_extract(j.value, '$.k'), json_extract(j.value, '$.s'),
               json_extract(j.value, '$.h'), json_extract(j.value, '$.t'), json_extract(j.value, '$.f'), json_extract(j.value, '$.m'),
               json_extract(j.value, '$.st'), json_extract(j.value, '$.e'), json_extract(j.value, '$.u'), ?2
             FROM json_each(?3) j WHERE EXISTS (SELECT 1 FROM disk_restores WHERE id = ?1 AND status = 'building' AND build_cursor IS ?4)`,
          )
          .bind(restore.id, now, JSON.stringify(items.slice(i, i + 100)), cursor),
      )
    }
    statements.push(
      finished
        ? db
            .prepare(
              `UPDATE disk_restores SET build_cursor = ?3, status = 'running',
                 totals = (SELECT json_object('photos', COUNT(*), 'bytes', COALESCE(SUM(size), 0), 'noCopy', SUM(state = 'no_copy'), 'failed', SUM(state = 'failed'))
                           FROM disk_restore_items WHERE restore_id = ?1)
               WHERE id = ?1 AND status = 'building' AND build_cursor IS ?2`,
            )
            .bind(restore.id, cursor, next)
        : db.prepare("UPDATE disk_restores SET build_cursor = ?3 WHERE id = ?1 AND status = 'building' AND build_cursor IS ?2").bind(restore.id, cursor, next),
    )
    const done = await db.batch(statements)
    // Cancelled meanwhile, or another run took this page: stop here.
    if (done.at(-1)!.meta.changes !== 1) break
    added += items.length
    cursor = next
    if (finished) break
  }
  return added
}

// ── Thawing ──────────────────────────────────────────────────────────────────

/** Connections and their providers, looked up once per run. */
export function providers(env: DamBindings, options: { minCredentialLifeMs?: number } = {}) {
  const connections = new Map<string, Promise<Connection | null>>()
  const made = new Map<string, StorageProvider>()
  return {
    connection: (id: string) => {
      if (!connections.has(id)) connections.set(id, getConnection(env.DB, id))
      return connections.get(id)!
    },
    provider(connection: Connection): StorageProvider {
      if (!made.has(connection.id)) made.set(connection.id, providerFor(env, connection, undefined, options))
      return made.get(connection.id)!
    },
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300)

/**
 * Ask S3 to thaw the copies of up to `limit` waiting items of running restores. A copy restored already (by a job
 * restore, say) but expiring too soon is asked again with this restore's days: S3 extends it. Claimed first (their
 * check time), so the sweep and the work queue never ask for one twice. Returns how many were claimed.
 */
export async function askThaws(env: DamBindings, limit: number): Promise<number> {
  const db = env.DB
  const now = nowIso()
  const { results: claimed } = await db
    .prepare(
      `UPDATE disk_restore_items SET checked_at = ?1
       WHERE rowid IN (SELECT i.rowid FROM disk_restore_items i JOIN disk_restores r ON r.id = i.restore_id AND r.status = 'running'
                       WHERE i.state = 'waiting' AND (i.checked_at IS NULL OR i.checked_at < ?2) ORDER BY i.updated_at LIMIT ?3)
       RETURNING restore_id, asset_id, connection_id, key, attempts`,
    )
    .bind(now, new Date(Date.now() - ASK_LEASE_MS).toISOString(), limit)
    .all<{ restore_id: string; asset_id: string; connection_id: string; key: string; attempts: number }>()
  if (claimed.length === 0) return 0
  const { results: settings } = await db
    .prepare('SELECT id, tier, days FROM disk_restores WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify([...new Set(claimed.map((c) => c.restore_id))]))
    .all<{ id: string; tier: DiskRestoreTier; days: number }>()
  const restores = new Map(settings.map((s) => [s.id, s]))
  const stores = providers(env)
  const statements: D1PreparedStatement[] = []
  const item = (row: (typeof claimed)[number], set: string, ...values: unknown[]) =>
    statements.push(db.prepare(`UPDATE disk_restore_items SET ${set}, updated_at = ? WHERE restore_id = ? AND asset_id = ?`).bind(...values, nowIso(), row.restore_id, row.asset_id))
  const location = (row: (typeof claimed)[number], set: string, ...values: unknown[]) =>
    statements.push(db.prepare(`UPDATE asset_locations SET ${set}, updated_at = ? WHERE asset_id = ? AND connection_id = ? AND state != 'gone'`).bind(...values, nowIso(), row.asset_id, row.connection_id))

  for (const row of claimed) {
    const restore = restores.get(row.restore_id)!
    try {
      const connection = await stores.connection(row.connection_id)
      if (!connection) {
        item(row, "state = 'failed', error = ?", 'The bucket this copy was in is no longer in cf-dam.')
        continue
      }
      const provider = stores.provider(connection)
      if (!provider.restore) {
        item(row, "state = 'failed', error = ?", `${connection.name} can't thaw copies.`)
        continue
      }
      const asked = await provider.restore(row.key, { days: restore.days, tier: restore.tier })
      if (asked === 'already-restored') {
        // Thawed already: S3 has just extended it. Its new expiry says when it must be fetched by.
        const head = await provider.head(row.key)
        const until = head?.restore && !head.restore.ongoing ? head.restore.expiresAt : null
        if (!head) item(row, "state = 'failed', error = ?", 'The copy is no longer in the bucket.')
        else if (!ARCHIVE_CLASSES.has(head.storageClass) || until) {
          item(row, "state = 'ready', thaw_until = ?, error = NULL", until)
          if (until) location(row, "state = 'restored', restore_expires_at = ?, next_check_at = NULL", until)
        } else item(row, "state = 'thawing', thaw_until = ?, error = NULL", new Date(Date.now() + restore.days * DAY_MS).toISOString())
        continue
      }
      // Asked (or being thawed already): at least this long once it is done.
      item(row, "state = 'thawing', thaw_until = ?, error = NULL", new Date(Date.now() + restore.days * DAY_MS).toISOString())
      location(row, "state = 'restoring', next_check_at = ?", new Date(Date.now() + 20 * 60_000).toISOString())
    } catch (error) {
      const tries = row.attempts + 1
      if (tries >= MAX_ASKS) item(row, "state = 'failed', attempts = ?, error = ?", tries, `Thawing failed ${tries} times: ${message(error)}`)
      else item(row, 'attempts = ?, error = ?', tries, message(error))
    }
  }
  if (statements.length > 0) await db.batch(statements)
  return claimed.length
}

/**
 * Whether thawing items are ready, by asking the bucket (a HEAD each): `limit` of the ones looked at longest ago,
 * none more often than every `everyMs`. Ready when thawed (or no longer cold); a thaw that ended too soon for this
 * restore (asked by someone else for fewer days) is asked again. Returns the statements to run.
 */
export async function checkThawing(env: DamBindings, restoreId: string, limit: number, everyMs: number, stores = providers(env)): Promise<D1PreparedStatement[]> {
  const db = env.DB
  const { results } = await db
    .prepare(
      `SELECT asset_id, connection_id, key, thaw_until FROM disk_restore_items WHERE restore_id = ? AND state = 'thawing' AND (checked_at IS NULL OR checked_at < ?)
       ORDER BY checked_at IS NOT NULL, checked_at LIMIT ?`,
    )
    .bind(restoreId, new Date(Date.now() - everyMs).toISOString(), limit)
    .all<{ asset_id: string; connection_id: string; key: string; thaw_until: string | null }>()
  const statements: D1PreparedStatement[] = []
  const now = nowIso()
  const set = (assetId: string, fields: string, ...values: unknown[]) =>
    statements.push(db.prepare(`UPDATE disk_restore_items SET ${fields}, checked_at = ?, updated_at = ? WHERE restore_id = ? AND asset_id = ? AND state = 'thawing'`).bind(...values, now, now, restoreId, assetId))
  for (const row of results) {
    try {
      const connection = await stores.connection(row.connection_id)
      if (!connection) {
        set(row.asset_id, "state = 'failed', error = ?", 'The bucket this copy was in is no longer in cf-dam.')
        continue
      }
      const head = await stores.provider(connection).head(row.key)
      if (!head) {
        set(row.asset_id, "state = 'failed', error = ?", 'The copy is no longer in the bucket.')
        continue
      }
      if (!ARCHIVE_CLASSES.has(head.storageClass)) {
        set(row.asset_id, "state = 'ready', thaw_until = NULL")
        continue
      }
      const until = head.restore && !head.restore.ongoing ? head.restore.expiresAt : null
      if (!until) {
        set(row.asset_id, 'error = NULL')
        continue
      }
      statements.push(
        db.prepare("UPDATE asset_locations SET state = 'restored', restore_expires_at = ?, next_check_at = NULL, updated_at = ? WHERE asset_id = ? AND connection_id = ? AND state != 'gone'")
          .bind(until, now, row.asset_id, row.connection_id),
      )
      // Thawed by an earlier ask for fewer days than this restore needs (S3 counts from when it finished): ask again.
      const needed = row.thaw_until ? Date.parse(row.thaw_until) - DAY_MS : 0
      if (Date.parse(until) < needed) {
        statements.push(
          db.prepare("UPDATE disk_restore_items SET state = 'waiting', checked_at = NULL, error = NULL, updated_at = ? WHERE restore_id = ? AND asset_id = ? AND state = 'thawing'")
            .bind(now, restoreId, row.asset_id),
        )
      } else set(row.asset_id, "state = 'ready', thaw_until = ?", until)
    } catch (error) {
      set(row.asset_id, 'error = ?', message(error))
    }
  }
  return statements
}

/**
 * The sweep's upkeep of running restores, a few statements whatever their size: items handed out and not reported for
 * three hours go back to ready; ready items whose thawed copy expires before they could be sent are expired; thawing
 * items the catalog now knows are thawed (the sweep's own restore check) are ready; restores with nothing left are done.
 */
export function upkeepStatements(db: D1Database): D1PreparedStatement[] {
  const now = nowIso()
  const running = "restore_id IN (SELECT id FROM disk_restores WHERE status = 'running')"
  const loc = 'l.asset_id = disk_restore_items.asset_id AND l.connection_id = disk_restore_items.connection_id'
  return [
    staleSending(db, running, now),
    db.prepare(`UPDATE disk_restore_items SET state = 'expired', updated_at = ? WHERE state = 'ready' AND thaw_until IS NOT NULL AND thaw_until <= ? AND ${running}`)
      .bind(now, new Date(Date.now() + EXPIRY_MARGIN_MS).toISOString()),
    db
      .prepare(
        `UPDATE disk_restore_items SET state = 'ready', updated_at = ?1,
           thaw_until = (SELECT CASE WHEN l.state = 'restored' THEN l.restore_expires_at END FROM asset_locations l WHERE ${loc})
         WHERE state = 'thawing' AND ${running} AND EXISTS (SELECT 1 FROM asset_locations l WHERE ${loc}
           AND ((l.state = 'restored' AND l.restore_expires_at >= disk_restore_items.thaw_until) OR (l.storage_class NOT IN ${COLD_LIST} AND l.state NOT IN ('pending', 'gone'))))`,
      )
      .bind(now),
    finishStatement(db),
  ]
}

/**
 * Items handed out three hours ago and never reported go back to ready; or, if their thawed copy has run out (or is
 * about to), to expired, which only a person's "thaw again" undoes.
 */
export const staleSending = (db: D1Database, where: string, now: string, ...binds: unknown[]) =>
  db
    .prepare(
      `UPDATE disk_restore_items SET state = CASE WHEN thaw_until IS NOT NULL AND thaw_until <= ? THEN 'expired' ELSE 'ready' END, updated_at = ?
       WHERE state = 'sending' AND updated_at < ? AND ${where}`,
    )
    .bind(new Date(Date.now() + EXPIRY_MARGIN_MS).toISOString(), now, new Date(Date.now() - SENDING_STALE_MS).toISOString(), ...binds)

/** Running restores with nothing left to fetch are done. */
export const finishStatement = (db: D1Database, restoreId: string | null = null) =>
  db
    .prepare(
      `UPDATE disk_restores SET status = 'done', finished_at = ?1 WHERE status = 'running' AND (?2 IS NULL OR id = ?2)
       AND NOT EXISTS (SELECT 1 FROM disk_restore_items WHERE restore_id = disk_restores.id AND state IN ${OPEN_STATES})`,
    )
    .bind(nowIso(), restoreId)

/** The sweep's part (catalog/sweeper.ts): upkeep, thaw asks, then building, while its slice allows. */
export async function diskRestoreStep(env: DamBindings, more: () => boolean): Promise<{ built: number; asked: number }> {
  const db = env.DB
  await db.batch(upkeepStatements(db))
  let asked = 0
  if (more()) {
    asked = await askThaws(env, ASKS_PER_RUN)
    if (asked === ASKS_PER_RUN) {
      const waiting = await db
        .prepare("SELECT COUNT(*) AS n FROM disk_restore_items i JOIN disk_restores r ON r.id = i.restore_id AND r.status = 'running' WHERE i.state = 'waiting'")
        .first<{ n: number }>()
      await nudge(env, 'thaw', waiting?.n ?? 0)
    }
  }
  const built = more() ? await buildStep(db, more) : 0
  return { built, asked }
}

// ── The page's view, cancel, thaw again ──────────────────────────────────────

export const ITEM_STATES = ['waiting', 'thawing', 'ready', 'sending', 'written', 'already_there', 'beside', 'failed', 'no_copy', 'expired'] as const
type ItemState = (typeof ITEM_STATES)[number]

/** An item whose file name in the destination isn't its own (a clash), against its path on the from helper. */
const RENAMED_SQL = `FROM disk_restore_items i JOIN asset_locations n ON n.asset_id = i.asset_id
    AND n.connection_id = (SELECT s.connection_id FROM disk_restores r JOIN sources s ON s.id = r.from_source_id WHERE r.id = ?1)
  WHERE i.restore_id = ?1 AND i.target IS NOT NULL AND i.state != 'beside'
    AND substr(i.target, length(rtrim(i.target, replace(i.target, '/', ''))) + 1) != substr(n.key, length(rtrim(n.key, replace(n.key, '/', ''))) + 1)`

export interface RestoreView {
  id: string
  from: { id: string; name: string }
  to: { id: string; name: string }
  destination: string
  scope: Scope
  tier: string
  days: number
  status: DiskRestoreRow['status']
  error: string | null
  createdAt: string
  finishedAt: string | null
  counts: Record<ItemState | 'renamed', number>
  bytes: { total: number; written: number }
  thawUntil: string | null
  failures: { assetId: string; target: string | null; error: string | null }[]
  beside: { target: string | null }[]
  /** Given another name because another photo would land on its own (first 50): its path on the helper, and where it goes. */
  renamed: { original: string; target: string }[]
}

export async function getRestore(db: D1Database, id: string): Promise<DiskRestoreRow | null> {
  return db.prepare('SELECT * FROM disk_restores WHERE id = ?').bind(id).first<DiskRestoreRow>()
}

export async function restoreView(db: D1Database, id: string): Promise<RestoreView | null> {
  const [head, counts, failures, beside, renamed, renamedCount] = await db.batch([
    db.prepare(
      `SELECT r.*, f.name AS from_name, t.name AS to_name FROM disk_restores r JOIN sources f ON f.id = r.from_source_id JOIN sources t ON t.id = r.to_source_id WHERE r.id = ?`,
    ).bind(id),
    db.prepare(
      `SELECT state, COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes,
         MIN(CASE WHEN state IN ('thawing', 'ready', 'sending') THEN thaw_until END) AS thaw_until
       FROM disk_restore_items WHERE restore_id = ? GROUP BY state`,
    ).bind(id),
    db.prepare("SELECT asset_id, target, error FROM disk_restore_items WHERE restore_id = ? AND state = 'failed' ORDER BY target LIMIT 50").bind(id),
    db.prepare("SELECT target FROM disk_restore_items WHERE restore_id = ? AND state = 'beside' ORDER BY target LIMIT 50").bind(id),
    db.prepare(`SELECT n.key AS original, i.target ${RENAMED_SQL} ORDER BY i.target LIMIT 50`).bind(id),
    db.prepare(`SELECT COUNT(*) AS n ${RENAMED_SQL}`).bind(id),
  ])
  const r = head!.results[0] as (DiskRestoreRow & { from_name: string; to_name: string }) | undefined
  if (!r) return null
  const byState = counts!.results as { state: ItemState; n: number; bytes: number; thaw_until: string | null }[]
  const count = Object.fromEntries([...ITEM_STATES, 'renamed'].map((s) => [s, 0])) as Record<ItemState | 'renamed', number>
  count.renamed = (renamedCount!.results[0] as { n: number } | undefined)?.n ?? 0
  let total = 0
  let written = 0
  let thawUntil: string | null = null
  for (const s of byState) {
    if (s.state in count) count[s.state] = s.n
    if (s.state !== 'no_copy' && s.state !== 'failed') total += s.bytes
    if (s.state === 'written' || s.state === 'already_there' || s.state === 'beside') written += s.bytes
    if (s.thaw_until && (!thawUntil || s.thaw_until < thawUntil)) thawUntil = s.thaw_until
  }
  return {
    id: r.id,
    from: { id: r.from_source_id, name: r.from_name },
    to: { id: r.to_source_id, name: r.to_name },
    destination: r.destination,
    scope: parse<Scope>(r.scope, { everything: true }),
    tier: r.tier,
    days: r.days,
    status: r.status,
    error: r.error,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
    counts: count,
    bytes: { total, written },
    thawUntil,
    failures: (failures!.results as { asset_id: string; target: string | null; error: string | null }[]).map((f) => ({ assetId: f.asset_id, target: f.target, error: f.error })),
    beside: (beside!.results as { target: string | null }[]).map((b) => ({ target: b.target })),
    renamed: renamed!.results as { original: string; target: string }[],
  }
}

/** The newest restore a helper writes. */
export async function latestRestoreFor(db: D1Database, toSourceId: string): Promise<RestoreView | null> {
  const row = await db.prepare('SELECT id FROM disk_restores WHERE to_source_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').bind(toSourceId).first<{ id: string }>()
  return row ? restoreView(db, row.id) : null
}

/** Cancel: the helper hears at its next heartbeat (the restore is gone from it) and stops. Files written stay. */
export async function cancelDiskRestore(db: D1Database, id: string): Promise<boolean> {
  const done = await db
    .prepare("UPDATE disk_restores SET status = 'cancelled', finished_at = ? WHERE id = ? AND status IN ('building', 'running')")
    .bind(nowIso(), id)
    .run()
  return done.meta.changes === 1
}

/**
 * Thaw again the items whose thawed copy expired before the helper fetched them. It costs again, so only on a
 * person's click; the restore runs again if it had finished.
 */
export async function thawAgain(db: D1Database, id: string): Promise<number> {
  const restore = await getRestore(db, id)
  if (!restore) throw new RestoreError('No such restore.', 404, 'not_found')
  if (restore.status !== 'running' && restore.status !== 'done') throw new RestoreError('Only a running or finished restore can thaw again.', 409, 'not_running')
  if (restore.status === 'done') {
    const other = await db
      .prepare("SELECT 1 AS busy FROM disk_restores WHERE to_source_id = ? AND id != ? AND status IN ('building', 'running')")
      .bind(restore.to_source_id, id)
      .first()
    if (other) throw new RestoreError('This helper is getting other photos back now. Thaw these again once it has finished.', 409, 'busy')
  }
  const now = nowIso()
  const [items] = await db.batch([
    db.prepare("UPDATE disk_restore_items SET state = 'waiting', attempts = 0, error = NULL, checked_at = NULL, thaw_until = NULL, updated_at = ? WHERE restore_id = ? AND state = 'expired'").bind(now, id),
    db.prepare(
      `UPDATE disk_restores SET status = 'running', finished_at = NULL WHERE id = ? AND status = 'done'
       AND EXISTS (SELECT 1 FROM disk_restore_items WHERE restore_id = disk_restores.id AND state = 'waiting')`,
    ).bind(id),
  ])
  return items!.meta.changes
}

