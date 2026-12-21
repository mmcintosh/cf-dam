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
}

export type RestoreStatus = 'building' | 'running' | 'done' | 'cancelled' | 'stopped'

export const ITEM_STATES = ['waiting', 'thawing', 'ready', 'sending', 'written', 'already_there', 'beside', 'failed', 'no_copy', 'expired'] as const
export type ItemState = (typeof ITEM_STATES)[number]

export interface RestoreView {
  id: string
  from: { id: string; name: string }
  to: { id: string; name: string }
  destination: string
  scope: { folders?: string[]; everything?: boolean }
  tier: Tier
  days: number
  status: RestoreStatus
  error: string | null
  createdAt: string
  finishedAt: string | null
  counts: Record<ItemState, number>
  bytes: { total: number; written: number }
  thawUntil: string | null
  /** The first 50 of each. */
  failures: { assetId: string; target: string; error: string }[]
  beside: { target: string }[]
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

/**
 * Where a folder's photos land below the destination (PLAN v2 section 4). `chosen` is the ticked folder, or the
 * root for Everything: it keeps its own name and everything above it is dropped, so `<root>/2014` gives `2014/...`
 * and Everything gives `<root folder name>/<path below the root>`.
 */
export function targetFolder(folder: string, chosen: string): string {
  const top = trimEnd(chosen)
  const below = folder === top ? '' : folder.slice(top === '/' ? 1 : top.length + 1)
  return [baseName(top), below].filter(Boolean).join('/')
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
