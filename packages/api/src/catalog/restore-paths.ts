/**
 * Where each photo goes when a helper writes it back (plans/PLAN-GET-IT-BACK-v2.md section 4). A photo's key is its
 * full path as its helper saw it ('/photos/photo/2014/DSC_1.NEF' in Docker, '/Volumes/Photos/2014/DSC_1.NEF' on a
 * Mac); its target is a path relative to the destination, mapped by folder, never one to one:
 *
 * - a chosen folder keeps its own name: '/photos/photo/2014' gives '2014/...';
 * - everything puts each indexed folder under its own name: 'photo/2014/...';
 * - a folder no longer indexed is stood for by its top folder (`groupOf`), which takes the place of its root.
 *
 * Pure functions: the item list is built with them (catalog/disk-restore.ts), and the helper checks each target again.
 */
import { prefixOf, within } from './agents'

/** The name a folder keeps: its last part; a drive's letter ('E:/' → 'E'); none for '/'. */
export function folderName(path: string): string | null {
  const drive = /^([A-Za-z]):\/?$/.exec(path)
  if (drive) return drive[1]!.toUpperCase()
  const parts = path.split('/').filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1]! : null
}

/** The folder a file's key is in ('/a/b/c.jpg' → '/a/b'; 'E:/c.jpg' → 'E:/'). */
export function dirOf(key: string): string {
  const cut = key.lastIndexOf('/')
  if (cut <= 0) return '/'
  const dir = key.slice(0, cut)
  return /^[A-Za-z]:$/.test(dir) ? `${dir}/` : dir
}

/**
 * Whether a target is safe to write below the destination: relative, forward slashes, no empty, '.' or '..' part,
 * no backslash and no control characters. The helper checks the same, and more (symlinks, realpath).
 */
export function safeTarget(target: string): boolean {
  if (!target || target.length > 4096 || target.startsWith('/') || target.includes('\\') || /[\u0000-\u001f\u007f]/.test(target)) return false
  if (/^[A-Za-z]:/.test(target)) return false
  return target.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.length <= 255)
}

/** Below `base`, the rest of `key` ('/a/b', '/a/b/c/d.jpg' → 'c/d.jpg'); null if it isn't inside. */
function below(key: string, base: string): string | null {
  const prefix = prefixOf(base)
  return key.startsWith(prefix) && key.length > prefix.length ? key.slice(prefix.length) : null
}

/**
 * The target for a key below `base`, which keeps its own name (or the one `baseNames` gave it). Null when the result
 * isn't safe.
 */
export function targetBelow(key: string, base: string, name: string | null = folderName(base)): string | null {
  const rest = below(key, base)
  if (rest === null) return null
  const target = name ? `${name}/${rest}` : rest
  return safeTarget(target) ? target : null
}

/** Of these folders, the one a key is deepest inside. */
export function deepest(key: string, folders: readonly string[]): string | null {
  let best: string | null = null
  for (const f of folders) if (within(key, f) && key !== f && (best === null || f.length > best.length)) best = f
  return best
}

/**
 * The folder that stands for the root of a path no longer under any root: below the deepest folder the helper
 * offers (or a drive it reported), the next folder down ('/volume1' offered, '/volume1/photo/2014' → '/volume1/photo').
 * With none, the path's first two folders ('/photos/photo'). The path itself if it is shallower.
 */
export function groupOf(dir: string, anchors: readonly string[]): string {
  const anchor = anchors.filter((a) => within(dir, a)).sort((a, b) => b.length - a.length)[0]
  if (anchor !== undefined) {
    if (dir === anchor) return dir
    const next = dir.slice(prefixOf(anchor).length).split('/')[0]!
    return `${prefixOf(anchor)}${next}`
  }
  const drive = /^([A-Za-z]:)\//.exec(dir)
  if (drive) {
    const parts = dir.slice(3).split('/').filter(Boolean)
    return parts.length === 0 ? dir : `${drive[1]}/${parts[0]}`
  }
  const unc = dir.startsWith('//')
  const parts = dir.split('/').filter(Boolean)
  const keep = unc ? 3 : 2
  return parts.length <= keep ? dir : `${unc ? '//' : '/'}${parts.slice(0, keep).join('/')}`
}

