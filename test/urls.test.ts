import { createRequire } from 'node:module'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { configToSchema } from '@payloadcms/graphql'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, createLocalReq, getPayload, handleEndpoints, type Payload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { OPT_IN_URL_CANARIES, UNSAFE_URL_CANARIES, runUrlSchemeCheck, urlProblem, type Finding, type UrlSchemeOptions, type Viewer } from '../src/index.js'
import { linkPlugin, linkState } from './fixtures/linkPlugin.js'
import { closeAll } from './helpers/mongo.js'

// The same copy of graphql that Payload's schema was built with: Node loads it as CommonJS, and Vite would pick the .mjs copy.
const { graphql } = createRequire(import.meta.url)('graphql') as typeof import('graphql')

/**
 * Real Payload 3.x on in-memory MongoDB with a made-up link plugin and made-up users. REST goes through Payload's own
 * handleEndpoints, and GraphQL through Payload's own schema and resolvers, in this process. Everything is removed at the end.
 */
const KEY = 'whitehat-url-scheme-test'
let mongo: MongoMemoryReplSet
let payload: Payload
const tokens = new Map<string, string>()
type User = Viewer & { id: string }
let editor: User
let readOnly: User

const user = async (name: string, extra: Record<string, unknown> = {}): Promise<User> => {
  const data = { email: `${name}@example.invalid`, password: 'correct-horse-battery', ...extra }
  const u = (await payload.create({ collection: 'users', data: data as never })) as unknown as { id: string }
  const { token } = await payload.login({ collection: 'users', data: { email: data.email, password: data.password } })
  tokens.set(name, token!)
  return { role: name, user: { ...u, collection: 'users' }, id: u.id }
}

const rest: NonNullable<UrlSchemeOptions['rest']> = async (path, init, who) =>
  handleEndpoints({ config: payload.config, payloadInstanceCacheKey: KEY, request: new Request(`http://localhost${path}`, { ...init, headers: { ...init.headers, authorization: `JWT ${tokens.get(who.role)}` } }) })
let schema: ReturnType<typeof configToSchema>['schema']
const gql: NonNullable<UrlSchemeOptions['graphql']> = async (query, who) => {
  const req = await createLocalReq({ user: who.user as never }, payload)
  req.payloadAPI = 'GraphQL'
  return graphql({ schema, source: query, contextValue: { req, headers: new Headers() } })
}

const rows = async () => (await payload.count({ collection: 'links' as never, overrideAccess: true })).totalDocs
const ALL = UNSAFE_URL_CANARIES.length + OPT_IN_URL_CANARIES.length
const by = (fs: Finding[], status: Finding['status']) => fs.filter((f) => f.status === status)
const paths = (fs: Finding[]) => fs.map((f) => f.path)
const localOnly = { allowWrites: true, rest: false, graphql: false } as const
const target = (extra: Record<string, unknown> = {}) => ({ collection: 'links', identity: editor, data: { title: 'Made-up link' }, ignoreFields: ['linkLabel'], ...extra })
/** Runs the check and makes sure every row it made is gone afterwards. */
const run = async (targets: Parameters<typeof runUrlSchemeCheck>[1], options: UrlSchemeOptions) => {
  const before = await rows()
  const out = await runUrlSchemeCheck(payload, targets, options)
  expect(await rows()).toBe(before)
  return out
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  const config = await buildConfig({
    secret: 'test-secret-not-for-production',
    telemetry: false,
    typescript: { autoGenerate: false },
    db: mongooseAdapter({ url: mongo.getUri('urls'), ensureIndexes: true }),
    localization: { locales: ['en', 'es'], defaultLocale: 'en' },
    collections: [{ slug: 'users', auth: true, fields: [{ name: 'readOnly', type: 'checkbox' }] }],
    plugins: [linkPlugin()],
  })
  payload = await getPayload({ config, key: KEY })
  schema = configToSchema(payload.config).schema
  editor = await user('editor')
  readOnly = await user('reader', { readOnly: true })
})
afterAll(async () => {
  try {
    expect(await closeAll([payload], mongo)).toEqual([])
  } finally {
    ;(globalThis as { _payload?: Map<string, unknown> })._payload?.delete(KEY)
  }
})
beforeEach(() => {
  linkState.guard = 'off'
})

