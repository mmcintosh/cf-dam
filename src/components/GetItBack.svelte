<script lang="ts">
  /**
   * Get it back (PLAN-GET-IT-BACK v2 section 2): choose a helper's folders whose files are gone, a helper and a
   * folder to write them into, see what it costs, start; then follow each helper's restore on the same page.
   */
  import { format, t, tHtml } from '@cf-dam/i18n/client'
  import type { MessageKey } from '@cf-dam/i18n'
  import { onMount } from 'svelte'
  import { api } from '../lib/auth-client'
  import {
    cleanSubfolder,
    folderName,
    folderNames,
    folderTree,
    isInside,
    ITEM_STATES,
    joinPath,
    parentOf,
    RESTORE_HELPER_VERSION,
    sampleFolder,
    targetFolder,
    versionAtLeast,
    type FolderNode,
    type ItemState,
    type RestoreEstimate,
    type RestoreFolders,
    type RestoreStatus,
    type RestoreView,
    type Tier,
  } from '../lib/get-it-back'

  /** What this page needs from GET /api/sources (the Computers and NAS list). */
  interface Source {
    id: string
    name: string
    platform: string | null
    version: string | null
    online: boolean
    revoked: boolean
    waiting: boolean
    roots: { path: string }[]
    /** Folders the helper can write (helper 0.2.0 and later). */
    writable?: string[]
    photos: { total: number; missing: number }
  }

  let { initialFrom = null }: { initialFrom?: string | null } = $props()

  const STATUS: Record<RestoreStatus, MessageKey> = {
    building: 'getBack.status.building',
    running: 'getBack.status.running',
    done: 'getBack.status.done',
    cancelled: 'getBack.status.cancelled',
    stopped: 'getBack.status.stopped',
  }
  const STATE: Record<ItemState, MessageKey> = {
    waiting: 'getBack.state.waiting',
    thawing: 'getBack.state.thawing',
    ready: 'getBack.state.ready',
    sending: 'getBack.state.sending',
    written: 'getBack.state.written',
    already_there: 'getBack.state.already_there',
    beside: 'getBack.state.beside',
    failed: 'getBack.state.failed',
    no_copy: 'getBack.state.no_copy',
    expired: 'getBack.state.expired',
  }
  /** The server lists the first 50 failures and beside files. */
  const LISTED = 50
  const active = (r: RestoreView | undefined | null) => !!r && (r.status === 'building' || r.status === 'running')

  let sources = $state<Source[]>([])
  let loaded = $state(false)
  let error = $state('')

  // 1. What
  // svelte-ignore state_referenced_locally
  let fromId = $state(initialFrom ?? '')
  let folders = $state<RestoreFolders | null>(null)
  let loadingFolders = $state(false)
  let ticked = $state(new Set<string>())
  let open = $state(new Set<string>())
  let everything = $state(false)

  // 2. Where to
  let toId = $state('')
  let writable = $state('')
  let subfolderText = $state('')

  // 3. Cost
  let tier = $state<Tier>('Bulk')
  let estimate = $state<{ key: string; value: RestoreEstimate } | null>(null)
  let busy = $state(false)

  /** Each helper's newest restore, by the helper that writes it. */
  let restores = $state<Record<string, RestoreView>>({})

  // Cancel and Thaw again ask for a second click, which lapses after a few seconds or when the button loses focus.
  let confirming = $state<string | null>(null)
  let lapse: ReturnType<typeof setTimeout> | undefined
  function arm(key: string | null) {
    clearTimeout(lapse)
    confirming = key
    if (key) lapse = setTimeout(() => (confirming = null), 4000)
  }
  const disarm = (key: string) => confirming === key && arm(null)

  const failed = (e: unknown, fallback: MessageKey = 'common.couldNotLoad') => (error = e instanceof Error ? e.message : t(fallback))
  const money = (v: number) => format().number(v, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: v < 1 ? 3 : 2 })
  const size = (bytes: number) => format().bytes(bytes)

  const trees = $derived(
    (folders?.roots ?? []).map((root) => ({ root, node: folderTree(root, (a, b) => format().compare(a, b)) })),
  )
  /** A root's own name, when it has one other than its path. */
  const labels = $derived(new Map(trees.filter((tr) => tr.root.label && tr.root.label !== tr.root.path).map((tr) => [tr.node.path, tr.root.label])))
  const nodes = $derived.by(() => {
    const all = new Map<string, FolderNode>()
    const walk = (n: FolderNode) => {
      all.set(n.path, n)
      n.children.forEach(walk)
    }
    trees.forEach((tr) => walk(tr.node))
    return all
  })
  const hasTickedAbove = (n: FolderNode) => {
    for (let p = n.parent; p; p = p.parent) if (ticked.has(p.path)) return true
    return false
  }
  /** The ticked folders that aren't inside another ticked one: what is sent. */
  const chosen = $derived([...ticked].map((p) => nodes.get(p)).filter((n): n is FolderNode => !!n && !hasTickedAbove(n)))
  /** Folders with something ticked below them, shown half ticked. */
  const partial = $derived.by(() => {
    const above = new Set<string>()
    for (const n of chosen) for (let p = n.parent; p; p = p.parent) above.add(p.path)
    return above
  })
  const allTotals = $derived(trees.reduce((s, tr) => ({ missing: s.missing + tr.node.missing, bytes: s.bytes + tr.node.bytes }), { missing: 0, bytes: 0 }))
  const chosenTotals = $derived(
    everything ? allTotals : chosen.reduce((s, n) => ({ missing: s.missing + n.missing, bytes: s.bytes + n.bytes }), { missing: 0, bytes: 0 }),
  )
  /** The folders each part of the restore starts from: the ticked ones, or every root for Everything. */
  const tops = $derived(everything ? trees.filter((tr) => tr.node.missing > 0).map((tr) => tr.node) : chosen)

  const fromSource = $derived(sources.find((s) => s.id === fromId))
  const toSource = $derived(sources.find((s) => s.id === toId))
  /** Why a helper can't write a restore, or null when it can. */
  function cannotWrite(s: Source): string | null {
    if (!versionAtLeast(s.version, RESTORE_HELPER_VERSION)) return t('getBack.needsUpdate', { name: s.name, version: RESTORE_HELPER_VERSION })
    if (s.platform?.startsWith('win32')) return t('getBack.notWindows', { name: s.name })
    if (!s.writable?.length) return t('getBack.noWritable', { name: s.name })
    return null
  }
  const writers = $derived(sources.filter((s) => !s.revoked && !s.waiting))

  const subfolder = $derived(cleanSubfolder(subfolderText))
  const destination = $derived(writable && subfolder !== null ? joinPath(writable, subfolder) : '')
  /** Folders that take another name in the destination, because another one has theirs (the server's rule). */
  const renamedTops = $derived(folderNames(everything ? trees.map((tr) => tr.node.path) : chosen.map((n) => n.path)))
  const sample = $derived.by(() => {
    const top = tops[0]
    if (!top || !destination) return null
    const example = sampleFolder(top)
    return { from: example.path, to: joinPath(destination, targetFolder(example.path, top.path, renamedTops.get(top.path) ?? folderName(top.path))) }
  })
  /** Written back at their old paths, on the helper that indexed them: found again by its next scan. */
  const backInPlace = $derived(!!destination && fromId === toId && tops.length > 0 && tops.every((n) => parentOf(n.path) === parentOf(joinPath(destination, 'x'))))
  const indexedHere = $derived(backInPlace ? undefined : toSource?.roots.find((r) => isInside(destination, r.path)))

  const scope = $derived(everything ? { everything: true as const } : { folders: chosen.map((n) => n.path) })
  const ready = $derived(!!fromId && (everything || chosen.length > 0) && !!toSource && !cannotWrite(toSource) && !!destination)
  const estimateKey = $derived(JSON.stringify([fromId, toId, scope, tier]))
  const shown = $derived(estimate?.key === estimateKey ? estimate.value : null)
  const blocked = $derived(active(restores[toId]))
  const restoreList = $derived(Object.values(restores).sort((a, b) => b.createdAt.localeCompare(a.createdAt)))

  async function loadRestores() {
    const results = await Promise.all(writers.map((s) => api<{ restore: RestoreView | null }>(`/api/restores?to=${encodeURIComponent(s.id)}`)))
    const next: Record<string, RestoreView> = {}
    for (const { restore } of results) if (restore) next[restore.to.id] = restore
    restores = next
  }

  async function chooseFrom() {
    folders = null
    ticked = new Set()
    everything = false
    if (!fromId) return
    loadingFolders = true
    error = ''
    try {
      folders = await api<RestoreFolders>(`/api/restores/folders?from=${encodeURIComponent(fromId)}`)
      // Indexed folders open one level; the no-longer-indexed group stays closed.
      open = new Set(folders.roots.filter((r) => r.indexed).map((r) => r.path.replace(/\/+$/, '') || '/'))
    } catch (e) {
      failed(e)
    } finally {
      loadingFolders = false
    }
  }

  onMount(() => {
    void (async () => {
      try {
        sources = (await api<{ sources: Source[] }>('/api/sources')).sources
        loaded = true
        if (fromId && !sources.some((s) => s.id === fromId)) fromId = ''
        if (fromId) await chooseFrom()
        await loadRestores()
      } catch (e) {
        failed(e)
      }
    })()
    // While a restore is under way, keep up with it.
    const timer = setInterval(() => {
      if (Object.values(restores).some(active)) void loadRestores().catch(() => {})
    }, 15_000)
    return () => clearInterval(timer)
  })

  function toggle(path: string) {
    const next = new Set(open)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    open = next
  }

  function tick(n: FolderNode) {
    const next = new Set(ticked)
    if (next.has(n.path)) next.delete(n.path)
    else {
      next.add(n.path)
      // A ticked folder takes everything below it.
      for (const p of next) if (p !== n.path && isInside(p, n.path)) next.delete(p)
    }
    ticked = next
  }

  function chooseTo() {
    const s = sources.find((x) => x.id === toId)
    writable = s?.writable?.length === 1 ? s.writable[0]! : ''
  }

  async function price() {
    if (!ready) return
    error = ''
    const key = estimateKey
    try {
      // `to` too: the download time is that helper's measured speed.
      const value = await api<RestoreEstimate>('/api/restores/estimate', { method: 'POST', body: JSON.stringify({ from: fromId, to: toId, ...scope, tier }) })
      estimate = { key, value }
    } catch (e) {
      failed(e)
    }
  }

  async function start() {
    if (!ready || blocked) return
    busy = true
    error = ''
    try {
      const { id } = await api<{ id: string }>('/api/restores', { method: 'POST', body: JSON.stringify({ from: fromId, to: toId, destination, ...scope, tier }) })
      const view = await api<RestoreView>(`/api/restores/${encodeURIComponent(id)}`)
      restores = { ...restores, [view.to.id]: view }
      estimate = null
      ticked = new Set()
      everything = false
    } catch (e) {
      failed(e, 'common.couldNotSave')
    } finally {
      busy = false
    }
  }

  async function act(r: RestoreView, what: 'cancel' | 'thaw-again') {
    const key = `${what}:${r.id}`
    if (confirming !== key) return arm(key)
    arm(null)
    error = ''
    try {
      const view = await api<RestoreView>(`/api/restores/${encodeURIComponent(r.id)}/${what}`, { method: 'POST' })
      restores = { ...restores, [view.to.id]: view }
    } catch (e) {
      failed(e, 'common.couldNotSave')
    }
  }

  const n = (v: number) => format().number(v)
