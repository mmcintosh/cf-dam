/**
 * The cf-dam NAS agent. Pairs once (a code you type into cf-dam), then indexes the folders chosen
 * in cf-dam: every 15 minutes, or at once when asked. Reads photos; never changes, moves or deletes them. It writes
 * only to get photos back (restore.ts), into a folder it can write, and never over a file.
 */
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Api, ApiError, Paused, Unpaired, type FetchLike } from './api.ts'
import { archivePass, newArchiveProgress, NotArchiving, type ArchiveSettings, type BucketBackoff } from './archive.ts'
import { loadConfig, VERSION, type AgentConfig } from './config.ts'
import { Extractor } from './extract.ts'
import { FACE_MODEL, hasFaceModel } from './faces.ts'
import { findOlderFaces, newProgress, scanRoots, type Ctx, type Root } from './pipeline.ts'
import { canWrite, newRestoreProgress, restorePass, tidyRestores, type RestoreJob } from './restore.ts'
import { State } from './state.ts'
import { serveStatus, type StatusView } from './status.ts'
import { isSystemVolume, listVolumes, locate, toAgentPath, type Volume } from './volumes.ts'
import { homedir } from 'node:os'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args)

interface Config {
  source: { id: string; name: string; paused: boolean }
  roots: Root[]
  /** Every folder, including those switched off (whose state is kept). Older cf-dams don't send it. */
  knownRoots?: string[]
  scanIntervalMinutes: number
  defaultExcludes: string[]
  /** Where originals are archived and when; null: not archiving. Older cf-dams don't send it. */
  archive?: ArchiveSettings | null
}

const clipText = <T extends string | null>(text: T, n: number): T => (text && text.length > n ? (`${text.slice(0, n - 1)}…` as T) : text)

export class Agent {
  readonly state: State
  readonly api: Api
  readonly extractor: Extractor
  private stopping = false
  private paused = false
  private rescan = true
  private scanIntervalMs = 15 * 60_000
  private view: StatusView
  /** cf-dam's refusals of the key in a row; only a few in a row mean it is really gone. */
  private refusals = 0
  private archiveProgress = newArchiveProgress()
  /** How long to leave a bucket that refused everything (kept across passes). */
  private bucketBackoff: BucketBackoff = { until: 0, waitMs: 0 }
  /** The parts' PUTs to the bucket go through this; tests put faults in its way. */
  archiveFetch: FetchLike | undefined
  /** Folders the last whole scan couldn't read: kept between scans, so cf-dam's alert doesn't flicker. */
  private denied: string[] = []
  /** The config of the last scan: its folders and archive settings. */
  private lastConfig: Config | null = null
  /** Find faces is on in cf-dam, with the epoch to send boxes under (heard with each heartbeat); null when off. */
  private facesEpoch: number | null = null
  private canFaces: boolean | null = null
  /** Get it back: the restore cf-dam's last heartbeat answer named for this helper (null: none running). */
  private restoreAsked: RestoreJob | null = null
  /** What this helper tells cf-dam it is doing with a restore, until cf-dam stops naming it. */
  private restoreReport: { id: string; status: 'running' | 'stopped'; error?: string } | null = null
  private restoreProgress = newRestoreProgress()
  private restoring = false
  /** The folders last reported as writable: a restore goes only into one of them (or a folder inside one). */
  private writable: string[] = []
  /** The restore's downloads go through this; tests stand in their own. */
  restoreFetch: FetchLike | undefined

  constructor(
    readonly config: AgentConfig,
    api?: Api,
    /** Where drives come from: the OS normally; tests stand in their own. */
    private readonly volumeLister: () => Promise<Volume[]> = listVolumes,
    /** How often to tell cf-dam it's alive, also in the middle of a scan. */
    private readonly heartbeatMs = 60_000,
  ) {
    this.state = new State(config.dataDir)
    this.state.newVersion(VERSION)
    this.api = api ?? new Api(config.url)
    this.extractor = new Extractor(config.workers)
    this.view = { name: config.name, version: VERSION, url: config.url, phase: 'starting', pairingCode: null, progress: newProgress(), done: 0, failed: 0, previewsLater: 0, lastScanAt: null, message: null }
  }