/**
 * The name each folder takes in the destination, so two folders with the same name never merge into one (everything
 * from '/volume1/photo' and '/volume2/photo', or two chosen '2014' folders). The page shows the same rule:
 *
 * - folders in path order (plain string sort); the first with a name keeps it;
 * - a later one whose name is already taken (after case folding and NFC, as on a case-insensitive disk) gets
 *   'name (parent)', where parent is the nearest of its parent folders that differs from the parent at the same
 *   distance above the folder that took the name first ('/volume2/photo' → 'photo (volume2)';
 *   '/Volumes/B/Pictures/photo' after '/Volumes/A/Pictures/photo' → 'photo (B)'); a drive's parent is its letter;
 * - if that is taken too (or there is no differing parent), ' (2)', ' (3)'... is added until it is free.
 *
 * Only folders whose name changes are in the map.
 */
export function baseNames(bases: readonly string[]): Map<string, string> {
  const renamed = new Map<string, string>()
  const firstWith = new Map<string, string>()
  const used = new Set<string>()
  const parents = (base: string) => base.split('/').filter(Boolean).slice(0, -1).reverse().map((p) => p.replace(/:$/, ''))
  for (const base of [...new Set(bases)].sort()) {
    const name = folderName(base)
    if (!name) continue
    const fold = foldTarget(name)
    if (!used.has(fold)) {
      used.add(fold)
      firstWith.set(fold, base)
      continue
    }
    const theirs = parents(firstWith.get(fold)!)
    const differs = parents(base).find((p, i) => foldTarget(p) !== foldTarget(theirs[i] ?? ''))
    const first = differs ? `${name} (${differs})` : name
    let chosen = first
    for (let n = 2; used.has(foldTarget(chosen)); n++) chosen = `${first} (${n})`
    used.add(foldTarget(chosen))
    renamed.set(base, chosen)
  }
  return renamed
}

/** Folders as chosen, without any inside another chosen one (that one's photos come with it). */
export function outermost(folders: readonly string[]): string[] {
  const sorted = [...new Set(folders)].sort((a, b) => a.length - b.length || a.localeCompare(b))
  const kept: string[] = []
  for (const f of sorted) if (!kept.some((k) => within(f, k))) kept.push(f)
  return kept.sort()
}

/** The scope's folders as key ranges: every key below '/a/b' is from '/a/b/' up to '/a/b0' ('0' follows '/'). */
export function keyRanges(folders: readonly string[]): [string, string][] {
  return folders.map((f) => [prefixOf(f), `${prefixOf(f).slice(0, -1)}0`])
}

/**
 * Two targets are one file on a case-insensitive disk (APFS and exFAT by default) when they match after Unicode NFC
 * and case folding.
 */
export const foldTarget = (target: string): string => target.normalize('NFC').toLowerCase()

/** The n-th other name for a target: 'a/DSC_1.NEF' → 'a/DSC_1 (2).NEF'. */
export function numbered(target: string, n: number): string {
  const slash = target.lastIndexOf('/')
  const dir = target.slice(0, slash + 1)
  const file = target.slice(slash + 1)
  const dot = file.lastIndexOf('.')
  return dot > 0 ? `${dir}${file.slice(0, dot)} (${n})${file.slice(dot)}` : `${dir}${file} (${n})`
}

/** Compare helper versions part by part, as numbers ('0.10.0' is after '0.9.1'). Unreadable counts as oldest. */
export function versionAtLeast(version: string | null | undefined, wanted: string): boolean {
  const parse = (v: string) => /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(v.trim())?.slice(1).map((n) => Number(n ?? 0))
  const have = version ? parse(version) : undefined
  const want = parse(wanted)!
  if (!have) return false
  for (let i = 0; i < 3; i++) {
    if (have[i]! !== want[i]!) return have[i]! > want[i]!
  }
  return true
}
