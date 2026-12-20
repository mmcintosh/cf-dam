/**
 * Edits made in Lightroom, read from a photo's XMP sidecar by a helper, against edits made in cf-dam (migration 0071).
 *
 * For each field: if the sidecar says what it said last time, Lightroom didn't change it, and nothing happens. If it
 * says something new and cf-dam's value is still the one Lightroom last gave (or cf-dam has none), Lightroom's is taken.
 * If both changed it, the newer edit wins: the sidecar's date against when the field last changed in cf-dam. A value
 * that loses is kept in asset_field_history, so nothing is lost without trace.
 *
 * A sidecar seen for the first time (a photo read before 0071, or a sidecar added since) has no "last time": a value
 * cf-dam already has counts as changed here, and the newer one wins. A value set before 0071 has no known date: it is
 * kept, and Lightroom's, if different, goes to the history.
 *
 * Keywords are a set, not one value: Lightroom's additions and removals are applied one by one, and a keyword added in
 * cf-dam after the sidecar's date stays.
 */
import { nowIso } from '../lib/time'
import { isLabel, tagStatement, type Label } from './assets'
import { GPS_PLACE_BITS, IPTC_FIELDS, iptcUpdate, type IptcKey } from './iptc'
import { resolveKeywords, splitPath } from './keywords'
import type { LabelNames } from './library'
import type { NormalizedMetadata } from './metadata'

/** The fields a sidecar can change, as stored: text, a rating 1–5, a label key. */
export interface SidecarFields {
  title: string | null
  caption: string | null
  rating: number | null
  label: string | null
  keywords: string[]
  iptc: Partial<Record<IptcKey, string | null>>
}

export interface Sidecar {
  /** When the sidecar was last saved (its file's date), never later than now. */
  modifiedAt: string
  fields: SidecarFields
}

type Scalar = 'title' | 'caption' | 'rating' | 'label' | IptcKey
const SCALARS: readonly Scalar[] = ['title', 'caption', 'rating', 'label', ...IPTC_FIELDS.map((f) => f.key)]
const COLUMN: Record<Scalar, string> = {
  title: 'title',
  caption: 'caption',
  rating: 'rating',
  label: 'label',
  ...(Object.fromEntries(IPTC_FIELDS.map((f) => [f.key, f.column])) as Record<IptcKey, string>),
}

/** A label as the archive's key: the sidecar holds its name (this archive's, or the colour's). */
export function labelKey(name: string | null, names: LabelNames | null): Label | null {
  if (!name) return null
  const wanted = name.toLowerCase()
  const named = (names && Object.entries(names).find(([, n]) => n.toLowerCase() === wanted)?.[0]) ?? wanted
  return isLabel(named) ? named : null
}

/** What a helper sent as the sidecar (normalised like any metadata), or null when it sent none or nothing in it. */
export function sidecarFrom(input: unknown, meta: NormalizedMetadata | null, labels: LabelNames | null): Sidecar | null {
  if (typeof input !== 'object' || input === null || !meta) return null
  const at = (input as Record<string, unknown>).modifiedAt
  const time = typeof at === 'string' ? Date.parse(at) : Number.NaN
  if (Number.isNaN(time)) return null
  const fields: SidecarFields = {
    title: meta.title,
    caption: meta.caption,
    rating: meta.rating ? meta.rating : null,
    label: labelKey(meta.label, labels),
    keywords: meta.keywords,
    iptc: Object.fromEntries(IPTC_FIELDS.map((f) => [f.key, meta.iptc[f.key] ?? null])),
  }
  // A sidecar with nothing in it (half-written, or one that only holds develop settings) says nothing about the photo.
  const empty = SCALARS.every((s) => value(fields, s) === null) && fields.keywords.length === 0
  return empty ? null : { modifiedAt: new Date(Math.min(time, Date.now())).toISOString(), fields }
}

function value(fields: SidecarFields, field: Scalar): string | number | null {
  if (field === 'title' || field === 'caption' || field === 'rating' || field === 'label') return fields[field] ?? null
  return fields.iptc[field] ?? null
}

/** Empty text and a 0 rating are no value. */
const norm = (v: unknown): string | number | null => (v === '' || v === 0 || v === undefined ? null : (v as string | number | null))
const same = (a: unknown, b: unknown) => norm(a) === norm(b)
const keywordKey = (k: string) => k.trim().toLowerCase()

/**
 * Apply sidecars to their photos, any number at once: three reads, then one batch of writes. Run after the photo's own
 * metadata is saved, so a new photo's first read is what the sidecar is compared with from then on.
 */
