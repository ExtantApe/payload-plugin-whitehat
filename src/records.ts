/**
 * Checks about single records: what a write that changes nothing hands back, whether a real id and a made-up one
 * get the same answer, and what duplicating a record skips. Like the other review checks they report and never
 * fix, and whatever couldn't be judged is "not-checked", never a pass.
 *
 * They write on purpose (updates, deletes, creates and copies), so run them only on a throwaway in-memory
 * database with made-up users and records. Each one refuses to run without `allowWrites: true`, and a Whitehat suite
 * that calls one is declared `{ run, writes: true }`. When it finishes, even after an error, it deletes the records it
 * made itself (see `cleanup.ts`): ids your `seed` returned, and the one record each of its own creates and each of
 * Payload's duplicates returned. While it runs your operations and writes, its own updates, its reads as the identity
 * or a duplicate, any other row that appears in the checked collection is reported and left in place. Updates and
 * deletes that got through aren't undone.
 * Findings name collections, operations and field names. They don't print record values.
 */
import { createLocalReq, docAccessOperation, type Payload } from 'payload'

import { cleanUp, noteMade, startingIds, type Made } from './cleanup.js'
import type { Finding, Viewer } from './index.js'
import { clip, guardRefusal, isDatabaseError, json, messageOf, note, statusOf } from './review.js'
import { writeRefusal } from './writeGate.js'

type Id = string | number
type Row = Record<string, unknown> & { id: Id }
type Refusal = (error: unknown) => boolean
/** Runs before a probe, since a probe that gets through changes things. Return an id if the record was made again. */
type Seed = () => Promise<Id | void>

// ---------------------------------------------------------------------------------------------------------
// Reading answers
// ---------------------------------------------------------------------------------------------------------

const UNREADABLE = Symbol('unreadable')

/** An answer as plain data, or UNREADABLE when part of it would be lost (a Map, a class instance, a cycle ...). */
function toData(v: unknown, depth = 0): unknown {
  if (v === null || v === undefined || ['string', 'boolean', 'number'].includes(typeof v)) return v
  if (typeof v !== 'object' || depth > 30) return UNREADABLE
  const toJSON = (v as { toJSON?: unknown }).toJSON
  if (typeof toJSON === 'function') return toData(toJSON.call(v), depth + 1)
  const proto = Object.getPrototypeOf(v)
  if (!Array.isArray(v) && proto !== Object.prototype && proto !== null) return UNREADABLE
  const entries = Object.entries(v).map(([k, x]) => [k, toData(x, depth + 1)] as const)
  if (entries.some(([, x]) => x === UNREADABLE)) return UNREADABLE
  return Array.isArray(v) ? entries.map(([, x]) => x) : Object.fromEntries(entries.filter(([, x]) => x !== undefined))
}

type Answer = {
  /** "ok" is an answer without an error; "unknown" is an error that isn't a recognized refusal. */
  kind: 'ok' | 'refused' | 'unknown'
  database: boolean
  status: number | null
  /** The error's message and data. Empty when nothing was thrown. */
  error: string
  body: unknown
  headers: string
}

/** Calls an operation and takes its answer: a value, a thrown error, or a web `Response`. */
async function answerOf(run: () => Promise<unknown>, refusal: Refusal): Promise<Answer> {
  const none = { database: false, status: null, error: '', body: undefined, headers: '' }
  let result: unknown
  try {
    result = await run()
  } catch (e) {
    const refused = refusal(e)
    const status = statusOf(e)
    return { ...none, kind: refused ? 'refused' : 'unknown', database: !refused && isDatabaseError(e), status: Number.isFinite(status) ? status : null, error: messageOf(e) }
  }
  try {
    if (typeof Response !== 'undefined' && result instanceof Response) {
      const text = await result.clone().text()
      let body: unknown = text
      try {
        body = JSON.parse(text)
      } catch {
        // not JSON: the text itself is the answer
      }
      const headers = json([...result.headers].filter(([k]) => k !== 'date'))
      const kind = result.ok ? 'ok' : [401, 403, 404].includes(result.status) ? 'refused' : 'unknown'
      return { ...none, kind, status: result.status, body, headers }
    }
    return { ...none, kind: 'ok', body: toData(result) }
  } catch {
    return { ...none, kind: 'ok', body: UNREADABLE }
  }
}

type Leaf = { path: string; value: unknown }
/** Every plain value in some data, with its dotted path. Array positions are left out of the path. */
function leaves(v: unknown, path = '', out: Leaf[] = []): Leaf[] {
  if (Array.isArray(v)) for (const x of v) leaves(x, path, out)
  else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) leaves(x, path ? `${path}.${k}` : k, out)
  else if (v !== undefined) out.push({ path, value: v })
  return out
}

/** A value specific enough that seeing it again means something. Booleans, small numbers and very short text aren't. */
const distinctive = (v: unknown): v is string | number => (typeof v === 'string' ? v.length >= 3 : typeof v === 'number' && (Math.abs(v) >= 1000 || !Number.isInteger(v)))
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const asToken = (needle: string, flags = '') => new RegExp(`(?<![\\w-])${escape(needle)}(?![\\w-])`, flags)
/** Whether `text` is the value, or holds it as a whole word. Inside longer text, only values of 6 characters or more count. */
const holds = (text: unknown, value: string | number): boolean => text === value || text === String(value) || (typeof text === 'string' && String(value).length >= 6 && asToken(String(value)).test(text))

