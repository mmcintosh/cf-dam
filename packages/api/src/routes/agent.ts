/**
 * What NAS agents call. Pairing is open (rate-limited); everything else needs the agent's own key,
 * which carries only `agent:sync` and names its source (see auth/principal.ts).
 */
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { requirePermission } from '../auth/principal'
import { consumeRateLimit } from '../auth/rate-limit'
import {
  agentConfig,
  AgentError,
  completeAssets,
  completeScan,
  getSource,
  heartbeat,
  ingestBatch,
  ownsAsset,
  pollPairing,
  reportFolders,
  setRootOnline,
  startPairing,
  unknownAssets,
} from '../catalog/agents'
import { abortArchive, completeArchive, linkArchive, signArchivePart, startArchive, storageScope } from '../catalog/archive'
import { nextItems, reportDone, restoreFile, signItem, stopRestore } from '../catalog/disk-restore-agent'
import { claimFaces, FACE_MODEL, facesInstalled, facesSetting, parseFound, parseModel, storeFound } from '../catalog/faces'
import { isRenditionName, MAX_CLIENT_RENDITION_BYTES, RenditionRejected, storeAgentRendition } from '../catalog/renditions'
import type { DamEnv } from '../env'
import { BadRequest, readJsonObject } from '../lib/http'
import { StorageError } from '../storage/types'

export const agentRoutes = new Hono<DamEnv>()

function failure(c: Context<DamEnv>, error: unknown) {
  if (error instanceof AgentError) return c.json({ error: error.code ?? 'invalid_request', message: error.message }, error.status)
  if (error instanceof BadRequest || error instanceof RenditionRejected) return c.json({ error: 'invalid_request', message: error.message }, 400)
  throw error
}

/**
 * Bodies are bounded before anything reads them (with or without a Content-Length): the pairing
 * endpoints are open to anyone, and a rendition was buffered whole before its size was checked.
 * Each bound is well above what the agent sends: 100 photos' metadata, 5,000 paths of a scan.
 */
const KIB = 1024
const limit = (maxSize: number): MiddlewareHandler<DamEnv> =>
  bodyLimit({ maxSize, onError: (c) => c.json({ error: 'too_large', message: `This request is limited to ${Math.round(maxSize / KIB).toLocaleString('en')} KB.` }, 413) })
agentRoutes.use('/pair/*', limit(4 * KIB))
agentRoutes.use('/heartbeat', limit(64 * KIB))
agentRoutes.use('/folders', limit(1024 * KIB))
agentRoutes.use('/roots/*', limit(4 * KIB))
agentRoutes.use('/assets/batch', limit(8 * 1024 * KIB))
agentRoutes.use('/assets/complete', limit(256 * KIB))
agentRoutes.use('/assets/:id/renditions/:name', limit(MAX_CLIENT_RENDITION_BYTES))
agentRoutes.use('/scans/*', limit(8 * 1024 * KIB))
agentRoutes.use('/faces', limit(256 * KIB))
// 1,000 photo ids of 32 characters.
agentRoutes.use('/known', limit(64 * KIB))
// A completion lists up to 10,000 parts.
agentRoutes.use('/archive/*', limit(2 * 1024 * KIB))
// Up to 200 results of a restore, each with its path.
agentRoutes.use('/restore/*', limit(1024 * KIB))

agentRoutes.post('/pair/start', async (c) => {
  const limited = await consumeRateLimit(c, { max: 10, windowMs: 10 * 60_000, keyPrefix: 'agent-pair' })
  if (limited) return limited
  try {
    const body = await readJsonObject(c)
    const pairing = await startPairing(c.env.DB, { name: body.name, platform: body.platform, version: body.version, previousSourceId: body.previousSourceId })
    return c.json({ ...pairing, verificationUrl: new URL('/sources', c.req.url).toString() }, 201)
  } catch (error) {
    return failure(c, error)
  }
})

agentRoutes.post('/pair/poll', async (c) => {
  const limited = await consumeRateLimit(c, { max: 60, windowMs: 60_000, keyPrefix: 'agent-poll' })
  if (limited) return limited
  try {
    const body = await readJsonObject(c)
    if (typeof body.deviceCode !== 'string' || body.deviceCode.length > 100) throw new BadRequest('deviceCode is required.')
    const result = await pollPairing(c.env, body.deviceCode)
    if (result.status === 'pending') return c.json(result, 202)
    if (result.status === 'expired') return c.json(result, 410)
    return c.json(result)
  } catch (error) {
    return failure(c, error)
  }
})