export async function applySidecars(db: D1Database, items: { assetId: string; sidecar: Sidecar }[]): Promise<void> {
  if (items.length === 0) return
  const ids = JSON.stringify([...new Set(items.map((i) => i.assetId))])
  const [assets, before, edits, tags] = await db.batch([
    db.prepare(`SELECT id, place_gps, ${SCALARS.map((s) => COLUMN[s]).join(', ')} FROM assets WHERE id IN (SELECT value FROM json_each(?))`).bind(ids),
    db.prepare('SELECT asset_id, fields FROM asset_sidecars WHERE asset_id IN (SELECT value FROM json_each(?))').bind(ids),
    db.prepare('SELECT asset_id, field, edited_at FROM asset_field_edits WHERE asset_id IN (SELECT value FROM json_each(?))').bind(ids),
    db
      .prepare(
        `SELECT at.asset_id, at.tag_id, t.full_path, at.source, at.created_at FROM asset_tags at JOIN tags t ON t.id = at.tag_id
         WHERE at.asset_id IN (SELECT value FROM json_each(?)) AND at.source != 'ai'`,
      )
      .bind(ids),
  ])
  const rowOf = new Map((assets!.results as Record<string, unknown>[]).map((r) => [r.id as string, r]))
  const lastOf = new Map(
    (before!.results as { asset_id: string; fields: string }[]).map((r) => {
      try {
        return [r.asset_id, JSON.parse(r.fields) as SidecarFields] as const
      } catch {
        return [r.asset_id, null] as const
      }
    }),
  )
  const editedOf = new Map<string, Map<string, string>>()
  for (const e of edits!.results as { asset_id: string; field: string; edited_at: string }[]) {
    if (!editedOf.has(e.asset_id)) editedOf.set(e.asset_id, new Map())
    editedOf.get(e.asset_id)!.set(e.field, e.edited_at)
  }
  const tagsOf = new Map<string, { tag_id: string; full_path: string; source: string; created_at: string }[]>()
  for (const t of tags!.results as { asset_id: string; tag_id: string; full_path: string; source: string; created_at: string }[]) {
    if (!tagsOf.has(t.asset_id)) tagsOf.set(t.asset_id, [])
    tagsOf.get(t.asset_id)!.push(t)
  }

  const now = nowIso()
  const statements: D1PreparedStatement[] = []
  const history: { asset_id: string; field: string; value: string | null; source: string; reason: string }[] = []
  const toAdd: { assetId: string; keyword: string }[] = []
  const toRemove: { assetId: string; keywords: string[]; at: string }[] = []

  for (const { assetId, sidecar } of items) {
    const row = rowOf.get(assetId)
    if (!row) continue
    const last = lastOf.get(assetId) ?? null
    const edited = editedOf.get(assetId) ?? new Map<string, string>()
    const take: Partial<Record<Scalar, string | number | null>> = {}

    for (const field of SCALARS) {
      const theirs = norm(value(sidecar.fields, field))
      const ours = norm(row[COLUMN[field]])
      if (same(theirs, ours)) continue
      const changedInLightroom = last ? !same(theirs, value(last, field)) : true
      if (!changedInLightroom) continue
      // A place the GPS lookup filled in is a guess, not anyone's edit (catalog/iptc.ts).
      const bit = GPS_PLACE_BITS[field as IptcKey]
      const guessed = bit !== undefined && (Number(row.place_gps) & bit) !== 0
      const changedHere = ours !== null && !guessed && (last ? !same(ours, value(last, field)) : true)
      const editedAt = edited.get(field)
      // Ours stands only when it was changed here, after the sidecar was saved, or at a time not known (before 0071).
      const oursWins = changedHere && (editedAt === undefined || editedAt > sidecar.modifiedAt)
      if (oursWins) {
        if (theirs !== null) history.push({ asset_id: assetId, field, value: String(theirs), source: 'lightroom', reason: 'not_taken' })
        continue
      }
      take[field] = theirs
      if (ours !== null) history.push({ asset_id: assetId, field, value: String(ours), source: changedHere ? 'cf-dam' : 'lightroom', reason: 'replaced' })
    }

    const own = (['title', 'caption', 'rating', 'label'] as const).filter((f) => f in take)
    if (own.length > 0) {
      statements.push(db.prepare(`UPDATE assets SET ${own.map((f) => `${f} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).bind(...own.map((f) => take[f] ?? null), now, assetId))
    }
    const iptc = Object.fromEntries(IPTC_FIELDS.filter((f) => f.key in take).map((f) => [f.key, (take[f.key] as string | null) ?? null]))
    const iptcStatement = iptcUpdate(db, assetId, iptc)
    if (iptcStatement) statements.push(iptcStatement)

    // Keywords, one by one. Without a last time, only additions: nothing is known to have been taken off in Lightroom.
    const kept = new Set(sidecar.fields.keywords.map(keywordKey))
    const was = new Set((last?.keywords ?? []).map(keywordKey))
    const has = new Set((tagsOf.get(assetId) ?? []).flatMap((t) => [t.full_path.toLowerCase(), t.full_path.split('|').pop()!.toLowerCase()]))
    const known = (k: string) => has.has(splitPath(k).join('|').toLowerCase())
    for (const k of sidecar.fields.keywords) if (!was.has(keywordKey(k)) && !known(k)) toAdd.push({ assetId, keyword: k })
    const removed = last ? last.keywords.filter((k) => !kept.has(keywordKey(k))) : []
    if (removed.length > 0) toRemove.push({ assetId, keywords: removed, at: sidecar.modifiedAt })

    statements.push(
      db
        .prepare(
          `INSERT INTO asset_sidecars (asset_id, fields, modified_at, read_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (asset_id) DO UPDATE SET fields = excluded.fields, modified_at = excluded.modified_at, read_at = excluded.read_at`,
        )
        .bind(assetId, JSON.stringify(sidecar.fields), sidecar.modifiedAt, now),
    )
  }

  if (toAdd.length > 0) {
    const ids = await resolveKeywords(db, toAdd.map((a) => a.keyword), { synonyms: true })
    const pairs = toAdd.flatMap((a) => (ids.has(a.keyword) ? [[a.assetId, ids.get(a.keyword)!] as const] : []))
    if (pairs.length > 0) statements.push(tagStatement(db, pairs, 'lightroom'))
  }
  for (const r of toRemove) {
    // The photo's own keyword: a path as written, or a plain name as the last level of one of the photo's keywords.
    const paths = new Set(r.keywords.map((k) => splitPath(k).join('|').toLowerCase()))
    const leaves = new Set(r.keywords.filter((k) => splitPath(k).length === 1).map((k) => splitPath(k)[0]!.toLowerCase()))
    for (const t of tagsOf.get(r.assetId) ?? []) {
      const path = t.full_path.toLowerCase()
      if (!paths.has(path) && !leaves.has(path.split('|').pop()!)) continue
      // Added in cf-dam after Lightroom took it off: the newer edit, so it stays.
      if (t.source === 'user' && t.created_at > r.at) {
        history.push({ asset_id: r.assetId, field: 'keywords', value: t.full_path, source: 'lightroom', reason: 'not_removed' })
        continue
      }
      statements.push(db.prepare('DELETE FROM asset_tags WHERE asset_id = ? AND tag_id = ?').bind(r.assetId, t.tag_id))
      history.push({ asset_id: r.assetId, field: 'keywords', value: t.full_path, source: t.source === 'user' ? 'cf-dam' : 'lightroom', reason: 'removed' })
    }
  }

  if (history.length > 0) {
    statements.push(
      db
        .prepare(
          `INSERT INTO asset_field_history (asset_id, field, value, source, reason, recorded_at)
           SELECT json_extract(value, '$.asset_id'), json_extract(value, '$.field'), json_extract(value, '$.value'), json_extract(value, '$.source'),
                  json_extract(value, '$.reason'), ? FROM json_each(?)`,
        )
        .bind(now, JSON.stringify(history)),
    )
  }
  if (statements.length > 0) await db.batch(statements)
}

export interface FieldHistoryJson {
  field: string
  value: string | null
  source: 'lightroom' | 'cf-dam'
  reason: 'replaced' | 'not_taken' | 'removed' | 'not_removed'
  recordedAt: string
}

/** A photo's values that lost to a newer edit, newest first. */
export async function fieldHistory(db: D1Database, assetId: string, limit = 200): Promise<FieldHistoryJson[]> {
  const { results } = await db
    .prepare('SELECT field, value, source, reason, recorded_at FROM asset_field_history WHERE asset_id = ? ORDER BY id DESC LIMIT ?')
    .bind(assetId, limit)
    .all<{ field: string; value: string | null; source: FieldHistoryJson['source']; reason: FieldHistoryJson['reason']; recorded_at: string }>()
  return results.map((r) => ({ field: r.field, value: r.value, source: r.source, reason: r.reason, recordedAt: r.recorded_at }))
}