  status = (): StatusView => {
    const counts = this.state.counts()
    return { ...this.view, done: counts.done, failed: counts.error, previewsLater: counts.previewsLater, restore: this.restoreProgress.id ? this.restoreProgress : null }
  }

  stop(): void {
    this.stopping = true
  }

  /** Pair with cf-dam if this agent has no key yet. */
  async pair(): Promise<void> {
    const saved = this.state.credentials(this.config.url)
    if (saved) {
      this.api.apiKey = saved.apiKey
      return
    }
    this.api.apiKey = null
    while (!this.stopping) {
      const start = await this.api.call<{ deviceCode: string; userCode: string; interval: number; expiresIn: number; verificationUrl: string }>('POST', '/api/agent/pair/start', {
        name: this.config.name,
        platform: `${process.platform}/${process.arch}`,
        version: VERSION,
        // After a restore from a backup, cf-dam can give this agent its old entry back.
        previousSourceId: this.state.previousSourceId(),
      })
      const { deviceCode, userCode, interval, verificationUrl } = start.body
      this.view.phase = 'pairing'
      this.view.pairingCode = userCode
      log(`To connect this agent, open ${verificationUrl} and enter the code ${userCode}`)
      for (;;) {
        if (this.stopping) return
        await sleep(interval * 1000)
        const poll = await this.api.call<{ status: string; apiKey?: string; sourceId?: string }>('POST', '/api/agent/pair/poll', { deviceCode })
        if (poll.body.status === 'approved' && poll.body.apiKey && poll.body.sourceId) {
          this.state.saveCredentials({ url: this.config.url, apiKey: poll.body.apiKey, sourceId: poll.body.sourceId })
          this.api.apiKey = poll.body.apiKey
          this.view.pairingCode = null
          log('Paired. Choose folders to index in cf-dam.')
          return
        }
        if (poll.status === 410) break // expired: start again with a fresh code
      }
    }
  }

