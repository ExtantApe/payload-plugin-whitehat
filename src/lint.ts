import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import type { Finding } from './index.js'

/**
 * A small static lint for two mistakes that reviews keep finding in plugin code. It reads source text, flags
 * places, and never edits anything. It is a heuristic: a hit says "look here", and a clean run is not proof.
 *
 * 1. A host's answer used as if any truthy value meant yes (`if (await options.canX(...))`). Only an exact
 *    `=== true` should count: an object, a string or 1 is not a yes.
 * 2. A paginated `payload.find` that passes `req`, without `pagination: false`, as the first query in its function.
 *    Payload runs the find and its count at once on the same Mongo session, and as a transaction's first
 *    query that fails with NoSuchTransaction. `findByID`, `pagination: false` and a find that follows another
 *    query in the same function are skipped. It reads every source file, since helpers are called from hooks.
 * 3. `context-on-shared-req`, three shapes of one mistake: a context flag landing on the request every later
 *    operation shares, so a skip flag meant for one internal write switches the plugin's hooks off for the rest
 *    of the request (and for the caller, and for a bulk update's other documents).
 *    a. A Payload local API call that passes both `context` and the shared `req`. Payload merges that context
 *       into `req.context`. A `req` made with `isolateObjectProperty(req, ['context'])`, in the call or assigned
 *       to `req` earlier in the file, is skipped.
 *    b. In a plugin that writes context flags anywhere (3a's `context`, or 3c), a nested local API write inside a
 *       hook that passes the hook's own `req` straight through (`req`, `req: req`, `req: args.req`) instead of a
 *       child request (`req: childReq(req)`, `...internalCall(req)`, `isolateObjectProperty`). A hook is a function
 *       that takes `req` from a destructured argument (`({ doc, req }) => {...}`), or a call that reads `args.req` or `hookArgs.req`.
 *       Reads are skipped (they keep false hits down), and so is a function that takes `req` as its own parameter
 *       (an endpoint or a helper) or that assigns a new `req` before the call.
 *    c. An assignment to `req.context.x`, `req.context[...]` or `req.context` itself, compound ones included, and
 *       `Object.assign(req.context, ...)`. Not after `req` was assigned again earlier in the same function. The same
 *       writes through a hook's destructured `context` argument, or a `context` taken from `req`, count as well.
 *    A hit is skipped when a comment on its own line, or a line directly above that holds only a comment, says
 *    `whitehat-allow context-on-shared-req: <why>`. The reason is required; lintDirectory's pass finding counts the
 *    skipped hits, and lintSource doesn't list them.
 *
 * Limits: `req` is known only by that name, a Payload instance only as `payload`, and a hook's argument object only
 * as `args` or `hookArgs`.
 */

/** Blanks comments and keeps every newline, so line numbers stay right. */
export function stripComments(src: string): string {
  return scanComments(src).code
}

/** Keep quoted text intact and retain comment positions for the allow rule. */
function scanComments(src: string): { code: string; comments: string } {
  const code: string[] = []
  const comments: string[] = []
  const blank = (text: string) => text.replace(/[^\r\n]/g, ' ')
  const token = /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|\/\*[\s\S]*?\*\/|(?<!\\)\/\/[^\r\n]*/y
  let at = 0
  let end = 0

  function scanTemplate(): void {
    while (at < src.length) {
      const char = src[at++]
      if (char === '`') return
      if (char === '\\') at++
      if (char === '$' && src[at] === '{') {
        at++
        scanCode(true)
      }
    }
  }

  function scanCode(inTemplate: boolean): void {
    let braces = 0
    while (at < src.length) {
      const char = src[at++]
      if (inTemplate && char === '}') {
        if (braces === 0) return
        braces--
      }
      if (inTemplate && char === '{') braces++
      if (char === '`') scanTemplate()
      if (char !== '/' && char !== '"' && char !== "'") continue
      token.lastIndex = at - 1
      const hit = token.exec(src)
      if (!hit) continue
      at = token.lastIndex
      if (char !== '/') continue
      const before = src.slice(end, hit.index)
      code.push(before, blank(hit[0]))
      comments.push(blank(before), hit[0])
      end = at
    }
  }

  scanCode(false)
  code.push(src.slice(end))
  comments.push(blank(src.slice(end)))
  return { code: code.join(''), comments: comments.join('') }
}

