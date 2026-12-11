import type { Payload } from 'payload'
import { expect, it } from 'vitest'

import { runUrlSchemeCheck } from '../src/index.js'
import { leftBehindNote } from '../src/records.js'

it('reports unconfirmed clean-up when the read after deleting a create probe row throws', async () => {
  const existing = { id: 'existing', website: 'https://example.invalid' }
  const rows = new Map([[existing.id, existing]])
  const made = new Set<string>()
  const createRows = new Set<string>()
  const events = new Map<string, string[]>()
  const record = (id: string, event: string) => events.set(id, [...(events.get(id) ?? []), event])
  const payload = {
    collections: { links: { config: { flattenedFields: [{ name: 'website', type: 'text' }] } } },
    config: {},
    find: async () => ({ docs: [...rows.values()] }),
    create: async ({ data, overrideAccess }: { data: { website: string }; overrideAccess: boolean }) => {
      const id = `made-${made.size + 1}`
      made.add(id)
      if (!overrideAccess) createRows.add(id)
      const row = { ...data, id }
      rows.set(id, row)
      return row
    },
    update: async () => ({ docs: [], errors: [] }),
    db: { findOne: async ({ where }: { where: { id: { equals: string } } }) => rows.get(where.id.equals) },
    findByID: async ({ id, context }: { id: string; context?: { whitehatCleanup?: boolean } }) => {
      const row = rows.get(id) ?? null
      if (context?.whitehatCleanup && createRows.has(id)) {
        record(id, row ? 'found' : 'read failed')
        if (!row) throw new Error('confirmation read failed')
      }
      return row
    },
    delete: async ({ id }: { id: string }) => {
      expect(made.has(id)).toBe(true)
      const row = rows.get(id)
      rows.delete(id)
      record(id, 'deleted')
      return row
    },
  } as unknown as Payload

  try {
    const out = await runUrlSchemeCheck(payload, [{ collection: 'links', identity: { role: 'editor', user: null } }], {
      allowWrites: true, rest: false, graphql: false,
    })
    expect(createRows.size).toBeGreaterThan(0)
    expect([...rows.values()]).toEqual([existing])
    for (const id of createRows) {
      expect(events.get(id)).toEqual(['found', 'deleted', 'read failed'])
    }
    const cleanup = out.filter((f) => f.path === 'links · clean-up')
    expect(cleanup).toMatchObject([{ status: 'not-checked', how: expect.stringContaining('Clean-up could not be confirmed') }])
    for (const id of createRows) expect(cleanup[0]!.how).toContain(id)
  } finally {
    for (const id of made) rows.delete(id)
  }
})

it('warns that rows left behind may hold the canary value', () => {
  const [finding] = leftBehindNote('unsafe-url-scheme', 'links', 'editor', new Set(['made-up-row']))
  expect(finding).toMatchObject({
    status: 'not-checked',
    how: expect.stringContaining('These rows may hold the canary value.'),
  })
  expect(finding!.how).toContain('made-up-row')
})
