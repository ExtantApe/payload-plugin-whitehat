/**
 * Removes the records a check created, and only those. A row is deleted only when the check noted its id as one it
 * made and the id wasn't in the collection when the check started. Nothing is deleted by pattern or by `where`.
 */
import type { Payload } from 'payload'

import type { Finding } from './index.js'
import { clip, messageOf, note } from './review.js'

type Id = string | number
export type Made = { collection: string; id: Id }
type Left = { made: Made; error: string; unconfirmed?: boolean }

/** Ids present in a collection when the check started; nothing in here is ever deleted. */
export async function snapshotIds(payload: Payload, collection: string): Promise<Set<string>> {
  const { docs } = await payload.find({ collection: collection as never, depth: 0, pagination: false, trash: true, overrideAccess: true })
  return new Set(docs.map((d) => String((d as { id: Id }).id)))
}

/**
 * The starting ids of every target collection, taken before the first write. `ready` throws for a collection whose
 * ids couldn't be listed: without them clean-up can't tell its own rows apart, so nothing may be written there.
 */
export async function startingIds(payload: Payload, collections: string[]) {
  const start = new Map<string, Set<string>>()
  const problems = new Map<string, unknown>()
  for (const collection of new Set(collections)) {
    try {
      start.set(collection, await snapshotIds(payload, collection))
    } catch (e) {
      problems.set(collection, e)
    }
  }
  const ready = (collection: string): void => {
    if (!start.has(collection)) throw problems.get(collection)
  }
  return { start, ready }
}

/** Notes an id the check caused. Only a plain id is kept: anything else is never used to delete. */
export function noteMade(made: Made[], collection: string, id: unknown): void {
  if ((typeof id === 'string' && id !== '') || typeof id === 'number') made.push({ collection, id })
}

/** Deletes each made row that wasn't in the start snapshot, one at a time; returns the ones it couldn't remove. */
export async function removeMade(payload: Payload, made: Made[], start: Map<string, Set<string>>): Promise<Left[]> {
  const left: Left[] = []
  const tried = new Set<string>()
  for (const m of made) {
    const before = start.get(m.collection)
    const key = JSON.stringify([m.collection, String(m.id)])
    if (!before || before.has(String(m.id)) || tried.has(key)) continue
    tried.add(key)
    const args = { collection: m.collection as never, id: m.id, overrideAccess: true, depth: 0, trash: true, context: { whitehatCleanup: true } }
    const find = async () => (await payload.findByID({ ...args, disableErrors: true })) as { id: Id } | null
    let deleted = false
    try {
      const row = await find()
      // Already gone (a probe or a seed removed it), or the same row as a starting one under another spelling of its id.
      if (!row || before.has(String(row.id))) continue
      await payload.delete(args)
      deleted = true
      if (await find()) left.push({ made: m, error: 'The delete answered without an error, but the record is still there' })
    } catch (e) {
      left.push({ made: m, error: messageOf(e), unconfirmed: deleted })
    }
  }
  return left
}

/** Cleans up one target's records. Whatever stays behind becomes one extra finding, which names ids only. */
export async function cleanUp(payload: Payload, made: Made[], start: Map<string, Set<string>>, finding: { check: string; collection: string; role: string }): Promise<Finding[]> {
  const left = await removeMade(payload, made, start)
  if (!left.length) return []
  const remaining = left.filter((row) => !row.unconfirmed)
  const unconfirmed = left.filter((row) => row.unconfirmed)
  const ids = (rows: Left[]) => rows.map((row) => String(row.made.id)).join(', ')
  const details: string[] = []
  if (remaining.length) details.push(`Couldn't remove ${remaining.length} records this check made: ids ${ids(remaining)}. ${clip(remaining[0]!.error, 100)}.`)
  if (unconfirmed.length) details.push(`Clean-up could not be confirmed. These records may remain: ids ${ids(unconfirmed)}. ${clip(unconfirmed[0]!.error, 100)}.`)
  const how = details.join(' ')
  return [note(finding.check, `${finding.collection}: clean-up`, finding.role, how, `${finding.collection} · clean-up`, 'low')]
}