/** Where the function around `index` starts: the nearest unmatched `{` before it. */
function enclosingStart(src: string, index: number): number {
  let depth = 0
  for (let i = index - 1; i >= 0; i--) {
    const c = src[i]
    if (c === '}') depth++
    else if (c === '{') {
      if (depth === 0) return i
      depth--
    }
  }
  return 0
}

const lineOf = (src: string, index: number) => src.slice(0, index).split('\n').length

/** Names that read like a host decision: access, veto, allow, can…, is…Allowed, guard, authorize, permit. */
const HOOK = String.raw`(?:[A-Za-z_$][\w$]*\??\.)+(?:access\w*|veto\w*|allow\w*|authori[sz]e\w*|permit\w*|can[A-Z]\w*|is\w*Allowed|guard\w*|\w*Access|\w*Veto)`
const CALL = String.raw`(?:await\s+)?${HOOK}\s*\??\.?\(`

function balanced(src: string, open: number): string {
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (c === '(' || c === '{' || c === '[') depth++
    else if (c === ')' || c === '}' || c === ']') {
      depth--
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  return src.slice(open)
}

/** Local constant objects (`const READ = { pagination: false }`), by name, so a spread can be followed. */
export function collectObjects(src: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?=\{)/g)) map.set(m[1]!, balanced(src, m.index! + m[0].length))
  return map
}

