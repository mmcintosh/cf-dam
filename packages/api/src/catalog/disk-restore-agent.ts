/**
 * The helper's side of Get it back (catalog/disk-restore.ts; plans/PLAN-GET-IT-BACK-v2.md sections 6 and 7). The
 * heartbeat names the restore a helper is to write; it takes ready items a few at a time with a URL each, writes them,
 * and reports what happened. Every call checks that this helper is the one the restore writes to, and that the items
 * are that restore's.
 *
 * Copies in S3 come as presigned GETs, signed with credentials that last at least 20 minutes more (a keyless
 * connection's otherwise could be reused with 5 left); copies in R2 come through the Worker, which honours Range so a
 * cut download resumes.
 */
import type { DamBindings } from '../env'
import { nowIso } from '../lib/time'
import { AgentError, type SourceRow } from './agents'
import { checkThawing, finishStatement, providers, staleSending, EXPIRY_MARGIN_MS, type DiskRestoreRow } from './disk-restore'
import { safeTarget } from './restore-paths'

/** A download URL lasts an hour; the helper asks for a fresh one (sign) when it runs out. */
const URL_SECONDS = 60 * 60
/** Keyless credentials must still have this long to live when a URL is signed: the URL dies with them. */
const URL_CREDENTIAL_LIFE_MS = 20 * 60_000
/** Thawing items looked at (a HEAD each) per `next`, and how often each at most. */
const CHECKS_PER_NEXT = 40
const CHECK_EVERY_MS = 15 * 60_000
export const MAX_NEXT = 50
export const MAX_DONE = 200
/** 'expired': the thawed copy ran out mid-download (S3 InvalidObjectState); "thaw again" brings it back. */
const RESULTS = new Set(['written', 'already_there', 'beside', 'failed', 'expired'])
/** An item is handed out once and its URL signed again at most this many times more, then given up. */
export const MAX_SIGNS = 5

export interface RestoreItem {
  assetId: string
  target: string
  size: number
  sha256: string | null
  mtime: string | null
  url: string
  /** Send the helper's own Authorization header (R2 through the Worker); false: a presigned URL, sent as it is. */
  auth: boolean
}

interface ItemRow {
  asset_id: string
  connection_id: string
  key: string
  size: number | null
  sha256: string | null
  target: string
  mtime: string | null
}

/** The restore, if it writes to this helper and is in one of these states; otherwise a 404 the helper acts on. */
async function restoreOf(db: D1Database, source: SourceRow, id: unknown, states: DiskRestoreRow['status'][]): Promise<DiskRestoreRow> {
  const row = typeof id === 'string' ? await db.prepare('SELECT * FROM disk_restores WHERE id = ? AND to_source_id = ?').bind(id, source.id).first<DiskRestoreRow>() : null
  if (!row || !states.includes(row.status)) throw new AgentError('No such restore running for this helper: it finished, or was cancelled.', 404, 'no_restore')
  return row
}

/** A URL for one item: presigned for S3, the Worker's own route for R2. */
async function sign(env: DamBindings, stores: ReturnType<typeof providers>, restoreId: string, row: ItemRow, origin: string): Promise<RestoreItem> {
  const connection = await stores.connection(row.connection_id)
  if (!connection) throw new Error('The bucket this copy is in is no longer in cf-dam.')
  let size = row.size
  let url: string
  let auth = false
  if (connection.provider === 'r2-binding') {
    url = `${origin}/api/agent/restore/file/${encodeURIComponent(restoreId)}/${encodeURIComponent(row.asset_id)}`
    auth = true
  } else {
    const provider = stores.provider(connection)
    if (!provider.presignGet) throw new Error(`${connection.name} can't sign downloads.`)
    url = (await provider.presignGet(row.key, { expiresSeconds: URL_SECONDS })).url
  }
  // A copy recorded without its size (an import): the bucket says.
  if (size === null) {
    const head = await stores.provider(connection).head(row.key)
    if (!head) throw new Error('The copy is no longer in the bucket.')
    size = head.size
    await env.DB.prepare('UPDATE disk_restore_items SET size = ? WHERE restore_id = ? AND asset_id = ?').bind(size, restoreId, row.asset_id).run()
  }
  return { assetId: row.asset_id, target: row.target, size, sha256: row.sha256, mtime: row.mtime, url, auth }
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300)

/**
 * The next ready items, up to `limit`, each moved to 'sending' with its URL. First, on the way: items handed out
 * three hours ago and never reported go back to ready, ready ones whose thawed copy is about to expire are expired,
 * and some thawing ones are looked at, so readiness follows the helper's pace. `done` once nothing is left to fetch.
 */
