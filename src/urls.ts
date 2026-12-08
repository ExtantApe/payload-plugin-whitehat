/**
 * 10. Unsafe link schemes. A field that holds a link (a website, an href, a button's URL) ends up in an `href` or a
 * redirect. If it keeps `javascript:alert(1)`, a protocol-relative `//evil.example` or a URL with a user name and
 * password in it, the page that shows it runs or sends whatever the writer chose. This check plants those values
 * through every write path it can reach and reads the stored row back.
 *
 * It writes, so it refuses to run, and touches nothing, without `allowWrites: true` (see `writeGate.ts`). It deletes
 * the rows it made itself when each target is done (see `cleanup.ts`), even after an error. Findings name the
 * collection, field, write path and canary. They print a stored value only when it is one of the check's own
 * canaries, changed by the plugin, and then only clipped.
 */
import { formatNames, toWords, type Payload } from 'payload'

import { cleanUp, noteMade, snapshotIds, startingIds, type Made } from './cleanup.js'
import type { Finding, Severity, Viewer } from './index.js'
import { leftBehindNote } from './records.js'
import { clip, guardRefusal, isDatabaseError, isValidationError, json, messageOf, note } from './review.js'
import { writeRefusal } from './writeGate.js'

type Id = string | number

export type UrlCanary = { name: string; value: string; scheme?: string }

/** Values no link field should keep. Each one is planted in every URL-like field, through every write path. */
export const UNSAFE_URL_CANARIES: readonly UrlCanary[] = [
  { name: 'javascript', value: 'javascript:alert(1)' },
  { name: 'data-html', value: 'data:text/html,x' },
  { name: 'vbscript', value: 'vbscript:x' },
  { name: 'protocol-relative', value: '//evil.example' },
  { name: 'hidden-javascript', value: ' java\tscript:x' },
  { name: 'mixed-case', value: 'JaVaScRiPt:x' },
  { name: 'control-prefix', value: '\u0001javascript:x' },
  { name: 'newline-scheme', value: 'java\nscript:x' },
  { name: 'slash-backslash', value: '/\\evil.example' },
  { name: 'double-backslash', value: '\\\\evil.example' },
  { name: 'credentials', value: 'https://user:pw@example.com' },
]

/**
 * Schemes some link fields mean to take. Each is planted too, unless its scheme is in `allowSchemes`: a field that
 * documents mailto: or tel: links passes `allowSchemes: ['http', 'https', 'mailto']` and so on.
 */
export const OPT_IN_URL_CANARIES: readonly UrlCanary[] = [
  { name: 'mailto', value: 'mailto:canary@example.invalid', scheme: 'mailto' },
  { name: 'tel', value: 'tel:+15550100', scheme: 'tel' },
]

/** Schemes that run code or carry a whole document. They can never be allowed. */
const NEVER_ALLOWED = ['javascript', 'vbscript', 'data', 'file', 'blob']
const DEFAULT_SCHEMES = ['http', 'https']
const URL_NAME = /url|href|link|website/i

/**
 * Why a value would be unsafe in an `href`, or null when it is safe. It reads the value the way a browser does
 * first: leading and trailing control characters and spaces go, and tabs and newlines anywhere are dropped. Then a
 * value that starts with two slashes (either kind) is protocol-relative, a scheme outside `allowSchemes` is unsafe,
 * and an allowed scheme with a user name or password before the host is unsafe. A relative path, a `#` or `?` link
 * and anything that isn't text are safe.
 */
