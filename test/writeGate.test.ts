import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { buildConfig, getPayload, type Config, type Payload } from 'payload'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { retest, runDuplicateCreateRulesCheck, runDuplicateFieldCopyCheck, runExistenceAnswerCheck, runNoChangeWriteCheck, runServerBackDoorCheck, runSuite, scanUserContent, whitehat, type Finding, type Viewer, type WhitehatOptions } from '../src/index.js'
import { closeAll } from './helpers/mongo.js'

/** The write gate, on made-up collections that every write check can fail. Real Payload on in-memory MongoDB. */
const MADE_UP = '0123456789abcdef01234567'
/** When set, a parcel hook adds a row of its own during each access-on operation of this kind. */
const hook = { on: '' as '' | 'read' | 'update', rows: [] as string[] }
let mongo: MongoMemoryReplSet
let payload: Payload
let keeper: Viewer & { id: string }
let other: Viewer & { id: string }

const opts: WhitehatOptions = { suites: {}, access: () => false }
const make = async (collection: string, data: Record<string, unknown>) => ((await payload.create({ collection: collection as never, data: data as never, overrideAccess: true })) as unknown as { id: string }).id
const parcel = () => make('parcels', { keeper: keeper.id, label: 'Blue lantern crate' })
const card = () => make('cards', { title: 'Autumn menu', tier: 'gold', backstage: 'pepper-station-nine' })
const rows = async (collection: string) => (await payload.find({ collection: collection as never, depth: 0, pagination: false, trash: true, overrideAccess: true, showHiddenFields: true, sort: 'createdAt' })).docs as unknown as Record<string, unknown>[]
const snapshot = async () => {
  const all: Record<string, unknown> = {}
  for (const c of payload.config.collections) all[c.slug] = await rows(c.slug)
  return JSON.stringify(all)
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } })
  const user = (u: unknown) => u as { id: string } | null
  payload = await getPayload({
    key: 'write-gate',
    config: await buildConfig({
      secret: 'test-secret-not-for-production',
      telemetry: false,
      typescript: { autoGenerate: false },
      db: mongooseAdapter({ url: mongo.getUri('gate'), ensureIndexes: true }),
      collections: [
        { slug: 'users', auth: true, fields: [] },
        // Anyone signed in may update, only the keeper may read.
        { slug: 'parcels', hooks: { beforeOperation: [async ({ args, operation, req }) => { if (hook.on === operation && (args as { overrideAccess?: boolean }).overrideAccess === false) hook.rows.push(String(((await req.payload.create({ collection: 'parcels' as never, data: {} as never, overrideAccess: true })) as unknown as { id: string }).id)); return args }] }, access: { read: ({ req }) => (req.user ? { keeper: { equals: user(req.user)!.id } } : false), update: ({ req }) => !!req.user }, fields: [{ name: 'keeper', type: 'text' }, { name: 'label', type: 'text' }] },
        // The same hole in a second collection.
        { slug: 'crates', access: { read: ({ req }) => (req.user ? { keeper: { equals: user(req.user)!.id } } : false), update: ({ req }) => !!req.user }, fields: [{ name: 'keeper', type: 'text' }, { name: 'label', type: 'text' }] },
        // A create rule that duplicating gets around, and a field that duplicating copies.
        {
          slug: 'cards',
          access: { create: ({ req, data }) => !!req.user && data?.tier !== 'gold', read: ({ req }) => !!req.user },
          fields: [{ name: 'title', type: 'text' }, { name: 'tier', type: 'text' }, { name: 'backstage', type: 'text', access: { read: () => false }, hooks: { beforeDuplicate: [({ value }) => value] } }],
        },
        // A lock that lives only in access functions.
        { slug: 'notes', access: { create: () => false, read: () => true, update: () => false, delete: () => false }, fields: [{ name: 'title', type: 'text' }, { name: 'locked', type: 'checkbox' }] },
      ],
      plugins: [whitehat(opts)],
    }),
  })
  const person = async (name: string) => {
    const u = (await payload.create({ collection: 'users', data: { email: `${name}@example.invalid`, password: 'correct-horse-battery' } as never })) as unknown as { id: string }
    return { role: name, user: { ...u, collection: 'users' }, id: u.id }
  }
  keeper = await person('keeper')
  other = await person('other')
})
afterAll(async () => {
  expect(await closeAll([payload], mongo)).toEqual([])
})

