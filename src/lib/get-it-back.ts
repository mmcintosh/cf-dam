/**
 * Get it back: the shapes the page reads from /api/restores, and the path rules it shares with the server
 * (packages/api), so the sample path on the page is where the helper really writes.
 */

/** The helper version that can write files back (the server's RESTORE_HELPER_VERSION). */
export const RESTORE_HELPER_VERSION = '0.2.0'

export interface RestoreFolder {
  path: string
  /** Photos directly in this folder whose file isn't on the helper now. */
  missing: number
  bytes: number
}

export interface RestoreRoot {
  path: string
  label: string
  /** False for a folder the helper no longer indexes (it was removed): its photos count as missing. */
  indexed: boolean
  /** Since when the helper can't reach this folder (a dead or unplugged disk): all its photos are counted. */
  offlineSince?: string | null
  folders: RestoreFolder[]
}

export interface RestoreFolders {
  roots: RestoreRoot[]
  truncated?: boolean
}

export type Tier = 'Bulk' | 'Standard'

export interface RestoreEstimate {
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
  /** Folders the helper can't reach whose photos are counted. */
  offline?: string[]
}

export type RestoreStatus = 'building' | 'running' | 'done' | 'cancelled' | 'stopped'

export const ITEM_STATES = ['waiting', 'thawing', 'ready', 'sending', 'written', 'already_there', 'beside', 'failed', 'no_copy', 'expired'] as const
export type ItemState = (typeof ITEM_STATES)[number]

export interface RestoreView {
  id: string
  from: { id: string; name: string }
  to: { id: string; name: string }
  destination: string
  /** With Everything, `names` holds the folders that took another name ('/volume2/photo' → 'photo (volume2)'). */
  scope: { folders?: string[]; everything?: boolean; names?: Record<string, string> }
  tier: Tier
  days: number
  status: RestoreStatus
  error: string | null
  createdAt: string
  finishedAt: string | null
  /** `renamed` counts files that took another name because two would have landed on one. */
  counts: Record<ItemState | 'renamed', number>
  bytes: { total: number; written: number }
  thawUntil: string | null
  /** The first 50 of each. */
  failures: { assetId: string; target: string; error: string }[]
  beside: { target: string }[]
  renamed: { original: string; target: string }[]
}

/** True when `version` (a helper's, "0.2.0") is `wanted` or later. A helper that hasn't said is too old. */
export function versionAtLeast(version: string | null | undefined, wanted: string): boolean {
  if (!version) return false
  const parts = (v: string) => v.replace(/^v/, '').split(/[.-]/).slice(0, 3).map((p) => Number.parseInt(p, 10) || 0)
  const have = parts(version)
  const need = parts(wanted)
  for (let i = 0; i < 3; i += 1) {
    if ((have[i] ?? 0) !== (need[i] ?? 0)) return (have[i] ?? 0) > (need[i] ?? 0)
  }
  return true
}

const trimEnd = (path: string) => (path.length > 1 ? path.replace(/\/+$/, '') : path)

/** The last part of a path: "/photos/photo/2014" → "2014". */
export const baseName = (path: string): string => path.split('/').filter(Boolean).at(-1) ?? ''

/** `path` is `folder` or somewhere below it. */
export function isInside(path: string, folder: string): boolean {
  const f = trimEnd(folder)
  return path === f || path.startsWith(f === '/' ? '/' : `${f}/`)
}

/** The folder above: "/a/b" → "/a", "/a" → "/". */
export const parentOf = (path: string): string => trimEnd(path).replace(/\/[^/]*$/, '') || '/'

export function joinPath(base: string, relative: string): string {
  if (!relative) return base
  return `${trimEnd(base) === '/' ? '' : trimEnd(base)}/${relative}`
}

/** The name a folder keeps: its last part; a drive's letter ('E:/' → 'E'); none for '/'. */
export function folderName(path: string): string | null {
  const drive = /^([A-Za-z]):\/?$/.exec(path)
  if (drive) return drive[1]!.toUpperCase()
  return baseName(path) || null
}

/** Two names are one on a case-insensitive disk (APFS and exFAT by default) when they match after NFC and case folding. */
const fold = (name: string) => name.normalize('NFC').toLowerCase()

