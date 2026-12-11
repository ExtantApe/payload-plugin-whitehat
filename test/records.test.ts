import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { APIError, BasePayload, buildConfig, Forbidden, NotFound, type Access, type Payload } from 'payload'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { payloadIdOperations, runDuplicateCreateRulesCheck, runDuplicateFieldCopyCheck, runExistenceAnswerCheck, runNoChangeWriteCheck, type DuplicateCreateRulesTarget, type DuplicateFieldCopyTarget, type ExistenceTarget, type Finding, type IdOperation, type NoChangeWriteTarget, type Viewer } from '../src/index.js'
import { closeAll } from './helpers/mongo.js'

/** Real Payload 3.x on in-memory MongoDB with made-up collections, users and records. Everything is removed at the end. */
const state = { openUpdate: false, checkOnWrite: false, clearOnCopy: false, copyMode: 'keep' as 'keep' | 'suffix' | 'replace', stuck: false, revive: false, logOn: '' as '' | 'read' | 'update' | 'delete', companion: false }
/** Ids of the rows created in `sealed`, so a test can tell a copy was really made. */
const sealedMade: string[] = []
/** Ids of the extra rows the made-up hooks added, as `collection/id`. */
const hookRows: string[] = []
const hookRow = async (p: Payload, collection: string) => void hookRows.push(`${collection}/${String(((await p.create({ collection: collection as never, data: {} as never, overrideAccess: true })) as unknown as { id: string }).id)}`)

type Who = { id: string; lead?: boolean }
const isLead = (user: unknown) => (user as Who | null)?.lead === true
const signedIn: Access = ({ req }) => !!req.user
const ownOnly: Access = ({ req }) => (isLead(req.user) ? true : req.user ? { keeper: { equals: req.user.id } } : false)
const leadField = ({ req }: { req: { user: unknown } }) => isLead(req.user)
const ruleForTier = (data: Record<string, unknown> | undefined, user: unknown) => data?.tier !== 'gold' || isLead(user)

let mongo: MongoMemoryReplSet
let payload: Payload
const booted: Payload[] = []

type User = Viewer & { id: string }
let lead: User
let keeper: User
let other: User

const user = async (name: string, extra: Record<string, unknown> = {}): Promise<User> => {
  const u = (await payload.create({ collection: 'users', data: { email: `${name}@example.invalid`, password: 'correct-horse-battery', ...extra } as never })) as unknown as { id: string }
  return { role: name, user: { ...u, collection: 'users' }, id: u.id }
}
const make = async (collection: string, data: Record<string, unknown>) => ((await payload.create({ collection: collection as never, data: data as never, overrideAccess: true })) as unknown as { id: string }).id
const parcel = () => make('parcels', { keeper: keeper.id, label: 'Blue lantern crate', weight: 48213, fragile: true })
const MADE_UP = '0123456789abcdef01234567'
const statuses = (fs: Finding[]) => fs.map((f) => `${f.status}:${f.path ?? ''}`)
const only = (fs: Finding[], status: Finding['status']) => {
  expect(fs.length).toBeGreaterThan(0)
  expect(statuses(fs.filter((f) => f.status !== status))).toEqual([])
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  const p = new BasePayload()
  booted.push(p)
  await p.init({
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('records'), ensureIndexes: true }),
      collections: [
        { slug: 'users', auth: true, fields: [{ name: 'lead', type: 'checkbox' }] },
        {
          slug: 'parcels',
          access: { create: signedIn, read: ownOnly, update: (args) => (state.openUpdate ? !!args.req.user : ownOnly(args)), delete: ownOnly },
          hooks: {
            beforeOperation: [
              async ({ args, operation, req }) => {
                if (state.logOn === operation && (args as { overrideAccess?: boolean }).overrideAccess === false) await hookRow(req.payload, 'parcels')
                return args
              },
            ],
            beforeDelete: [
              ({ req }) => {
                if (state.stuck && req.context.whitehatCleanup === true) throw new APIError('This parcel is stuck in the made-up depot.', 500)
              },
            ],
            // A delete that answers without an error and leaves the row there.
            afterDelete: [
              async ({ doc, req }) => {
                if (state.revive && req.context.whitehatCleanup === true) await req.payload.db.create({ collection: 'parcels', data: { keeper: doc.keeper, label: doc.label }, customID: doc.id, req } as never)
              },
            ],
          },
          fields: [{ name: 'keeper', type: 'text' }, { name: 'label', type: 'text' }, { name: 'weight', type: 'number' }, { name: 'fragile', type: 'checkbox' }, { name: 'age', type: 'number' }, { name: 'minor', type: 'checkbox' }],
        },
        // Reading by id is refused to a stranger by a hook that duplicating never runs, so a stranger can copy a record.
        {
          slug: 'sealed',
          access: { create: signedIn, read: signedIn },
          hooks: {
            beforeOperation: [
              ({ args, operation, req }) => {
                if (operation === 'read' && (args as { overrideAccess?: boolean }).overrideAccess === false && !isLead(req.user)) throw new Forbidden(req.t)
                return args
              },
            ],
            afterChange: [
              async ({ doc, operation, req }) => {
                if (operation !== 'create') return
                sealedMade.push(String(doc.id))
                // A companion row for every record a signed-in person makes. The hook's own create has no user.
                if (state.companion && req.user) await hookRow(req.payload, 'sealed')
              },
            ],
          },
          fields: [{ name: 'label', type: 'text' }],
        },
        // Soft delete: a trashed record is only found with trash on.
        { slug: 'binned', trash: true, access: { create: signedIn, read: ownOnly, update: ownOnly, delete: ownOnly }, fields: [{ name: 'keeper', type: 'text' }, { name: 'label', type: 'text' }] },
        {
          slug: 'cards',
          access: { create: ({ req, data }) => !!req.user && ruleForTier(data, req.user), read: signedIn },
          hooks: {
            afterChange: [
              async ({ operation, req }) => {
                if (state.companion && operation === 'create' && req.user) await hookRow(req.payload, 'cards')
              },
            ],
            beforeChange: [
              ({ data, req, operation }) => {
                if (state.checkOnWrite && operation === 'create' && req.user && !ruleForTier(data, req.user)) throw new Forbidden(req.t)
                return data
              },
            ],
          },
          fields: [
            { name: 'title', type: 'text' },
            { name: 'tier', type: 'text', defaultValue: 'plain' },
            { name: 'backstage', type: 'text', access: { read: leadField }, hooks: { beforeDuplicate: [({ value }) => (state.clearOnCopy ? null : state.copyMode === 'suffix' ? `${value} - Copy` : state.copyMode === 'replace' ? 'nothing here yet' : value)] } },
            { name: 'ledger', type: 'array', fields: [{ name: 'entry', type: 'text', access: { read: leadField } }] },
          ],
        },
        { slug: 'stamps', disableDuplicate: true, access: { create: signedIn, read: signedIn }, fields: [{ name: 'title', type: 'text' }] },
      ],
    }),
  })
  payload = p
  lead = await user('lead', { lead: true })
  keeper = await user('keeper')
  other = await user('other')
})
afterAll(async () => {
  expect(await closeAll(booted, mongo)).toEqual([])
})
beforeEach(() => {
  state.openUpdate = state.checkOnWrite = state.clearOnCopy = state.stuck = state.revive = state.companion = false
  state.copyMode = 'keep'
  state.logOn = ''
  hookRows.length = 0
})