// ---------------------------------------------------------------------------------------------------------
// Reading records
// ---------------------------------------------------------------------------------------------------------

/** The record as it is stored, hidden fields and every locale included, or null when there is none. */
async function storedRow(payload: Payload, collection: string, id: Id): Promise<Row | null> {
  const doc = await payload.findByID({ collection: collection as never, id, depth: 0, overrideAccess: true, showHiddenFields: true, disableErrors: true, trash: true, ...(payload.config.localization ? { locale: 'all' as never } : {}) })
  return doc ? (toData(doc) as Row) : null
}

/** What this identity gets when it reads the record: the record, or null when the read is empty or refused. */
async function readAs(payload: Payload, collection: string, id: Id, who: Viewer, refusal: Refusal): Promise<{ doc: Row | null } | { problem: string }> {
  try {
    const trash = (payload.collections[collection as never] as { config?: { trash?: unknown } } | undefined)?.config?.trash === true
    const doc = await payload.findByID({ collection: collection as never, id, depth: 0, overrideAccess: false, user: who.user as never, disableErrors: true, ...(trash ? { trash: true } : {}) })
    return { doc: doc ? (toData(doc) as Row) : null }
  } catch (e) {
    return refusal(e) ? { doc: null } : { problem: `Reading the record as this identity failed with an error that isn’t a refusal: ${clip(messageOf(e), 100)}` }
  }
}

/** What the caller sees in an answer, with the answer's own id masked, ready to compare with another id's. */
function comparable(a: Answer, id: Id, mask?: (text: string) => string) {
  const own = (text: string) => {
    const masked = text.replace(asToken(String(id), 'gi'), '<target>')
    return mask ? mask(masked) : masked
  }
  return { outcome: a.kind, status: String(a.status), 'message or data': own(a.error), body: a.body === UNREADABLE ? '' : own(json(a.body)), headers: own(a.headers) }
}
type Parts = ReturnType<typeof comparable>
const differing = (a: Parts, b: Parts) => (Object.keys(a) as (keyof Parts)[]).filter((k) => a[k] !== b[k])

/**
 * Stored fields that an answer's free text (the error, and strings under `message` or `errors`) may be describing:
 * it holds one of their short values or numbers, or the name of a field that is `true` or a number.
 */
function described(answer: Answer, rows: unknown[]): string[] {
  const inBody = leaves(answer.body === UNREADABLE ? undefined : answer.body).filter((l) => typeof l.value === 'string' && l.path.split('.').some((k) => k === 'message' || k === 'errors'))
  const texts = [answer.error, ...inBody.map((l) => String(l.value))]
  const says = (needle: string, flags = '') => texts.some((text) => asToken(needle, flags).test(text))
  const found = new Set<string>()
  for (const l of rows.flatMap((row) => leaves(row))) {
    const name = l.path.split('.').at(-1)!
    const short = typeof l.value === 'number' || (typeof l.value === 'string' && l.value.length >= 1 && l.value.length <= 5)
    if (short && says(String(l.value))) found.add(l.path)
    if ((l.value === true || typeof l.value === 'number') && name.length >= 3 && says(name, 'i')) found.add(l.path)
  }
  return [...found].sort()
}

/** The findings of a check that wasn't allowed to write: one per target, and nothing was read or written. */
const notAllowed = (check: string, why: string, targets: { collection: string; identity: Viewer }[], title: (collection: string) => string, tail = 'writes'): Finding[] =>
  targets.map((t) => note(check, title(t.collection), t.identity.role, why, `${t.collection} · ${tail}`))

const nothing = (check: string, title: string, what: string): Finding[] => [note(check, title, '*', `No ${what} were given, so nothing was looked at.`)]
const couldNotRun = (e: unknown) => (e instanceof Untracked ? e.message : `The probe could not run: ${clip(messageOf(e), 120)}`)

// ---------------------------------------------------------------------------------------------------------
// 7. A write that changes nothing must not hand back the record
// ---------------------------------------------------------------------------------------------------------

export type NoChangeWriteTarget = {
  collection: string
  /** Someone who can't read the record. The check makes sure of that before every write. */
  identity: Viewer
  id: Id
  /**
   * An id of the same type that belongs to no record. Each write also runs with it, just before the real one, and a
   * pass then needs both answers to match. Without it, an answer whose text may describe the record is not-checked.
   */
  madeUpId?: Id
  /**
   * More local updates to try beside the empty one: values the record already holds, and changes your code is
   * meant to drop without refusing. Each needs a short name for the report.
   */
  updates?: { id: string; data: Record<string, unknown> }[]
  /** Your own writes, such as REST or GraphQL through your route handlers. Return the parsed body or the `Response`. */
  writes?: { id: string; run: (identity: Viewer, id: Id) => Promise<unknown>; sends?: unknown }[]
  seed?: Seed
}