/**
 * The name each folder takes in the destination, so two folders with the same name never merge into one. The
 * server's rule (catalog/restore-paths.ts, baseNames), repeated here for the sample path:
 *
 * - folders in path order (plain string sort); the first with a name keeps it;
 * - a later one whose name is taken gets 'name (parent)', parent being the nearest of its parent folders that
 *   differs from the parent at the same distance above the folder that took the name first ('/volume2/photo' after
 *   '/volume1/photo' → 'photo (volume2)'); a drive's parent is its letter;
 * - if that is taken too (or no parent differs), ' (2)', ' (3)'... until it is free.
 *
 * Only folders whose name changes are in the map.
 */
export function folderNames(folders: readonly string[]): Map<string, string> {
  const renamed = new Map<string, string>()
  const firstWith = new Map<string, string>()
  const used = new Set<string>()
  const parents = (path: string) => path.split('/').filter(Boolean).slice(0, -1).reverse().map((p) => p.replace(/:$/, ''))
  for (const path of [...new Set(folders)].sort()) {
    const name = folderName(path)
    if (!name) continue
    const key = fold(name)
    if (!used.has(key)) {
      used.add(key)
      firstWith.set(key, path)
      continue
    }
    const theirs = parents(firstWith.get(key)!)
    const differs = parents(path).find((p, i) => fold(p) !== fold(theirs[i] ?? ''))
    const first = differs ? `${name} (${differs})` : name
    let chosen = first
    for (let n = 2; used.has(fold(chosen)); n += 1) chosen = `${first} (${n})`
    used.add(fold(chosen))
    renamed.set(path, chosen)
  }
  return renamed
}

/**
 * Where a folder's photos land below the destination (PLAN v2 section 4). `chosen` is the ticked folder, or the
 * root for Everything: it keeps its own name (or the one `folderNames` gave it) and everything above it is dropped,
 * so `<root>/2014` gives `2014/...` and Everything gives `<root folder name>/<path below the root>`. A folder with no
 * name ('/') writes straight into the destination.
 */
export function targetFolder(folder: string, chosen: string, name: string | null = folderName(chosen)): string {
  const top = trimEnd(chosen)
  const below = folder === top ? '' : folder.slice(top === '/' ? 1 : top.length + 1)
  return [name ?? '', below].filter(Boolean).join('/')
}

/**
 * A new folder's name typed under the chosen writable folder: '' for none, null when it isn't one (an empty part
 * between slashes, `.` or `..`, a backslash). Slashes inside make folders inside folders.
 */
export function cleanSubfolder(text: string): string | null {
  const name = text.trim().replace(/^\/+|\/+$/g, '')
  if (!name) return ''
  const parts = name.split('/')
  if (parts.some((p) => !p.trim() || p === '.' || p === '..' || p.includes('\\') || p.includes('\0'))) return null
  return parts.map((p) => p.trim()).join('/')
}

export interface FolderNode {
  path: string
  name: string
  /** Photos to get back directly in this folder, and in it and all below. */
  own: number
  missing: number
  bytes: number
  parent: FolderNode | null
  children: FolderNode[]
}

/**
 * A root's folders as a tree, with sums for each subtree. The server lists only folders holding photos; the ones
 * between them and the root are filled in here.
 */
export function folderTree(root: RestoreRoot, compare: (a: string, b: string) => number): FolderNode {
  const top = trimEnd(root.path)
  const node: FolderNode = { path: top, name: baseName(top) || top, own: 0, missing: 0, bytes: 0, parent: null, children: [] }
  const byPath = new Map<string, FolderNode>([[top, node]])
  const at = (path: string): FolderNode => {
    const found = byPath.get(path)
    if (found) return found
    // Outside the root (shouldn't happen): shown under it by its full path rather than lost.
    const parent = isInside(path, top) && path !== top ? at(parentOf(path)) : node
    const made: FolderNode = { path, name: parent === node && !isInside(path, top) ? path : baseName(path), own: 0, missing: 0, bytes: 0, parent, children: [] }
    parent.children.push(made)
    byPath.set(path, made)
    return made
  }
  for (const f of root.folders) {
    const n = at(trimEnd(f.path))
    n.own += f.missing
    for (let p: FolderNode | null = n; p; p = p.parent) {
      p.missing += f.missing
      p.bytes += f.bytes
    }
  }
  const sort = (n: FolderNode) => {
    n.children.sort((a, b) => compare(a.name, b.name))
    n.children.forEach(sort)
  }
  sort(node)
  return node
}

/** A folder below `node` with photos of its own, going down the first branch: the sample path's example. */
export function sampleFolder(node: FolderNode): FolderNode {
  let n = node
  while (n.own === 0) {
    const next = n.children.find((c) => c.missing > 0)
    if (!next) break
    n = next
  }
  return n
}