type Run = (options?: { allowWrites?: boolean }) => Promise<Finding[]>
/** Each entry makes its records first and returns the call to test, so a snapshot can sit between the two. */
const checks: [string, (seeded: () => void) => Promise<Run>][] = [
  [
    'runNoChangeWriteCheck',
    async (seeded) => {
      const id = await parcel()
      return (o) => runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id, seed: async () => (seeded(), parcel()) }], o)
    },
  ],
  [
    'runExistenceAnswerCheck',
    async (seeded) => {
      const realId = await parcel()
      const lookup = { id: 'own-lookup', run: async (_: Viewer, id: string | number) => ({ known: !!(await payload.findByID({ collection: 'parcels' as never, id, overrideAccess: true, disableErrors: true })) }) }
      return (o) => runExistenceAnswerCheck(payload, [{ collection: 'parcels', identity: other, realId, madeUpId: MADE_UP, seed: async () => (seeded(), parcel()), operations: [lookup] }], o)
    },
  ],
  [
    'runDuplicateCreateRulesCheck',
    async (seeded) => {
      const sourceId = await card()
      return (o) => runDuplicateCreateRulesCheck(payload, [{ collection: 'cards', identity: other, sourceId, seed: async () => (seeded(), card()), refusedData: { tier: 'gold' }, allowedData: { title: 'A plain card', tier: 'plain' } }], o)
    },
  ],
  [
    'runDuplicateFieldCopyCheck',
    async (seeded) => {
      const sourceId = await card()
      return (o) => runDuplicateFieldCopyCheck(payload, [{ collection: 'cards', identity: other, sourceId, seed: async () => (seeded(), card()), unreadableFields: ['backstage'] }], o)
    },
  ],
  [
    'runServerBackDoorCheck',
    async (seeded) => {
      const seed = async () => {
        await payload.delete({ collection: 'notes' as never, where: { id: { exists: true } } as never, overrideAccess: true })
        await make('notes', { title: 'kept', locked: true })
      }
      await seed()
      return (o) => runServerBackDoorCheck(payload, [{ slug: 'notes', identity: other, protectedWhere: { locked: { equals: true } }, data: { title: 'changed' }, create: { title: 'forbidden' }, holdsForServerCode: true, seed: async () => (seeded(), seed()) }], o)
    },
  ],
]

const DATABASE_CALLS = ['find', 'findByID', 'create', 'update', 'delete', 'duplicate', 'count'] as const
const NOT_TRUE: unknown[] = [undefined, false, 1, 'true', 'yes', {}, [], null, () => true]

describe('writes need an explicit yes', () => {
  it.each(checks)('%s refuses anything but allowWrites: true, and then makes no database call', async (_, setup) => {
    let seeds = 0
    const run = await setup(() => void seeds++)
    // Every value that isn't true, and no options at all.
    for (const options of [...NOT_TRUE.map((v) => ({ allowWrites: v as boolean })), undefined]) {
      const label = `allowWrites ${String(options?.allowWrites)}`
      const before = await snapshot()
      const spies = DATABASE_CALLS.map((name) => vi.spyOn(payload, name as 'find'))
      let found: Finding[]
      let calls: number
      try {
        found = await run(options)
        calls = spies.reduce((n, spy) => n + spy.mock.calls.length, 0)
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
      expect(seeds, label).toBe(0)
      expect(calls, label).toBe(0)
      expect(found.length, label).toBeGreaterThan(0)
      for (const f of found) {
        expect(f.status, label).toBe('not-checked')
        expect(f.how, label).toContain('allowWrites')
      }
      expect(await snapshot(), label).toBe(before)
    }
  })

  it.each(checks)('%s still fails the vulnerable fixture with allowWrites: true', async (_, setup) => {
    const run = await setup(() => undefined)
    expect((await run({ allowWrites: true })).map((f) => f.status)).toContain('fail')
  })
})

describe('inside a site suite', () => {
  const sneaky = async (probesOn: boolean, declared: boolean) => {
    const id = await parcel()
    let found: Finding[] = []
    let seeds = 0
    const run = async () => (found = await runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id, seed: async () => (seeds++, parcel()) }], { allowWrites: true }))
    const before = (await rows('parcels')).length
    await runSuite(payload, { ...opts, suites: { sneaky: declared ? { run, writes: true } : run }, allowWriteProbes: probesOn }, 'sneaky')
    return { found, seeds, added: (await rows('parcels')).length - before }
  }

  it.each([false, true])('a suite that doesn’t declare writes can’t write (allowWriteProbes %s)', async (probesOn) => {
    const { found, seeds, added } = await sneaky(probesOn, false)
    expect(added).toBe(0)
    expect(seeds).toBe(0)
    expect(found.length).toBeGreaterThan(0)
    expect(found.map((f) => f.status)).toEqual(found.map(() => 'not-checked'))
    expect(found[0]!.how).toContain('suite "sneaky" isn\'t declared')
  })

  it('a declared suite with allowWriteProbes true still runs', async () => {
    const { found, seeds } = await sneaky(true, true)
    expect(seeds).toBeGreaterThan(0)
    expect(found.map((f) => f.status)).toContain('fail')
  })

  it('a refusal in one suite doesn’t carry over to a call made outside any suite', async () => {
    await sneaky(false, false)
    const found = await runDuplicateFieldCopyCheck(payload, [{ collection: 'cards', identity: other, sourceId: await card(), unreadableFields: ['backstage'] }], { allowWrites: true })
    expect(found.map((f) => f.status)).toEqual(['fail'])
  })
})