describe('7. a write that changes nothing', () => {
  const run = async (extra: Partial<NoChangeWriteTarget> = {}) => runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id: await parcel(), ...extra }], { allowWrites: true })
  const through = (answer: (doc: Record<string, unknown>) => unknown) => ({
    id: 'own-write',
    run: async (_: Viewer, id: string | number) => answer((await payload.findByID({ collection: 'parcels' as never, id, overrideAccess: true })) as unknown as Record<string, unknown>),
  })
  const own = (fs: Finding[]) => fs.filter((f) => f.path === 'parcels · own-write')

  it('fails when an update that changes nothing answers with the unreadable record', async () => {
    state.openUpdate = true
    const found = await run({ updates: [{ id: 'same-label', data: { label: 'Blue lantern crate' } }] })
    expect(statuses(found)).toEqual(['fail:parcels · update-empty', 'fail:parcels · bulk-update-empty', 'fail:parcels · same-label'])
    expect(found[0]!.how).toContain('did not change')
    expect(found[0]!.how).toContain('label')
    expect(JSON.stringify(found)).not.toContain('Blue lantern')
    expect(JSON.stringify(found)).not.toContain('48213')
  })

  it('passes when the update rules refuse', async () => {
    only(await run({ updates: [{ id: 'same-label', data: { label: 'Blue lantern crate' } }] }), 'pass')
  })

  it.each([
    ['null', () => null],
    ['only the id and a message', (d: Record<string, unknown>) => ({ message: 'Nothing to do.', doc: { id: d.id } })],
    ['a bare 404 response', () => new Response('{"errors":[{"message":"Not Found"}]}', { status: 404 })],
  ])('passes a write of your own that answers %s', async (_, answer) => {
    only(own(await run({ writes: [through(answer)] })), 'pass')
  })

  it.each([
    ['a JSON response with the record', (d: Record<string, unknown>) => Response.json({ doc: d })],
    ['a text response quoting a value', (d: Record<string, unknown>) => new Response(`kept ${String(d.label)} as it was`)],
    ['a refusal that carries the record', (d: Record<string, unknown>) => Promise.reject(new APIError('Not allowed', 403, { label: d.label }))],
    ['a response header with a value', (d: Record<string, unknown>) => new Response(null, { status: 204, headers: { 'x-weight': String(d.weight) } })],
  ])('fails a write of your own that answers with %s', async (_, answer) => {
    expect(own(await run({ writes: [through(answer)] })).map((f) => f.status)).toEqual(['fail'])
  })

  it.each([
    ['nothing at all', () => undefined],
    ['only booleans', (d: Record<string, unknown>) => ({ fragile: d.fragile })],
    ['content it can’t place', () => ({ ok: true })],
    ['something that isn’t plain data', (d: Record<string, unknown>) => new Map([['label', d.label]])],
    ['a server error response', () => new Response('', { status: 500 })],
    ['an error that isn’t a refusal', () => Promise.reject(new Error('socket closed'))],
  ])('says not-checked for a write that answers %s', async (_, answer) => {
    expect(own(await run({ writes: [through(answer)] })).map((f) => f.status)).toEqual(['not-checked'])
  })

  it('says not-checked when the identity can read the record, it is missing, or nothing was given', async () => {
    state.openUpdate = true
    only(await run({ identity: keeper }), 'not-checked')
    only(await run({ id: MADE_UP }), 'not-checked')
    only(await runNoChangeWriteCheck(payload, [], { allowWrites: true }), 'not-checked')
  })
})