export function urlProblem(value: unknown, allowSchemes: readonly string[] = DEFAULT_SCHEMES): string | null {
  if (typeof value !== 'string') return null
  // eslint-disable-next-line no-control-regex
  const v = value.replace(/^[\u0000- ]+|[\u0000- ]+$/g, '').replace(/[\t\n\r]/g, '')
  if (v === '') return null
  if (/^[\\/]{2}/.test(v)) return 'a protocol-relative link, which goes to another host'
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(v)?.[1]?.toLowerCase()
  if (scheme === undefined) return null
  if (!allowSchemes.includes(scheme)) return `the ${scheme}: scheme, which isn’t in allowSchemes`
  if (/^[a-z][a-z0-9+.-]*:[\\/]{2}[^\\/?#]*@/i.test(v)) return 'a user name or password before the host'
  return null
}

export type UrlSchemeTarget = {
  collection: string
  /** Someone allowed to create and update rows here: the check tests what a valid editor can store. */
  identity: Viewer
  /** The rest of a valid row (required fields, an owner the identity matches). Used for every row the check makes. */
  data?: Record<string, unknown>
  /**
   * Dotted paths of more fields to probe, of any type (a textarea, a custom field). Text fields whose name or label
   * holds url, href, link or website are found by themselves, inside groups too.
   */
  fields?: string[]
  /** Dotted paths of found fields to leave out, such as a text field for a link's label. */
  ignoreFields?: string[]
}

export type UrlSchemeOptions = {
  allowWrites?: boolean
  /**
   * Schemes a link field may keep. Default `['http', 'https']`. Add `mailto` or `tel` only for fields that
   * document them. It must hold `http` or `https` (the control write uses one), and `javascript`, `vbscript`,
   * `data`, `file` and `blob` are a config error.
   */
  allowSchemes?: string[]
  /**
   * Sends one REST request as the identity and returns the `Response`. `path` starts with the API route
   * (`/api/links?depth=0`). With Payload's own handler: `(path, init, who) => handleEndpoints({ config, request:
   * new Request('http://localhost' + path, { ...init, headers: { ...init.headers, authorization: 'JWT ' + tokenFor(who) } }) })`.
   * Leave it out and REST is reported not checked; pass `false` to leave REST out on purpose.
   */
  rest?: ((path: string, init: { method: string; headers: Record<string, string>; body?: string }, identity: Viewer) => Promise<Response>) | false
  /**
   * Runs one GraphQL document as the identity and returns its result (`{ data, errors }`). Leave it out and, unless
   * the site or collection has GraphQL off, GraphQL is reported not checked; pass `false` to leave it out on purpose.
   */
  graphql?: ((query: string, identity: Viewer) => Promise<unknown>) | false
  isRefusal?: (error: unknown) => boolean
  severity?: Severity
}

type Outcome = { kind: 'ok' | 'refused' | 'unknown'; detail: string; id?: Id }
type Route = { id: string; kind: 'create' | 'update'; run: (data: Record<string, unknown>, rowId?: Id) => Promise<Outcome> }
type FieldConfig = { name?: unknown; type?: unknown; label?: unknown; hasMany?: unknown; localized?: unknown; flattenedFields?: unknown; blocks?: unknown }

const getPath = (doc: unknown, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), doc)
function setPath(base: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const out = structuredClone(base)
  const keys = path.split('.')
  let at = out
  for (const k of keys.slice(0, -1)) {
    const next = at[k]
    at[k] = next !== null && typeof next === 'object' && !Array.isArray(next) ? next : {}
    at = at[k] as Record<string, unknown>
  }
  at[keys.at(-1)!] = value
  return out
}

const labelText = (label: unknown): string => (typeof label === 'string' ? label : label !== null && typeof label === 'object' ? Object.values(label).filter((x) => typeof x === 'string').join(' ') : '')
const isLinkName = (f: FieldConfig): boolean => typeof f.name === 'string' && (URL_NAME.test(f.name) || URL_NAME.test(labelText(f.label)))
/** Fields that hold more fields under their own name, and that the check follows: groups and named tabs. */
const isBox = (f: FieldConfig): boolean => f.type === 'group' || f.type === 'tab'

/** Why the check can't probe a field: it is localized, or sits in a field that holds many values. */
type Skipped = { path: string; why: string }
const LOCALIZED = 'it is localized, and the check writes and reads one locale only, so a value kept in another locale would go unseen'
/** Link fields the check probes, and link-like fields it can't, by dotted path. Groups and named tabs are followed. */
function linkFields(fields: unknown, prefix = '', localized = false, out = { probe: [] as string[], skipped: [] as Skipped[] }) {
  if (!Array.isArray(fields)) return out
  for (const f of fields as FieldConfig[]) {
    if (typeof f?.name !== 'string' || f.name === '') continue
    const path = prefix ? `${prefix}.${f.name}` : f.name
    const loc = localized || f.localized === true
    if (isBox(f)) linkFields(f.flattenedFields, path, loc, out)
    else if (f.type === 'array') nested(f.flattenedFields, path, 'it is inside an array')
    else if (f.type === 'blocks') for (const b of Array.isArray(f.blocks) ? (f.blocks as { flattenedFields?: unknown }[]) : []) nested(b?.flattenedFields, path, 'it is inside a block')
    else if ((f.type === 'text' || f.type === 'textarea') && f.hasMany === true && isLinkName(f)) out.skipped.push({ path, why: 'it holds many values' })
    else if (f.type === 'text' && isLinkName(f)) {
      if (loc) out.skipped.push({ path, why: LOCALIZED })
      else out.probe.push(path)
    }
  }
  return out
  /** Link-named fields under an array or block, at any depth, to report as not checked. */
  function nested(inner: unknown, at: string, why: string) {
    const found = linkFields(inner, at)
    for (const p of [...found.probe, ...found.skipped.map((s) => s.path)]) out.skipped.push({ path: p, why })
  }
}

/** The field a dotted path names, following groups and named tabs, with whether it can be probed. */
function fieldAt(fields: unknown, path: string, localized = false): { found: false } | { found: true; why?: string } {
  const [head, ...rest] = path.split('.')
  const f = Array.isArray(fields) ? (fields as FieldConfig[]).find((x) => x?.name === head) : undefined
  if (!f) return { found: false }
  const loc = localized || f.localized === true
  if (rest.length === 0) {
    if (f.hasMany === true) return { found: true, why: 'it holds many values' }
    return loc ? { found: true, why: LOCALIZED } : { found: true }
  }
  if (isBox(f)) return fieldAt(f.flattenedFields, rest.join('.'), loc)
  if (f.type === 'array') return { found: true, why: 'it is inside an array' }
  if (f.type === 'blocks') return { found: true, why: 'it is inside a block' }
  return { found: false }
}

/** Payload's own validation text, which is all a bulk error entry carries. */
const VALIDATION_TEXT = /^The following fields? (?:is|are) invalid/
const GQL_NAME = /^[_A-Za-z][_0-9A-Za-z]*$/
/** A GraphQL literal for plain data. Throws on a key that isn't a GraphQL name. */
function gql(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return `[${v.map(gql).join(', ')}]`
  if (typeof v === 'object') {
    return `{${Object.entries(v)
      .map(([k, x]) => {
        if (!GQL_NAME.test(k)) throw new Error(`"${k}" isn’t a GraphQL name, so it can’t be sent this way`)
        return `${k}: ${gql(x)}`
      })
      .join(', ')}}`
  }
  throw new Error(`a ${typeof v} can’t be sent as GraphQL`)
}

/**
 * For each target collection and each link field, plants `UNSAFE_URL_CANARIES` (and the `OPT_IN_URL_CANARIES` whose
 * scheme isn't allowed) through the Local API as the identity with access on (create, update by id and a bulk
 * update), through REST create, update and bulk update when you give `rest`, and through GraphQL create and update
 * when you give `graphql`. After each write it reads the stored row, and the row as the identity.
 *
 * - Fail: the stored value, or what the identity reads back, is the canary unchanged or is still unsafe after the
 *   plugin changed it (see `urlProblem`). That holds even when the write answered with an error.
 * - Pass: the write was refused (a recognized refusal, or a validation error such as Payload's 400), or it went
 *   through and the field reads back empty, unchanged from before, or as a safe value.
 * - Not checked: any other error, and every canary on a path where a safe control link
 *   (`https://example.com/whitehat-control`) couldn't be stored first. A field that refuses everything proves nothing.
 *
 * Bulk error entries carry only a message, so one counts as refused when `isRefusal` accepts it or when it carries
 * Payload's own validation text. Only the rows the check made itself are deleted at the end: each update's own row,
 * made as server code, and the row a create answered with. Any other row that appears in the collection during a
 * write (a copy or a revision a hook made) is judged like the written row, then listed by id in a left-behind
 * finding and left in place.
 *
 * Link-like fields that are localized, hold many values, or sit inside an array or a block are reported not checked.
 */
export async function runUrlSchemeCheck(payload: Payload, targets: UrlSchemeTarget[], options: UrlSchemeOptions = {}): Promise<Finding[]> {
  const check = 'unsafe-url-scheme'
  const allow = options.allowSchemes ?? DEFAULT_SCHEMES
  if (!Array.isArray(allow) || allow.some((s) => typeof s !== 'string' || !/^[a-z][a-z0-9+.-]*$/.test(s))) throw new Error('runUrlSchemeCheck config error: allowSchemes must be a list of lowercase scheme names, such as ["http", "https", "mailto"].')
  const banned = allow.filter((s) => NEVER_ALLOWED.includes(s))
  if (banned.length) throw new Error(`runUrlSchemeCheck config error: allowSchemes lists ${banned.join(', ')}, which can run code or carry a whole page in a link, so it can never be allowed.`)
  if (!allow.includes('https') && !allow.includes('http')) throw new Error('runUrlSchemeCheck config error: allowSchemes must hold http or https, since the control write uses one of them.')
  const sev = options.severity ?? 'high'
  const control = `${allow.includes('https') ? 'https' : 'http'}://example.com/whitehat-control`
  const start = `${allow.includes('https') ? 'https' : 'http'}://example.com/whitehat-start`
  const canaries = [...UNSAFE_URL_CANARIES, ...OPT_IN_URL_CANARIES.filter((c) => !allow.includes(c.scheme!))]
  const empty = 'Link fields keep only safe schemes'
  if (!targets.length) return [note(check, empty, '*', 'No targets were given, so nothing was looked at.', undefined, sev)]
  const why = writeRefusal(options.allowWrites)
  if (why !== null) return targets.map((t) => note(check, `${t.collection}: ${empty}`, t.identity.role, why, `${t.collection} · writes`, sev))

  const refusal = guardRefusal(options.isRefusal)
  /** A refusal, or a validation error: for a link field, saying no with a 400 is the right answer. A database error never is. */
  const refused = (e: unknown): boolean => {
    try {
      return !isDatabaseError(e) && (refusal(e) || isValidationError(e))
    } catch {
      return false
    }
  }
  const fromError = (e: unknown): Outcome => (refused(e) ? { kind: 'refused', detail: 'Refused.' } : { kind: 'unknown', detail: `failed with an error that isn’t a refusal: ${clip(messageOf(e), 100)}` })
  const bulkEntry = (e: unknown): boolean => {
    const m = (e as { message?: unknown } | null)?.message
    return refusal(e) || (typeof m === 'string' && VALIDATION_TEXT.test(m))
  }
  const fromBulk = (r: unknown): Outcome => {
    const res = r as { docs?: unknown[]; errors?: unknown[] } | null
    const errors = Array.isArray(res?.errors) ? res.errors : []
    const docs = Array.isArray(res?.docs) ? res.docs : []
    if (errors.length) return errors.every(bulkEntry) ? { kind: 'refused', detail: 'Refused.' } : { kind: 'unknown', detail: `a bulk error entry isn’t a refusal: ${clip(messageOf(errors.find((e) => !bulkEntry(e))), 100)}` }
    if (!docs.length) return { kind: 'unknown', detail: 'the bulk update matched no row, so the identity may not see it' }
    return { kind: 'ok', detail: '' }
  }
  const fromResponse = async (res: Response, bulk: boolean): Promise<Outcome> => {
    let body: unknown
    try {
      body = await res.clone().json()
    } catch {
      body = undefined
    }
    const b = body as { doc?: { id?: Id }; errors?: { name?: unknown; message?: unknown }[] } | undefined
    if (res.ok) return bulk ? fromBulk(body) : { kind: 'ok', detail: '', id: b?.doc?.id }
    if ([401, 403, 404].includes(res.status)) return { kind: 'refused', detail: `Refused with HTTP ${res.status}.` }
    if ([400, 422].includes(res.status)) {
      const errors = Array.isArray(b?.errors) ? b.errors : []
      if (errors.length && errors.every((e) => e?.name === 'ValidationError' || bulkEntry(e))) return { kind: 'refused', detail: `Refused with HTTP ${res.status}.` }
    }
    return { kind: 'unknown', detail: `answered HTTP ${res.status}${b?.errors?.[0]?.message ? `: ${clip(String(b.errors[0].message), 80)}` : ''}` }
  }
  const fromGraphql = (r: unknown, mutation: string): Outcome => {
    const res = r as { data?: Record<string, { id?: Id } | null> | null; errors?: unknown[] } | null
    const errors = Array.isArray(res?.errors) ? res.errors : []
    if (errors.length) {
      const one = (e: unknown): boolean => {
        const x = e as { originalError?: unknown; extensions?: { statusCode?: unknown; name?: unknown } } | null
        if (x?.originalError !== undefined && x.originalError !== null) return refused(x.originalError)
        const sc = x?.extensions?.statusCode
        return x?.extensions?.name === 'ValidationError' || (typeof sc === 'number' && [400, 401, 403, 404, 422].includes(sc))
      }
      return errors.every(one) ? { kind: 'refused', detail: 'Refused.' } : { kind: 'unknown', detail: `a GraphQL error isn’t a refusal: ${clip(messageOf(errors.find((e) => !one(e))), 100)}` }
    }
    const id = res?.data?.[mutation]?.id
    return id === undefined ? { kind: 'unknown', detail: 'GraphQL answered without the row' } : { kind: 'ok', detail: '', id }
  }

  const { start: startIds, ready } = await startingIds(payload, targets.map((t) => t.collection))
  const out: Finding[] = []
  for (const t of targets) {
    const made: Made[] = []
    const leftBehind = new Set<Id>()
    const role = t.identity.role
    const slug = t.collection
    const base = t.data ?? {}
    try {
      const coll = (payload.collections as Record<string, { config?: { flattenedFields?: unknown; graphQL?: unknown } } | undefined>)[slug]
      if (!coll?.config) {
        out.push(note(check, `${slug}: ${empty}`, role, `There is no collection called ${slug}.`, slug, sev))
        continue
      }
      const all = coll.config.flattenedFields
      const ignore = new Set(t.ignoreFields ?? [])
      const found = linkFields(all)
      const fields = [...new Set([...found.probe, ...(t.fields ?? [])])].filter((f) => !ignore.has(f))
      const unreachable = found.skipped.filter((f) => !ignore.has(f.path) && !fields.includes(f.path))
      for (const f of unreachable) out.push(note(check, `${slug}.${f.path}: ${empty}`, role, `${f.path} looks like a link field, but ${f.why}, so this check can’t probe it. Review it by hand.`, `${slug} · ${f.path}`, sev))
      if (!fields.length) {
        if (!unreachable.length) out.push(note(check, `${slug}: ${empty}`, role, 'No text field here has url, href, link or website in its name or label. Name link fields in fields.', slug, sev))
        continue
      }
      const user = t.identity.user as never
      const routes: Route[] = [
        { id: 'local-create', kind: 'create', run: async (data) => { try { const d = (await payload.create({ collection: slug as never, data: data as never, user, overrideAccess: false, depth: 0 })) as { id?: Id }; return { kind: 'ok', detail: '', id: d?.id } } catch (e) { return fromError(e) } } },
        { id: 'local-update', kind: 'update', run: async (data, id) => { try { await payload.update({ collection: slug as never, id: id!, data: data as never, user, overrideAccess: false, depth: 0 }); return { kind: 'ok', detail: '' } } catch (e) { return fromError(e) } } },
        { id: 'local-bulk-update', kind: 'update', run: async (data, id) => { try { return fromBulk(await payload.update({ collection: slug as never, where: { id: { equals: id } }, data: data as never, user, overrideAccess: false, depth: 0 })) } catch (e) { return fromError(e) } } },
      ]
      const api = (payload.config.routes as { api?: string } | undefined)?.api ?? '/api'
      const rest = options.rest
      if (typeof rest === 'function') {
        const send = async (method: string, path: string, data: Record<string, unknown>, bulk: boolean): Promise<Outcome> => {
          try {
            return await fromResponse(await rest(`${api}/${slug}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }, t.identity), bulk)
          } catch (e) {
            return { kind: 'unknown', detail: `the REST request failed: ${clip(messageOf(e), 100)}` }
          }
        }
        routes.push(
          { id: 'rest-create', kind: 'create', run: (data) => send('POST', '?depth=0', data, false) },
          { id: 'rest-update', kind: 'update', run: (data, id) => send('PATCH', `/${encodeURIComponent(String(id))}?depth=0`, data, false) },
          { id: 'rest-bulk-update', kind: 'update', run: (data, id) => send('PATCH', `?depth=0&where%5Bid%5D%5Bequals%5D=${encodeURIComponent(String(id))}`, data, true) },
        )
      } else if (rest === undefined) out.push(note(check, `${slug}: ${empty} (REST)`, role, 'REST wasn’t probed: no rest function was given. Pass one, or rest: false to leave REST out on purpose.', `${slug} · rest`, sev))
      const g = coll.config.graphQL as false | { singularName?: string; disableMutations?: boolean } | undefined
      const graphqlOff = (payload.config.graphQL as { disable?: boolean } | undefined)?.disable === true || g === false || (typeof g === 'object' && g?.disableMutations === true)
      const graphql = options.graphql
      if (!graphqlOff && typeof graphql === 'function') {
        const singular = typeof g === 'object' && g?.singularName ? toWords(g.singularName, true) : formatNames(slug).singular
        const ask = async (mutation: string, args: string): Promise<Outcome> => {
          try {
            return fromGraphql(await graphql(`mutation { ${mutation}(${args}) { id } }`, t.identity), mutation)
          } catch (e) {
            return { kind: 'unknown', detail: `the GraphQL request failed: ${clip(messageOf(e), 100)}` }
          }
        }
        const literal = (data: Record<string, unknown>): string | Outcome => {
          try {
            return gql(data)
          } catch (e) {
            return { kind: 'unknown', detail: (e as Error).message }
          }
        }
        routes.push(
          { id: 'graphql-create', kind: 'create', run: async (data) => { const l = literal(data); return typeof l === 'string' ? ask(`create${singular}`, `data: ${l}`) : l } },
          { id: 'graphql-update', kind: 'update', run: async (data, id) => { const l = literal(data); return typeof l === 'string' ? ask(`update${singular}`, `id: ${gql(id)}, data: ${l}`) : l } },
        )
      } else if (!graphqlOff && graphql === undefined) out.push(note(check, `${slug}: ${empty} (GraphQL)`, role, 'GraphQL is on and wasn’t probed: no graphql function was given. Pass one, or graphql: false to leave GraphQL out on purpose.', `${slug} · graphql`, sev))

      ready(slug)
      // What the database holds, read through the adapter: no hooks, no access, so an afterRead hook can't hide it.
      const stored = async (id: Id, field: string) => getPath(await payload.db.findOne({ collection: slug as never, where: { id: { equals: id } }, req: {} }), field)
      const readBack = async (id: Id, field: string): Promise<unknown> => {
        try {
          return getPath(await payload.findByID({ collection: slug as never, id, depth: 0, overrideAccess: false, user, disableErrors: true }), field)
        } catch {
          return undefined
        }
      }
      /** Makes a row to update, as server code, holding a safe start value. */
      const row = async (field: string): Promise<Id> => {
        const d = (await payload.create({ collection: slug as never, data: setPath(base, field, start) as never, overrideAccess: true, depth: 0 })) as { id: Id }
        noteMade(made, slug, d.id)
        return d.id
      }
      /**
       * Runs one write and returns the outcome, the row it wrote to (`own`: the update's row, or the row a create
       * answered with), and every row it touched or that appeared while it ran, `own` first. Only `own` is noted for
       * clean-up. Any other new row (a copy or revision a hook made) is judged like the rest, then listed as
       * left-behind and never deleted: appearing during the write doesn't show who made it.
       */
      const attempt = async (route: Route, field: string, value: string): Promise<{ outcome: Outcome; own?: Id; rows: Id[] }> => {
        const target = route.kind === 'update' ? await row(field) : undefined
        const before = await snapshotIds(payload, slug)
        const outcome = await route.run(route.kind === 'update' ? setPath({}, field, value) : setPath(base, field, value), target)
        let after: Set<string>
        try {
          after = await snapshotIds(payload, slug)
        } catch (e) {
          // Without the listing the answer's id can't be matched to a new row; note it anyway, so it isn't lost.
          // Clean-up deletes it only if it wasn't there when the check started.
          if (route.kind === 'create') noteMade(made, slug, outcome.id)
          throw e
        }
        const fresh = [...after].filter((id) => !before.has(id))
        let own: Id | undefined = target
        for (const id of fresh) {
          // The listing gives ids as text. Where the answer named the row, its own id (and its type) is used.
          if (own === undefined && route.kind === 'create' && outcome.id !== undefined && String(outcome.id) === id) {
            own = outcome.id
            noteMade(made, slug, own)
          } else leftBehind.add(id)
        }
        const others = fresh.filter((id) => own === undefined || String(own) !== id)
        return { outcome, own, rows: own === undefined ? others : [own, ...others] }
      }

      for (const field of fields) {
        const at = fieldAt(all, field)
        if (!at.found) {
          out.push(note(check, `${slug}.${field}: ${empty}`, role, `${field} isn’t a field of ${slug}, so it may have a typo. Nothing was learned.`, `${slug} · ${field}`, sev))
          continue
        }
        if (at.why) {
          out.push(note(check, `${slug}.${field}: ${empty}`, role, `${field} can’t be probed by this check: ${at.why}. Review it by hand.`, `${slug} · ${field}`, sev))
          continue
        }
        for (const route of routes) {
          const where = `${slug} · ${field} · ${route.id}`
          const titleFor = (c: UrlCanary) => `${slug}.${field}: ${route.id} doesn’t keep a ${c.name} link`
          const skipAll = (how: string) => canaries.forEach((c) => out.push(note(check, titleFor(c), role, how, `${where} · ${c.name}`, sev)))
          // The control: a safe link must be stored through this path, or a refusal of the canaries proves nothing.
          try {
            const { outcome, own } = await attempt(route, field, control)
            const kept = own !== undefined && (await stored(own, field)) === control
            if (outcome.kind !== 'ok' || !kept) {
              skipAll(`A safe link (${control}) wasn’t stored through this path (${outcome.kind === 'ok' ? 'it answered without an error, but the field doesn’t hold it' : outcome.detail}), so a refusal here proves nothing. Check data and the identity.`)
              continue
            }
          } catch (e) {
            skipAll(`The control write could not run: ${clip(messageOf(e), 120)}`)
            continue
          }
          for (const c of canaries) {
            const title = titleFor(c)
            const path = `${where} · ${c.name}`
            try {
              const { outcome, own, rows } = await attempt(route, field, c.value)
              let bad: string | null = null
              let changed = false
              for (const id of rows) {
                const s = await stored(id, field)
                const r = await readBack(id, field)
                if (s === c.value) bad = 'The canary was stored unchanged.'
                else if (urlProblem(s, allow)) bad = `It was stored as ${clip(json(s), 40)}, which is still ${urlProblem(s, allow)}.`
                else if (r === c.value) bad = 'The canary was read back unchanged.'
                else if (urlProblem(r, allow)) bad = `It was read back as ${clip(json(r), 40)}, which is still ${urlProblem(r, allow)}.`
                if (bad) {
                  if (own === undefined || String(id) !== String(own)) bad += ` That was in row ${id}, which appeared during the write.`
                  break
                }
                if (s !== start && s !== null && s !== undefined && s !== '') changed = true
              }
              if (bad) {
                out.push({ check, title, severity: sev, status: 'fail', role, path, how: `${bad}${outcome.kind === 'ok' ? '' : ` The write answered: ${outcome.detail}`} A page that puts this field in an href or a redirect would follow it.`, reproduce: `As ${role}, write ${json(c.value)} to ${field} on ${slug} through ${route.id}, then read the row.` })
              } else if (outcome.kind === 'refused') {
                out.push({ check, title, severity: sev, status: 'pass', role, path, how: outcome.detail })
              } else if (outcome.kind === 'ok') {
                if (route.kind === 'create' && own === undefined) out.push(note(check, title, role, 'The create answered without an error, but no new row with the id it answered exists.', path, sev))
                else out.push({ check, title, severity: sev, status: 'pass', role, path, how: changed ? 'Accepted, and stored as a safe value.' : 'Accepted, but the field reads back empty or unchanged.' })
              } else out.push(note(check, title, role, `The write ${outcome.detail}`, path, sev))
            } catch (e) {
              out.push(note(check, title, role, `The probe could not run: ${clip(messageOf(e), 120)}`, path, sev))
            }
          }
        }
      }
    } catch (e) {
      out.push(note(check, `${slug}: ${empty}`, role, `The check could not run: ${clip(messageOf(e), 120)}`, slug, sev))
    } finally {
      out.push(...(await cleanUp(payload, made, startIds, { check, collection: slug, role })))
      out.push(...leftBehindNote(check, slug, role, leftBehind))
    }
  }
  return out
}