describe('10. unsafe link schemes: urlProblem', () => {
  it('flags every canary with the default schemes, and leaves safe links alone', () => {
    for (const c of [...UNSAFE_URL_CANARIES, ...OPT_IN_URL_CANARIES]) expect(urlProblem(c.value), c.name).not.toBeNull()
    for (const v of ['https://example.com/a?b#c', 'http://example.com', '/about', '#top', '?page=2', 'about-us', '', null, 42]) expect(urlProblem(v), String(v)).toBeNull()
    expect(urlProblem('\\\\evil.example')).toMatch(/protocol-relative/)
    expect(urlProblem('JAVA\nSCRIPT:x')).toMatch(/javascript/)
    expect(urlProblem('https://user@example.com')).toMatch(/user name/)
  })
  it('lets an allowed scheme through, but never a user name before the host', () => {
    expect(urlProblem('mailto:someone@example.invalid', ['http', 'https', 'mailto'])).toBeNull()
    expect(urlProblem('tel:+15550100', ['https', 'tel'])).toBeNull()
    expect(urlProblem('https://user:pw@example.com', ['https'])).toMatch(/user name/)
  })
})

describe('10. unsafe link schemes: runUrlSchemeCheck', () => {
  it('refuses to run, and writes nothing, without allowWrites', async () => {
    const before = await rows()
    const out = await runUrlSchemeCheck(payload, [target()], { rest: false, graphql: false })
    expect(out).toMatchObject([{ status: 'not-checked', check: 'unsafe-url-scheme', how: expect.stringMatching(/allowWrites/) }])
    expect(await rows()).toBe(before)
  })
  it('throws a config error for a scheme that runs code, a list without http or https, or a name that isn’t lowercase', async () => {
    for (const s of ['javascript', 'vbscript', 'data', 'file', 'blob']) await expect(runUrlSchemeCheck(payload, [target()], { ...localOnly, allowSchemes: ['https', s] })).rejects.toThrow(/config error.*can never be allowed/)
    await expect(runUrlSchemeCheck(payload, [target()], { ...localOnly, allowSchemes: ['mailto'] })).rejects.toThrow(/config error.*http or https/)
    await expect(runUrlSchemeCheck(payload, [target()], { ...localOnly, allowSchemes: ['HTTPS'] })).rejects.toThrow(/config error/)
  })

  it('a plugin that stores anything fails every canary on every path: Local API, REST and GraphQL', async () => {
    const out = await run([target()], { allowWrites: true, rest, graphql: gql })
    const routes = ['local-create', 'local-update', 'local-bulk-update', 'rest-create', 'rest-update', 'rest-bulk-update', 'graphql-create', 'graphql-update']
    const canaries = [...UNSAFE_URL_CANARIES, ...OPT_IN_URL_CANARIES].map((c) => c.name)
    expect(by(out, 'not-checked').map((f) => `${f.path}: ${f.how}`)).toEqual([])
    expect(by(out, 'pass')).toEqual([])
    const expected = ['website', 'cta.href'].flatMap((f) => routes.flatMap((r) => canaries.map((c) => `links · ${f} · ${r} · ${c}`)))
    expect(paths(out).sort()).toEqual(expected.sort())
    expect(out.every((f) => f.severity === 'high' && /stored unchanged/.test(f.how))).toBe(true)
  })

  it('a plugin that refuses unsafe links with a validation error passes on every path', async () => {
    linkState.guard = 'validate'
    const out = await run([target()], { allowWrites: true, rest, graphql: gql })
    expect(out.filter((f) => f.status !== 'pass').map((f) => `${f.status} ${f.path}: ${f.how}`)).toEqual([])
    expect(out).toHaveLength(2 * 8 * ALL)
    expect(out.every((f) => /Refused/.test(f.how))).toBe(true)
  })

  it('a plugin that quietly stores null passes', async () => {
    linkState.guard = 'sanitize'
    const out = await run([target()], localOnly)
    expect(out.filter((f) => f.status !== 'pass').map((f) => `${f.path}: ${f.how}`)).toEqual([])
    expect(out.every((f) => /empty or unchanged/.test(f.how))).toBe(true)
  })

  it('a check that only looks for "javascript:" misses every other canary', async () => {
    linkState.guard = 'naive'
    const out = await run([target()], localOnly)
    const failed = new Set(by(out, 'fail').map((f) => f.path!.split(' · ').at(-1)))
    const passed = new Set(by(out, 'pass').map((f) => f.path!.split(' · ').at(-1)))
    expect([...passed]).toEqual(['javascript'])
    expect([...failed].sort()).toEqual([...UNSAFE_URL_CANARIES, ...OPT_IN_URL_CANARIES].map((c) => c.name).filter((n) => n !== 'javascript').sort())
    expect(by(out, 'not-checked')).toEqual([])
  })

  it('a filter that strips whitespace and refuses only lowercase schemes and two forward slashes fails', async () => {
    // It would have passed every canary before the mixed-case, control-character and backslash ones were added.
    linkState.guard = 'lowercase'
    const out = await run([target({ ignoreFields: ['linkLabel', 'cta.href'] })], { ...localOnly, allowSchemes: ['http', 'https', 'mailto', 'tel'] })
    const failed = new Set(by(out, 'fail').map((f) => f.path!.split(' · ').at(-1)))
    expect([...failed].sort()).toEqual(['control-prefix', 'double-backslash', 'mixed-case', 'slash-backslash'])
    expect(by(out, 'fail')).toHaveLength(3 * 4)
    expect(by(out, 'not-checked')).toEqual([])
    expect(by(out, 'pass').every((f) => /Refused/.test(f.how))).toBe(true)
  })

  it('rows a hook makes during a write are judged, listed as left behind and never deleted', async () => {
    linkState.guard = 'copy'
    const before = await rows()
    const out = await runUrlSchemeCheck(payload, [target({ ignoreFields: ['linkLabel', 'cta.href'] })], localOnly)
    // One copy per canary on each of the three Local API paths, the update paths included.
    const copies = await payload.find({ collection: 'links' as never, where: { title: { equals: 'Copy' } }, pagination: false, overrideAccess: true, depth: 0 })
    try {
      expect(copies.docs).toHaveLength(3 * ALL)
      expect(await rows()).toBe(before + 3 * ALL)
      const fails = by(out, 'fail')
      expect(fails).toHaveLength(3 * ALL)
      expect(fails.every((f) => /stored unchanged\. That was in row \S+, which appeared during the write\./.test(f.how))).toBe(true)
      const left = out.filter((f) => f.path === 'links · left-behind')
      expect(left).toHaveLength(1)
      expect(left[0]!.how).toContain('These rows may hold the canary value.')
      for (const d of copies.docs as { id: string }[]) expect(left[0]!.how).toContain(String(d.id))
    } finally {
      for (const d of copies.docs as { id: string }[]) await payload.delete({ collection: 'links' as never, id: d.id, overrideAccess: true })
    }
    expect(await rows()).toBe(before)
  })

  it('a value the plugin changes but leaves unsafe still fails, and the finding says what was stored', async () => {
    linkState.guard = 'trim'
    const out = await run([target({ ignoreFields: ['linkLabel', 'cta.href'] })], localOnly)
    const hidden = out.filter((f) => f.path!.endsWith('hidden-javascript'))
    expect(hidden.map((f) => f.status)).toEqual(['fail', 'fail', 'fail'])
    expect(hidden[0]!.how).toMatch(/stored as "javascript:x", which is still the javascript: scheme/)
  })

  it('a value stored empty but handed back on read fails as read back', async () => {
    linkState.guard = 'echo'
    const out = await run([target({ ignoreFields: ['linkLabel', 'cta.href'] })], localOnly)
    expect(by(out, 'fail')).toHaveLength(3 * ALL)
    expect(by(out, 'fail').every((f) => /read back unchanged/.test(f.how))).toBe(true)
  })

  it('allowSchemes stops planting mailto: and tel:, and nothing else', async () => {
    linkState.guard = 'off'
    const out = await run([target({ ignoreFields: ['linkLabel', 'cta.href'] })], { ...localOnly, allowSchemes: ['http', 'https', 'mailto', 'tel'] })
    const names = new Set(out.map((f) => f.path!.split(' · ').at(-1)))
    expect([...names].sort()).toEqual(UNSAFE_URL_CANARIES.map((c) => c.name).sort())
    expect(by(out, 'fail')).toHaveLength(out.length)
  })

  it('a path where a safe link can’t be stored is not checked, never a pass', async () => {
    linkState.guard = 'validate'
    const out = await run([target({ identity: readOnly, ignoreFields: ['linkLabel', 'cta.href'] })], localOnly)
    const updates = out.filter((f) => /update/.test(f.path!))
    expect(updates.length).toBe(2 * ALL)
    expect(updates.every((f) => f.status === 'not-checked' && /safe link .* wasn’t stored/.test(f.how))).toBe(true)
    expect(out.filter((f) => f.path!.includes('local-create')).every((f) => f.status === 'pass')).toBe(true)
  })

  it('reports REST and GraphQL as not checked when no function is given, and says nothing when they are left out on purpose', async () => {
    linkState.guard = 'validate'
    const t = target({ ignoreFields: ['linkLabel', 'cta.href'] })
    const missing = await run([t], { allowWrites: true })
    expect(by(missing, 'not-checked').map((f) => f.path)).toEqual(['links · rest', 'links · graphql'])
    expect(by(await run([t], localOnly), 'not-checked')).toEqual([])
  })

  it('finds link fields by name and label, probes fields the caller names, and flags a field name with a typo', async () => {
    linkState.guard = 'off'
    const out = await run([{ collection: 'links', identity: editor, data: { title: 'Made-up link' }, fields: ['backupUrl', 'nope'] }], localOnly)
    const fields = new Set(out.map((f) => f.path!.split(' · ')[1]))
    expect([...fields].sort()).toEqual(['backupUrl', 'cta.href', 'linkLabel', 'nope', 'website'])
    expect(out.filter((f) => f.path === 'links · nope')).toMatchObject([{ status: 'not-checked', how: expect.stringMatching(/isn’t a field/) }])
    expect(out.some((f) => f.path!.includes('title'))).toBe(false)
  })

  it('follows named tabs, and reports link fields in arrays, blocks, many-valued and localized fields as not checked', async () => {
    const shapeRows = async () => (await payload.count({ collection: 'link-shapes' as never, overrideAccess: true })).totalDocs
    const before = await shapeRows()
    const out = await runUrlSchemeCheck(payload, [{ collection: 'link-shapes', identity: editor, data: { title: 'Made-up shapes' }, fields: ['localUrl', 'seo.canonicalUrl', 'extraLinks.url'] }], localOnly)
    expect(await shapeRows()).toBe(before)
    const probed = new Set(by(out, 'fail').map((f) => f.path!.split(' · ')[1]))
    expect([...probed].sort()).toEqual(['homeLink', 'social.profileUrl'])
    const skipped = by(out, 'not-checked').map((f) => `${f.path}: ${f.how}`)
    expect(skipped.sort()).toEqual([
      expect.stringMatching(/^link-shapes · extraLinks\.url: .*inside an array.*Review it by hand/),
      expect.stringMatching(/^link-shapes · localUrl: .*localized.*one locale only/),
      expect.stringMatching(/^link-shapes · mirrorUrls: .*holds many values/),
      expect.stringMatching(/^link-shapes · sections\.href: .*inside a block/),
      expect.stringMatching(/^link-shapes · seo\.canonicalUrl: .*localized/),
    ])
  })

  it('a collection with no link fields, or one that doesn’t exist, is not checked', async () => {
    expect(await run([{ collection: 'users', identity: editor }], localOnly)).toMatchObject([{ status: 'not-checked', how: expect.stringMatching(/No text field/) }])
    expect(await run([{ collection: 'nowhere', identity: editor }], localOnly)).toMatchObject([{ status: 'not-checked' }])
  })
})