/** Whether the call, or an object spread into it, sets `pagination: false`. */
function paginationOff(text: string, objects: Map<string, string>, seen = new Set<string>()): boolean {
  if (/pagination\s*:\s*false/.test(text)) return true
  for (const m of text.matchAll(/\.\.\.\s*([A-Za-z_$][\w$]*)\b(?!\s*[.(\[])/g)) {
    const name = m[1]!
    if (seen.has(name)) continue
    seen.add(name)
    const body = objects.get(name)
    if (body && paginationOff(body, objects, seen)) return true
  }
  return false
}

/** Whether a Payload call that carries `req` comes before `end` in the function. An Array `.find` doesn't carry it. */
function earlierQuery(src: string, start: number, end: number): boolean {
  const before = src.slice(start, end)
  for (const m of before.matchAll(/\.(?:find|findByID|findOne|count|create|update|delete|findGlobal|updateGlobal)\s*\(/g)) {
    if (/\breq\b/.test(balanced(src, start + m.index! + m[0].length - 1))) return true
  }
  return false
}

/**
 * The parameters of the function whose body opens at `open`: a single name (`req => {`) or the text between the
 * round brackets. Null when the brace isn't a function body (a block after if or for, an object, a class).
 */
function paramsAt(src: string, open: number): { single: boolean; text: string } | null {
  const before = src.slice(Math.max(0, open - 300), open)
  const single = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*=>\s*$/.exec(before)
  if (single) return { single: true, text: single[1]! }
  const close = /\)\s*(?::\s*[^=(){};]*?)?(?:=>)?\s*$/.exec(before)
  if (!close) return null
  const end = open - before.length + close.index
  let depth = 0
  let start = -1
  for (let i = end; i >= 0; i--) {
    if (src[i] === ')') depth++
    else if (src[i] === '(') {
      depth--
      if (depth === 0) {
        start = i
        break
      }
    }
  }
  if (start < 0 || /\b(?:if|for|while|switch|catch|with)\s*$/.test(src.slice(Math.max(0, start - 12), start))) return null
  return { single: false, text: src.slice(start + 1, end) }
}

/** Each brace that opens a block around `index`, nearest first, up to 60. */
function* bracesAround(src: string, index: number): Generator<number> {
  let at = index
  for (let n = 0; n < 60; n++) {
    const open = enclosingStart(src, at)
    if (open <= 0 && src[0] !== '{') return
    yield open
    at = open
  }
}

/** How far back the `req` reassignment scan reaches when no function with `req` is found around a hit. */
const REASSIGN_WINDOW = 2000

/**
 * Where the function that holds `index` starts, and whether it is a hook (see rule 3b). Walks out through braces that
 * are blocks, objects or callbacks without `req`. With no function that takes `req`, `body` is a fixed window
 * back, so the reassignment scan doesn't read the whole file.
 */
function enclosingFunction(src: string, index: number): { body: number; hook: boolean } {
  for (const open of bracesAround(src, index)) {
    const p = paramsAt(src, open)
    if (!p) continue
    if (p.single) {
      if (p.text === 'req') return { body: open, hook: false }
    } else {
      if (/^\s*\{[\s\S]*\breq\b[\s\S]*\}/.test(p.text)) return { body: open, hook: true }
      if (/\breq\b/.test(p.text)) return { body: open, hook: false }
    }
  }
  return { body: Math.max(0, index - REASSIGN_WINDOW), hook: false }
}

/** `req` given a new value (`req = childReq(req)`, `const req = isolateObjectProperty(...)`) between `from` and `to`. */
const reassigned = (src: string, from: number, to: number) => /(?:^|[^\w$.])req\s*=(?![=>])\s*[\w$.]+\s*\(/.test(src.slice(from, to))

/** `context` taken as a plain name in an object pattern's own text: `{ doc, context }`, `{ context = {} }`. */
const takesContext = (pattern: string) => /(?:^|[{,])\s*context\s*(?:[,}=]|$)/.test(pattern)
/** Destructuring from a request or the hook arguments, or reading req.context directly. */
const CONTEXT_FROM_REQ = /\b(?:const|let|var)\s*(?:\{([^{}]*)\}\s*=\s*(?:(?:[\w$]+\s*\.\s*)*req|args|hookArgs)\b(?!\s*\.\s*[\w$])|context\s*=\s*(?:[\w$]+\s*\.\s*)*req\s*\.\s*context\b|\{[^{}]*\breq\s*:\s*\{([^{}]*)\}[^{}]*\}\s*=\s*(?:args|hookArgs)\b(?!\s*\.\s*[\w$]))/g
/** Any other binding named `context`: `const context = ...`, or a pattern that takes it from something else. */
const OTHER_CONTEXT = /\b(?:const|let|var)\s*(?:context\b|\{[^{}]*(?:^|[{,])\s*context\s*[,}=][^{}]*\}\s*=)/

/**
 * Whether a bare `context` at `index` is the request's own `req.context`: taken from a hook's argument
 * (`async ({ doc, context }) => {...}`), or from a `req` in the same function or one around it. A parameter or
 * binding called `context` that comes from elsewhere stops the walk.
 */
function sharedContext(src: string, index: number): boolean {
  for (const open of bracesAround(src, index)) {
    const body = src.slice(open, index)
    for (const m of hitsOf(body, CONTEXT_FROM_REQ)) {
      if (enclosingStart(src, open + m.index!) !== open) continue
      const pattern = m[1] ?? m[2]
      if (pattern === undefined || takesContext(pattern)) return true
    }
    if (OTHER_CONTEXT.test(body)) return false
    const p = paramsAt(src, open)
    if (!p) continue
    if (p.single) {
      if (p.text === 'context') return false
    } else if (/^\s*\{/.test(p.text) && takesContext(p.text.trim().replace(/^\{|\}$/g, '').replace(/\{[^{}]*\}/g, ''))) return true
    else if (/\bcontext\b/.test(p.text)) return false
  }
  return false
}

const SHARED_REQ = /[{,]\s*req\s*(?:[,}]|:\s*(?:[\w$]+\.)*req\b(?!\s*[.(]))/
const CONTEXT_KEY = /[{,]\s*context\s*[:,}]/
const LOCAL_CALL = /\.(?:find|findByID|findOne|count|create|update|delete|duplicate|findGlobal|updateGlobal|findVersions|restoreVersion)\s*\(/g
const LOCAL_WRITE = /\bpayload\s*\.\s*(?:create|update|delete|duplicate|updateGlobal|restoreVersion|restoreGlobalVersion)\s*\(/g
const MEMBER = String.raw`\s*(?:\.\s*[A-Za-z_$][\w$]*|\[[^\]\n]*\])`
const ASSIGN = String.raw`(?:\|\||&&|\?\?|\*\*|>>>|<<|>>|[-+*/%&|^])?=(?![=>])`
const CHANGE = String.raw`[^\S\r\n]*(?:\+\+|--)`
const reqContext = String.raw`\breq\.context\b`
const bareContext = String.raw`(?<![\w$.])context\b`
const CONTEXT_ASSIGN = new RegExp(String.raw`${reqContext}(?:${MEMBER})*(?:\s*${ASSIGN}|${CHANGE})|\bdelete\s+${reqContext}(?:${MEMBER})+|\bObject\.assign\s*\(\s*(?:[\w$]+\.)*req\.context\b`, 'g')
/** A write to a plain `context` name's flags (`context.x = ...`, `Object.assign(context, ...)`); counted only when `sharedContext` says it is req.context. */
const BARE_CONTEXT_ASSIGN = new RegExp(String.raw`${bareContext}(?:${MEMBER})+(?:\s*${ASSIGN}|${CHANGE})|\bdelete\s+${bareContext}(?:${MEMBER})+|\bObject\.assign\s*\(\s*context\b(?!\s*\.)`, 'g')
/** Making sure the object exists (`req.context = req.context ?? {}`, `req.context ||= {}`) changes no flag. */
const ENSURE_ONLY = /^req\.context\s*(?:(?:\|\||\?\?)=\s*\{\s*\}|=\s*req\.context\s*(?:\|\||\?\?)\s*\{\s*\})/
/** The skip comment, in a comment on the hit's own line. */
const ALLOW = /(?:\/\/|\/\*).*?whitehat-allow\s+context-on-shared-req\s*:\s*\S.{2,}/
/** A line that holds nothing but a comment. */
const COMMENT_ONLY = /^\s*(?:\/\/.*|\/\*.*\*\/\s*)$/

/** Every match of a global pattern in `text`, in order (a plain exec loop). */
function hitsOf(text: string, pattern: RegExp): RegExpExecArray[] {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  const out: RegExpExecArray[] = []
  for (let found = re.exec(text); found; found = re.exec(text)) {
    out.push(found)
    if (found[0] === '') re.lastIndex++
  }
  return out
}

/** Whether code writes context flags: a local API call with `context`, or a write to `req.context` (rule 3). */
export function writesContextFlags(source: string): boolean {
  const src = stripComments(source)
  for (const hit of hitsOf(src, LOCAL_CALL)) if (CONTEXT_KEY.test(balanced(src, hit.index! + hit[0].length - 1))) return true
  for (const hit of hitsOf(src, CONTEXT_ASSIGN)) if (!ENSURE_ONLY.test(src.slice(hit.index!, hit.index! + 60))) return true
  for (const hit of hitsOf(src, BARE_CONTEXT_ASSIGN)) if (sharedContext(src, hit.index!)) return true
  return false
}

type LintResult = { findings: Finding[]; suppressed: string[] }

function lintFile(path: string, source: string, shared: Map<string, string>, writesContext: boolean): LintResult {
  const { code: src, comments } = scanComments(source)
  const commentLines = comments.split('\n')
  const codeLines = src.split('\n')
  const objects = new Map([...shared, ...collectObjects(src)])
  const out: Finding[] = []
  const suppressed: string[] = []
  const add = (check: string, title: string, index: number, how: string) => {
    const line = lineOf(src, index)
    const own = commentLines[line - 1]
    const above = commentLines[line - 2]?.trim()
    if (check === 'context-on-shared-req' && ((own !== undefined && ALLOW.test(own)) || (above !== undefined && !codeLines[line - 2]?.trim() && COMMENT_ONLY.test(above) && ALLOW.test(above)))) {
      suppressed.push(`${path}:${line}`)
      return
    }
    out.push({ check, title, severity: 'medium', status: 'fail', role: 'code', path: `${path}:${line}`, how, reproduce: `Open ${path} at line ${line}.` })
  }

  // 1a. Used directly in a condition: if (await opts.canX(...)), !opts.canX(...), canX(...) ? a : b, && and ||.
  const direct = new RegExp(String.raw`(?:\bif\s*\(\s*!?\s*|\bwhile\s*\(\s*!?\s*|[(!]\s*|[&|]{2}\s*)(${CALL})`, 'g')
  for (const hit of hitsOf(src, direct)) {
    const open = hit.index! + hit[0].length - 1
    const call = balanced(src, open)
    const after = src.slice(open + call.length, open + call.length + 12)
    if (/^\s*(===|!==|==|!=)/.test(after)) continue
    if (/^\)\s*(===|!==)/.test(after)) continue
    add('truthy-host-answer', 'A host answer counts as yes for any truthy value', hit.index!, 'The host hook’s answer is used as a condition. Compare it with === true so an object, a string or 1 isn’t read as yes.')
  }
  // 1b. Stored, then used as a truth value.
  const stored = new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*${CALL}`, 'g')
  for (const hit of hitsOf(src, stored)) {
    const name = hit[1]!
    const rest = src.slice(hit.index! + hit[0].length)
    const use = new RegExp(String.raw`(?:\bif\s*\(\s*!?\s*${name}\s*[)&|]|!\s*${name}\b(?!\s*[=.])|\b${name}\s*\?\s|\bBoolean\(\s*${name}\s*\)|[&|]{2}\s*${name}\b(?!\s*[=.]))`)
    const u = use.exec(rest)
    if (u && !new RegExp(String.raw`\b${name}\s*(===|!==)`).test(rest)) add('truthy-host-answer', 'A host answer counts as yes for any truthy value', hit.index!, `${name} holds a host hook’s answer and is used as a condition. Compare it with === true.`)
  }

  // 2. A paginated find with req, as the first query of its function. It runs in any file, since helpers are
  // called from hooks. A find that follows another query in the same function isn't the first one in a
  // transaction, so it's skipped. It doesn't follow calls into other functions.
  for (const hit of hitsOf(src, /\.find\s*\(/g)) {
    const call = balanced(src, hit.index! + hit[0].length - 1)
    if (!/\breq\b/.test(call)) continue
    if (paginationOff(call, objects)) continue
    if (earlierQuery(src, enclosingStart(src, hit.index!), hit.index!)) continue
    add('paginated-find-in-transaction', 'A paginated find with req may be a transaction’s first query', hit.index!, 'payload.find runs its query and its count at once; as the first query on a transaction’s one Mongo session that throws NoSuchTransaction. Add pagination: false, or use a single query. (Heuristic: it can’t see whether a transaction is open, or what called this function.)')
  }

  // 3a. context with the shared req. Payload's createLocalReq merges the call's context into req.context.
  const ALLOW_HINT = ' If sharing is meant, say why in a comment on the line above: // whitehat-allow context-on-shared-req: <why>.'
  for (const hit of hitsOf(src, LOCAL_CALL)) {
    const call = balanced(src, hit.index! + hit[0].length - 1)
    if (!CONTEXT_KEY.test(call)) continue
    if (!SHARED_REQ.test(call)) continue
    if (/isolateObjectProperty/.test(call)) continue
    if (/\breq\s*=\s*isolateObjectProperty\s*\(/.test(src.slice(0, hit.index!))) continue
    add('context-on-shared-req', 'A local API call sets context on the shared req', hit.index!, `Passing context with req merges it into req.context, and it stays there for every later operation on the request, so a skip flag meant for this call turns hooks off for the rest of it. Pass req: isolateObjectProperty(req, ['context']) instead. (Heuristic: it can’t tell whether the request is used again.)${ALLOW_HINT}`)
  }
  // 3b. A nested write in a hook that hands on the hook's own req, in a plugin that writes context flags.
  if (writesContext) {
    for (const hit of hitsOf(src, LOCAL_WRITE)) {
      const call = balanced(src, hit.index! + hit[0].length - 1)
      if (CONTEXT_KEY.test(call) || !SHARED_REQ.test(call) || /isolateObjectProperty/.test(call)) continue
      // `req: args.req` reads a hook's own argument object. Other `x.req` shapes (a helper's ctx) aren't assumed to be one.
      const fromArgs = /[{,]\s*req\s*:\s*(?:args|hookArgs)\.req\b/.test(call)
      const fn = enclosingFunction(src, hit.index!)
      if (!fn.hook && !fromArgs) continue
      if (reassigned(src, fn.body, hit.index!)) continue
      add('context-on-shared-req', 'A nested write in a hook passes the hook’s own req', hit.index!, `This plugin writes context flags, and this call hands the hook’s req straight to a nested write, so the two operations share one req.context: a flag set for one is seen by the other and stays after it. Pass a child request, such as req: isolateObjectProperty(req, ['context']) or a helper that makes one. (Heuristic: it reads one function at a time.)${ALLOW_HINT}`)
    }
  }
  // 3c. Writing to req.context directly.
  for (const hit of hitsOf(src, CONTEXT_ASSIGN)) {
    if (ENSURE_ONLY.test(src.slice(hit.index!, hit.index! + 60))) continue
    if (reassigned(src, enclosingFunction(src, hit.index!).body, hit.index!)) continue
    add('context-on-shared-req', 'Code writes to req.context directly', hit.index!, `req.context belongs to the whole request: a flag written here stays on for every later operation on it, the caller’s and a bulk update’s other documents included. Set it on a child request (isolateObjectProperty(req, ['context'])), or pass it as context on a call that has its own req.${ALLOW_HINT}`)
  }
  // 3c, through a plain name: a hook's context argument, or context taken from req, is req.context itself.
  for (const hit of hitsOf(src, BARE_CONTEXT_ASSIGN)) {
    if (!sharedContext(src, hit.index!)) continue
    add('context-on-shared-req', 'Code writes to req.context directly', hit.index!, `This context is the request’s own req.context (a hook’s context argument, or context taken from req), so a flag written here stays on for every later operation on the request, the caller’s and a bulk update’s other documents included. Set it on a child request (isolateObjectProperty(req, ['context'])), or pass it as context on a call that has its own req.${ALLOW_HINT}`)
  }
  return { findings: out, suppressed }
}

/**
 * Lints one file's text. `writesContext` says whether the plugin writes context flags anywhere (rule 3b); it
 * defaults to this file alone, and `lintDirectory` works it out across the folder.
 */
export function lintSource(path: string, source: string, shared: Map<string, string> = new Map(), options: { writesContext?: boolean } = {}): Finding[] {
  return lintFile(path, source, shared, options.writesContext ?? writesContextFlags(source)).findings
}

/** Lints every .ts, .tsx, .js, .mjs file under `dir` (skipping node_modules, dist and test folders, and symbolic links, which are never followed). Returns one pass finding when clean, and not-checked when it read no source files. */
export function lintDirectory(dir: string): Finding[] {
  const files: string[] = []
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (['node_modules', 'dist', '.git', 'test', 'tests', '__tests__'].includes(name)) continue
      const p = join(d, name)
      const st = lstatSync(p)
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) walk(p)
      else if (st.isFile() && /\.(tsx?|mjs|js)$/.test(name) && !/\.(test|spec|d)\.[tj]s$/.test(name)) files.push(p)
    }
  }
  walk(dir)
  const texts = files.map((f) => [f, readFileSync(f, 'utf8')] as const)
  // A constant imported from another file is followed only when its name is used once across the folder.
  const counts = new Map<string, number>()
  const shared = new Map<string, string>()
  for (const [, t] of texts) for (const [k, v] of collectObjects(stripComments(t))) (counts.set(k, (counts.get(k) ?? 0) + 1), shared.set(k, v))
  for (const [k, n] of counts) if (n > 1) shared.delete(k)
  if (!files.length) return [{ check: 'plugin-source-lint', title: 'Plugin source lint', severity: 'info', status: 'not-checked', role: 'code', path: '.', how: 'Read 0 source files, so nothing was checked. Point the lint at the folder that holds the plugin’s source.' }]
  const writesContext = texts.some(([, t]) => writesContextFlags(t))
  const results = texts.map(([f, t]) => lintFile(relative(dir, f), t, shared, writesContext))
  const found = results.flatMap((r) => r.findings)
  const suppressed = results.flatMap((r) => r.suppressed)
  const skipped = suppressed.length ? ` ${suppressed.length} context-on-shared-req hit${suppressed.length === 1 ? ' was' : 's were'} skipped by a whitehat-allow comment: ${suppressed.join(', ')}.` : ''
  if (!found.length) return [{ check: 'plugin-source-lint', title: 'Plugin source lint', severity: 'info', status: 'pass', role: 'code', path: '.', how: `Read ${files.length} file${files.length === 1 ? '' : 's'}; nothing to flag.${skipped}` }]
  return skipped ? [...found, { check: 'plugin-source-lint', title: 'Plugin source lint', severity: 'info', status: 'pass', role: 'code', path: '.', how: skipped.trim() }] : found
}