/** The rest needs an agent key; `source` is the agent's own source. */
const asAgent: MiddlewareHandler<DamEnv> = async (c, next) => {
  const sourceId = c.get('principal')?.sourceId
  const source = sourceId ? await getSource(c.env.DB, sourceId) : null
  if (!source || source.revoked_at) return c.json({ error: 'forbidden', message: 'Only a paired agent can call this.' }, 403)
  c.set('source', source)
  await next()
}
/** Writes stop while a person has paused the agent. */
const notPaused: MiddlewareHandler<DamEnv> = async (c, next) => {
  if (c.get('source')!.paused === 1) return c.json({ error: 'paused', message: 'This agent is paused in cf-dam.' }, 409)
  await next()
}

agentRoutes.use('/config', requirePermission('agent:sync'), asAgent)
agentRoutes.use('/heartbeat', requirePermission('agent:sync'), asAgent)
agentRoutes.use('/folders', requirePermission('agent:sync'), asAgent)
agentRoutes.use('/roots/*', requirePermission('agent:sync'), asAgent)
agentRoutes.use('/assets/*', requirePermission('agent:sync'), asAgent, notPaused)
agentRoutes.use('/scans/*', requirePermission('agent:sync'), asAgent, notPaused)
agentRoutes.use('/archive/*', requirePermission('agent:sync'), asAgent, notPaused)
agentRoutes.use('/faces', requirePermission('agent:sync'), asAgent, notPaused)
agentRoutes.use('/known', requirePermission('agent:sync'), asAgent)
agentRoutes.use('/restore/*', requirePermission('agent:sync'), asAgent)

agentRoutes.get('/config', async (c) => c.json(await agentConfig(c.env.DB, c.get('source')!)))

/** Which of the agent's photos cf-dam no longer has (after a restore): it sends those files again. */
agentRoutes.post('/known', async (c) => {
  try {
    return c.json({ unknown: await unknownAssets(c.env.DB, (await readJsonObject(c)).assetIds) })
  } catch (error) {
    return failure(c, error)
  }
})

agentRoutes.post('/heartbeat', async (c) => {
  try {
    const body = await readJsonObject(c)
    const beat = await heartbeat(c.env.DB, c.get('source')!, body)
    // Face boxes (catalog/faces.ts): a helper that has our model hears whether Find faces is on, the epoch to send under,
    // and up to 200 of its photos not looked at yet. Off, or not installed: `faces: null`, and it stops.
    if (!facesInstalled(c.env)) return c.json(beat)
    const setting = await facesSetting(c.env.DB)
    if (!setting.on || body.faces !== FACE_MODEL || beat.paused) return c.json({ ...beat, faces: null })
    const findFaces = await claimFaces(c.env.DB, { connectionId: c.get('source')!.connection_id }, 200)
    return c.json({ ...beat, faces: { model: FACE_MODEL, epoch: setting.epoch }, ...(findFaces.length ? { findFaces } : {}) })
  } catch (error) {
    return failure(c, error)
  }
})

/** What the helper found: `{ model, epoch, photos: [{ assetId, frame, faces, quickHash? } | { assetId, failed: true }] }`, its own photos only. */
agentRoutes.post('/faces', async (c) => {
  if (!facesInstalled(c.env)) return c.json({ error: 'not_found' }, 404)
  try {
    const body = await readJsonObject(c)
    const model = parseModel(body.model)
    if (typeof body.epoch !== 'number' || !Number.isInteger(body.epoch)) throw new BadRequest('epoch is the one the heartbeat gave.')
    const results = await storeFound(c.env.DB, parseFound(body.photos), model, body.epoch, { connectionId: c.get('source')!.connection_id })
    if (results.some((r) => r.status === 'off')) return c.json({ error: 'faces_off', results }, 409)
    return c.json({ results })
  } catch (error) {
    if (error instanceof BadRequest) return c.json({ error: 'invalid_request', message: error.message }, 400)
    return failure(c, error)
  }
})