export async function nextItems(env: DamBindings, source: SourceRow, body: Record<string, unknown>, origin: string) {
  const db = env.DB
  const restore = await restoreOf(db, source, body.restoreId, ['running'])
  const limit = body.limit === undefined ? 10 : body.limit
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_NEXT) throw new AgentError(`limit is 1 to ${MAX_NEXT}.`)
  const now = nowIso()
  const stores = providers(env, { minCredentialLifeMs: URL_CREDENTIAL_LIFE_MS })
  const checks = await checkThawing(env, restore.id, CHECKS_PER_NEXT, CHECK_EVERY_MS, stores)
  const answers = await db.batch([
    staleSending(db, 'restore_id = ?', now, restore.id),
    db.prepare("UPDATE disk_restore_items SET state = 'expired', updated_at = ? WHERE restore_id = ? AND state = 'ready' AND thaw_until IS NOT NULL AND thaw_until <= ?")
      .bind(now, restore.id, new Date(Date.now() + EXPIRY_MARGIN_MS).toISOString()),
    ...checks,
    db
      .prepare(
        `UPDATE disk_restore_items SET state = 'sending', attempts = attempts + 1, updated_at = ?1
         WHERE restore_id = ?2 AND asset_id IN (SELECT asset_id FROM disk_restore_items WHERE restore_id = ?2 AND state = 'ready' ORDER BY rowid LIMIT ?3) AND state = 'ready'
         RETURNING asset_id, connection_id, key, size, sha256, target, mtime`,
      )
      .bind(now, restore.id, limit),
  ])
  const items: RestoreItem[] = []
  const failed: D1PreparedStatement[] = []
  for (const row of answers.at(-1)!.results as ItemRow[]) {
    try {
      items.push(await sign(env, stores, restore.id, row, origin))
    } catch (error) {
      failed.push(db.prepare("UPDATE disk_restore_items SET state = 'failed', error = ?, updated_at = ? WHERE restore_id = ? AND asset_id = ?").bind(errorText(error), nowIso(), restore.id, row.asset_id))
    }
  }
  const tally = await settle(db, restore.id, failed)
  return { items, waiting: tally.waiting, done: tally.open === 0 }
}

/** Run these, finish the restore if nothing is left, and count what is still to come. */
async function settle(db: D1Database, restoreId: string, statements: D1PreparedStatement[]): Promise<{ waiting: number; open: number }> {
  const answers = await db.batch([
    ...statements,
    finishStatement(db, restoreId),
    db.prepare(
      `SELECT SUM(CASE WHEN state IN ('waiting', 'thawing') THEN 1 ELSE 0 END) AS waiting,
              SUM(CASE WHEN state IN ('waiting', 'thawing', 'ready', 'sending') THEN 1 ELSE 0 END) AS open
       FROM disk_restore_items WHERE restore_id = ?`,
    ).bind(restoreId),
  ])
  const row = answers.at(-1)!.results[0] as { waiting: number | null; open: number | null } | undefined
  return { waiting: row?.waiting ?? 0, open: row?.open ?? 0 }
}

/** A fresh URL for an item being fetched (its URL ran out, or its credentials did): the download resumes with Range. */
export async function signItem(env: DamBindings, source: SourceRow, body: Record<string, unknown>, origin: string): Promise<RestoreItem> {
  const db = env.DB
  const restore = await restoreOf(db, source, body.restoreId, ['running'])
  // Not its time: an item handed out three hours ago and never reported still goes back (signing isn't progress).
  const row = typeof body.assetId === 'string'
    ? await db
        .prepare(
          `UPDATE disk_restore_items SET attempts = attempts + 1 WHERE restore_id = ? AND asset_id = ? AND state = 'sending'
           RETURNING asset_id, connection_id, key, size, sha256, target, mtime, attempts`,
        )
        .bind(restore.id, body.assetId)
        .first<ItemRow & { attempts: number }>()
    : null
  if (!row) throw new AgentError('That photo isn\'t being fetched in this restore: ask for the next ones.', 404, 'no_restore')
  const fail = async (why: string) => {
    await db.prepare("UPDATE disk_restore_items SET state = 'failed', error = ?, updated_at = ? WHERE restore_id = ? AND asset_id = ?").bind(why, nowIso(), restore.id, row.asset_id).run()
    // 409: this item failed (the helper goes on to the next ones).
    return new AgentError(why, 409, 'no_restore')
  }
  // Handed out once (an attempt), then signed again at most MAX_SIGNS times.
  if (row.attempts > MAX_SIGNS + 1) throw await fail(`Its download URL was signed ${MAX_SIGNS} times again without the file arriving.`)
  try {
    return await sign(env, providers(env, { minCredentialLifeMs: URL_CREDENTIAL_LIFE_MS }), restore.id, row, origin)
  } catch (error) {
    throw await fail(errorText(error))
  }
}

/**
 * What the helper did with items: written, already there (same bytes), written beside under another name (`target`
 * says which), failed, or expired (its thawed copy ran out mid-download). Items not being fetched in this restore are ignored; after a cancel, all are. After the
 * helper stopped, the files it was finishing are still recorded.
 */