  /** Tell cf-dam we're alive and what we're doing; learn whether to pause or rescan. */
  async heartbeat(): Promise<void> {
    this.canFaces ??= await hasFaceModel()
    const r = this.restoreProgress
    const res = await this.api.call<{ paused: boolean; rescan: boolean; resend?: string[]; faces?: { epoch: number } | null; findFaces?: { assetId: string }[]; archiveRetry?: boolean; archiveHeld?: 'archive' | 'keep'; archiveAgain?: string[]; restore?: RestoreJob }>('POST', '/api/agent/heartbeat', {
      version: VERSION,
      platform: `${process.platform}/${process.arch}`,
      // Archiving first: cf-dam keeps 8,000 characters of this, and what archiving couldn't do mustn't be what's cut.
      status: {
        archive: { ...this.archiveProgress, lastError: clipText(this.archiveProgress.lastError, 300), ...this.state.archiveCounts() },
        ...(r.id
          ? { restore: { id: r.id, phase: r.phase, current: clipText(r.current, 200), written: r.written, alreadyThere: r.alreadyThere, beside: r.beside, failed: r.failed, expired: r.expired, waiting: r.waiting, bytesWritten: r.bytesWritten, speed: r.speed, lastError: clipText(r.lastError, 300) } }
          : {}),
        phase: this.view.phase,
        ...this.view.progress,
        ...this.state.counts(),
        denied: this.denied.slice(0, 20).map((d) => clipText(d, 200)),
      },
      // Faces (PLAN-FN2-v2): only a helper with the model cf-dam expects is told whether they're on.
      ...(this.canFaces ? { faces: FACE_MODEL } : {}),
      // Get it back: what this helper is doing with the restore cf-dam named.
      ...(this.restoreReport ? { restore: this.restoreReport } : {}),
    })
    this.paused = res.body.paused
    // A restore runs while cf-dam names it; gone from the answer (done, cancelled, stopped), the helper stops writing.
    const asked = res.body.restore
    this.restoreAsked = asked && typeof asked.id === 'string' && typeof asked.destination === 'string' ? { id: asked.id, destination: asked.destination } : null
    if (this.restoreReport && this.restoreReport.id !== this.restoreAsked?.id) this.restoreReport = null
    const faces = res.body.faces?.epoch ?? null
    if (faces === null && this.facesEpoch !== null) this.state.clearFaces()
    this.facesEpoch = faces
    if (faces !== null && res.body.findFaces?.length) this.state.askFaces(res.body.findFaces.map((f) => f.assetId))
    if (res.body.rescan) this.rescan = true
    // "Try them again" on the Computers and NAS page: every file given up on gets its tries back.
    if (res.body.archiveRetry) log(`Trying ${this.state.archiveRetryAll()} files that couldn't be archived again.`)
    // Files held because their bytes changed without their date moving: a person chose. Either way the unfinished
    // uploads go; "archive" sends the files as they are now, "keep" leaves the copy already in the bucket.
    if (res.body.archiveHeld === 'archive' || res.body.archiveHeld === 'keep') {
      for (const assetId of this.state.archiveHeldChoice(res.body.archiveHeld)) {
        const upload = this.state.upload(assetId)
        if (upload) await this.api.call('POST', '/api/agent/archive/abort', { uploadId: upload.upload_id }).catch(() => {})
        this.state.dropUpload(assetId)
      }
    }
    // Photos whose copy in the bucket the storage check found missing or changed: archived again.
    if (res.body.archiveAgain?.length) {
      const n = this.state.archiveAgain(res.body.archiveAgain)
      if (n > 0) log(`cf-dam found ${n} archived copies missing or changed in the bucket; archiving those files again.`)
    }
    // Photos whose previews cf-dam lost (after a restore, say): sent again on the next scan.
    if (res.body.resend?.length) log(`cf-dam asked for the previews of ${this.state.resend(res.body.resend)} photos again.`)
    this.refusals = 0
  }

  private volumes: Volume[] = []

  /**
   * The folders cf-dam can offer, and the only ones it lets people choose (or folders inside them).
   * In Docker: the photos folder (a NAS's whole drive, usually) three levels down (/volume1/photo/2024),
   * and AGENT_FOLDERS. On a Mac or PC: each drive and mounted share but the system disk (and their
   * folders), Pictures, and AGENT_FOLDERS.
   */
  async reportFolders(): Promise<void> {
    this.volumes = await this.volumeLister().catch(() => [])
    const folders: string[] = []
    /** Folders under `top`, a level at a time down to `levels`, so a cut at 500 drops the deepest first. */
    const list = (top: string, levels: number) => {
      let level = [top]
      for (let depth = 1; depth <= levels && level.length > 0; depth++) {
        const next: string[] = []
        for (const dir of level) {
          let names: string[] = []
          try {
            names = readdirSync(dir)
          } catch {
            continue
          }
          for (const name of names.sort()) {
            if (name.startsWith('.') || name.startsWith('@') || name.startsWith('#')) continue
            const path = join(dir, name)
            try {
              if (statSync(path).isDirectory()) next.push(path)
            } catch {
              // unreadable: not offered
            }
          }
        }
        folders.push(...next)
        level = next
      }
    }
    if (this.config.photosDir) {
      for (const top of [this.config.photosDir, ...this.config.extraFolders]) {
        folders.push(top)
        list(top, 3)
      }
    } else {
      for (const v of this.volumes) {
        if (isSystemVolume(v)) continue
        folders.push(v.path)
        list(v.path, 1)
      }
      folders.push(join(homedir(), 'Pictures'))
      for (const f of this.config.extraFolders) {
        folders.push(f)
        list(f, 1)
      }
    }
    // Get it back: the folders a restore may write into. In Docker only the restore mount (photo folders are
    // read-only); on a Mac or PC each top folder offered. A test file proves each, once a report.
    // Windows isn't a place to write yet (plans/PLAN-GET-IT-BACK-v2.md, section 1).
    const tops = this.config.photosDir
      ? [this.config.restoreDir]
      : process.platform === 'win32'
        ? []
        : [...this.volumes.filter((v) => !isSystemVolume(v)).map((v) => v.path), join(homedir(), 'Pictures'), ...this.config.extraFolders, this.config.restoreDir]
    const writable: string[] = []
    for (const top of new Set(tops.filter((t): t is string => Boolean(t)))) if (await canWrite(top)) writable.push(toAgentPath(top))
    this.writable = writable.slice(0, 50)
    await this.api.call('POST', '/api/agent/folders', {
      folders: [...new Set(folders.map(toAgentPath))].slice(0, 500),
      volumes: this.volumes,
      writable: this.writable,
    })
  }