agentRoutes.post('/folders', async (c) => {
  try {
    const body = await readJsonObject(c)
    return c.json({ folders: await reportFolders(c.env.DB, c.get('source')!, body.folders, body.volumes ?? [], body.writable) })
  } catch (error) {
    return failure(c, error)
  }
})

agentRoutes.post('/roots/:id/status', async (c) => {
  try {
    const body = await readJsonObject(c)
    return c.json(await setRootOnline(c.env.DB, c.get('source')!, c.req.param('id'), body.online))
  } catch (error) {
    return failure(c, error)
  }
})

agentRoutes.post('/assets/batch', async (c) => {
  try {
    const body = await readJsonObject(c)
    return c.json({ results: await ingestBatch(c.env, c.get('source')!, body.items) })
  } catch (error) {
    return failure(c, error)
  }
})

agentRoutes.put('/assets/:id/renditions/:name', async (c) => {
  const { id, name } = c.req.param()
  if (!isRenditionName(name)) return c.json({ error: 'not_found' }, 404)
  if (!(await ownsAsset(c.env.DB, c.get('source')!, id))) return c.json({ error: 'not_found' }, 404)
  try {
    const size = await storeAgentRendition(c.env, id, name, await c.req.arrayBuffer())
    return c.json(size)
  } catch (error) {
    return failure(c, error)
  }
})

agentRoutes.post('/assets/complete', async (c) => {
  try {
    const body = await readJsonObject(c)
    return c.json({ results: await completeAssets(c.env, c.get('source')!, body.items) })
  } catch (error) {
    return failure(c, error)
  }
})

agentRoutes.post('/scans/complete', async (c) => {
  try {
    return c.json(await completeScan(c.env.DB, c.get('source')!, await readJsonObject(c)))
  } catch (error) {
    return failure(c, error)
  }
})

// Archiving originals (catalog/archive.ts): the agent sends the bytes straight to the bucket.
const archiveRoute = (path: string, run: typeof startArchive | typeof signArchivePart | typeof completeArchive | typeof linkArchive | typeof abortArchive) =>
  agentRoutes.post(path, async (c) => {
    try {
      return c.json(await run(c.env, c.get('source')!, await readJsonObject(c)))
    } catch (error) {
      // The bucket's answer, with its code: whether it refuses everything or only this file is the helper's to act on.
      if (error instanceof StorageError) return c.json({ error: 'storage', code: error.code, scope: storageScope(error.code), message: error.message }, 502)
      return failure(c, error)
    }
  })
archiveRoute('/archive/start', startArchive)
archiveRoute('/archive/part', signArchivePart)
archiveRoute('/archive/complete', completeArchive)
archiveRoute('/archive/link', linkArchive)
archiveRoute('/archive/abort', abortArchive)

// Get it back (catalog/disk-restore-agent.ts): the helper writes photos back onto a disk from the archive's copies.
const restoreRoute = (path: string, run: (c: Context<DamEnv>, body: Record<string, unknown>) => Promise<unknown>) =>
  agentRoutes.post(path, async (c) => {
    try {
      return c.json(await run(c, await readJsonObject(c)))
    } catch (error) {
      if (error instanceof StorageError) return c.json({ error: 'storage', code: error.code, scope: storageScope(error.code), message: error.message }, 502)
      return failure(c, error)
    }
  })
const origin = (c: Context<DamEnv>) => new URL(c.req.url).origin
restoreRoute('/restore/next', (c, body) => nextItems(c.env, c.get('source')!, body, origin(c)))
restoreRoute('/restore/sign', (c, body) => signItem(c.env, c.get('source')!, body, origin(c)))
restoreRoute('/restore/done', (c, body) => reportDone(c.env, c.get('source')!, body))
restoreRoute('/restore/stop', (c, body) => stopRestore(c.env, c.get('source')!, body))

/** An R2 copy's bytes, honouring a single Range: the helper resumes a cut download where it stopped. */
agentRoutes.get('/restore/file/:restoreId/:assetId', async (c) =>
  restoreFile(c.env, c.get('source')!, c.req.param('restoreId'), c.req.param('assetId'), c.req.header('Range')),
)