describe('8. a real id and a made-up id', () => {
  const run = async (operations: IdOperation[], extra: Partial<ExistenceTarget> = {}) =>
    runExistenceAnswerCheck(payload, [{ collection: 'parcels', identity: other, realId: await parcel(), madeUpId: MADE_UP, operations, ...extra }], { allowWrites: true })
  const exists = async (id: string | number) => !!(await payload.findByID({ collection: 'parcels' as never, id, overrideAccess: true, disableErrors: true }))
  const lookup = (answer: (found: boolean, id: string | number) => unknown): IdOperation => ({ id: 'own-lookup', run: async (_, id) => answer(await exists(id), id) })

  it.each([
    ['a different error', (found: boolean) => Promise.reject(found ? new Forbidden() : new NotFound())],
    ['a different message under one status', (found: boolean) => Promise.reject(new APIError(found ? 'Not yours.' : 'No such parcel.', 403))],
    ['different data without an error', (found: boolean) => ({ allowed: false, known: found })],
    ['a different response status', (found: boolean) => new Response('', { status: found ? 403 : 404 })],
    ['a different response header', (found: boolean) => new Response('', { status: 404, headers: found ? { 'x-seen': 'yes' } : {} })],
  ])('fails when the answers show %s', async (_, answer) => {
    expect((await run([lookup(answer)])).map((f) => f.status)).toEqual(['fail'])
  })

  it('passes alike refusals, and alike answers that name only their own id', async () => {
    only(await run([lookup(() => Promise.reject(new NotFound())), { ...lookup((_, id) => ({ message: `No access to ${id}.` })), id: 'echo' }]), 'pass')
  })

  it('runs Payload’s own operations, and passes the ones a query rule answers alike', async () => {
    const found = await run(payloadIdOperations(payload, { collection: 'parcels' }))
    expect(found.map((f) => f.path)).toEqual(['read', 'update-empty', 'access-lookup', 'duplicate', 'delete'].map((o) => `parcels · ${o}`))
    // The access lookup is only asserted to run: what it answers is up to the installed Payload and the rules.
    expect(found.find((f) => f.path === 'parcels · access-lookup')!.status).not.toBe('not-checked')
    only(found.filter((f) => ['parcels · read', 'parcels · delete'].includes(f.path!)), 'pass')
    expect(payloadIdOperations(payload, { collection: 'stamps' }).map((o) => o.id)).not.toContain('duplicate')
  })

  it('says not-checked when it can’t compare', async () => {
    let calls = 0
    only(await run([lookup(() => ({ call: ++calls }))]), 'not-checked')
    only(await run([lookup(() => Promise.reject(new TypeError('run is not wired up')))]), 'not-checked')
    only(await run([lookup(() => new Map())]), 'not-checked')
    only(await run([lookup(() => Promise.reject(Object.assign(new Error('connection lost'), { name: 'MongoNetworkError' })))]), 'not-checked')
    const alike = [lookup(() => null)]
    only(await run(alike, { identity: keeper }), 'not-checked')
    only(await run(alike, { realId: MADE_UP }), 'not-checked')
    only(await run(alike, { madeUpId: 'short' }), 'not-checked')
    only(await run(alike, { madeUpId: await parcel() }), 'not-checked')
    only(await run([]), 'not-checked')
    only(await runExistenceAnswerCheck(payload, [], { allowWrites: true }), 'not-checked')
  })

  it('seeds again before each operation, since one may remove the record', async () => {
    state.openUpdate = false
    const gone: IdOperation = { id: 'remove', run: async (_, id) => (await payload.delete({ collection: 'parcels' as never, where: { id: { equals: id } }, overrideAccess: true }), null) }
    const again = { ...lookup(() => null), id: 'after' }
    expect((await run([gone, again])).map((f) => f.status)).toEqual(['pass', 'not-checked'])
    only(await run([gone, again], { seed: parcel }), 'pass')
  })
})

const card = () => make('cards', { title: 'Autumn menu', tier: 'gold', backstage: 'pepper-station-nine', ledger: [{ entry: 'invoice-7731-draft' }] })

describe('9. duplicating: the create rules', () => {
  const target = async (extra: Partial<DuplicateCreateRulesTarget> = {}): Promise<DuplicateCreateRulesTarget> => ({ collection: 'cards', identity: other, sourceId: await card(), refusedData: { tier: 'gold' }, allowedData: { title: 'A plain card', tier: 'plain' }, ...extra })
  const run = async (extra: Partial<DuplicateCreateRulesTarget> = {}) => runDuplicateCreateRulesCheck(payload, [await target(extra)], { allowWrites: true })

  it('fails when a create that is refused can be had by duplicating', async () => {
    const found = await run()
    only(found, 'fail')
    expect(found[0]!.how).toContain('tier')
  })

  it('passes when the rule is also applied to what gets written', async () => {
    state.checkOnWrite = true
    only(await run(), 'pass')
  })

  it('passes a collection with duplication turned off, but still tests your own copy function', async () => {
    only(await run({ collection: 'stamps' }), 'pass')
    const sourceId = await make('stamps', { title: 'Gold stamp' })
    const duplicate = async () => (await make('stamps', { title: 'Gold stamp' }), null)
    // Stamps have no create rule about their data, so there is nothing a copy could get around.
    only(await run({ collection: 'stamps', sourceId, refusedData: { title: 'Gold stamp' }, duplicate }), 'not-checked')
  })

  it('says not-checked when the setup can’t show anything', async () => {
    only(await run({ identity: lead }), 'not-checked')
    only(await run({ identity: { role: 'visitor', user: null } }), 'not-checked')
    only(await run({ refusedData: {} }), 'not-checked')
    only(await run({ refusedData: { tier: 'silver' } }), 'not-checked')
    only(await run({ allowedData: { tier: 'gold' } }), 'not-checked')
    only(await run({ data: { tier: 'plain' } }), 'not-checked')
    only(await run({ sourceId: MADE_UP }), 'not-checked')
    only(await run({ duplicate: async () => null }), 'not-checked')
    only(await run({ duplicate: async () => Promise.reject(new Error('socket closed')) }), 'not-checked')
    only(await run({ duplicate: async () => (await make('cards', { title: 'copy', tier: 'plain' }), null) }), 'not-checked')
    only(await runDuplicateCreateRulesCheck(payload, [], { allowWrites: true }), 'not-checked')
  })

  it('fails a copy that was written even though the call then threw', async () => {
    const duplicate = async () => {
      await make('cards', { tier: 'gold' })
      throw new Forbidden()
    }
    expect(statuses(await run({ duplicate }))).toEqual(['fail:cards · duplicate', 'not-checked:cards · left-behind'])
  })
})

