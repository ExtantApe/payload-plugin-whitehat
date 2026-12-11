import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

import { lintDirectory, lintSource, stripComments, writesContextFlags } from '../src/index.js'

const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))
const hits = (src: string) => lintSource('hook.ts', src).map((f) => `${f.check} ${f.path}`)

describe('5. static lint', () => {
  it('flags a host answer used as any truthy value, and names the line', () => {
    const src = ['export const hook = async ({ req }) => {', '  if (await options.canInvite(req)) return', '}'].join('\n')
    expect(hits(src)).toEqual(['truthy-host-answer hook.ts:2'])
  })
  it('flags a stored answer that is later tested for truth, a negation, and a ternary', () => {
    expect(hits('const ok = await options.access(req)\nif (ok) go()')).toEqual(['truthy-host-answer hook.ts:1'])
    expect(hits('const v = await opts.vetoInvite(id)\nif (!v) go()')).toEqual(['truthy-host-answer hook.ts:1'])
    expect(hits('const ok = await config.allowOutside(id)\nreturn ok ? a : b')).toEqual(['truthy-host-answer hook.ts:1'])
    expect(hits('if (!(await options.canInvite(req))) throw new Error()')).toEqual(['truthy-host-answer hook.ts:1'])
  })
  it('stays quiet when the answer is compared with exactly true, or is only in a comment', () => {
    expect(hits('if ((await options.canInvite(req)) === true) return')).toEqual([])
    expect(hits('const ok = await options.access(req)\nif (ok === true) go()')).toEqual([])
    expect(hits('// if (await options.canInvite(req)) return\n/* if (options.access(req)) */')).toEqual([])
  })
  it('flags a paginated find with req in a hook, and stays quiet with pagination: false or findByID', () => {
    const hook = (call: string) => `export const hooks = { beforeChange: [async ({ req }) => {\n  ${call}\n}] }`
    expect(hits(hook("await req.payload.find({ collection: 'x', where: w, req })"))).toEqual(['paginated-find-in-transaction hook.ts:2'])
    expect(hits(hook("await req.payload.find({ collection: 'x', where: w, req, pagination: false })"))).toEqual([])
    expect(hits(hook("await req.payload.findByID({ collection: 'x', id, req })"))).toEqual([])
    expect(hits(hook("await req.payload.find({ collection: 'x', where: w })"))).toEqual([])
  })
  it('reads helper files with no hook names in them', () => {
    expect(hits("export const first = (payload, req) => payload.find({ collection: 'x', req })")).toEqual(['paginated-find-in-transaction hook.ts:1'])
  })
  it('skips a find that follows another query in the same function, and flags one that follows a query in another function', () => {
    const after = "export const h = async ({ req }) => {\n  await req.payload.findByID({ collection: 'a', id, req })\n  await req.payload.find({ collection: 'x', limit: 1, req })\n}"
    expect(hits(after)).toEqual([])
    const other = "const a = async (req) => {\n  await req.payload.findByID({ collection: 'a', id, req })\n}\nconst b = async (req) => {\n  await req.payload.find({ collection: 'x', req })\n}"
    expect(hits(other)).toEqual(['paginated-find-in-transaction hook.ts:5'])
  })
  it('K768: flags context passed with the shared req, and stays quiet when req is isolated', () => {
    const h = (call: string, pre = '') => `${pre}export const hook = async ({ req }) => {\n  ${call}\n}`
    expect(hits(h("await req.payload.update({ collection: 'x', id, data, context: { skipHooks: true }, req })"))).toEqual(['context-on-shared-req hook.ts:2'])
    expect(hits(h("await req.payload.create({ collection: 'x', data, req: args.req, context })"))).toEqual(['context-on-shared-req hook.ts:2'])
    expect(hits(h("await req.payload.update({ collection: 'x', id, data, context: { skipHooks: true }, req: isolateObjectProperty(req, ['context']) })"))).toEqual([])
    expect(hits(h("await payload.update({ collection: 'x', id, data, context: { skipHooks: true }, req: inner })"))).toEqual([])
    expect(hits(h("await req.payload.update({ collection: 'x', id, data, req })"))).toEqual([])
    expect(hits(h("await req.payload.update({ collection: 'x', id, data, context: { skip: true } })"))).toEqual([])
    expect(hits("export const hook = async (args) => {\n  const req = isolateObjectProperty(args.req, ['context'])\n  await req.payload.update({ collection: 'x', id, data, context: { skip: true }, req })\n}")).toEqual([])
  })
  it('keeps line numbers across comments', () => {
    const s = stripComments('a\n/* one\ntwo */\nb // tail\nc')
    expect(s.split('\n')).toHaveLength(5)
    expect(s.split('\n')[3]!.trim()).toBe('b')
  })

  it('reads a folder, skips tests and node_modules, and reports one pass when clean', () => {
    const dir = mkdtempSync(join(tmpdir(), 'whitehat-lint-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'src'))
    mkdirSync(join(dir, 'node_modules'))
    writeFileSync(join(dir, 'src', 'a.ts'), 'if (await options.canInvite(req)) return\n')
    writeFileSync(join(dir, 'src', 'a.test.ts'), 'if (await options.canInvite(req)) return\n')
    writeFileSync(join(dir, 'node_modules', 'b.js'), 'if (await options.canInvite(req)) return\n')
    expect(lintDirectory(dir).map((f) => f.path)).toEqual([join('src', 'a.ts') + ':1'])
    writeFileSync(join(dir, 'src', 'a.ts'), 'if ((await options.canInvite(req)) === true) return\n')
    expect(lintDirectory(dir)).toMatchObject([{ status: 'pass', severity: 'info' }])
  })
  it('D: an Array find earlier in the function is not a Payload query', () => {
    const src = "export const h = async ({ req }) => {\n  const t = types.find((x) => x.id === 1)\n  await req.payload.find({ collection: 'x', req })\n}"
    expect(hits(src)).toEqual(['paginated-find-in-transaction hook.ts:3'])
    const q = "export const h = async ({ req }) => {\n  await req.payload.find({ collection: 'a', pagination: false, req })\n  await req.payload.find({ collection: 'x', req })\n}"
    expect(hits(q)).toEqual([])
  })
  it('E: follows spreads of local constant objects, including nested ones', () => {
    const src = "const READ = { pagination: false }\nconst list = { ...READ, depth: 0 }\nexport const h = async ({ req }) => {\n  await req.payload.find({ collection: 'x', ...list, req })\n}"
    expect(hits(src)).toEqual([])
    expect(hits("const other = { depth: 0 }\nexport const h = async ({ req }) => {\n  await req.payload.find({ collection: 'x', ...other, req })\n}")).toEqual(['paginated-find-in-transaction hook.ts:3'])
  })
  it('E: follows a spread of a constant defined in another file of the folder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'whitehat-lint-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'consts.ts'), 'export const READ = { pagination: false }\n')
    writeFileSync(join(dir, 'h.ts'), "export const h = async ({ req }) => {\n  await req.payload.find({ collection: 'x', ...READ, req })\n}\n")
    expect(lintDirectory(dir)).toMatchObject([{ status: 'pass' }])
  })
  it('low: symbolic links are never followed', () => {
    const outside = mkdtempSync(join(tmpdir(), 'whitehat-lint-out-'))
    const dir = mkdtempSync(join(tmpdir(), 'whitehat-lint-'))
    dirs.push(outside, dir)
    writeFileSync(join(outside, 'x.ts'), 'if (await options.canInvite(req)) return\n')
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n')
    symlinkSync(outside, join(dir, 'linked'))
    symlinkSync(join(outside, 'x.ts'), join(dir, 'file-link.ts'))
    expect(lintDirectory(dir)).toMatchObject([{ status: 'pass', how: expect.stringMatching(/Read 1 file;/) }])
  })
  it('low: the pass finding has a relative path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'whitehat-lint-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n')
    expect(lintDirectory(dir)[0]!.path).toBe('.')
  })
})