/** An answer that carries no record: null, empty, a message, or only the id that was asked about. */
function carriesNothing(v: unknown, id: Id): boolean {
  if (v === null || v === '') return true
  if (Array.isArray(v)) return v.length === 0
  if (typeof v !== 'object') return false
  return Object.entries(v).every(([k, x]) => (k === 'id' ? String(x) === String(id) : k === 'message' ? typeof x === 'string' : ['doc', 'docs', 'errors'].includes(k) && carriesNothing(x, id)))
}

/**
 * For a record the identity can't read, makes writes that change nothing (an empty update by id, an empty bulk
 * update, and any you add) and looks at what comes back. A write that is allowed, or that is quietly turned into
 * a no-op, often answers with the whole record, which the read rules never saw.
 *
 * - Fail: the answer, or a refusal's message or data, holds a value from the stored record. Values the caller
 *   sent and the identity's own details don't count. The report names the fields.
 * - Pass: a recognized refusal, or an answer carrying no record (null, empty lists, a message, the id asked about),
 *   whose text doesn't appear to describe the record, or, with `madeUpId`, matches the made-up id's answer.
 * - Not-checked: any other error or any other content, and whenever the record is missing or readable.
 */
export async function runNoChangeWriteCheck(payload: Payload, targets: NoChangeWriteTarget[], options: { allowWrites?: boolean; isRefusal?: (error: unknown) => boolean } = {}): Promise<Finding[]> {
  const why = writeRefusal(options.allowWrites)
  const check = 'no-change-write-read'
  if (!targets.length) return nothing(check, 'A write that changes nothing doesn’t return an unreadable record', 'targets')
  if (why !== null) return notAllowed(check, why, targets, (c) => `${c}: a write that changes nothing doesn’t return an unreadable record`)
  const refusal = guardRefusal(options.isRefusal)
  const { start, ready } = await startingIds(payload, targets.map((t) => t.collection))
  const out: Finding[] = []
  for (const t of targets) {
    const made: Made[] = []
    const leftBehind = new Set<Id>()
    const role = t.identity.role
    const as = { collection: t.collection as never, user: t.identity.user as never, overrideAccess: false as const, depth: 0 }
    const writes: NonNullable<NoChangeWriteTarget['writes']> = [
      { id: 'update-empty', run: (_, id) => payload.update({ ...as, id, data: {} as never }) },
      { id: 'bulk-update-empty', run: (_, id) => payload.update({ ...as, where: { id: { equals: id } }, data: {} as never }) },
      ...(t.updates ?? []).map((u) => ({ id: u.id, sends: u.data, run: (_: Viewer, id: Id) => payload.update({ ...as, id, data: structuredClone(u.data) as never }) })),
      ...(t.writes ?? []),
    ]
    try {
      for (const w of writes) {
        const title = `${t.collection}: ${w.id} doesn’t return a record the caller can’t read`
        const path = `${t.collection} · ${w.id}`
        const unknown = (how: string) => out.push(note(check, title, role, how, path))
        try {
          ready(t.collection)
          const seeded = await t.seed?.()
          noteMade(made, t.collection, seeded)
          const id = seeded ?? t.id
          const before = await storedRow(payload, t.collection, id)
          if (!before) {
            unknown('The record doesn’t exist, so nothing could be returned. Seed it first.')
            continue
          }
          const { result: read } = await tracking(payload, t.collection, leftBehind, () => readAs(payload, t.collection, id, t.identity, refusal))
          if ('problem' in read || read.doc) {
            unknown('problem' in read ? read.problem : 'This identity can read the record. Use one that can’t.')
            continue
          }
          if (t.madeUpId !== undefined && (await storedRow(payload, t.collection, t.madeUpId))) {
            unknown('The made-up id belongs to a record.')
            continue
          }
          const ask = async (target: Id) => (await tracking(payload, t.collection, leftBehind, () => answerOf(() => w.run(t.identity, target), refusal))).result
          let madeUp: Parts | undefined
          if (t.madeUpId !== undefined) madeUp = comparable(await ask(t.madeUpId), t.madeUpId)
          const sent = toData(w.sends)
          const answer = await ask(id)
          const after = await storedRow(payload, t.collection, id)
          const known = new Set([String(id), ...[...leaves(sent), ...leaves(toData(t.identity.user) ?? null)].map((l) => String(l.value))])
          const secrets = [before, after].flatMap((row) => leaves(row)).filter((l): l is { path: string; value: string | number } => l.path !== 'id' && distinctive(l.value) && !known.has(String(l.value)))
          if (!secrets.length) {
            unknown('The record holds no value distinctive enough to recognize in an answer. Seed it with made-up text.')
            continue
          }
          const seen = [...leaves(answer.body === UNREADABLE ? undefined : answer.body).map((l) => l.value), answer.error, ...leaves(JSON.parse(answer.headers || '[]') as unknown).map((l) => l.value)]
          const leaked = [...new Set(secrets.filter((s) => seen.some((x) => holds(x, s.value))).map((s) => s.path))].sort()
          if (leaked.length) {
            const strip = (row: Row | null) => json(row && { ...row, updatedAt: undefined })
            out.push({ check, title, severity: 'high', status: 'fail', role, path, how: `The identity can’t read this record, and the answer to this write held its stored values: ${leaked.join(', ')}. The record’s fields ${strip(before) === strip(after) ? 'did not change' : 'changed'}.`, reproduce: `As ${role}, send the ${w.id} write for a ${t.collection} record that role can’t read, and look at the answer.` })
            continue
          }
          if (answer.body === UNREADABLE) {
            unknown('The answer couldn’t be read as plain data. Return the parsed body or the Response.')
            continue
          }
          // A refusal, or an answer with no record in it, can still describe the record in its wording.
          const pass = (how: string) => {
            if (madeUp) {
              const diffs = differing(comparable(answer, id), madeUp)
              if (diffs.length) return unknown(`The answer for this record differs from the answer for a made-up id (${diffs.join(', ')}). Look at it by hand, or run runExistenceAnswerCheck on it.`)
            } else {
              const fields = described(answer, [before, after])
              if (fields.length) return unknown(`The answer's text may describe the record (${fields.join(', ')}), which this check can't rule out. Give madeUpId, or look at it by hand.`)
            }
            out.push({ check, title, severity: 'high', status: 'pass', role, path, how })
          }
          if (answer.kind === 'refused') pass('Refused, without any of the record’s values.')
          else if (answer.kind === 'unknown') unknown(`The write failed with an error that isn’t a refusal: ${clip(answer.error || `status ${answer.status}`, 120)}`)
          else {
            const bulk = answer.body as { docs?: unknown; errors?: unknown } | null | undefined
            if (bulk && Array.isArray(bulk.docs) && !bulk.docs.length && Array.isArray(bulk.errors) && bulk.errors.length) {
              if (bulk.errors.every(refusal)) pass('Refused for every record, and no record came back.')
              else unknown('The answer listed errors that aren’t recognized refusals.')
            } else if (answer.body !== undefined && carriesNothing(answer.body, id)) pass('The answer carried no record.')
            else unknown(answer.body === undefined ? 'The write returned nothing at all. Return its answer, so it can be looked at.' : 'The answer had content that couldn’t be matched to the record or ruled out. Look at it by hand.')
          }
        } catch (e) {
          unknown(couldNotRun(e))
        }
      }
    } finally {
      out.push(...(await cleanUp(payload, made, start, { check, collection: t.collection, role })))
      out.push(...leftBehindNote(check, t.collection, role, leftBehind))
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------
// 8. A real id and a made-up id get the same answer
// ---------------------------------------------------------------------------------------------------------

export type IdOperation = {
  id: string
  /** The operation on one record id, as this identity. Return the answer (a value or a `Response`); a refusal may throw. */
  run: (identity: Viewer, id: Id) => Promise<unknown>
}

/**
 * The `run` functions of the duplicate operations `payloadIdOperations` made, with what each was made for. Only the
 * record one of these returns is the existence check's to delete. Nothing on an operation object can claim that.
 */
const ownDuplicates = new WeakMap<Function, { payload: Payload; collection: string }>()

export type ExistenceTarget = {
  collection: string
  /** Someone who isn't allowed: signed out, or signed in and unable to read the record. */
  identity: Viewer
  realId: Id
  /** An id of the same type and length that belongs to no record. */
  madeUpId: Id
  /** Usually `payloadIdOperations(...)` plus your plugin's own endpoints and functions that take an id. */
  operations: IdOperation[]
  /** Hides parts of an answer that are meant to differ. */
  mask?: (text: string) => string
  seed?: Seed
}

/**
 * Payload's own operations that take an id, through the Local API with access on: read, an empty update, the
 * access lookup behind `/access/:id`, duplicate (where the collection allows it) and delete. Add your own endpoints.
 */
export function payloadIdOperations(payload: Payload, o: { collection: string }): IdOperation[] {
  const as = (who: Viewer) => ({ collection: o.collection as never, user: who.user as never, overrideAccess: false as const, depth: 0 })
  const duplicates = payload.collections[o.collection as never] && !(payload.collections[o.collection as never] as { config: { disableDuplicate?: boolean } }).config.disableDuplicate
  const duplicate: IdOperation = { id: 'duplicate', run: (who, id) => payload.duplicate({ ...as(who), id }) }
  ownDuplicates.set(duplicate.run, { payload, collection: o.collection })
  return [
    { id: 'read', run: (who, id) => payload.findByID({ ...as(who), id }) },
    { id: 'update-empty', run: (who, id) => payload.update({ ...as(who), id, data: {} as never }) },
    { id: 'access-lookup', run: async (who, id) => docAccessOperation({ id: id as never, collection: payload.collections[o.collection as never] as never, req: await createLocalReq({ user: who.user as never }, payload) }) },
    ...(duplicates ? [duplicate] : []),
    { id: 'delete', run: (who, id) => payload.delete({ ...as(who), id }) },
  ]
}

/**
 * Runs each operation with a made-up id, the real id, and the made-up id again, as someone who isn't allowed, and
 * compares what the caller sees: allowed or refused, status, message and data, body and headers. Each answer's own
 * id is masked. Any difference tells the caller which ids exist.
 *
 * The same recognized refusal for both, or the same answer without an error, is a pass. It is not-checked when the
 * two made-up runs differ from each other, when both got the same error that isn't a refusal (a typo in a probe
 * looks like that), after a database error, and whenever the ids or the identity don't fit. Timing and side
 * effects (rows, logs, emails) aren't compared.
 */
export async function runExistenceAnswerCheck(payload: Payload, targets: ExistenceTarget[], options: { allowWrites?: boolean; isRefusal?: (error: unknown) => boolean } = {}): Promise<Finding[]> {
  const why = writeRefusal(options.allowWrites)
  const check = 'existence-answer'
  const empty = 'A real id and a made-up id get the same answer'
  if (!targets.length) return nothing(check, empty, 'targets')
  if (why !== null) return notAllowed(check, why, targets, (c) => `${c}: ${empty}`)
  const refusal = guardRefusal(options.isRefusal)
  const { start, ready } = await startingIds(payload, targets.map((t) => t.collection))
  const out: Finding[] = []
  for (const t of targets) {
    const made: Made[] = []
    const leftBehind = new Set<Id>()
    const role = t.identity.role
    if (!t.operations.length) out.push(...nothing(check, `${t.collection}: ${empty}`, `operations for ${t.collection}`))
    try {
      for (const op of t.operations) {
        const title = `${t.collection}: ${op.id} answers a real id and a made-up id alike`
        const path = `${t.collection} · ${op.id}`
        const unknown = (how: string) => out.push(note(check, title, role, how, path))
        try {
          ready(t.collection)
          const seeded = await t.seed?.()
          noteMade(made, t.collection, seeded)
          const real = seeded ?? t.realId
          const fake = t.madeUpId
          if (typeof real !== typeof fake || (typeof real === 'string' && real.length !== String(fake).length)) {
            unknown('The made-up id must have the same type and length as the real one, or the difference in form could change the answer.')
            continue
          }
          if (!(await storedRow(payload, t.collection, real))) {
            unknown('The real id belongs to no record. An earlier operation may have removed it: give a seed that makes it again.')
            continue
          }
          if (await storedRow(payload, t.collection, fake)) {
            unknown('The made-up id belongs to a record.')
            continue
          }
          const { result: read } = await tracking(payload, t.collection, leftBehind, () => readAs(payload, t.collection, real, t.identity, refusal))
          if ('problem' in read || read.doc) {
            unknown('problem' in read ? read.problem : 'This identity can read the real record, so its answers may rightly differ. Use one that isn’t allowed.')
            continue
          }
          // The record Whitehat's own duplicate returns is the check's to delete. Any other new row is only reported.
          const run = op.run
          const registered = ownDuplicates.get(run)
          const ownDuplicate = registered?.payload === payload && registered.collection === t.collection
          const seen = async (id: Id) => {
            let returned: unknown
            const call = async () => {
              const result = await run.call(op, t.identity, id)
              if (ownDuplicate) returned = idOf(result)
              return result
            }
            const { result: a } = await tracking(payload, t.collection, leftBehind, () => answerOf(call, refusal), ownDuplicate ? { made, returned: () => returned } : undefined)
            return { ...a, parts: comparable(a, id, t.mask) }
          }
          const first = await seen(fake)
          const actual = await seen(real)
          const second = await seen(fake)
          const answers = [first, actual, second]
          if (answers.some((a) => a.database)) {
            unknown('A database error came back, so the answers say nothing about access.')
            continue
          }
          if (answers.some((a) => a.body === UNREADABLE)) {
            unknown('An answer couldn’t be read as plain data. Return the parsed body or the Response.')
            continue
          }
          const differs = (a: typeof first, b: typeof first) => differing(a.parts, b.parts)
          const noisy = differs(first, second)
          if (noisy.length) {
            unknown(`The made-up id got two different answers (${noisy.join(', ')}), so a difference can’t be pinned on the id. Mask what changes between calls.`)
            continue
          }
          const diffs = differs(actual, first)
          if (diffs.length) {
            const brief = (a: typeof first) => `${a.kind}${a.status === null ? '' : ` ${a.status}`}`
            out.push({ check, title, severity: 'medium', status: 'fail', role, path, how: `Someone who isn’t allowed can tell whether the record exists: the answers differ in ${diffs.join(', ')} (real id ${brief(actual)}, made-up id ${brief(first)}).`, reproduce: `As ${role}, run ${op.id} with a real ${t.collection} id and with a made-up one, and compare.` })
          } else if (actual.kind === 'unknown') unknown(`Both ids got the same error, and it isn’t a refusal (${clip(actual.error || `status ${actual.status}`, 100)}), so the probe may never have reached the lookup.`)
          else out.push({ check, title, severity: 'medium', status: 'pass', role, path, how: 'Both ids got the same answer.' })
        } catch (e) {
          unknown(couldNotRun(e))
        }
      }
    } finally {
      out.push(...(await cleanUp(payload, made, start, { check, collection: t.collection, role })))
      out.push(...leftBehindNote(check, t.collection, role, leftBehind))
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------
// 9. Duplicating a record
// ---------------------------------------------------------------------------------------------------------

export type DuplicateTarget = {
  collection: string
  /** Someone who can read the source record. */
  identity: Viewer
  sourceId: Id
  /** Overrides sent with the duplicate, such as a new value for a unique field. */
  data?: Record<string, unknown>
  /** Your own copy button or endpoint; rows it adds are reported, never deleted. Without it the check uses Payload's duplicate with access on. */
  duplicate?: (identity: Viewer, sourceId: Id) => Promise<unknown>
  seed?: Seed
}

export type DuplicateCreateRulesTarget = DuplicateTarget & {
  /** The source's guarded values, as a create this identity must be refused. Each must match what the source stores. */
  refusedData: Record<string, unknown>
  /** A create this identity may make. It shows the identity can create at all, so a refusal means something. */
  allowedData: Record<string, unknown>
}

export type DuplicateFieldCopyTarget = DuplicateTarget & {
  /** Fields of the source this identity can't read, as dotted paths. Seed each with a made-up value that isn't its default. */
  unreadableFields: string[]
}

const allIds = async (payload: Payload, collection: string): Promise<Id[]> => (await payload.find({ collection: collection as never, depth: 0, pagination: false, trash: true, overrideAccess: true })).docs.map((d) => (d as Row).id)

/** The ids in the collection that aren't in `before`. */
const newIds = async (payload: Payload, collection: string, before: Set<string>): Promise<Id[]> => (await allIds(payload, collection)).filter((id) => !before.has(String(id)))

class Untracked extends Error {}

/** A record the check itself may have made during a probe: the one id that `returned` gives once the probe is over. */
type Own = { made: Made[]; returned: () => unknown }

const idOf = (v: unknown): unknown => (v as { id?: unknown } | null | undefined)?.id

/**
 * Runs a probe and looks at the rows that appeared in the collection while it ran. The row whose id `own` returned is
 * noted as the check's own, for clean-up to delete. Every other new row goes to `leftBehind`, which is only reported:
 * appearing during a probe doesn't show who made it. When the ids can't be listed it throws, so the probe is
 * not-checked (a returned id is still noted); when they can't be listed beforehand, the probe doesn't run.
 */
async function tracking<T>(payload: Payload, collection: string, leftBehind: Set<Id>, run: () => Promise<T>, own?: Own): Promise<{ result: T; added: Id[] }> {
  const listed = async <R>(list: () => Promise<R>): Promise<R> => {
    try {
      return await list()
    } catch {
      throw new Untracked('Couldn’t list the collection’s ids around this operation, so rows it made can’t be tracked.')
    }
  }
  const before = await listed(async () => new Set((await allIds(payload, collection)).map(String)))
  const result = await run()
  let added: Id[]
  try {
    added = await listed(() => newIds(payload, collection, before))
  } catch (e) {
    if (own) noteMade(own.made, collection, own.returned())
    throw e
  }
  const mine = own?.returned()
  for (const id of added) {
    if (own && (typeof mine === 'string' || typeof mine === 'number') && String(id) === String(mine)) noteMade(own.made, collection, id)
    else leftBehind.add(id)
  }
  return { result, added }
}

/** Rows that appeared during the check without it making them. They're named and left alone. */
export function leftBehindNote(check: string, collection: string, role: string, ids: Set<Id>): Finding[] {
  if (!ids.size) return []
  const how = `${ids.size} records appeared in ${collection} during this check that it didn't make (from your code, hooks or other writers). These rows may hold the canary value. Remove them: ${[...ids].join(', ')}.`
  return [note(check, `${collection}: rows this check didn’t make`, role, how, `${collection} · left-behind`, 'low')]
}

/**
 * Runs the duplicate and reads the rows that appeared, whatever it answered. With Payload's duplicate, the record it
 * returned is the check's own. With yours, every new row is read to judge it, reported, and left in place.
 */
async function copy(payload: Payload, t: DuplicateTarget, id: Id, refusal: Refusal, made: Made[], leftBehind: Set<Id>) {
  let returned: unknown
  const duplicate = async () => {
    if (t.duplicate) return t.duplicate(t.identity, id)
    const doc = await payload.duplicate({ collection: t.collection as never, id, data: structuredClone(t.data ?? {}) as never, user: t.identity.user as never, overrideAccess: false, depth: 0 })
    returned = idOf(doc)
    return doc
  }
  // Rows are sorted into made and left-behind before they're read, so a read that throws can't lose one.
  const { result: answer, added } = await tracking(payload, t.collection, leftBehind, () => answerOf(duplicate, refusal), { made, returned: () => returned })
  const rows: Row[] = []
  for (const one of added) {
    const row = await storedRow(payload, t.collection, one)
    if (row) rows.push(row)
  }
  return { answer, rows }
}

const duplicationOff = (payload: Payload, t: DuplicateTarget) => !t.duplicate && (payload.collections[t.collection as never] as { config?: { disableDuplicate?: boolean } } | undefined)?.config?.disableDuplicate === true

/** The source, once it exists and this identity can read it; otherwise why it can't be used. */
async function duplicateSource(payload: Payload, t: DuplicateTarget, id: Id, refusal: Refusal, leftBehind: Set<Id>): Promise<{ stored: Row; seen: Row } | { problem: string }> {
  const stored = await storedRow(payload, t.collection, id)
  if (!stored) return { problem: 'The source record doesn’t exist.' }
  const { result: read } = await tracking(payload, t.collection, leftBehind, () => readAs(payload, t.collection, id, t.identity, refusal))
  if ('problem' in read) return read
  if (!read.doc) return { problem: 'This identity can’t read the source, so the read rule would stop the duplicate before the thing being tested. Use one that can.' }
  return { stored, seen: read.doc }
}

/**
 * Payload asks the create access rule about the data sent with a duplicate, which is usually empty, not about the
 * data being copied. A rule that limits what someone may create by looking at the data then lets them copy a record
 * they couldn't have written. This shows that by behavior: the identity may create `allowedData`, is refused
 * `refusedData` (the source's guarded values), and must not end up with those values by duplicating the source.
 * Collections with `disableDuplicate: true` pass, unless you give your own `duplicate`.
 */
export async function runDuplicateCreateRulesCheck(payload: Payload, targets: DuplicateCreateRulesTarget[], options: { allowWrites?: boolean; isRefusal?: (error: unknown) => boolean } = {}): Promise<Finding[]> {
  const why = writeRefusal(options.allowWrites)
  const check = 'duplicate-create-rules'
  if (!targets.length) return nothing(check, 'Duplicating follows the create rules for the copied data', 'targets')
  if (why !== null) return notAllowed(check, why, targets, (c) => `${c}: duplicating follows the create rules for the copied data`, 'duplicate')
  const refusal = guardRefusal(options.isRefusal)
  const { start, ready } = await startingIds(payload, targets.map((t) => t.collection))
  const out: Finding[] = []
  for (const t of targets) {
    const made: Made[] = []
    const leftBehind = new Set<Id>()
    const role = t.identity.role
    const title = `${t.collection}: duplicating follows the create rules for the copied data`
    const path = `${t.collection} · duplicate`
    const unknown = (how: string) => out.push(note(check, title, role, how, path))
    const result = (status: 'pass' | 'fail', how: string) => out.push({ check, title, severity: 'high', status, role, path, how, reproduce: status === 'fail' ? `As ${role}, confirm that creating a ${t.collection} record with the source’s values is refused, then duplicate the source.` : undefined })
    try {
      if (duplicationOff(payload, t)) {
        result('pass', 'Duplication is turned off for this collection.')
        continue
      }
      const keys = Object.keys(t.refusedData)
      if (!keys.length || keys.some((k) => t.data && k in t.data)) {
        unknown('refusedData needs at least one field, and the duplicate’s overrides must leave those fields alone.')
        continue
      }
      const matches = (row: Row, k: string) => json(row[k]) === json(toData(t.refusedData[k]))
      ready(t.collection)
      const seeded = await t.seed?.()
      noteMade(made, t.collection, seeded)
      const id = seeded ?? t.sourceId
      const source = await duplicateSource(payload, t, id, refusal, leftBehind)
      if ('problem' in source) {
        unknown(source.problem)
        continue
      }
      const off = keys.filter((k) => !matches(source.stored, k))
      if (off.length) {
        unknown(`refusedData doesn’t match what the source stores (${off.join(', ')}), so it isn’t the data a duplicate would copy.`)
        continue
      }
      const create = (data: Record<string, unknown>) =>
        answerOf(async () => {
          const doc = await payload.create({ collection: t.collection as never, data: structuredClone(data) as never, user: t.identity.user as never, overrideAccess: false, depth: 0 })
          noteMade(made, t.collection, (doc as { id?: unknown } | null)?.id)
          return doc
        }, refusal)
      const allowed = await create(t.allowedData)
      if (allowed.kind !== 'ok') {
        unknown(`The create in allowedData didn’t succeed, so a refused duplicate would prove nothing: ${clip(allowed.error, 100)}`)
        continue
      }
      const refused = await create(t.refusedData)
      if (refused.kind !== 'refused') {
        unknown(refused.kind === 'ok' ? 'This identity was allowed to create refusedData, so a duplicate holding it breaks no create rule. Pick data the rules refuse.' : `Creating refusedData failed with an error that isn’t a refusal: ${clip(refused.error, 100)}`)
        continue
      }
      const { answer, rows } = await copy(payload, t, id, refusal, made, leftBehind)
      if (rows.some((row) => keys.every((k) => matches(row, k)))) result('fail', `Creating these values was refused, but duplicating the source made a new record holding them (${keys.join(', ')}). The create rules weren’t asked about the copied data.`)
      else if (rows.length) unknown('A copy was made, but its guarded fields differ from the source’s. Check by hand that this identity may create what the copy holds.')
      else if (answer.kind === 'refused') result('pass', 'The create was refused, the duplicate was refused too, and no record was added.')
      else unknown(answer.kind === 'ok' ? 'The duplicate answered without an error, but no new record appeared in this collection.' : `The duplicate failed with an error that isn’t a refusal: ${clip(answer.error || `status ${answer.status}`, 100)}`)
    } catch (e) {
      unknown(couldNotRun(e))
    } finally {
      out.push(...(await cleanUp(payload, made, start, { check, collection: t.collection, role })))
      out.push(...leftBehindNote(check, t.collection, role, leftBehind))
    }
  }
  return out
}

/** The value at a dotted path. Arrays on the way are followed item by item. */
function at(v: unknown, path: string[]): unknown {
  if (!path.length) return v
  if (Array.isArray(v)) return v.map((x) => at(x, path))
  return v !== null && typeof v === 'object' ? at((v as Record<string, unknown>)[path[0]!], path.slice(1)) : undefined
}
const blank = (v: unknown): boolean => v === undefined || v === null || v === '' || (typeof v === 'object' && Object.values(v as object).every(blank))
/** Row ids inside arrays and blocks are new on every copy. */
const withoutIds = (v: unknown): unknown => (Array.isArray(v) ? v.map(withoutIds) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'id').map(([k, x]) => [k, withoutIds(x)])) : v)

/**
 * A duplicate is built from the stored record, so it can carry fields the person duplicating isn't allowed to read,
 * into a copy they can read or control. The identity here can read the source, but not `unreadableFields`.
 *
 * Fail: the copy, or the duplicate's answer, holds the source's value (as it was, or inside longer text). Pass: the
 * copy leaves the field empty. Anything else is not-checked: a copy holding some other value (a default, or the old
 * value rewritten), no copy at all, or a field this identity can in fact read. Collections with
 * `disableDuplicate: true` pass, unless you give your own `duplicate`.
 */
export async function runDuplicateFieldCopyCheck(payload: Payload, targets: DuplicateFieldCopyTarget[], options: { allowWrites?: boolean; isRefusal?: (error: unknown) => boolean } = {}): Promise<Finding[]> {
  const why = writeRefusal(options.allowWrites)
  const check = 'duplicate-field-copy'
  const empty = 'Duplicating doesn’t copy fields the person can’t read'
  if (!targets.length) return nothing(check, empty, 'targets')
  // One per field, at the paths a run would use. A target without fields still gets its refusal.
  if (why !== null) return targets.flatMap((t) => (t.unreadableFields.length ? t.unreadableFields : ['writes']).flatMap((field) => notAllowed(check, why, [t], (c) => `${c}: ${empty}`, field)))
  const refusal = guardRefusal(options.isRefusal)
  const { start, ready } = await startingIds(payload, targets.map((t) => t.collection))
  const out: Finding[] = []
  for (const t of targets) {
    const made: Made[] = []
    const leftBehind = new Set<Id>()
    const role = t.identity.role
    if (!t.unreadableFields.length) out.push(...nothing(check, `${t.collection}: ${empty}`, `fields for ${t.collection}`))
    try {
      for (const field of t.unreadableFields) {
        const title = `${t.collection}: duplicating doesn’t copy ${field} for someone who can’t read it`
        const path = `${t.collection} · ${field}`
        const unknown = (how: string) => out.push(note(check, title, role, how, path))
        const result = (status: 'pass' | 'fail', how: string) => out.push({ check, title, severity: 'high', status, role, path, how, reproduce: status === 'fail' ? `As ${role}, duplicate a ${t.collection} record, then compare ${field} on the copy with the source.` : undefined })
        try {
          if (duplicationOff(payload, t)) {
            result('pass', 'Duplication is turned off for this collection.')
            continue
          }
          const parts = field.split('.')
          if (t.data && parts[0]! in t.data) {
            unknown('The duplicate’s overrides set this field, which would hide whether it is copied.')
            continue
          }
          ready(t.collection)
          const seeded = await t.seed?.()
          noteMade(made, t.collection, seeded)
          const id = seeded ?? t.sourceId
          const source = await duplicateSource(payload, t, id, refusal, leftBehind)
          if ('problem' in source) {
            unknown(source.problem)
            continue
          }
          const original = at(source.stored, parts)
          if (blank(original)) {
            unknown('The source has no value in this field (or the name is wrong), so there was nothing to copy.')
            continue
          }
          if (!blank(at(source.seen, parts))) {
            unknown('This identity can read the field on the source, so copying it gives nothing away. Use one that can’t.')
            continue
          }
          const { answer, rows } = await copy(payload, t, id, refusal, made, leftBehind)
          const secrets = leaves(original).map((l) => l.value).filter(distinctive).filter((v) => String(v).length >= 4)
          const carries = (v: unknown) => leaves(v).some((l) => secrets.some((s) => l.value === s || (typeof s === 'string' && typeof l.value === 'string' && l.value.includes(s))))
          const copied = rows.map((row) => at(row, parts))
          if (copied.some((v) => !blank(v) && (json(withoutIds(v)) === json(withoutIds(original)) || carries(v)))) result('fail', 'The new record holds the source’s value for a field this identity can’t read.')
          else if (answer.body !== UNREADABLE && (carries(answer.body) || secrets.some((s) => holds(answer.error, s)))) result('fail', 'The duplicate’s answer held the source’s value for a field this identity can’t read.')
          else if (!rows.length) unknown('No copy was made, so what a copy would hold is unknown. If nobody should duplicate these, set disableDuplicate: true.')
          else if (answer.body === UNREADABLE) unknown('The duplicate’s answer couldn’t be read as plain data.')
          else if (copied.every(blank)) result('pass', 'The new record leaves the field empty.')
          else unknown('The new record holds a different value in this field. It may be a default or the old value rewritten: check by hand.')
        } catch (e) {
          unknown(couldNotRun(e))
        }
      }
    } finally {
      out.push(...(await cleanUp(payload, made, start, { check, collection: t.collection, role })))
      out.push(...leftBehindNote(check, t.collection, role, leftBehind))
    }
  }
  return out
}