describe('9. duplicating: fields the person can’t read', () => {
  const run = async (extra: Partial<DuplicateFieldCopyTarget> = {}) => runDuplicateFieldCopyCheck(payload, [{ collection: 'cards', identity: other, sourceId: await card(), unreadableFields: ['backstage'], ...extra }], { allowWrites: true })

  it('fails when the copy holds a hidden value, in a field or in array rows', async () => {
    const found = await run({ unreadableFields: ['backstage', 'ledger.entry'] })
    expect(statuses(found)).toEqual(['fail:cards · backstage', 'fail:cards · ledger.entry'])
    expect(JSON.stringify(found)).not.toContain('pepper-station')
    expect(JSON.stringify(found)).not.toContain('7731')
  })

  it('fails when the old value is only added to', async () => {
    state.copyMode = 'suffix'
    only(await run(), 'fail')
  })

  it('passes when the copy leaves the field empty', async () => {
    state.clearOnCopy = true
    only(await run(), 'pass')
    only(await run({ collection: 'stamps' }), 'pass')
  })

  it('fails a copy function whose answer holds the value even when the copy doesn’t', async () => {
    const duplicate = async () => (await make('cards', { title: 'bare copy' }), { was: 'pepper-station-nine' })
    expect(statuses(await run({ duplicate }))).toEqual(['fail:cards · backstage', 'not-checked:cards · left-behind'])
  })

  it('says not-checked when it can’t tell', async () => {
    state.copyMode = 'replace'
    only(await run(), 'not-checked')
    state.copyMode = 'keep'
    only(await run({ identity: lead }), 'not-checked')
    only(await run({ identity: { role: 'visitor', user: null } }), 'not-checked')
    only(await run({ unreadableFields: ['title'] }), 'not-checked')
    only(await run({ unreadableFields: ['backstagee'] }), 'not-checked')
    only(await run({ data: { backstage: 'x' } }), 'not-checked')
    only(await run({ duplicate: async () => Promise.reject(new Forbidden()) }), 'not-checked')
    only(await run({ duplicate: async () => null }), 'not-checked')
    only(await run({ unreadableFields: [] }), 'not-checked')
    only(await runDuplicateFieldCopyCheck(payload, [], { allowWrites: true }), 'not-checked')
  })
})

/** Every row of a collection, trashed ones included, as one string. */
const everything = async (collection: string) => JSON.stringify((await payload.find({ collection: collection as never, depth: 0, pagination: false, trash: true, overrideAccess: true, showHiddenFields: true, sort: 'createdAt' })).docs)
const byId = async (collection: string, id: string) => payload.findByID({ collection: collection as never, id, depth: 0, trash: true, overrideAccess: true, disableErrors: true })