  /** One pass over every enabled folder. */
  /**
   * After pairing again as the same entry (a restore from a backup, most likely): photos sent since that backup are no
   * longer in the catalog, though this agent holds them as sent. Ask cf-dam about every photo id, a page at a time,
   * and forget the files of those it doesn't know, so the scan sends them again. Picks up where it was after a restart.
   */
  async reconcile(): Promise<void> {
    let after = this.state.reconcileAfter()
    let forgotten = 0
    while (after !== null && !this.stopping) {
      const ids = this.state.assetIdsAfter(after, 1000)
      if (ids.length === 0) {
        this.state.forgetAssets([], null)
        break
      }
      let unknown: string[]
      try {
        unknown = (await this.api.call<{ unknown: string[] }>('POST', '/api/agent/known', { assetIds: ids })).body.unknown
      } catch (error) {
        // An older cf-dam, without the question: nothing to check against.
        if (error instanceof ApiError && error.status === 404 && error.code === null) {
          this.state.forgetAssets([], null)
          break
        }
        throw error
      }
      this.state.forgetAssets(unknown, ids.at(-1)!)
      forgotten += unknown.length
      after = ids.at(-1)!
    }
    if (forgotten > 0) log(`cf-dam doesn't have ${forgotten} photos this helper sent (restored from an earlier backup?): sending them again.`)
  }

  async scanAll(): Promise<void> {
    await this.reconcile()
    this.volumes = await this.volumeLister().catch(() => this.volumes)
    const { body: config } = await this.api.call<Config>('GET', '/api/agent/config')
    this.lastConfig = config
    this.scanIntervalMs = Math.max(1, config.scanIntervalMinutes) * 60_000
    this.state.keepRoots(config.knownRoots ?? config.roots.map((r) => r.id))
    if (config.source.paused) {
      this.paused = true
      return
    }
    this.view.phase = 'scanning'
    this.view.progress = newProgress()
    // Keep cf-dam posted during a long scan: the agent shows as online, and a pause or a rescan
    // clicked in cf-dam is heard within a minute (a pause stops the scan between files).
    let beating = false
    const beat = setInterval(() => {
      if (beating) return
      beating = true
      this.heartbeat()
        .catch(() => {})
        .finally(() => (beating = false))
    }, this.heartbeatMs)
    try {
      log(`Scanning ${config.roots.map((r) => r.path).join(', ') || 'nothing yet'}`)
      await scanRoots(
        {
          api: this.api,
          state: this.state,
          extractor: this.extractor,
          workers: this.config.workers,
          thumbsFirstOver: this.config.thumbsFirstOver,
          defaultExcludes: config.defaultExcludes,
          progress: this.view.progress,
          shouldStop: () => this.stopping || this.paused,
          ...this.facesHooks(),
        },
        config.roots.map((root) => ({ root, here: locate(root, this.volumes) })),
      )
    } finally {
      clearInterval(beat)
    }
    const p = this.view.progress
    if (!this.stopping && !this.paused) this.denied = p.denied.slice(0, 20)
    log(`Scan done: ${p.found} found, ${p.sent} sent, ${p.failed} failed, ${p.missing} missing`)
    this.view.lastScanAt = new Date().toISOString()
    this.view.phase = this.paused ? 'paused' : 'idle'
  }