describe('a run with a check that couldn’t run resolves nothing by absence', () => {
  type Alert = { id: string; check: string; path: string; status: string; lastResult: string }
  const alerts = async () => (await rows('whitehat-alerts')) as unknown as Alert[]
  const where = async () => (await alerts()).map((a) => `${a.status}:${a.lastResult}:${a.path ?? a.check}`).sort()
  beforeEach(async () => {
    await payload.delete({ collection: 'whitehat-alerts' as never, where: { id: { exists: true } } as never, overrideAccess: true })
  })
  const noChange = (targets: { collection: string; id: string }[], allowWrites = true) => runNoChangeWriteCheck(payload, targets.map((t) => ({ ...t, identity: other })), { allowWrites })
  const site = (run: () => Promise<Finding[]>, declared = true): WhitehatOptions => ({ ...opts, suites: { probe: declared ? { run, writes: true } : run }, allowWriteProbes: true })
  const bothOpen = ['open:fail:parcels · bulk-update-empty', 'open:fail:parcels · update-empty']
  const found = async () => {
    const id = await parcel()
    expect(await runSuite(payload, site(() => noChange([{ collection: 'parcels', id }])), 'probe')).toMatchObject({ opened: 2 })
    expect(await where()).toEqual(bothOpen)
    return id
  }

  it.each([
    ['the suite isn’t declared', false, true],
    ['allowWrites is left off', true, false],
  ])('A1: keeps real alerts open when %s on the next run', async (_, declared, allowWrites) => {
    const id = await found()
    const r = await runSuite(payload, site(() => noChange([{ collection: 'parcels', id }], allowWrites), declared), 'probe')
    expect(r).toMatchObject({ opened: 1, resolved: 0, swept: false })
    expect(await where()).toEqual([...bothOpen, 'open:not-checked:parcels · writes'].sort())
  })

  it('A2: keeps them open through retest and the retest endpoint, which say nothing was swept', async () => {
    const id = await found()
    const refused = site(() => noChange([{ collection: 'parcels', id }]), false)
    const ids = (await alerts()).map((a) => String(a.id))
    const check = async (out: { runs: unknown[]; alerts: { status: string; lastResult: string }[] }) => {
      expect(out.runs).toMatchObject([{ suite: 'probe', resolved: 0, swept: false }])
      expect(out.alerts.map((a) => `${a.status}:${a.lastResult}`)).toEqual(['open:fail', 'open:fail'])
    }
    await check(await retest(payload, refused, ids))
    const before = { ...opts }
    Object.assign(opts, { suites: refused.suites, access: () => true })
    try {
      const endpoint = payload.config.endpoints.find((e) => e.path === '/whitehat/retest')!
      const answer = (await endpoint.handler({ user: keeper.user, payload, json: async () => ({ ids }) } as never)) as Response
      expect(answer.status).toBe(200)
      await check((await answer.json()) as Parameters<typeof check>[0])
    } finally {
      Object.assign(opts, before)
    }
  })

  it('A3: keeps a target’s alerts open when that one target is refused among several', async () => {
    const targets = [{ collection: 'parcels', id: await parcel() }, { collection: 'crates', id: await make('crates', { keeper: keeper.id, label: 'Green kettle box' }) }]
    expect(await runSuite(payload, site(() => noChange(targets)), 'probe')).toMatchObject({ opened: 4 })
    const r = await runSuite(payload, site(() => noChange([targets[0]!, { collection: 'no-such-slug', id: MADE_UP }])), 'probe')
    expect(r).toMatchObject({ resolved: 0, swept: false })
    expect((await where()).filter((a) => a.includes('crates'))).toEqual(['open:fail:crates · bulk-update-empty', 'open:fail:crates · update-empty'])
  })

  it('A4: keeps another check’s alert open when a mixed suite has one refused check', async () => {
    const entry = { collection: 'posts', id: 'p1', field: 'body', value: '<script>x()</script>' }
    await runSuite(payload, { ...opts, suites: { probe: async () => scanUserContent([entry]) } }, 'probe')
    const stored = async () => (await alerts()).filter((a) => a.check === 'stored-xss').map((a) => a.status)
    expect(await stored()).toEqual(['open'])
    const id = await parcel()
    const mixed = async () => [...scanUserContent([{ ...entry, value: 'cleaned' }]), ...(await noChange([{ collection: 'parcels', id }]))]
    expect(await runSuite(payload, { ...opts, suites: { probe: mixed } }, 'probe')).toMatchObject({ resolved: 0, swept: false })
    expect(await stored()).toEqual(['open'])
  })

  it.each(['read', 'update'] as const)('reports rows a hook adds during the check’s own %s, keeps them, and doesn’t sweep', async (on) => {
    const id = await found()
    hook.on = on
    hook.rows.length = 0
    let findings: Finding[] = []
    try {
      const r = await runSuite(payload, site(async () => (findings = await noChange([{ collection: 'parcels', id }]))), 'probe')
      expect(r).toMatchObject({ resolved: 0, swept: false })
    } finally {
      hook.on = ''
    }
    expect(hook.rows.length).toBeGreaterThan(0)
    const left = findings.find((f) => f.path === 'parcels · left-behind')!
    expect(left.status).toBe('not-checked')
    const kept = (await rows('parcels')).map((row) => String(row.id))
    for (const row of hook.rows) {
      expect(kept).toContain(row)
      expect(left.how).toContain(row)
    }
    await payload.delete({ collection: 'parcels' as never, where: { id: { in: hook.rows.splice(0) } } as never, overrideAccess: true })
  })

  it('X3: a refused field-copy check reports at the same paths as a run', async () => {
    const sourceId = await card()
    const targets = [{ collection: 'cards', identity: other, sourceId, unreadableFields: ['backstage', 'title'] }]
    const paths = (fs: Finding[]) => fs.map((f) => f.path)
    const refused = await runDuplicateFieldCopyCheck(payload, targets)
    expect(paths(refused)).toEqual(paths(await runDuplicateFieldCopyCheck(payload, targets, { allowWrites: true })))
    expect(paths(refused)).toEqual(['cards · backstage', 'cards · title'])
  })

  it('a refused field-copy target with no fields is still reported, so the run can’t count as full', async () => {
    const refused = await runDuplicateFieldCopyCheck(payload, [{ collection: 'cards', identity: other, sourceId: MADE_UP, unreadableFields: [] }])
    expect(refused.map((f) => f.status)).toEqual(['not-checked'])
  })
})