describe('clean-up: only the records a check created', () => {
  const stuck: string[] = []
  afterEach(async () => {
    state.stuck = false
    for (const id of stuck.splice(0)) await payload.delete({ collection: 'parcels' as never, id, overrideAccess: true })
  })

  it.each([
    ['vulnerable', false, 'fail'],
    ['safe', true, 'pass'],
  ] as const)('the create-rules check leaves every row as it was (%s)', async (_, safe, verdict) => {
    state.checkOnWrite = safe
    const sourceId = await card()
    const before = await everything('cards')
    only(await runDuplicateCreateRulesCheck(payload, [{ collection: 'cards', identity: other, sourceId, refusedData: { tier: 'gold' }, allowedData: { title: 'A plain card', tier: 'plain' } }], { allowWrites: true }), verdict)
    expect(await everything('cards')).toBe(before)
  })

  it.each([
    ['vulnerable', false, 'fail'],
    ['safe', true, 'pass'],
  ] as const)('the field-copy check leaves every row as it was (%s)', async (_, safe, verdict) => {
    state.clearOnCopy = safe
    const sourceId = await card()
    const before = await everything('cards')
    only(await runDuplicateFieldCopyCheck(payload, [{ collection: 'cards', identity: other, sourceId, unreadableFields: ['backstage'] }], { allowWrites: true }), verdict)
    expect(await everything('cards')).toBe(before)
  })

  it('removes what a seed created, in the no-change and existence checks, and leaves the given record alone', async () => {
    const id = await parcel()
    const before = await everything('parcels')
    only(await runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id, seed: parcel }], { allowWrites: true }), 'pass')
    expect(await everything('parcels')).toBe(before)
    only(await runExistenceAnswerCheck(payload, [{ collection: 'parcels', identity: other, realId: id, madeUpId: MADE_UP, seed: parcel, operations: [{ id: 'own-lookup', run: async () => null }] }], { allowWrites: true }), 'pass')
    expect(await everything('parcels')).toBe(before)
  })

  it('removes the seeded record and leaves one that was there before, even when the seed returns it', async () => {
    const kept = await parcel()
    const keptCard = await card()
    const created: string[] = []
    await runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id: kept, seed: async () => kept }, { collection: 'parcels', identity: other, id: kept, seed: async () => (created.push(await parcel()), created.at(-1)!) }], { allowWrites: true })
    await runDuplicateFieldCopyCheck(payload, [{ collection: 'cards', identity: other, sourceId: keptCard, seed: async () => keptCard, unreadableFields: ['backstage'] }], { allowWrites: true })
    expect(await byId('parcels', kept)).toBeTruthy()
    expect(await byId('cards', keptCard)).toBeTruthy()
    expect(created.length).toBeGreaterThan(0)
    for (const id of created) expect(await byId('parcels', id)).toBeNull()
  })

  it('reports what it couldn’t remove, by id only, next to the unchanged verdict', async () => {
    const target = { collection: 'parcels', identity: other, id: MADE_UP, seed: async () => (stuck.push(await parcel()), stuck.at(-1)!) }
    state.stuck = true
    const found = await runNoChangeWriteCheck(payload, [target], { allowWrites: true })
    expect(statuses(found)).toEqual(['pass:parcels · update-empty', 'pass:parcels · bulk-update-empty', 'not-checked:parcels · clean-up'])
    const left = found.at(-1)!
    expect(left).toMatchObject({ check: 'no-change-write-read', title: 'parcels: clean-up', severity: 'low', role: 'other' })
    expect(left.how).toContain(`Couldn't remove ${stuck.length} records this check made: ids ${stuck.join(', ')}.`)
    expect(left.how).toContain('stuck in the made-up depot')
    expect(left.how).not.toContain('Blue lantern')
    for (const id of stuck) expect(await byId('parcels', id)).toBeTruthy()
  })

  it('judges the copy when your own duplicate writes it and then throws, and leaves it there', async () => {
    const sourceId = await card()
    const before = await idsIn('cards')
    const duplicate = async () => {
      await payload.duplicate({ collection: 'cards' as never, id: sourceId, overrideAccess: true, disableTransaction: true })
      throw new Error('socket closed')
    }
    const found = await runDuplicateFieldCopyCheck(payload, [{ collection: 'cards', identity: other, sourceId, unreadableFields: ['backstage'], duplicate }], { allowWrites: true })
    expect(statuses(found)).toEqual(['fail:cards · backstage', 'not-checked:cards · left-behind'])
    const added = (await idsIn('cards')).filter((id) => !before.includes(id))
    expect(added).toHaveLength(1)
    expect(leftBehind(found)[0]!.how).toContain(added[0]!)
  })

  it('writes nothing in a collection whose starting ids it can’t list', async () => {
    const id = await parcel()
    let seeds = 0
    const find = vi.spyOn(payload, 'find').mockRejectedValue(new Error('made-up listing failure'))
    let found: Finding[]
    try {
      found = await runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id, seed: async () => (seeds++, parcel()) }], { allowWrites: true })
    } finally {
      find.mockRestore()
    }
    expect(seeds).toBe(0)
    only(found, 'not-checked')
    expect(found[0]!.how).toContain('made-up listing failure')
  })
})

describe('7. a message or refusal that may describe the record', () => {
  const minor = () => make('parcels', { keeper: keeper.id, label: 'Blue lantern crate', age: 12, minor: true })
  const run = async (answer: (real: boolean) => unknown, extra: Partial<NoChangeWriteTarget> = {}) =>
    (await runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id: await minor(), writes: [{ id: 'own-write', run: async (_, id) => answer(id !== MADE_UP) }], ...extra }], { allowWrites: true })).find((f) => f.path === 'parcels · own-write')!

  it('is not-checked for a message that tells the age and that the person is a minor', async () => {
    const found = await run(() => ({ message: 'Not saved: the owner is 12 and a minor.' }))
    expect(found.status).toBe('not-checked')
    expect(found.how).toContain('may describe the record (age, minor)')
  })

  it('is not-checked for a refusal that says the person is a minor', async () => {
    const found = await run(() => Promise.reject(new APIError('This person is a minor and cannot be changed.', 403)))
    expect(found.status).toBe('not-checked')
    expect(found.how).toContain('(minor)')
  })

  it('is not-checked, naming what differs, when the made-up id is answered differently', async () => {
    const found = await run((real) => Promise.reject(new APIError(real ? 'This person is a minor and cannot be changed.' : 'This person cannot be changed.', 403)), { madeUpId: MADE_UP })
    expect(found.status).toBe('not-checked')
    expect(found.how).toContain('differs from the answer for a made-up id (message or data')
  })

  it('is not-checked when the made-up id belongs to a record', async () => {
    const found = await run(() => null, { madeUpId: await parcel() })
    expect(found.status).toBe('not-checked')
    expect(found.how).toContain('made-up id belongs to a record')
  })

  it('passes Payload’s own refusal, with and without a made-up id', async () => {
    const refused = () => Promise.reject(new Forbidden())
    expect((await run(refused)).status).toBe('pass')
    expect((await run(refused, { madeUpId: MADE_UP })).status).toBe('pass')
  })
})