</script>

{#snippet branch(list: FolderNode[], implied: boolean, depth: number)}
  <ul class="tree">
    {#each list as node (node.path)}
      {@const kids = node.children.length > 0}
      {@const on = everything || implied || ticked.has(node.path)}
      <li>
        <div class="node">
          {#if kids}
            <button class="twisty" class:open={open.has(node.path)} type="button" aria-expanded={open.has(node.path)} aria-label={open.has(node.path) ? t('getBack.collapse', { name: node.name }) : t('getBack.expand', { name: node.name })} onclick={() => toggle(node.path)}>▸</button>
          {:else}
            <span class="twisty"></span>
          {/if}
          <label class="pick">
            <input
              type="checkbox"
              checked={on}
              disabled={everything || implied || node.missing === 0}
              onchange={() => tick(node)}
              {@attach (el: HTMLInputElement) => {
                el.indeterminate = !on && partial.has(node.path)
              }}
            />
            {#if depth === 0}<code>{node.path}</code>{#if labels.get(node.path)}<span class="muted">{labels.get(node.path)}</span>{/if}{:else}<span>{node.name}</span>{/if}
          </label>
          <span class="count">{t('getBack.photosSize', { count: node.missing, size: size(node.bytes) })}</span>
        </div>
        {#if kids && open.has(node.path)}{@render branch(node.children, on && !everything, depth + 1)}{/if}
      </li>
    {/each}
  </ul>
{/snippet}

<div class="stack get-back">
  {#if restoreList.length > 0}
    <section class="card stack" aria-labelledby="gb-under-way">
      <h2 id="gb-under-way">{t('getBack.underWay')}</h2>
      {#each restoreList as r (r.id)}
        <div class="restore stack">
          <header class="row">
            <strong>{t('getBack.fromTo', { from: r.from.name, to: r.to.name })}</strong>
            <span class="badge" class:badge-accent={active(r)} class:badge-ok={r.status === 'done'}>{t(STATUS[r.status])}</span>
            <span class="muted small">{t('getBack.started', { date: format().dateTime(r.createdAt) })}{r.finishedAt ? ` · ${t('getBack.finished', { date: format().dateTime(r.finishedAt) })}` : ''}</span>
            <span class="spacer"></span>
            {#if active(r)}
              <button class="btn btn-sm btn-danger" type="button" onclick={() => act(r, 'cancel')} onblur={() => disarm(`cancel:${r.id}`)} title={t('getBack.cancelNote')}>
                {confirming === `cancel:${r.id}` ? t('getBack.cancelConfirm') : t('common.cancel')}
              </button>
            {/if}
          </header>
          <p class="muted small path">{t('getBack.into', { path: r.destination })}</p>
          {#if r.status === 'stopped' && r.error}<div class="alert alert-error">{t('getBack.stoppedWhy', { error: r.error })}</div>{/if}
          {#if r.bytes.total > 0}
            <progress max={r.bytes.total} value={r.bytes.written} aria-label={t('getBack.progressLabel')}></progress>
            <p class="small" role="status">{t('getBack.bytes', { written: size(r.bytes.written), total: size(r.bytes.total) })}</p>
          {/if}
          <div class="numbers">
            {#each ITEM_STATES.filter((s) => r.counts[s] > 0) as s (s)}
              <div class:warn={s === 'failed' || s === 'expired'}><strong>{n(r.counts[s])}</strong><span class="muted">{t(STATE[s])}</span></div>
            {/each}
          </div>
          {#if r.scope.names && Object.keys(r.scope.names).length > 0}
            <ul class="files small">
              {#each Object.entries(r.scope.names) as [path, name] (path)}<li>{t('getBack.renamedFolder', { folder: path, name })}</li>{/each}
            </ul>
          {/if}
          {#if r.thawUntil && active(r)}<p class="muted small">{t('getBack.thawUntil', { date: format().dateTime(r.thawUntil) })}</p>{/if}
          {#if r.counts.expired > 0 && r.status !== 'cancelled' && r.status !== 'building'}
            <div class="row expired">
              <span class="small">{t('getBack.expired', { count: r.counts.expired })} {t('getBack.thawAgainCost')}</span>
              <button class="btn btn-sm" type="button" onclick={() => act(r, 'thaw-again')} onblur={() => disarm(`thaw-again:${r.id}`)}>
                {confirming === `thaw-again:${r.id}` ? t('getBack.thawAgainConfirm') : t('getBack.thawAgain')}
              </button>
            </div>
          {/if}
          {#if r.failures.length > 0}
            <details>
              <summary>{t('getBack.failedList', { count: r.counts.failed })}</summary>
              <ul class="files small">
                {#each r.failures as f (f.assetId)}<li><code>{f.target}</code>: {f.error}</li>{/each}
              </ul>
              {#if r.counts.failed > LISTED}<p class="muted small">{t('getBack.firstShown', { max: LISTED })}</p>{/if}
            </details>
          {/if}
          {#if r.beside.length > 0}
            <details>
              <summary>{t('getBack.besideList', { count: r.counts.beside })}</summary>
              <p class="muted small">{t('getBack.besideWhy')}</p>
              <ul class="files small">
                {#each r.beside as b (b.target)}<li><code>{b.target}</code></li>{/each}
              </ul>
              {#if r.counts.beside > LISTED}<p class="muted small">{t('getBack.firstShown', { max: LISTED })}</p>{/if}
            </details>
          {/if}
          {#if r.renamed?.length > 0}
            <details>
              <summary>{t('getBack.renamedList', { count: r.counts.renamed })}</summary>
              <p class="muted small">{t('getBack.renamedWhy')}</p>
              <ul class="files small">
                {#each r.renamed as f (f.original)}<li>{t('getBack.renamedFile', { original: f.original, target: f.target })}</li>{/each}
              </ul>
              {#if r.counts.renamed > LISTED}<p class="muted small">{t('getBack.firstShown', { max: LISTED })}</p>{/if}
            </details>
          {/if}
        </div>
      {/each}
    </section>
  {/if}

  {#if loaded && sources.length === 0}
    <section class="card empty"><p>{t('getBack.noHelpers')}</p></section>
  {:else if loaded}
    <section class="card stack" aria-labelledby="gb-what">
      <h2 id="gb-what">{t('getBack.what')}</h2>
      <div class="field">
        <label for="gb-from">{t('getBack.from')}</label>
        <select id="gb-from" bind:value={fromId} onchange={chooseFrom}>
          <option value="">{t('getBack.chooseHelper')}</option>
          {#each sources as s (s.id)}<option value={s.id}>{s.revoked ? t('getBack.disconnected', { name: s.name }) : s.name}</option>{/each}
        </select>
      </div>
      {#if loadingFolders}
        <p class="muted small">{t('common.loading')}</p>
      {:else if folders && fromSource}
        <p class="muted small">{t('getBack.onlyMissing')}</p>
        {#if allTotals.missing === 0}
          <p>{t('getBack.nothingMissing')}</p>
        {:else}
          <label class="pick everything">
            <input type="checkbox" bind:checked={everything} />
            <strong>{t('getBack.everything', { count: allTotals.missing, size: size(allTotals.bytes) })}</strong>
          </label>
          {@const indexed = trees.filter((tr) => tr.root.indexed)}
          {@const removed = trees.filter((tr) => !tr.root.indexed)}
          {#each indexed.filter((tr) => tr.root.offlineSince) as tr (tr.root.path)}
            <p class="alert warn-box small">{t('getBack.folderOffline', { path: tr.root.path, date: format().dateTime(tr.root.offlineSince!) })}</p>
          {/each}
          {#if indexed.length > 0}{@render branch(indexed.map((tr) => tr.node), false, 0)}{/if}
          {#if removed.length > 0}
            <div class="removed stack">
              <h3>{t('getBack.notIndexed')}</h3>
              <p class="muted small">{t('getBack.notIndexedWhy')}</p>
              {@render branch(removed.map((tr) => tr.node), false, 0)}
            </div>
          {/if}
          {#if folders.truncated}<p class="muted small">{t('getBack.truncated', { max: 5000 })}</p>{/if}
          <p class="small" aria-live="polite">
            {chosenTotals.missing > 0 ? t('getBack.chosen', { count: chosenTotals.missing, size: size(chosenTotals.bytes) }) : t('getBack.noneChosen')}
          </p>
        {/if}
      {/if}
    </section>

    {#if folders && chosenTotals.missing > 0}
      <section class="card stack" aria-labelledby="gb-where">
        <h2 id="gb-where">{t('getBack.where')}</h2>
        <p class="muted small">{@html tHtml('getBack.toHint', { version: RESTORE_HELPER_VERSION })}</p>
        <div class="row choices">
          <div class="field">
            <label for="gb-to">{t('getBack.to')}</label>
            <select id="gb-to" bind:value={toId} onchange={chooseTo}>
              <option value="">{t('getBack.chooseHelper')}</option>
              {#each writers as s (s.id)}
                {@const why = cannotWrite(s)}
                <option value={s.id} disabled={why !== null}>{why ?? (s.online ? s.name : t('getBack.offline', { name: s.name }))}</option>
              {/each}
            </select>
          </div>
          {#if toSource && !cannotWrite(toSource)}
            <div class="field">
              <label for="gb-folder">{t('getBack.folder')}</label>
              <select id="gb-folder" bind:value={writable}>
                <option value="">{t('getBack.chooseFolder')}</option>
                {#each toSource.writable ?? [] as w (w)}<option value={w}>{w}</option>{/each}
              </select>
            </div>
            <div class="field">
              <label for="gb-sub">{t('getBack.subfolder')}</label>
              <input id="gb-sub" type="text" bind:value={subfolderText} maxlength="200" placeholder={t('getBack.subfolderPlaceholder')} aria-invalid={subfolder === null} />
            </div>
          {/if}
        </div>
        {#if subfolder === null}<div class="alert alert-error" role="alert">{t('getBack.badSubfolder')}</div>{/if}
        {#if sample}
          <div class="sample">
            <p class="muted small">{t('getBack.sample', { folder: sample.from })}</p>
            <code>{sample.to}/</code>
          </div>
        {/if}
        {#if renamedTops.size > 0}
          <ul class="files small">
            {#each [...renamedTops] as [path, name] (path)}<li>{t('getBack.renamedFolder', { folder: path, name })}</li>{/each}
          </ul>
        {/if}
        {#if backInPlace}
          <p class="alert alert-success small">{t('getBack.backInPlace')}</p>
        {:else if indexedHere && toSource}
          <p class="alert warn-box small">{t('getBack.insideIndexed', { path: indexedHere.path, name: toSource.name })}</p>
        {/if}
        {#if blocked && toSource}<div class="alert alert-error">{t('getBack.alreadyRunning', { name: toSource.name })}</div>{/if}
      </section>

      {#if ready}
        <section class="card stack" aria-labelledby="gb-cost">
          <h2 id="gb-cost">{t('getBack.cost')}</h2>
          <fieldset class="tiers">
            <legend class="label">{t('getBack.speed')}</legend>
            <label class="pick"><input type="radio" bind:group={tier} value="Bulk" /> <span>{t('getBack.bulk')}</span></label>
            <label class="pick"><input type="radio" bind:group={tier} value="Standard" /> <span>{t('getBack.standard')}</span></label>
          </fieldset>
          {#if !shown}
            <div><button class="btn" type="button" onclick={price}>{t('getBack.seeCost')}</button></div>
          {:else}
            {@const e = shown}
            <div class="estimate" aria-live="polite">
              {#if e.photos === 0}
                <p>{t('getBack.nothing')}</p>
              {:else}
                <p>{t('getBack.estimate', { count: e.photos, size: size(e.bytes) })}</p>
                <ul class="small">
                  {#if e.sources.r2.photos > 0}<li>{t('getBack.fromR2', { count: e.sources.r2.photos, size: size(e.sources.r2.bytes) })}</li>{/if}
                  {#if e.sources.warm.photos > 0}<li>{t('getBack.fromWarm', { count: e.sources.warm.photos, size: size(e.sources.warm.bytes), cost: money(e.sources.warm.retrieval) })}</li>{/if}
                  {#if e.sources.cold.photos > 0}
                    <li>{t('getBack.fromCold', { count: e.sources.cold.photos, size: size(e.sources.cold.bytes), cost: money(e.sources.cold.retrieval) })}</li>
                    <li>{t('getBack.keeping', { days: e.days, cost: money(e.sources.cold.keeping) })}</li>
                  {/if}
                  {#if e.downloading > 0}<li>{t('getBack.downloading', { cost: money(e.downloading) })}</li>{/if}
                  <li><strong>{t('getBack.total', { cost: money(e.sources.warm.retrieval + e.sources.cold.retrieval + e.sources.cold.keeping + e.downloading) })}</strong></li>
                </ul>
                {#if e.sources.cold.photos > 0}<p class="small">{t('getBack.thawTime', { min: e.hours[0], max: e.hours[1] })}</p>{/if}
                <p class="small">{e.downloadHours === null ? t('getBack.downloadUnknown') : t('getBack.downloadTime', { hours: Math.max(1, Math.round(e.downloadHours)) })}</p>
              {/if}
              {#if e.noCopy > 0}<p class="alert warn-box small">{t('getBack.noCopy', { count: e.noCopy })}</p>{/if}
              {#if e.offline?.length}<p class="alert warn-box small">{t('getBack.offlineChosen', { count: e.offline.length, folders: e.offline.join(', ') })}</p>{/if}
              <p class="muted small">{t('getBack.priceNote', { days: e.days })}</p>
            </div>
            {#if e.photos > 0}
              <div><button class="btn btn-primary" type="button" disabled={busy || blocked} onclick={start}>{t('getBack.start', { count: e.photos })}</button></div>
            {/if}
          {/if}
        </section>
      {/if}
    {/if}
  {/if}
  {#if error}<div class="alert alert-error" role="alert">{error}</div>{/if}
</div>

<style>
  .get-back {
    max-width: 980px;
  }
  .spacer {
    flex: 1;
  }
  .small {
    font-size: 0.8rem;
  }
  h3 {
    margin: 0;
    font-size: 0.9rem;
  }
  p {
    margin: 0;
  }
  .tree {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .tree .tree {
    margin-left: 14px;
    border-left: 1px solid var(--border);
  }
  .node {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 3px 0;
  }
  .twisty {
    width: 20px;
    flex: none;
    border: 0;
    background: none;
    color: var(--text-faint);
    cursor: pointer;
    font-size: 0.7rem;
    transition: transform 120ms var(--ease);
  }
  .twisty.open {
    transform: rotate(90deg);
  }
  .pick {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .pick code {
    font-size: 0.85rem;
  }
  .count {
    margin-left: auto;
    color: var(--text-faint);
    font-variant-numeric: tabular-nums;
    font-size: 0.8rem;
    white-space: nowrap;
  }
  .removed {
    padding-top: 10px;
    border-top: 1px solid var(--border);
  }
  .choices {
    gap: 12px;
    align-items: flex-end;
  }
  .choices .field {
    flex: 1 1 220px;
  }
  .sample code,
  .path {
    overflow-wrap: anywhere;
  }
  .sample code {
    display: block;
    margin-top: 4px;
    padding: 8px 12px;
    border-radius: var(--radius-sm);
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    font-size: 0.82rem;
  }
  .warn-box {
    border-color: color-mix(in srgb, var(--warning) 45%, transparent);
    background: color-mix(in srgb, var(--warning) 12%, transparent);
  }
  .tiers {
    display: grid;
    gap: 6px;
    margin: 0;
    padding: 0;
    border: 0;
  }
  .estimate {
    display: grid;
    gap: 6px;
  }
  .estimate ul {
    margin: 0;
    padding-left: 18px;
  }
  .restore {
    padding: 12px;
    border-radius: var(--radius-sm);
    background: color-mix(in srgb, var(--accent) 6%, transparent);
  }
  .restore header {
    gap: 10px;
  }
  progress {
    width: 100%;
  }
  .numbers {
    display: flex;
    gap: 24px;
    flex-wrap: wrap;
  }
  .numbers > div {
    display: grid;
  }
  .numbers strong {
    font-size: 1.2rem;
  }
  .numbers span {
    font-size: 0.8rem;
  }
  .warn strong {
    color: var(--danger);
  }
  .expired {
    gap: 10px;
  }
  .files {
    margin: 6px 0;
    padding-left: 18px;
    overflow-wrap: anywhere;
  }
  summary {
    cursor: pointer;
    font-size: 0.85rem;
  }
  .empty p {
    margin: 0;
  }
</style>
