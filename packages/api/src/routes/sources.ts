/** People managing NAS agents: approve a pairing code, choose folders, pause, rescan, revoke. */
import { Hono, type Context } from 'hono'
import { requirePermission } from '../auth/principal'
import {
  addRoot,
  AgentError,
  approvePairing,
  getSource,
  listRoots,
  pendingPairing,
  reconnectableSources,
  removeRoot,
  revokeSource,
  rootJson,
  updateRoot,
  type SourceRow,
} from '../catalog/agents'
import type { DamEnv } from '../env'
import { logActivity } from '../lib/activity'
import { parseArchiveSettings, validArchiveSettings } from '../catalog/archive'
import { BadRequest, readJsonObject } from '../lib/http'
import { say } from '../lib/language'
import { nowIso } from '../lib/time'

export const sourceRoutes = new Hono<DamEnv>()
sourceRoutes.use('*', requirePermission('sources:manage'))

function failure(c: Context<DamEnv>, error: unknown) {
  if (error instanceof AgentError) return c.json({ error: 'invalid_request', message: error.message }, error.status)
  if (error instanceof BadRequest) return c.json({ error: 'invalid_request', message: error.message }, 400)
  throw error
}

const parse = <T>(value: string, fallback: T): T => {
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

/** An agent is online if it sent a heartbeat in the last three minutes. */
const ONLINE_MS = 3 * 60_000

async function sourceJson(db: D1Database, s: SourceRow) {
  const [roots, counts] = await Promise.all([
    listRoots(db, s.id),
    db
      .prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN l.state = 'missing' THEN 1 ELSE 0 END) AS missing,
                SUM(CASE WHEN a.status = 'processing' THEN 1 ELSE 0 END) AS processing
         FROM asset_locations l JOIN assets a ON a.id = l.asset_id AND a.deleted_at IS NULL WHERE l.connection_id = ?`,
      )
      .bind(s.connection_id)
      .first<{ total: number; missing: number | null; processing: number | null }>(),
  ])
  return {
    id: s.id,
    name: s.name,
    platform: s.platform,
    version: s.version,
    lastSeenAt: s.last_seen_at,
    online: !!s.last_seen_at && Date.now() - Date.parse(s.last_seen_at) < ONLINE_MS,
    paused: s.paused === 1,
    revoked: s.revoked_at !== null,
    // Back from a backup without its key: waiting for its agent to pair again.
    waiting: s.revoked_at === null && !s.key_hash,
    status: parse<Record<string, unknown>>(s.status, {}),
    folders: parse<string[]>(s.folders, []),
    volumes: parse<{ id: string; label: string | null; path: string; removable: boolean }[]>(s.volumes, []),
    // Folders it can write to (Get it back); none before helper 0.2.0.
    writable: parse<string[]>(s.writable ?? '[]', []),
    roots: roots.map(rootJson),
    archive: parseArchiveSettings(s.archive),
    photos: { total: counts?.total ?? 0, missing: counts?.missing ?? 0, processing: counts?.processing ?? 0 },
    createdAt: s.created_at,
  }
}

sourceRoutes.get('/', async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM sources ORDER BY revoked_at IS NOT NULL, created_at').all<SourceRow>()
  return c.json({ sources: await Promise.all(results.map((s) => sourceJson(c.env.DB, s))) })
})

/** Look a code up before approving, so people see which agent is asking. */
sourceRoutes.get('/pair/:code', async (c) => {
  const row = await pendingPairing(c.env.DB, c.req.param('code'))
  if (!row) return c.json({ error: 'not_found', message: say('err.codeUnknown') }, 404)
  // Entries waiting for their agent (after a restore); the one this agent says it had first.
  const waiting = await reconnectableSources(c.env.DB)
  const previous = waiting.find((s) => s.id === row.previous_source_id) ?? null
  return c.json({ name: row.name, platform: row.platform, version: row.version, expiresAt: row.expires_at, previous, reconnectable: waiting })
})

sourceRoutes.post('/pair', async (c) => {
  try {
    const body = await readJsonObject(c)
    if (typeof body.code !== 'string') throw new BadRequest('code is required.')
    const principal = c.get('principal')!
    const sourceId = typeof body.sourceId === 'string' && body.sourceId ? body.sourceId : null
    const source = await approvePairing(c.env, body.code, { name: typeof body.name === 'string' ? body.name : null, userId: principal.userId, sourceId })
    await logActivity(c.env.DB, { userId: principal.userId, action: sourceId ? 'source.reconnected' : 'source.paired', targetType: 'source', targetId: source.id, details: { name: source.name } })
    return c.json({ source: await sourceJson(c.env.DB, (await getSource(c.env.DB, source.id))!) }, 201)
  } catch (error) {
    return failure(c, error)
  }
})

async function loadSource(c: Context<DamEnv>): Promise<SourceRow | null> {
  return getSource(c.env.DB, c.req.param('id')!)
}

sourceRoutes.patch('/:id', async (c) => {
  const source = await loadSource(c)
  if (!source) return c.json({ error: 'not_found' }, 404)
  try {
    const body = await readJsonObject(c)
    const sets: string[] = []
    const params: unknown[] = []
    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 80) throw new BadRequest('name is 1–80 characters.')
      sets.push('name = ?')
      params.push(body.name.trim())
      // The connection carries the same name, shown wherever an original's location is.
      await c.env.DB.prepare('UPDATE storage_connections SET name = ? WHERE id = ?').bind(body.name.trim(), source.connection_id).run()
    }
    if (body.paused !== undefined) {
      if (typeof body.paused !== 'boolean') throw new BadRequest('paused is true or false.')
      sets.push('paused = ?')
      params.push(body.paused ? 1 : 0)
    }
    if (body.archive !== undefined) {
      sets.push('archive = ?')
      params.push(JSON.stringify(await validArchiveSettings(c.env.DB, body.archive)))
    }
    if (sets.length > 0) await c.env.DB.prepare(`UPDATE sources SET ${sets.join(', ')} WHERE id = ?`).bind(...params, source.id).run()
    return c.json({ source: await sourceJson(c.env.DB, (await loadSource(c))!) })
  } catch (error) {
    return failure(c, error)
  }
})

sourceRoutes.post('/:id/rescan', async (c) => {
  const source = await loadSource(c)
  if (!source) return c.json({ error: 'not_found' }, 404)
  await c.env.DB.prepare('UPDATE sources SET rescan = 1 WHERE id = ?').bind(source.id).run()
  return c.json({ ok: true })
})

/** "Try them again": the helper gives every file it gave up archiving its tries back, at its next heartbeat. */
sourceRoutes.post('/:id/archive/retry', async (c) => {
  const source = await loadSource(c)
  if (!source) return c.json({ error: 'not_found' }, 404)
  await c.env.DB.prepare('UPDATE sources SET archive_retry_at = ? WHERE id = ?').bind(nowIso(), source.id).run()
  return c.json({ ok: true })
})

/**
 * Files the helper held because their bytes changed without their date moving: archive them as they are now, or keep
 * the copy already in the bucket. Passed to the helper at its next heartbeat; logged, since it decides which copy
 * is kept.
 */
sourceRoutes.post('/:id/archive/held', async (c) => {
  const source = await loadSource(c)
  if (!source) return c.json({ error: 'not_found' }, 404)
  const { choice } = await readJsonObject(c)
  if (choice !== 'archive' && choice !== 'keep') return c.json({ error: 'invalid_request', message: 'choice is "archive" or "keep".' }, 400)
  await c.env.DB.prepare('UPDATE sources SET archive_held_choice = ? WHERE id = ?').bind(choice, source.id).run()
  await logActivity(c.env.DB, { userId: c.get('principal')!.userId, action: choice === 'archive' ? 'archive.held_archived' : 'archive.held_kept', targetType: 'source', targetId: source.id, details: { name: source.name } })
  return c.json({ ok: true })
})

sourceRoutes.delete('/:id', async (c) => {
  if (!(await revokeSource(c.env.DB, c.req.param('id')))) return c.json({ error: 'not_found' }, 404)
  await logActivity(c.env.DB, { userId: c.get('principal')!.userId, action: 'source.revoked', targetType: 'source', targetId: c.req.param('id') })
  return c.body(null, 204)
})

sourceRoutes.post('/:id/roots', async (c) => {
  const source = await loadSource(c)
  if (!source || source.revoked_at) return c.json({ error: 'not_found' }, 404)
  try {
    const root = await addRoot(c.env.DB, source.id, await readJsonObject(c))
    return c.json({ root: rootJson(root) }, 201)
  } catch (error) {
    return failure(c, error)
  }
})

sourceRoutes.patch('/:id/roots/:rootId', async (c) => {
  const source = await loadSource(c)
  if (!source) return c.json({ error: 'not_found' }, 404)
  try {
    const root = await updateRoot(c.env.DB, source.id, c.req.param('rootId'), await readJsonObject(c))
    return root ? c.json({ root: rootJson(root) }) : c.json({ error: 'not_found' }, 404)
  } catch (error) {
    return failure(c, error)
  }
})

sourceRoutes.delete('/:id/roots/:rootId', async (c) => {
  const source = await loadSource(c)
  if (!source || !(await removeRoot(c.env.DB, source, c.req.param('rootId')))) return c.json({ error: 'not_found' }, 404)
  return c.body(null, 204)
})

/**
 * The agent image the compose file names: a tag the agent's release workflow publishes
 * (.github/workflows/agent.yml). Before 1.0 that's major.minor; there is no '0'.
 */
export const AGENT_IMAGE_TAG = '0.2'

/**
 * Where each kind of NAS keeps its shared folders (the drive the helper may read), and where the
 * compose file goes. The drive is mounted read-only at the same path inside the container (QNAP's
 * shared folders are links into it, which only resolve there), so nothing in the file needs
 * changing: people choose the photo folders on the Computers and NAS page afterwards.
 */
export const NAS_KINDS = {
  synology: { root: '/volume1', where: 'In Synology Container Manager: Project → Create → paste this.' },
  qnap: { root: '/share', where: 'In QNAP Container Station: Applications → Create → paste this.' },
  ugreen: { root: '/volume1', where: 'In the UGREEN Docker app: create a project and paste this.' },
  terramaster: { root: '/Volume1', where: 'In TerraMaster Docker Manager: create a project (compose) and paste this.' },
  asustor: { root: '/volume1', where: 'In Portainer (from App Central): Stacks → Add stack → paste this.' },
  truenas: { root: '/mnt', where: 'In TrueNAS (24.10 or later): Apps → Discover Apps → ⋮ → Install via YAML → paste this.' },
  unraid: { root: '/mnt/user', where: 'On Unraid with the Compose Manager plugin: Add New Stack → paste this.' },
  omv: { root: '/srv', where: 'In OpenMediaVault (with omv-extras): Services → Compose → Files → Add → paste this.' },
  linux: { root: '/home', where: 'Save as docker-compose.yml, then run: docker compose up -d' },
} as const
export type NasKind = keyof typeof NAS_KINDS

/** The compose file for this deployment and that kind of NAS (`?nas=`, Synology when absent). Paste it as it is. */
sourceRoutes.get('/compose', (c) => {
  const url = new URL(c.req.url).origin
  const asked = c.req.query('nas') ?? 'synology'
  const nas = NAS_KINDS[(asked in NAS_KINDS ? asked : 'synology') as NasKind]
  const yaml = `# cf-dam helper. ${nas.where}
# Nothing to change: it may read (never change) ${nas.root}, and you choose the photo folders in cf-dam.
services:
  cf-dam-agent:
    # For video previews too, use cf-dam-agent:${AGENT_IMAGE_TAG}-video (about 465 MB larger).
    image: ghcr.io/mmcintosh/cf-dam-agent:${AGENT_IMAGE_TAG}
    restart: unless-stopped
    environment:
      CF_DAM_URL: ${url}
      PHOTOS_DIR: ${nas.root}
      # Photos on another drive too? Add it below (read-only, :ro) and here, e.g. AGENT_FOLDERS: /volume2
    volumes:
      - ${nas.root}:${nas.root}:ro
      - cf-dam-agent-data:/data
      # To get photos back onto the NAS (Get it back), a folder it may write to:
      # - ${nas.root}/restore:/restore
    ports:
      - "8790:8790"
    cpu_shares: 256
    mem_limit: 1g
volumes:
  cf-dam-agent-data:
`
  return c.text(yaml, 200, { 'Content-Type': 'text/yaml; charset=utf-8' })
})