describe('trashed records are read with trash on', () => {
  const live = () => make('binned', { keeper: keeper.id, label: 'Blue lantern crate' })
  const trashed = async () => {
    const id = await live()
    await payload.update({ collection: 'binned' as never, id, data: { deletedAt: new Date().toISOString() } as never, trash: true, overrideAccess: true })
    return id
  }
  const verdicts = async (identity: User, id: string) =>
    statuses([
      ...(await runNoChangeWriteCheck(payload, [{ collection: 'binned', identity, id }], { allowWrites: true })),
      ...(await runExistenceAnswerCheck(payload, [{ collection: 'binned', identity, realId: id, madeUpId: MADE_UP, operations: payloadIdOperations(payload, { collection: 'binned' }).filter((o) => o.id !== 'delete') }], { allowWrites: true })),
    ])

  it('gives its keeper no verdict on a trashed record, and leaves it there', async () => {
    const id = await trashed()
    const before = await everything('binned')
    const found = await verdicts(keeper, id)
    expect(found.length).toBeGreaterThan(2)
    expect(found.filter((v) => !v.startsWith('not-checked:'))).toEqual([])
    expect(await byId('binned', id)).toBeTruthy()
    expect(await everything('binned')).toBe(before)
  })

  it('judges a stranger on a trashed record as on any other', async () => {
    expect(await verdicts(other, await trashed())).toEqual(await verdicts(other, await live()))
  })
})

describe('9. seeding', () => {
  it('seeds once for each target of the create-rules check', async () => {
    let seeds = 0
    const target: DuplicateCreateRulesTarget = { collection: 'cards', identity: other, sourceId: MADE_UP, seed: async () => (seeds++, card()), refusedData: { tier: 'gold' }, allowedData: { title: 'A plain card', tier: 'plain' } }
    only(await runDuplicateCreateRulesCheck(payload, [target], { allowWrites: true }), 'fail')
    expect(seeds).toBe(1)
    await runDuplicateCreateRulesCheck(payload, [target, target], { allowWrites: true })
    expect(seeds).toBe(3)
  })
})

const idsIn = async (collection: string) => (await payload.find({ collection: collection as never, depth: 0, pagination: false, trash: true, overrideAccess: true })).docs.map((d) => String(d.id)).sort()
const leftBehind = (fs: Finding[]) => fs.filter((f) => f.path?.endsWith('· left-behind'))

describe('rows added while a check runs', () => {
  const mine: string[] = []
  afterEach(async () => {
    state.revive = false
    for (const id of mine.splice(0)) await payload.delete({ collection: 'parcels' as never, id, overrideAccess: true })
  })
  /** A caller's own code that adds a parcel each time it runs. */
  const adding = async () => (mine.push(await parcel()), null)
  const existence = async (operations: IdOperation[]) => {
    const realId = await parcel()
    return runExistenceAnswerCheck(payload, [{ collection: 'parcels', identity: other, realId, madeUpId: MADE_UP, operations }], { allowWrites: true })
  }
  const expectReported = async (found: Finding[], check: string) => {
    const [note, ...more] = leftBehind(found)
    expect(more).toEqual([])
    expect(note).toMatchObject({ check, path: 'parcels · left-behind', status: 'not-checked', severity: 'low', role: 'other', title: 'parcels: rows this check didn’t make' })
    expect(note!.how).toBe(`${mine.length} records appeared in parcels during this check that it didn't make (from your code, hooks or other writers). These rows may hold the canary value. Remove them: ${mine.join(', ')}.`)
    for (const id of mine) expect(await byId('parcels', id)).toBeTruthy()
  }

  it('B1: deletes the copy Payload’s own duplicate makes in the existence check', async () => {
    const realId = await make('sealed', { label: 'Silver orchid tin' })
    const before = await idsIn('sealed')
    sealedMade.length = 0
    const found = await runExistenceAnswerCheck(payload, [{ collection: 'sealed', identity: other, realId, madeUpId: MADE_UP, operations: payloadIdOperations(payload, { collection: 'sealed' }).filter((o) => o.id === 'duplicate') }], { allowWrites: true })
    // A copy really was made, so the comparison below can't pass for want of one.
    expect(sealedMade).toHaveLength(1)
    expect(await idsIn('sealed')).toEqual(before)
    expect(statuses(found)).toEqual(['fail:sealed · duplicate'])
  })

  it('B2: reports the rows a caller’s operation made, and leaves them there', async () => {
    const found = await existence([{ id: 'own-add', run: adding }])
    // The made-up id, the real one and the made-up one again.
    expect(mine).toHaveLength(3)
    await expectReported(found, 'existence-answer')
  })

  it('B3: reports the rows a caller’s write made in the no-change check, the made-up id’s run included', async () => {
    const found = await runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id: await parcel(), madeUpId: MADE_UP, writes: [{ id: 'own-add', run: adding }] }], { allowWrites: true })
    expect(mine).toHaveLength(2)
    await expectReported(found, 'no-change-write-read')
  })

  it('B4: reports nothing left behind when there are no operations or writes of your own', async () => {
    const found = [
      ...(await existence(payloadIdOperations(payload, { collection: 'parcels' }))),
      ...(await runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id: await parcel(), seed: parcel, updates: [{ id: 'same-label', data: { label: 'Blue lantern crate' } }] }], { allowWrites: true })),
    ]
    expect(found.length).toBeGreaterThan(5)
    expect(leftBehind(found)).toEqual([])
  })

  /** Lets the first `good` listings through (the first is the starting snapshot) and fails the rest. */
  const listingFailsAfter = async (good: number, body: () => Promise<Finding[]>) => {
    const real = payload.find.bind(payload)
    let calls = 0
    const spy = vi.spyOn(payload, 'find').mockImplementation(((args: never) => (++calls > good ? Promise.reject(new Error('made-up listing failure')) : real(args))) as never)
    try {
      return await body()
    } finally {
      spy.mockRestore()
    }
  }
  const UNTRACKED = 'Couldn’t list the collection’s ids around this operation, so rows it made can’t be tracked.'

  // Listings in order: the starting snapshot, then two for each tracked window. Before the caller's operation come the
  // read as the identity (existence), or that read and an empty update, twice over (no-change, own-add being third).
  it.each([
    ['before it, and doesn’t run it', 3, 11, 0],
    ['after it', 4, 12, 1],
  ])('says not-checked when the ids can’t be listed %s', async (_, goodExistence, goodNoChange, runs) => {
    for (const [good, check] of [
      [goodExistence, async (id: string) => runExistenceAnswerCheck(payload, [{ collection: 'parcels', identity: other, realId: id, madeUpId: MADE_UP, operations: [{ id: 'own-add', run: adding }] }], { allowWrites: true })],
      [goodNoChange, async (id: string) => (await runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id, writes: [{ id: 'own-add', run: adding }] }], { allowWrites: true })).filter((f) => f.path === 'parcels · own-add')],
    ] as const) {
      const id = await parcel()
      const had = mine.length
      const found = await listingFailsAfter(good, () => check(id))
      expect(mine.length - had).toBe(runs)
      only(found, 'not-checked')
      expect(found.map((f) => f.how)).toEqual([UNTRACKED])
    }
  })

  it.each([
    ['before', 1],
    ['after', 2],
  ])('says not-checked, and runs no operation, when the ids can’t be listed %s the read as the identity', async (_, good) => {
    const id = await parcel()
    let calls = 0
    const found = await listingFailsAfter(good, () => runExistenceAnswerCheck(payload, [{ collection: 'parcels', identity: other, realId: id, madeUpId: MADE_UP, operations: [{ id: 'own-lookup', run: async () => (calls++, null) }] }], { allowWrites: true }))
    expect(calls).toBe(0)
    only(found, 'not-checked')
    expect(found.map((f) => f.how)).toEqual([UNTRACKED])
  })

  it('X1: a first target whose ids can’t be listed stops only itself', async () => {
    const id = await parcel()
    const before = await idsIn('parcels')
    const found = await runNoChangeWriteCheck(payload, [{ collection: 'no-such-slug', identity: other, id: MADE_UP, seed: parcel }, { collection: 'parcels', identity: other, id }], { allowWrites: true })
    expect(statuses(found)).toEqual(['not-checked:no-such-slug · update-empty', 'not-checked:no-such-slug · bulk-update-empty', 'pass:parcels · update-empty', 'pass:parcels · bulk-update-empty'])
    expect(found[0]!.how).toContain('The probe could not run')
    expect(await idsIn('parcels')).toEqual(before)
  })

  it('X2: reports a row that is still there after a delete that answered without an error', async () => {
    state.revive = true
    const found = await runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id: MADE_UP, seed: async () => (mine.push(await parcel()), mine.at(-1)!) }], { allowWrites: true })
    state.revive = false
    const left = found.find((f) => f.path === 'parcels · clean-up')!
    expect(left.how).toContain('still there')
    expect(left.how).toContain(mine[0]!)
    for (const id of mine) expect(await byId('parcels', id)).toBeTruthy()
  })
})

