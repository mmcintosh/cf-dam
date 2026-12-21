/**
 * Get it back (catalog/disk-restore.ts): a helper's folders with photos no longer on it, what bringing them back would
 * cost, and starting, following and cancelling a restore. `sources:manage`, like the helpers themselves.
 */
import { Hono, type Context } from 'hono'
import { requirePermission } from '../auth/principal'
import { getSource } from '../catalog/agents'
import {
  cancelDiskRestore,
  estimateDiskRestore,
  getRestore,
  latestRestoreFor,
  parseScope,
  parseTier,
  restoreFolders,
  restoreView,
  RestoreError,
  startDiskRestore,
  thawAgain,
} from '../catalog/disk-restore'
import type { DamEnv } from '../env'
import { logActivity } from '../lib/activity'
import { BadRequest, readJsonObject } from '../lib/http'

export const restoreRoutes = new Hono<DamEnv>()
restoreRoutes.use('*', requirePermission('sources:manage'))

function failure(c: Context<DamEnv>, error: unknown) {
  if (error instanceof RestoreError) return c.json({ error: error.code, message: error.message }, error.status)
  if (error instanceof BadRequest) return c.json({ error: 'invalid_request', message: error.message }, 400)
  throw error
}

restoreRoutes.get('/folders', async (c) => {
  try {
    return c.json(await restoreFolders(c.env.DB, c.req.query('from') ?? ''))
  } catch (error) {
    return failure(c, error)
  }
})

/** Cost and time before starting. `to` (optional) is the helper that would write: its speed sizes the download. */
restoreRoutes.post('/estimate', async (c) => {
  try {
    const body = await readJsonObject(c)
    const from = typeof body.from === 'string' ? await getSource(c.env.DB, body.from) : null
    if (!from) throw new RestoreError('from must be a helper.')
    const to = typeof body.to === 'string' ? await getSource(c.env.DB, body.to) : null
    return c.json(await estimateDiskRestore(c.env.DB, from, parseScope(body), parseTier(body.tier), to))
  } catch (error) {
    return failure(c, error)
  }
})

restoreRoutes.post('/', async (c) => {
  try {
    const body = await readJsonObject(c)
    const userId = c.get('principal')!.userId
    const { id, estimate } = await startDiskRestore(c.env.DB, body, userId)
    const restore = (await restoreView(c.env.DB, id))!
    await logActivity(c.env.DB, {
      userId,
      action: 'disk_restore.started',
      targetType: 'source',
      targetId: restore.to.id,
      details: { from: restore.from.name, to: restore.to.name, destination: restore.destination, photos: estimate.photos, tier: restore.tier },
    })
    return c.json({ id }, 201)
  } catch (error) {
    return failure(c, error)
  }
})

/** The newest restore a helper writes (`?to=`), or null. */
restoreRoutes.get('/', async (c) => {
  const to = c.req.query('to')
  if (!to) return c.json({ error: 'invalid_request', message: 'to is the helper whose restore to show.' }, 400)
  return c.json({ restore: await latestRestoreFor(c.env.DB, to) })
})

restoreRoutes.get('/:id', async (c) => {
  const view = await restoreView(c.env.DB, c.req.param('id'))
  return view ? c.json(view) : c.json({ error: 'not_found' }, 404)
})

restoreRoutes.post('/:id/cancel', async (c) => {
  const restore = await getRestore(c.env.DB, c.req.param('id'))
  if (!restore) return c.json({ error: 'not_found' }, 404)
  if (await cancelDiskRestore(c.env.DB, restore.id)) {
    await logActivity(c.env.DB, { userId: c.get('principal')!.userId, action: 'disk_restore.cancelled', targetType: 'source', targetId: restore.to_source_id })
  }
  return c.json(await restoreView(c.env.DB, restore.id))
})

/** Thaw again what expired before the helper fetched it: it costs again, so only on a person's click. */
restoreRoutes.post('/:id/thaw-again', async (c) => {
  try {
    const items = await thawAgain(c.env.DB, c.req.param('id'))
    const view = (await restoreView(c.env.DB, c.req.param('id')))!
    if (items > 0) {
      await logActivity(c.env.DB, { userId: c.get('principal')!.userId, action: 'disk_restore.thaw_again', targetType: 'source', targetId: view.to.id, details: { photos: items } })
    }
    return c.json(view)
  } catch (error) {
    return failure(c, error)
  }
})