export async function reportDone(env: DamBindings, source: SourceRow, body: Record<string, unknown>) {
  const db = env.DB
  const restore = await restoreOf(db, source, body.restoreId, ['running', 'stopped', 'cancelled'])
  const items = body.items
  if (!Array.isArray(items) || items.length > MAX_DONE) throw new AgentError(`items is a list of up to ${MAX_DONE} results.`)
  const parsed = items.map((raw) => {
    const item = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
    if (typeof item.assetId !== 'string' || !RESULTS.has(item.result as string)) throw new AgentError('Each item has an assetId and a result: written, already_there, beside, failed or expired.')
    const target = typeof item.target === 'string' && safeTarget(item.target) ? item.target : null
    if (item.result === 'beside' && !target) throw new AgentError('A file written beside says where: target.')
    return { a: item.assetId, r: item.result as string, t: target, e: typeof item.error === 'string' ? item.error.slice(0, 500) : null }
  })
  if (restore.status === 'cancelled' || parsed.length === 0) return { updated: 0, done: restore.status !== 'running' }
  const now = nowIso()
  const tally = await settle(db, restore.id, [
    // The name it took is kept for the report; it no longer holds a name against clashes (building is over).
    db
      .prepare(
        `UPDATE disk_restore_items SET state = json_extract(j.value, '$.r'), target = COALESCE(json_extract(j.value, '$.t'), target), target_fold = NULL,
           error = CASE WHEN json_extract(j.value, '$.r') = 'failed' THEN COALESCE(json_extract(j.value, '$.e'), 'The helper could not write it.') END, updated_at = ?
         FROM json_each(?) j
         WHERE disk_restore_items.restore_id = ? AND disk_restore_items.asset_id = json_extract(j.value, '$.a') AND disk_restore_items.state IN ('sending', 'ready')`,
      )
      .bind(now, JSON.stringify(parsed), restore.id),
  ])
  return { updated: parsed.length, done: tally.open === 0 }
}

/** The helper can't go on (the destination isn't writable, the disk is full): the restore stops, with why, on the page. */
export async function stopRestore(env: DamBindings, source: SourceRow, body: Record<string, unknown>) {
  const restore = await restoreOf(env.DB, source, body.restoreId, ['running', 'cancelled'])
  if (restore.status === 'cancelled') return { stopped: false }
  const why = typeof body.error === 'string' && body.error.trim() ? body.error.trim().slice(0, 500) : 'The helper stopped.'
  await env.DB.prepare("UPDATE disk_restores SET status = 'stopped', error = ?, finished_at = ? WHERE id = ? AND status = 'running'").bind(why, nowIso(), restore.id).run()
  return { stopped: true }
}

/** One `bytes=N-` or `bytes=N-M` range of a file `size` long; null for none, 'bad' for one that can't be served. */
export function parseRange(header: string | undefined, size: number): { offset: number; length: number } | null | 'bad' {
  if (!header) return null
  const m = /^bytes=(\d+)-(\d*)$/.exec(header.trim())
  if (!m) return 'bad'
  const offset = Number(m[1])
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  if (offset >= size || end < offset) return 'bad'
  return { offset, length: end - offset + 1 }
}

/**
 * An R2 copy's bytes for the helper, through the Worker: only an item of this helper's running restore being fetched
 * (404 otherwise). A copy no longer there: the item fails, 410.
 */
export async function restoreFile(env: DamBindings, source: SourceRow, restoreId: string, assetId: string, range: string | undefined): Promise<Response> {
  const db = env.DB
  const row = await db
    .prepare(
      `SELECT i.connection_id, i.key, i.size FROM disk_restore_items i JOIN disk_restores r ON r.id = i.restore_id
       WHERE i.restore_id = ? AND i.asset_id = ? AND r.to_source_id = ? AND r.status = 'running' AND i.state = 'sending'`,
    )
    .bind(restoreId, assetId, source.id)
    .first<{ connection_id: string; key: string; size: number | null }>()
  const notFound = () => Response.json({ error: 'not_found', message: 'That photo isn\'t being fetched in a restore for this helper.' }, { status: 404 })
  if (!row) return notFound()
  // The item is this helper's, but the copy isn't there any more: it fails (410), and the helper goes on to the next.
  const gone = async () => {
    const why = 'The copy in the archive is gone.'
    await db.prepare("UPDATE disk_restore_items SET state = 'failed', error = ?, updated_at = ? WHERE restore_id = ? AND asset_id = ? AND state = 'sending'").bind(why, nowIso(), restoreId, assetId).run()
    return Response.json({ error: 'gone', message: why }, { status: 410 })
  }
  const stores = providers(env)
  const connection = await stores.connection(row.connection_id)
  if (!connection) return gone()
  if (connection.provider !== 'r2-binding') return notFound()
  const provider = stores.provider(connection)
  const size = row.size ?? (await provider.head(row.key))?.size
  if (size === undefined) return gone()
  const wanted = parseRange(range, size)
  if (wanted === 'bad') return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
  const object = await provider.get(row.key, wanted ?? undefined)
  if (!object) return gone()
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': String(wanted ? wanted.length : size), 'Cache-Control': 'no-store' }
  if (!wanted) return new Response(object.body, { status: 200, headers })
  return new Response(object.body, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${wanted.offset}-${wanted.offset + wanted.length - 1}/${size}` } })
}