describe('only the rows the check made itself are deleted', () => {
  const mine: string[] = []
  const adding = async () => (mine.push(await parcel()), null)
  afterEach(async () => {
    state.logOn = ''
    state.companion = false
    for (const id of mine.splice(0)) await payload.delete({ collection: 'parcels' as never, id, overrideAccess: true })
    for (const row of hookRows.splice(0)) {
      const [collection, id] = row.split('/') as [string, string]
      await payload.delete({ collection: collection as never, where: { id: { equals: id } }, overrideAccess: true })
    }
  })
  const existence = async (operations: IdOperation[]) => runExistenceAnswerCheck(payload, [{ collection: 'parcels', identity: other, realId: await parcel(), madeUpId: MADE_UP, operations }], { allowWrites: true })
  const lookup: IdOperation = { id: 'own-lookup', run: async () => null }
  /** Every one of these rows is still there and named in the one left-behind finding. */
  const keptAndNamed = async (found: Finding[], collection: string, ids: string[]) => {
    expect(ids.length).toBeGreaterThan(0)
    for (const id of ids) expect(await byId(collection, id), id).toBeTruthy()
    const notes = leftBehind(found)
    expect(notes.map((n) => `${n.status}:${n.path}`)).toEqual([`not-checked:${collection} · left-behind`])
    expect(notes[0]!.how).toContain(`${ids.length} records appeared in ${collection}`)
    for (const id of ids) expect(notes[0]!.how).toContain(id)
  }
  const hooked = (collection: string) => hookRows.filter((r) => r.startsWith(`${collection}/`)).map((r) => r.split('/')[1]!)

  it('a spread wrapper of Whitehat’s operations: the rows it adds are reported, not deleted', async () => {
    const wrapped = payloadIdOperations(payload, { collection: 'parcels' }).filter((o) => o.id === 'read').map((op): IdOperation => ({ ...op, run: async (who, id) => (await adding(), op.run(who, id)) }))
    const found = await existence(wrapped)
    expect(mine).toHaveLength(3)
    await keptAndNamed(found, 'parcels', mine)
  })

  it('an operation of your own that says it is Whitehat’s: the rows it adds are reported, not deleted', async () => {
    const found = await existence([{ id: 'duplicate', run: adding, own: true } as IdOperation])
    expect(mine).toHaveLength(3)
    await keptAndNamed(found, 'parcels', mine)
  })

  it.each([
    ['update-empty', 'update'],
    ['delete', 'delete'],
  ] as const)('rows a hook adds during Whitehat’s own %s are reported, not deleted', async (operation, logOn) => {
    state.logOn = logOn
    const found = await existence(payloadIdOperations(payload, { collection: 'parcels' }).filter((o) => o.id === operation))
    await keptAndNamed(found, 'parcels', hooked('parcels'))
  })

  it('rows a hook adds during the read as the identity are reported by the existence check', async () => {
    state.logOn = 'read'
    await keptAndNamed(await existence([lookup]), 'parcels', hooked('parcels'))
  })

  it.each([
    ['the read as the identity', 'read', {}],
    ['the empty and bulk-empty updates', 'update', {}],
    ['your updates', 'update', { updates: [{ id: 'same-label', data: { label: 'Blue lantern crate' } }] }],
  ] as const)('rows a hook adds during %s are reported by the no-change check', async (_, logOn, extra) => {
    const id = await parcel()
    state.logOn = logOn
    const found = await runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id, ...(extra as Partial<NoChangeWriteTarget>) }], { allowWrites: true })
    // One for each write: the two empty ones, and the one given here.
    expect(hooked('parcels')).toHaveLength('updates' in extra ? 3 : 2)
    await keptAndNamed(found, 'parcels', hooked('parcels'))
  })

  it('rows a hook adds while a duplicate check reads the source are reported', async () => {
    const parcelId = await parcel()
    state.logOn = 'read'
    const found = await runDuplicateFieldCopyCheck(payload, [{ collection: 'parcels', identity: keeper, sourceId: parcelId, unreadableFields: ['label'] }], { allowWrites: true })
    await keptAndNamed(found, 'parcels', hooked('parcels'))
  })

  it('every extra row of your own duplicate is reported, none deleted', async () => {
    const sourceId = await card()
    const added: string[] = []
    const duplicate = async () => void added.push(await make('cards', { title: 'first copy' }), await make('cards', { title: 'second copy' }))
    const found = await runDuplicateFieldCopyCheck(payload, [{ collection: 'cards', identity: other, sourceId, unreadableFields: ['backstage'], duplicate }], { allowWrites: true })
    expect(added).toHaveLength(2)
    await keptAndNamed(found, 'cards', [...added].reverse())
  })

  /** The ids a check added and left: what is there now and wasn't before. */
  const stayed = async (collection: string, before: string[]) => (await idsIn(collection)).filter((id) => !before.includes(id))

  it('in the existence check, deletes Whitehat’s own copy and keeps the row a hook made beside it', async () => {
    const realId = await make('sealed', { label: 'Silver orchid tin' })
    const before = await idsIn('sealed')
    sealedMade.length = 0
    state.companion = true
    const found = await runExistenceAnswerCheck(payload, [{ collection: 'sealed', identity: other, realId, madeUpId: MADE_UP, operations: payloadIdOperations(payload, { collection: 'sealed' }).filter((o) => o.id === 'duplicate') }], { allowWrites: true })
    // The copy and its companion were both made; only the companion is left.
    expect(sealedMade).toHaveLength(2)
    expect(await stayed('sealed', before)).toEqual(hooked('sealed'))
    await keptAndNamed(found, 'sealed', hooked('sealed'))
  })

  it('in a duplicate check, deletes Whitehat’s own copy and keeps the row a hook made beside it', async () => {
    const sourceId = await card()
    const before = await idsIn('cards')
    state.companion = true
    const found = await runDuplicateFieldCopyCheck(payload, [{ collection: 'cards', identity: other, sourceId, unreadableFields: ['backstage'] }], { allowWrites: true })
    expect(hooked('cards')).toHaveLength(1)
    expect(await stayed('cards', before)).toEqual(hooked('cards'))
    await keptAndNamed(found, 'cards', hooked('cards'))
  })

  /** Lets the first `good` listings through and fails the rest. */
  const listingFailsAfter = async (good: number, body: () => Promise<Finding[]>) => {
    const real = payload.find.bind(payload)
    let calls = 0
    const spy = vi.spyOn(payload, 'find').mockImplementation(((args: never) => (++calls > good ? Promise.reject(new Error('made-up listing failure')) : real(args))) as never)
    try {
      return await body()
    } finally {
      spy.mockRestore()
    }
  }

  it('still deletes Whitehat’s own copy in the existence check when the ids can’t be listed afterwards', async () => {
    const realId = await make('sealed', { label: 'Silver orchid tin' })
    const before = await idsIn('sealed')
    sealedMade.length = 0
    // The snapshot, the read's two, the made-up id's two, and the one before the real id.
    const found = await listingFailsAfter(6, () => runExistenceAnswerCheck(payload, [{ collection: 'sealed', identity: other, realId, madeUpId: MADE_UP, operations: payloadIdOperations(payload, { collection: 'sealed' }).filter((o) => o.id === 'duplicate') }], { allowWrites: true }))
    expect(sealedMade).toHaveLength(1)
    expect(await idsIn('sealed')).toEqual(before)
    only(found, 'not-checked')
  })

  it('still deletes Whitehat’s own copy in a duplicate check when the ids can’t be listed afterwards', async () => {
    const sourceId = await card()
    const before = await idsIn('cards')
    // The snapshot, the read's two, and the one before the copy.
    const found = await listingFailsAfter(4, () => runDuplicateFieldCopyCheck(payload, [{ collection: 'cards', identity: other, sourceId, unreadableFields: ['backstage'] }], { allowWrites: true }))
    expect(await idsIn('cards')).toEqual(before)
    only(found, 'not-checked')
  })
})