  private facesHooks(): Pick<Ctx, 'faces' | 'facesOff'> {
    return {
      faces: () => (this.facesEpoch === null ? null : { epoch: this.facesEpoch }),
      facesOff: () => {
        this.facesEpoch = null
        this.state.clearFaces()
      },
    }
  }

  /** Between scans, older photos cf-dam asked about for faces, for about a minute at a time. Returns how many. */
  async facesAll(): Promise<number> {
    const config = this.lastConfig
    if (!config || this.facesEpoch === null) return 0
    const ctx: Ctx = {
      api: this.api,
      state: this.state,
      extractor: this.extractor,
      workers: this.config.workers,
      defaultExcludes: config.defaultExcludes,
      progress: newProgress(),
      shouldStop: () => this.stopping || this.paused,
      ...this.facesHooks(),
    }
    const roots = config.roots.map((root) => ({ root, here: locate(root, this.volumes) }))
    const until = Date.now() + 50_000
    let looked = 0
    while (Date.now() < until && !this.stopping && !this.paused && this.facesEpoch !== null) {
      const n = await findOlderFaces(ctx, roots, this.config.workers * 4)
      if (n === 0) break
      looked += n
    }
    return looked
  }

  /** An archiving pass, with cf-dam kept posted as during a scan. */
  async archiveAll(): Promise<void> {
    const config = this.lastConfig
    if (!config?.archive) {
      this.archiveProgress = newArchiveProgress()
      return
    }
    let beating = false
    const beat = setInterval(() => {
      if (beating) return
      beating = true
      this.heartbeat()
        .catch(() => {})
        .finally(() => (beating = false))
    }, this.heartbeatMs)
    try {
      await archivePass({
        api: this.api,
        state: this.state,
        settings: config.archive,
        roots: new Map(config.roots.map((root) => [root.id, locate(root, this.volumes)])),
        progress: this.archiveProgress,
        shouldStop: () => this.stopping || this.paused,
        budgetMs: this.scanIntervalMs,
        backoff: this.bucketBackoff,
        fetchImpl: this.archiveFetch,
        log,
      })
    } catch (error) {
      // cf-dam says this helper doesn't archive (to that bucket) any more: off until the next config says otherwise.
      if (!(error instanceof NotArchiving)) throw error
      log('Archiving stopped:', error.message)
      if (this.lastConfig) this.lastConfig = { ...this.lastConfig, archive: null }
      this.archiveProgress = newArchiveProgress()
    } finally {
      clearInterval(beat)
    }
  }

  /**
   * Get it back: a pass of the restore cf-dam named, with cf-dam kept posted. Returns whether there's more to write
   * at once (otherwise the helper rests its minute: photos are thawing, or it's done).
   */
  async restoreAll(): Promise<boolean> {
    const job = this.restoreAsked
    if (!job) return false
    this.restoring = true
    this.restoreReport = { id: job.id, status: 'running' }
    let beating = false
    const beat = setInterval(() => {
      if (beating) return
      beating = true
      this.heartbeat()
        .catch(() => {})
        .finally(() => (beating = false))
    }, this.heartbeatMs)
    try {
      const outcome = await restorePass({
        api: this.api,
        state: this.state,
        restore: job,
        progress: this.restoreProgress,
        writable: this.writable,
        // Stopped, paused, or cf-dam no longer names it (cancelled): the part file stays until it's tidied.
        shouldStop: () => this.stopping || this.paused || this.restoreAsked?.id !== job.id,
        budgetMs: this.scanIntervalMs,
        fetchImpl: this.restoreFetch,
        asRoot: process.getuid?.() === 0,
        log,
      })
      if (outcome === 'stopped') this.restoreReport = { id: job.id, status: 'stopped', error: clipText(this.restoreProgress.lastError, 300) ?? undefined }
      // Over on this side: nothing more until the next heartbeat names it again.
      if (outcome !== 'more' && outcome !== 'waiting' && this.restoreAsked?.id === job.id) this.restoreAsked = null
      return outcome === 'more'
    } finally {
      clearInterval(beat)
      this.restoring = false
    }
  }