// K892. All fixture code here is made up.
describe('5. static lint: context-on-shared-req, nested writes and req.context assignments (K892)', () => {
  const FLAG = "export const mark = (payload, req) => payload.update({ collection: 'logs', id: 1, data: {}, context: { skipLogs: true }, req: isolateObjectProperty(req, ['context']) })\n"
  const hook = (...body: string[]) => ['export const afterChange = async ({ doc, req }) => {', ...body.map((b) => `  ${b}`), '}'].join('\n')
  const shared = (src: string) => lintSource('hook.ts', FLAG + src).filter((f) => f.check === 'context-on-shared-req').map((f) => `${f.title} ${f.path}`)
  const NESTED = 'A nested write in a hook passes the hook’s own req'
  const ASSIGN = 'Code writes to req.context directly'

  it('flags a nested write in a hook that passes the hook’s req straight through, when the plugin writes context flags', () => {
    expect(shared(hook("await req.payload.update({ collection: 'x', id: doc.id, data: { n: 1 }, req })"))).toEqual([`${NESTED} hook.ts:3`])
    expect(shared(hook("await req.payload.delete({ collection: 'x', id: doc.id, req: req })"))).toEqual([`${NESTED} hook.ts:3`])
    expect(shared("export const h = async (args) => {\n  await args.req.payload.create({ collection: 'x', data: {}, req: args.req })\n}")).toEqual([`${NESTED} hook.ts:3`])
    // Inside a callback in the hook, too.
    expect(shared(hook('await Promise.all(doc.items.map(async (item) => {', "  await req.payload.update({ collection: 'x', id: item, data: {}, req })", '}))'))).toEqual([`${NESTED} hook.ts:4`])
  })
  it('stays quiet when the plugin writes no context flags, for reads, for child requests, in endpoints and after a new req', () => {
    expect(lintSource('hook.ts', hook("await req.payload.update({ collection: 'x', id: doc.id, data: {}, req })"))).toEqual([])
    expect(shared(hook("await req.payload.update({ collection: 'x', id: doc.id, data: {}, req: childReq(req) })"))).toEqual([])
    expect(shared(hook("await req.payload.update({ collection: 'x', id: doc.id, data: {}, ...internalCall(req) })"))).toEqual([])
    expect(shared(hook("await req.payload.update({ collection: 'x', id: doc.id, data: {}, req: isolateObjectProperty(req, ['context']) })"))).toEqual([])
    expect(shared(hook("await req.payload.findByID({ collection: 'x', id: doc.id, req })", "await req.payload.count({ collection: 'x', req })"))).toEqual([])
    expect(shared("export const endpoint = { handler: async (req) => {\n  await req.payload.update({ collection: 'x', id: 1, data: {}, req })\n} }")).toEqual([])
    expect(shared("export const helper = async (payload, req) => {\n  await payload.update({ collection: 'x', id: 1, data: {}, req })\n}")).toEqual([])
    expect(shared("export const h = async (args) => {\n  const req = childReq(args.req)\n  await req.payload.update({ collection: 'x', id: 1, data: {}, req })\n}")).toEqual([])
    expect(shared("export const h = async (ctx) => {\n  await ctx.payload.delete({ collection: 'x', id: 1, req: ctx.req })\n}")).toEqual([])
    expect(shared(hook('if (doc.done) {', "  await req.payload.update({ collection: 'x', id: doc.id, data: {}, req: childReq(req) })", '}'))).toEqual([])
  })
  it('a context write in one file makes nested writes in another file count', () => {
    const dir = mkdtempSync(join(tmpdir(), 'whitehat-lint-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'flags.ts'), FLAG)
    writeFileSync(join(dir, 'hooks.ts'), hook("await req.payload.update({ collection: 'x', id: doc.id, data: {}, req })") + '\n')
    expect(lintDirectory(dir).map((f) => `${f.title} ${f.path}`)).toEqual([`${NESTED} hooks.ts:2`])
    writeFileSync(join(dir, 'flags.ts'), 'export const a = 1\n')
    expect(lintDirectory(dir)).toMatchObject([{ status: 'pass' }])
  })

  it('flags each way of writing to req.context, and marks the plugin as one that writes context flags', () => {
    const one = (line: string) => lintSource('ctx.ts', `export const h = async ({ req }) => {\n  ${line}\n}`).map((f) => `${f.title} ${f.path}`)
    for (const line of ['req.context.skipAudit = true', "req.context['k:' + id] = { notes: true }", 'req.context = { ...req.context, internal: true }', 'req.context.count += 1', 'req.context.seen ||= new Set()', 'Object.assign(req.context, { internal: true })', 'args.req.context.flag = 1']) {
      expect(one(line), line).toEqual([`${ASSIGN} ctx.ts:2`])
      expect(writesContextFlags(line), line).toBe(true)
    }
  })
  it('stays quiet for reads, comparisons, making sure the object exists, another object and a req made again', () => {
    const one = (line: string) => lintSource('ctx.ts', `export const h = async ({ req }) => {\n  ${line}\n}`)
    for (const line of ['if (req.context.skip === true) return', 'if (req.context.skip == null) return', 'if (req.context.skip !== 1) return', 'const n = req.context.count <= 3', 'req.context ??= {}', 'req.context ||= {}', 'req.context = req.context ?? {}', 'child.context.skip = true', 'const skip = req.context.skip']) {
      expect(one(line), line).toEqual([])
    }
    expect(lintSource('ctx.ts', "export const h = async ({ req: outer }) => {\n  const req = isolateObjectProperty(outer, ['context'])\n  req.context.skip = true\n}")).toEqual([])
  })

  it('a whitehat-allow comment with a reason skips a context-on-shared-req hit, and nothing else', () => {
    const allowed = '// whitehat-allow context-on-shared-req: a per-request queue our own afterChange reads'
    const src = (comment: string, line = 'req.context.queue = []') => `export const h = async ({ req }) => {\n  ${comment}\n  ${line}\n}`
    expect(lintSource('ctx.ts', src(allowed))).toEqual([])
    expect(lintSource('ctx.ts', `export const h = async ({ req }) => {\n  req.context.queue = [] ${allowed}\n}`)).toEqual([])
    // A reason is required, and the comment must name this rule.
    expect(lintSource('ctx.ts', src('// whitehat-allow context-on-shared-req'))).toHaveLength(1)
    expect(lintSource('ctx.ts', src('// whitehat-allow context-on-shared-req:'))).toHaveLength(1)
    expect(lintSource('ctx.ts', src('// whitehat-allow truthy-host-answer: not this rule'))).toHaveLength(1)
    // Two lines up is too far, and other rules can't be skipped this way.
    expect(lintSource('ctx.ts', `export const h = async ({ req }) => {\n  ${allowed}\n  const a = 1\n  req.context.queue = []\n}`)).toHaveLength(1)
    expect(lintSource('ctx.ts', `${allowed.replace('context-on-shared-req', 'truthy-host-answer')}\nif (await options.canInvite(req)) return`)).toHaveLength(1)
    // The older shape (context with the shared req) can be skipped the same way.
    expect(lintSource('ctx.ts', src(allowed, "await req.payload.update({ collection: 'x', id, data, context: { skip: true }, req })"))).toEqual([])
  })
  it('the whitehat-allow comment counts only on the hit’s own line, or on the line above when that line is only a comment', () => {
    const allowed = '// whitehat-allow context-on-shared-req: a per-request queue our own afterChange reads'
    const one = (lines: string[]) => lintSource('ctx.ts', ['export const h = async ({ req }) => {', ...lines.map((l) => `  ${l}`), '}'].join('\n'))
    expect(one([`/* ${allowed.slice(3)} */`, 'req.context.queue = []'])).toEqual([])
    // Code before the comment on the line above: the comment belongs to that line, not the hit.
    expect(one([`req.context.a = 1 ${allowed}`, 'req.context.b = 2'])).toHaveLength(1)
    // The phrase in a string, not a comment, skips nothing.
    expect(one([`req.context.note = '${allowed.slice(3)}'`])).toHaveLength(1)
  })

  it('flags writes through a hook’s context argument and through context taken from req, and they turn rule 3b on', () => {
    const titles = (src: string) => lintSource('ctx.ts', src).map((f) => `${f.title} ${f.path}`)
    for (const src of [
      'export const h = async ({ doc, context }) => {\n  context.flag = true\n}',
      'export const h = async ({ context, req }: Args) => {\n  if (doc) {\n    context[KEY] = 1\n  }\n}',
      'export const h = async ({ req }) => {\n  const { context } = req\n  context.x = true\n}',
      'export const h = async (args) => {\n  const { context, user } = args.req\n  Object.assign(context, { x: true })\n}',
      'export const h = async ({ req }) => {\n  const context = req.context\n  context.count += 1\n}',
    ]) {
      const line = src.split('\n').findIndex((l) => /context(\.|\[|,\s*\{)/.test(l) && !/const|=>/.test(l)) + 1
      expect(titles(src), src).toEqual([`${ASSIGN} ctx.ts:${line}`])
      expect(writesContextFlags(src), src).toBe(true)
    }
    // Such a write alone is enough for nested writes that pass the hook's req to count (rule 3b).
    const both = "export const h = async ({ doc, req, context }) => {\n  context.skipAudit = true\n  await req.payload.update({ collection: 'x', id: doc.id, data: {}, req })\n}"
    expect(titles(both)).toEqual([`${NESTED} ctx.ts:3`, `${ASSIGN} ctx.ts:2`])
  })
  it('stays quiet for a context that isn’t the request’s', () => {
    for (const src of [
      'export const h = async ({ doc, context }) => {\n  if (context.flag === true) return\n  const n = context.count <= 3\n}',
      'export const h = async ({ doc, context: ctx }) => {\n  const context = {}\n  context.flag = true\n}',
      'export const build = (context) => {\n  context.flag = true\n}',
      'export const h = async ({ req }) => {\n  const context = makeContext()\n  context.flag = true\n}',
      'export const h = async ({ req }) => {\n  const { context } = options\n  context.flag = true\n}',
      'export const h = async ({ doc }) => {\n  other.context.flag = true\n}',
      'export const h = async ({ doc, context }) => {\n  context = { fresh: true }\n}',
    ]) {
      expect(lintSource('ctx.ts', src), src).toEqual([])
      expect(writesContextFlags(src), src).toBe(false)
    }
  })

  it.each([
    ['double-quoted string', '"', 1],
    ['single-quoted string', "'", 1],
    ['template literal', '`', 1],
    ['line comment', '//', 0],
    ['block comment', '/*', 0],
  ] as const)('recognizes the skip marker in a %s', (_, delimiter, count) => {
    const marker = 'whitehat-allow context-on-shared-req: used by the next hook'
    const line = delimiter === '//'
      ? `req.context.flag = true // ${marker}`
      : delimiter === '/*'
        ? `req.context.flag = true /* ${marker} */`
        : `req.context.flag = ${delimiter}// ${marker}${delimiter}`
    expect(lintSource('ctx.ts', line)).toHaveLength(count)
  })

  it('ignores a skip marker in a nested template and accepts a real comment in an interpolation', () => {
    const marker = 'whitehat-allow context-on-shared-req: used by the next hook'
    expect(lintSource('ctx.ts', 'req.context.flag = `${`// ' + marker + '`}`')).toHaveLength(1)
    expect(lintSource('ctx.ts', 'req.context.flag = `${true /* ' + marker + ' */}`')).toHaveLength(0)
  })

  it.each([
    ['context from args', 'const { context } = args', 'context.x = 1', true],
    ['context nested under args.req', 'const { req: { context } } = args', 'context.x = 1', true],
    ['delete', 'const { context } = req', 'delete context.x', true],
    ['increment', 'const { context } = req', 'context.count++', true],
    ['decrement', 'const { context } = req', 'context.count--', true],
    ['compound assignment', 'const { context } = args', 'context.count += 1', true],
    ['nested member write', 'const { context } = req', 'context.a.b = 1', true],
    ['read', 'const { context } = args', 'return context.x', false],
    ['unrelated local', 'const { context } = options', 'context.a.b = 1', false],
  ] as const)('checks context binding and mutation for %s', (name, binding, statement, flagged) => {
    const signature = name === 'unrelated local' ? 'function build(options)' : 'function hook(args, req)'
    const src = `${signature} {\n  ${binding}\n  ${statement}\n}`
    const found = lintSource('ctx.ts', src)
    if (flagged) expect(found).toMatchObject([{ check: 'context-on-shared-req', title: ASSIGN, path: 'ctx.ts:3' }])
    else expect(found).toEqual([])
    expect(writesContextFlags(src)).toBe(flagged)
  })

  it('a long run of spaces after req.context finishes fast', () => {
    for (const tail of [';', '.x;', '= 1']) {
      const src = `export const h = async ({ req }) => {\n  req.context${' '.repeat(50_000)}${tail}\n}`
      const t = performance.now()
      lintSource('ctx.ts', src)
      writesContextFlags(src)
      expect(performance.now() - t, tail).toBeLessThan(500)
    }
  })
  it('a req reassigned far above, outside any function with req, doesn’t hide a write to req.context', () => {
    const src = `req = childReq(base)\n${'const filler = 1\n'.repeat(400)}req.context.flag = true\n`
    expect(lintSource('ctx.ts', src).map((f) => f.title)).toEqual([ASSIGN])
  })

  it('lintDirectory says how many hits were skipped by comment, and where', () => {
    const dir = mkdtempSync(join(tmpdir(), 'whitehat-lint-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'q.ts'), 'export const h = async ({ req }) => {\n  // whitehat-allow context-on-shared-req: a per-request queue\n  req.context.queue = []\n}\n')
    expect(lintDirectory(dir)).toMatchObject([{ status: 'pass', how: expect.stringMatching(/nothing to flag\. 1 context-on-shared-req hit was skipped by a whitehat-allow comment: q\.ts:3\./) }])
    writeFileSync(join(dir, 'r.ts'), 'if (await options.canInvite(req)) return\n')
    expect(lintDirectory(dir).map((f) => `${f.status} ${f.check}`)).toEqual(['fail truthy-host-answer', 'pass plugin-source-lint'])
  })
})