describe('the plugin options about writing', () => {
  const run = async () => []
  const install = (extra: Record<string, unknown>) => () => whitehat({ ...opts, ...extra } as WhitehatOptions)({} as Config)

  it.each(['no', 'false', 'true', 1, 0, {}, null])('refuses allowWriteProbes set to %o', (value) => {
    expect(install({ suites: { w: { run, writes: true } }, allowWriteProbes: value })).toThrow('option "allowWriteProbes" must be true or false')
    expect(install({ suites: {}, allowWriteProbes: value })).toThrow('option "allowWriteProbes" must be true or false')
  })

  it('accepts true, and false or unset where no suite writes', () => {
    expect(install({ suites: { w: { run, writes: true } }, allowWriteProbes: true })).not.toThrow()
    expect(install({ suites: { r: run }, allowWriteProbes: false })).not.toThrow()
    expect(install({ suites: { r: run } })).not.toThrow()
    expect(install({ suites: { w: { run, writes: true } }, allowWriteProbes: false })).toThrow('allowWriteProbes is off')
  })

  it('accepts writes: false, with allowWriteProbes unset, off or on', () => {
    for (const allowWriteProbes of [undefined, false, true]) expect(install({ suites: { r: { run, writes: false } }, allowWriteProbes })).not.toThrow()
  })

  it.each([false, true])('runs a writes: false suite like one with writes unset: it runs, and can’t write (allowWriteProbes %s)', async (allowWriteProbes) => {
    for (const declared of [{ writes: false as const }, {}]) {
      const id = await parcel()
      let found: Finding[] = []
      let seeds = 0
      const probe = async () => (found = await runNoChangeWriteCheck(payload, [{ collection: 'parcels', identity: other, id, seed: async () => (seeds++, parcel()) }], { allowWrites: true }))
      await runSuite(payload, { ...opts, suites: { quiet: { run: probe, ...declared } }, allowWriteProbes }, 'quiet')
      expect(seeds).toBe(0)
      expect(found.length).toBeGreaterThan(0)
      expect(found.map((f) => f.status)).toEqual(found.map(() => 'not-checked'))
      expect(found[0]!.how).toContain('suite "quiet" isn\'t declared')
    }
  })

  it.each(['yes', 'no', 0, 1, null])('refuses a suite whose writes is %o', (value) => {
    expect(install({ suites: { w: { run, writes: value } }, allowWriteProbes: true })).toThrow('suite "w" has writes set to')
  })
})