  /** Restores cf-dam no longer names: their unfinished part files removed. Never while one is being written. */
  async tidyRestores(): Promise<void> {
    if (this.restoring) return
    await tidyRestores(this.state, this.restoreAsked?.id ?? this.restoreReport?.id ?? null, log)
  }

  async run(): Promise<void> {
    serveStatus(this.config.port, this.config.host, this.status, (message) => log(message))
    log(`cf-dam agent ${VERSION} for ${this.config.url}, ${this.config.workers} at a time; status on ${this.config.host}:${this.config.port}`)
    while (!this.stopping) {
      try {
        await this.pair()
        await this.reportFolders()
        let lastScan = 0
        let lastFolders = Date.now()
        while (!this.stopping) {
          await this.heartbeat()
          await this.tidyRestores()
          // A drive plugged in or out (or a share mounted): tell cf-dam, and scan at once.
          const volumes = await this.volumeLister().catch(() => this.volumes)
          const changed = volumes.map((v) => `${v.id}@${v.path}`).sort().join('|') !== this.volumes.map((v) => `${v.id}@${v.path}`).sort().join('|')
          if (changed || Date.now() - lastFolders > 3_600_000) {
            await this.reportFolders()
            lastFolders = Date.now()
            if (changed) this.rescan = true
          }
          if (this.paused) {
            this.view.phase = 'paused'
          } else if (this.rescan || Date.now() - lastScan > this.scanIntervalMs) {
            this.rescan = false
            await this.scanAll()
            lastScan = Date.now()
          } else {
            this.view.phase = 'idle'
          }
          // Between scans: get photos back when cf-dam asks (archiving waits meanwhile), else archive, for at most a
          // scan interval at a time.
          let more = false
          if (!this.paused && !this.stopping) {
            if (this.restoreAsked) more = await this.restoreAll()
            else await this.archiveAll()
          }
          // Then older photos to look at for faces, when cf-dam asked (about a minute's work); otherwise a minute's rest.
          const looked = !more && !this.paused && !this.stopping && this.facesEpoch !== null ? await this.facesAll() : 0
          if (looked === 0 && !more) await sleep(60_000)
        }
      } catch (error) {
        if (error instanceof Unpaired) {
          // Once could be a deploy or a hiccup; three times a minute apart, the key is gone. The file
          // list is kept until the new pairing says whether it's still the same source.
          if (++this.refusals < 3) {
            log('cf-dam refused this agent’s key; checking again in a minute.')
            await sleep(60_000)
            continue
          }
          log('cf-dam no longer accepts this agent’s key. Pairing again.')
          this.refusals = 0
          this.state.clearCredentials()
          continue
        }
        if (error instanceof Paused) {
          this.paused = true
          continue
        }
        this.view.phase = 'error'
        this.view.message = error instanceof Error ? error.message : String(error)
        log('Error:', this.view.message, '— retrying in a minute')
        await sleep(60_000)
      }
    }
    await this.extractor.end()
  }
}

// Started as a program (not imported by tests).
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('agent.mjs')) {
  const agent = new Agent(loadConfig())
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      log('Stopping…')
      agent.stop()
      // Stopped on purpose: whatever is being read by then isn't to blame.
      setTimeout(() => {
        agent.state.clearReading()
        process.exit(0)
      }, 5_000).unref()
    })
  }
  void agent.run()
}
