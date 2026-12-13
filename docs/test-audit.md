# Test audit

Newest first.

## 2026-12-11 (PR 10 re-review)

The suite now has 2207 cases (`npx vitest run`), 17 of them new. Baseline runs reproduced 13 failures across the new cases. Four cases protect existing behavior for real comments, reads, and an unrelated local variable. The clean-up test runs the URL check against a fixture that keeps rows in memory and throws on the read after delete. It checks the operation order and the reported row IDs. A separate test pins the canary warning.

TypeScript passed and the whole suite passed, MongoDB suites included.

## 2026-12-08 (K892, unsafe link schemes and more of context-on-shared-req)

| Promise | Tests |
| --- | --- |
| `urlProblem` flags every canary with the default schemes, leaves safe links alone, lets an allowed scheme through, and never allows a user name before the host | `test/urls.test.ts` "flags every canary", "lets an allowed scheme through" |
| Without `allowWrites` the check writes nothing; a scripting scheme, a list without http or https, or a scheme that isn't lowercase is a config error | the same, "refuses to run", "throws a config error" |
| A plugin that stores anything fails every canary on every path (Local create, update and bulk update; REST create, update and bulk update; GraphQL create and update), for a top-level field and one inside a group | the same, "a plugin that stores anything" |
| A validation refusal passes on all 8 paths; a quiet null passes | the same, "refuses unsafe links", "quietly stores null" |
| A check for `javascript:` only, and a trim that leaves `javascript:x`, fail with what was stored; a value hidden in storage but handed back on read fails as read back | the same, "only looks for", "changes but leaves unsafe", "handed back on read" |
| `allowSchemes` drops the mailto: and tel: canaries and nothing else | the same, "allowSchemes stops planting" |
| A path where a safe control link can't be stored is not checked, never a pass; REST and GraphQL without a function are not checked, and say nothing when left out with `false` | the same, "can’t be stored", "reports REST and GraphQL as not checked" |
| Link fields are found by name and label, inside groups; named fields of any type are probed; a field name with a typo, a collection without link fields and a missing collection are not checked | the same, "finds link fields", "no link fields" |
| Every run deletes the rows it made (the row count is the same before and after each run) | every run in `test/urls.test.ts`, through its `run` helper |
| The lint flags a nested write in a hook that passes the hook's `req` when the plugin writes context flags, in a callback inside the hook, through `args.req`, and across files | `test/lint.test.ts` "flags a nested write", "a context write in one file" |
| It stays quiet for a plugin with no context writes, reads, child requests (`childReq(req)`, `...internalCall(req)`, `isolateObjectProperty`), endpoints, helpers, a new `req` and a `ctx.req` | the same, "stays quiet when the plugin writes no context flags" |
| It flags each way of writing `req.context`, and skips reads, comparisons and making sure the object exists | the same, "flags each way", "stays quiet for reads" |
| A `whitehat-allow context-on-shared-req: <why>` comment skips only that rule, needs a reason and must sit on the line or the one above; `lintDirectory` lists skipped hits | the same, "a whitehat-allow comment", "lintDirectory says how many" |

| Review fixes: the mixed-case, control-character, newline and backslash canaries fail a filter that strips whitespace and refuses only lowercase schemes and two forward slashes | `test/urls.test.ts` "refuses only lowercase schemes" |
| Only each update's own row and the row a create answered with are deleted; other rows that appear during a create or an update are judged, listed as left-behind and left in place | the same, "rows a hook makes during a write" |
| Named tabs are followed; link-like fields in arrays, blocks, many-valued and localized fields (a localized group too), found or named in `fields`, are not checked | the same, "follows named tabs" |
| Writes through a hook's `context` argument or `context` taken from `req` are flagged and turn rule 3b on; other `context` names stay quiet | `test/lint.test.ts` "a hook’s context argument", "a context that isn’t the request’s" |
| The skip comment counts only on the hit's own line or a comment-only line above, and never inside a string | the same, "counts only on the hit’s own line" |
| A long run of spaces after `req.context` finishes fast; a `req` reassigned far above, outside any function with `req`, doesn't hide a hit | the same, "finishes fast", "reassigned far above" |

- Review fixes: each of the 8 new tests fails on the code before the fix (the old regex took about 3.7 seconds on 50,000 spaces).
- On the previous source the new URL tests fail (the function doesn't exist), and 5 of the 7 new lint tests fail; the other 2 check that nothing new is flagged, which holds on both.
- False hits: the lint ran over copies of 41 plugins' `src` taken from each repo's `origin/main` into a temporary folder. It added 12 hits to the 17 the earlier lint already gave. Two look like real places to fix: printify `prices.ts:164` and roadmap `collections.ts:187` (a nested write in a hook passing the hook's `req`, in plugins that set skip flags). Seven share `req.context` on purpose and want a `whitehat-allow` comment: audit-trail `index.ts:291`, sample-kits `internal.ts:151`, organizations `organizations.ts:338` (per-request state kept on `req.context`), masq `endpoints.ts:162` (an endpoint marking its own request), and organizations `organizations.ts:352`, `:389` and `members.ts:429` (nested writes that must keep the same `req`, since the plugin marks internal writes in a WeakMap keyed on it). Three are low-risk false hits: polyglot `requests.ts:45` and `review.ts:107`, and signup `collections.ts:193` (nested deletes in after-hooks of plugins that set flags elsewhere). A first version also flagged watchlist `covers.ts:284` through `ctx.req`; only `args.req` and `hookArgs.req` now count as a hook's own argument.
- Gaps skipped: REST and GraphQL over a real HTTP server (Payload's own handler and resolvers run in process), SQL adapters, localized fields and fields in arrays or blocks (the check reports them not checked and the docs say so), and expression-bodied hooks without braces in the lint.

## 2026-11-28 (K891, only the rows a check made itself are deleted)

| Promise | Tests |
| --- | --- |
| The record Payload's own duplicate returns is deleted, in the existence check and in a duplicate check, also when the ids can't be listed afterwards; a row a hook made beside it is listed and kept | `test/records.test.ts` "only the rows the check made itself are deleted", "rows added while a check runs" (B1) |
| Rows from a wrapped or hand-built operation, from hooks during Whitehat's own operations, reads and updates, and from your own `duplicate` function are listed by id and kept | the same, "only the rows the check made itself are deleted" |
| A run with rows a hook added during a check's read or update resolves nothing by absence | `test/writeGate.test.ts` "a run with a check that couldn’t run" |
| Ids that can't be listed around a read, an update or an operation give not-checked | `test/records.test.ts` "rows added while a check runs" |
| A suite's `writes: false` is accepted and behaves like unset | `test/writeGate.test.ts` "the plugin options about writing" |

- On the source before this change, 26 tests in the two changed files fail: 19 new ones and 7 earlier ones updated here. Two new ones pass on both, because they cover behaviour that stays: the existence check still deletes its own copy when the ids can't be listed afterwards, and a listing that fails before the read runs no operation.
- Gaps skipped: two writers at the same moment (a hook's row stands in for another writer's), SQL adapters, other Payload versions, the retest endpoint in a real admin.

## 2026-11-28 (K891, alerts after a partial run, and rows made during a check)

This closes the two open gaps in the entry below it.

| Promise | Tests |
| --- | --- |
| A run with any not-checked finding resolves nothing by absence: a suite run undeclared or with `allowWrites` off, retest and its endpoint, one refused target among several, a mixed suite, and recording directly (A1 to A5) | `test/writeGate.test.ts` "a run with a check that couldn’t run", `test/alerts.test.ts` "resolving by absence needs every finding judged" |
| A full run of passes and fails still resolves what it no longer reports, and a pass still resolves its own alert in a partial run (A6, A7); `swept` says which happened | `test/alerts.test.ts` |
| A refused field-copy check reports at the same paths as a run, and a target with no fields still gets a finding (X3) | `test/writeGate.test.ts` |
| Whitehat's own duplicate is deleted (B1). Rows from a caller's operations or writes are listed by id and left in place (B2, B3), and nothing is listed without them (B4) | `test/records.test.ts` "rows added while a check runs" |
| Ids that can't be listed around an operation give not-checked, and the operation doesn't run if the first listing fails | the same |
| A target that can't be listed stops only itself (X1); a row still there after a delete is reported (X2) | the same |

- On the source before this change, 13 of the new tests fail. A6, A7, B4, X1, X2 and the refused field-copy target with no fields pass on both. A1 to A5 fail there with the `swept` expectations removed. The id-listing and `swept` tests cover behaviour that is new here.
- Left open: a suite that catches a check's error and returns fewer findings, or a target removed from a suite's setup, still looks like a full run. The README tells suites to return every finding.
- Gaps skipped: SQL adapters, other Payload versions, the retest endpoint in a real admin.

## 2026-11-28 (K891, writes need an explicit yes)

| Promise | Tests |
| --- | --- |
| Each of the five write checks refuses anything but `allowWrites: true`, with no seed, no database call and no changed row, and still fails a vulnerable fixture with it | `test/writeGate.test.ts` "writes need an explicit yes" |
| A suite that doesn't declare writes can't write through Whitehat's write checks; a declared one can; the refusal ends with the suite | `test/writeGate.test.ts` "inside a site suite" |
| `allowWriteProbes` and `writes` accept only real yes or no values | `test/writeGate.test.ts` "the plugin options about writing" |
| Clean-up deletes what a check created, keeps what was there before, runs after a throw, reports leftovers by id only, and a collection that can't be listed gets no writes | `test/records.test.ts` "clean-up", `test/review.test.ts` section 3 |
| A message or refusal that may describe the record isn't passed | `test/records.test.ts` "7. a message or refusal" |
| Trashed records are read with trash on; the create-rules check seeds once | `test/records.test.ts` |
| The README's automated count and the write-check examples match | `test/docs.test.ts` |

- On the source before this change, 38 of the 48 new tests fail. The other 10 are controls that hold on both: the five vulnerable fixtures, a declared suite running, a call outside a suite, the accepted option values, Payload's own refusal, and a stranger on a trashed record.
- Gap, closed in the next entry: a refused suite leaves its open alerts as they are.
- Gap, open: records made by a caller's own `writes` or `operations`, or by a duplicate in the existence check, aren't tracked or deleted. The docs say so.
- Gaps skipped: SQL adapters, drafts, localized and upload collections.

## 2026-11-27 (K891, record checks)

Suite: 151 plus 35 new tests (186, `npx vitest run`), in `test/records.test.ts`.

- Covered, no-change writes: fails on an update rule wider than the read rule (empty, bulk and same-value updates) and on own writes that put record values in a JSON or text response, a header or a refusal's data; reports never print the values. Passes on refusals and answers with no record. Not-checked for unplaceable content, no return value, non-plain data, server and unknown errors, a readable or missing record and no targets.
- Covered, existence answers: fails on a difference in error, message, data, status or header. Passes alike refusals and answers that echo only their own id, and Payload's read and delete behind a query rule. Not-checked for changing answers, unknown and database errors, non-plain data, ids or identities that don't fit, no operations or targets, and a record an earlier operation removed with no seed.
- The access lookup in `payloadIdOperations` is only asserted to run and be compared.
- Covered, duplicating: both checks fail on the unguarded setup and pass on a guarded one or with duplication off; a copy written before a throw still fails; a copy function's answer is read too. Each setup that can't prove anything is not-checked.
- Gaps skipped: SQL adapters, real route handlers, localized, upload, draft and trash collections, text ids at runtime, and the database-error path of the no-change check (an unknown error, covered).

## 2026-11-27 (K891, lint fixes)

Suite: 134 plus 17 new tests (151, `npx vitest run`).

- Covered in `test/lintShapes.test.ts`: a folder with no source files (also one holding only tests, type declarations and `node_modules`) is not-checked, and a clean folder with source passes. Code that only looks safe is still flagged: a method named like a host hook is flagged on the plugin's own class, after a bracket, `defineProperty` or `Object.assign` reassignment, and with a same-named type from another import; a paged find is flagged in a GET endpoint, inside a callback given `req`, beside a spread over `method`, and with a brace in a string before a write.
- Covered in `test/lintCiExample.test.ts`, which runs the CI example's code as the docs print it: allowed hits pass; it fails on a hit with no entry, one identical hit too many, an entry that matches nothing, a different file, rule or line text, a blank reason, and a run that read no files.
- Gaps skipped: the example inside another repo's Vitest setup. An allow entry doesn't pin the lines around the flagged one, and the docs say so.

## 2026-11-27 (K891): a floor no host answer may widen

Suite: 129 plus 5 new tests (134, `npx vitest run`).

- **Covered.** With `mayWiden: []`, a fixture floor that holds against every host answer passes (`true`, `{}` and null checked by name). Broken variants that open on an exact true, on a truthy answer and on null each fail. The default `mayWiden` passes the exact-true variant, which is why a floor needs the empty list. Two temporary breaks were tried and undone: a checker that always lets `true` widen failed two of the new tests, and a fixed fixture that opens on `true` failed the passing one.
- **Gaps.** No real plugin's floor is probed here; each plugin repo does that in its own tests. The copyable lint test in `docs/review-checks.md` was run once by hand against a folder with findings, an empty folder and a clean folder; it isn't part of this suite.
- **Skipped.** The other host answers against each broken variant, since the all-answers pass test and the three failing variants cover them.

## 2026-11-24 (round 18): no toStringTag read

Suite: 123 plus 1 new test (124, `npx vitest run`). The new test fails on 6a46540.

- **Covered.** An own or inherited `Symbol.toStringTag` getter on an error with no message, on a nested cause and on an array never runs through `isRefusal`, `isValidationError`, `isDatabaseError` and `isTransactionError`; the `{ status: 500 }` probe is not a refusal.
- **Gaps.** Real driver errors on a live server and the three host plugins' own throws belong elsewhere.
- **Skipped.** `statusOf` and the other callers go through these four, so they are not tested separately.

## 2026-11-24 (round 17): one descriptor-only snapshot

Suite: 121 plus 2 new tests (123, `npx vitest run`). Both fail on 31f1b8f.

- **Covered.** For each of `code`, `codeName`, `errmsg` and `errorLabels`, an inherited getter that sets status 500, swaps `data` or adds `originalError` is never run and the error is unknown, on the marker and the bare path. A label or `codeName` object with its own `toString` is never converted.
- **Gaps.** Real driver errors on a live server and the three host plugins' own throws belong elsewhere.
- **Skipped.** The default `guardRefusal` and the host-rule, back-door and difference-probe checks all call `isRefusal`, so they are not tested separately.

## 2026-11-24 (round 16): stack read first

Suite: round 15's 120 plus 1 new test (121). Added late; the round 16 entry was missing.

- **Covered.** A `stack` getter that adds `originalError` (own key or `setPrototypeOf`) makes the marker and the bare error unknown. A `stack` accessor that gives text is accepted, one that gives anything else is not.
- **Gaps found by review.** Inherited getters on `code`, `codeName`, `errmsg` and `errorLabels` still ran after the checks. Closed in round 17.
- **Skipped.** Nothing new.

## 2026-11-24 (round 15): nothing from the prototype chain

Suite: round 14's 116 plus 4 new tests (`npx vitest run`).

- **Covered.** An inherited `status` or `statusCode` (data property or class getter) beside an own 403 is unknown on the bare and marker paths. An inherited `data`, `cause`, `errors`, `originalError`, `errorResponse`, `writeErrors` or `result` holding a driver error is unknown. An inherited `message` getter, a non-text inherited `name` and a Proxy prototype are unknown. A subclass and an inherited text name and message still pass. A `stack` accessor that gives text passes and one that gives an object does not.
- **Gaps.** The three host plugins' own throws belong in those repos.
- **Skipped.** Nothing new.

## 2026-11-24 (round 14): values in the allow-list, conflicting statuses

Suite: 116 tests after (`npx vitest run`). Round 12 and 13 entries below stay as written; round 13's `TransactionsRequired` class tests were removed in round 13.

- **Covered.** A driver error (a Mongo-shaped and a pg-shaped one) inside `isOperational`, `isPublic`, `stack`, `statusCode`, `message` or `name` is not a refusal on the bare path at 401, 403 and 404 and on the marker path; so is one in `data`, `data.errors` or `data.inner` on the bare path. Wrong primitive types in each of those keys are not refusals. Plain values and a `data` of plain values still pass. `status` beside a different `statusCode` (both orders, and on the marker) and a `status` or `statusCode` getter are unknown. A test comment that said 401 and 404 are refusals whatever `data` says was corrected.
- **Gaps.** The three host plugins' own throws belong in those repos.
- **Skipped.** Nothing new.

## 2026-11-24 (round 13): the settled marker, the own-key allow-list, the option type

Suite: 114 tests after (`npx vitest run`; real Payload 3.92 and in-memory MongoDB). The fixture now throws the marker through Payload's `APIError`, so the transactions checks run it end to end.

- **Covered.** The marker is a refusal only as a 403 `status` held as a plain own number: no status, 500, '403', 403.5, 403n, [403], NaN, a getter and an inherited status are not. `data` must be a plain `{ refusal: 'transactions-required' }`: a class, Proxy, array, null-prototype object, Map, extra key, `errors` key, inherited `refusal`, symbol key, getter and a wrong value or case are not. A cause or errors beside the marker, any other own key, a symbol key, an inherited `errors` and a Proxy of the error are not. The marker on a ValidationError (by name and by Payload's class) and on Mongo-shaped errors (name, code with codeName, labels, a transaction name) is not. The bare 401, 403 and 404 path fails on an unlisted nested key, a lying Map or Set subclass, a Proxy array, a deep nested error, a function and a symbol key, at each of the three statuses. Real Forbidden, NotFound, AuthenticationError, LockedAuth and UnverifiedEmail are bare refusals (documented). A wrong-typed `refusal` option is a config error.
- **Gaps.** The three host plugins' own throws belong in those repos.
- **Skipped.** The `TransactionsRequired` class tests went with the class.

## 2026-11-24 (round 12): the marker, bare statuses, and no text rules

Suite: 107 tests after (`npx vitest run`; real Payload 3.92 and in-memory MongoDB). The round 4 to 11 tests that probed text wording were removed with the rules they tested (the sentence splitter, cue words, driver deny-list and name list).

- **Covered.** The `TransactionsRequired` marker passes, with any message and also as a copy carrying `data.refusal`; a wrong `data.refusal` does not. A bare 401, 403 and 404 pass by `status` and `statusCode`. Sixteen made-up driver and refusal texts (as a plain Error, a string, a bare object, under a 403 as `cause`, as a string cause and in an `errors` list, and a refusal sentence followed by driver text) are not refusals. Forbidden, UnauthorizedError, NotFound and APIError at ten other statuses are not refusals. Non-integer statuses ('403', 403n, [403], 403.5, NaN, a `valueOf` object) are not. A 403 with a nested `cause`, `originalError`, `errorResponse` or `writeErrors` is not. A driver error with a 403 is not. Throwing getters on `cause`, `errors`, `name`, `code`, `codeName`, `status` and `data`, and a cycle, read as not a refusal and do not crash. The transactions check passes on the marker and on a bare 403, is not-checked on every text, and a custom `refusal` never rescues a driver error. Bulk entries with only a message are not-checked, and with a status they pass.
- **Gaps.** The organizations, positions and sharing plugins need their own one-line throw; their tests belong in those repos.
- **Skipped.** Real driver messages on a live server: the rule no longer reads text, so wording has nothing left to test. The one real WriteConflict test still runs.

## 2026-11-24 (round 10): driver text under a refusal, containers, APIError band, hostile status

Suite: 128 tests before, 132 after (`npx vitest run`; real Payload 3.92 and in-memory MongoDB).

- **Covered.** Twelve made-up driver texts nested under a 403 or an `APIError` 403 (in `cause`, `originalError`, `reason`, `errors`) are not-checked; a nested refusal message still passes. Driver errors inside a Map (value and key), Set, keyed object, array-like, nested arrays, `reason`, `response`, `extensions.exception` and `errInfo.details` are found, and a cycle through a Map ends. APIError at 402, 408, 409, 410, 429, 451, 499 and 403.5 is not-checked; 401, 403 and 404 pass. A throwing `status` getter and a throwing `role` do not crash the difference probe, and role, user id, operation id and title are each read once. All four new cases fail on the old code.
- **Skipped.** Real driver errors on a live server: shaped made-up errors cover the walk, and the live WriteConflict case from earlier rounds still runs.

## 2026-11-23 (round 9): walk limits, APIError status, more driver text, hostile properties

Suite: 123 tests before, 128 after (`npx vitest run`, run twice; real Payload 3.92 and in-memory MongoDB).

- **Covered.** A driver error just past the depth limit under a 403 is not-checked (7, 8, 9 and 30 links), a cycle still ends and passes a plain refusal. APIError at 500, 200, 503, 400 and with no status is not-checked; 401, 403, 404, 409 and 429 pass. Eleven driver texts are database messages, also under a broad pattern; "has transactions off" with a 403 still passes. Driver errors hidden in writeErrors, writeConcernError, errInfo, errorResponse, extensions, result and err are found. Throwing getters (message, status, cause, a nested code, a hostile proxy) give not-checked. All five new cases and the two updated ones fail on the old code; in case 3, "Cannot call abortTransaction twice", the read preference text and "Given transaction number" were already caught, the rest fail there.
- **Skipped.** A node cap: the walk is linear with a visited set, and the existing 250,000 entry test keeps passing.

## 2026-11-23 (refusal rule): bare messages, structural driver text, nested errors

Suite: 116 tests before, 123 after (`npx vitest run`, run twice; real Payload 3.92 and in-memory MongoDB).

- **Covered.** A long made-up TransactionTooOld text (lsid, txnNumber), "Cannot call abortTransaction twice", the primary read preference text, the timeoutMS withTransaction text, ClientSession, committed, lifetime and ended-session wording are never a refusal by default or under `/transaction|session/`, with or without a 403, in both modes. Codes 72 and 117 (with and without a `codeName`, and as an `errmsg` reply) are database errors. A bare plain-Error message is not-checked by default; a 403, an APIError or the caller's own pattern make "has transactions off" a refusal. `originalError` is walked. An `errors` array of 250,000 entries finishes and a database entry at its end is found. All seven new cases fail on the old code.
- **Updated.** The fixture plugin and two older tests now refuse with a 403, since a bare message no longer counts.
- **Skipped.** Real driver errors for codes 72, 117 and 225 on a live server (not triggerable on demand).

## 2026-11-23 (round 6): driver wording, strict default refusal, cycles

Suite: 109 tests before, 116 after (`npx vitest run`, run twice; real Payload 3.92 and in-memory MongoDB).

- **Covered.** TransactionTooOld wording, "No transaction started", "Transaction already in progress" and the commit/abort order errors are database messages; code 225 and TransactionTooOld in `errorResponse` count; the default refusal in both modes no longer passes those or "Transaction failed"; plugin refusals ("needs database transactions, and they are off", "Use a replica set", 403 "Unknown status.") still pass; a self-referential `errors` array (and a shared-node graph) finishes fast and a database error behind a cycle is still found; `errorResponse` `codeName` and `errorLabels` are read; the button label has no trailing period. Five of the seven new cases fail on the old code (the cycle case does not finish there); the other two guard ordinary refusals and the label.
- **Skipped.** A real double commit or old transaction on a live server (not triggerable on demand).

## 2026-11-23 (round 5): one list of driver words, and nested messages

Suite: 103 tests before, 109 after (`npx vitest run`, run twice; real Payload 3.92 and in-memory MongoDB).

- **Covered.** Real driver message text (in-progress transactions, expired sessions, multi-document transaction) as a plain Error with only a message: never a refusal under a custom `isRefusal` in the server back-door check (bulk and single), the response-difference probe and the host-rule check; the transactions check with `/./` and a predicate, in both modes and at start-up. A driver message in a nested `cause`, `errorResponse` or `errors` entry is a database error on every path. A nested ordinary refusal still passes and a 50-deep chain terminates. `goAhead` also rejects raw 0 and '' alone and mixed with allowed names. Five of the six new cases fail on the old code; the sixth guards ordinary refusals.
- **Updated.** The two word lists merged into one; the `goAhead` rejection test gained raw values.
- **Skipped.** A real expired session on a live server (not triggerable on demand).

## 2026-11-23 (round 4): custom refusal predicates and the veto go-ahead list

Suite: 93 tests before, 103 after (`npx vitest run`, run twice; real Payload 3.92 and in-memory MongoDB).

- **Covered.** A custom `isRefusal` (a regex on "transaction", a predicate that accepts everything) never makes a database error a refusal: killed-session, aborted-transaction, interrupted-operation, write-conflict and NoSuchTransaction wording in bulk update and delete entries and in single-document errors; driver-shaped errors with fields; the response-difference probe, the host-rule check and the transactions check with the same message-only error; standard "not allowed" text next to a database phrase is not-checked; ordinary refusal text ("Members only", "Use a replica set") still passes under a custom predicate; the message words do not match unrelated text. `goAhead` rejects `true`, `throw`, `{}`, 0, where, function, a non-list and a mix, before any option runs; null, undefined, false and an empty list are accepted; a documented `false` is allowed by contract and says so. Eight of the ten new cases fail on the old code.
- **Updated.** Two older tests expected a custom predicate to turn a NoSuchTransaction message into a pass; they now expect not-checked. The old `goAhead` test used `zero` and `empty-string`, which are no longer allowed.
- **Skipped.** A real killed session mid-update on a live server (hard to trigger on demand; the bulk and single-document cases use payloads that answer with the driver's message text, and the real WriteConflict test from round 3 covers the fields).

## 2026-11-23 (round 3): fail-closed fixes

Suite: 84 tests before, 93 after (`npx vitest run`, run twice; real Payload 3.92 and in-memory MongoDB).

- **Covered.** Errors shaped like the driver's (codeName, code, errorLabels, plain message, and a `cause`) are never refusals, at start-up and at the write, even with a custom pattern that matches the message; a real WriteConflict raised by two overlapping transactions on the in-memory replica set; validation errors (400, 422, ValidationError) are not-checked in all four checks; veto mode for every answer (strict default, a loose variant that fails on 0, an empty string, false and a throw, a true-only variant that fails on nine answers, and `goAhead`); a silent field lock passes, a typo in `data` or a value equal to the seeded one is not-checked, a plugin with no lock fails; a delete that leaves the row and a create that leaves no row pass; bulk refusal wording (standard message, status on the entry, custom message, validation entry, custom `isRefusal`); symbolic links skipped by the lint.
- **Cleanup.** `closeAll` destroys every instance, then stops Mongo with cleanup and force even when a destroy throws, and the test fails if either step reports a problem. Checked after a run under a private temp folder: no `mongo-mem` folder, no mongod process, no new Docker volume.
- **Skipped.** A silent lock on delete (the fixture can't make a delete quietly do nothing); NoSuchTransaction from a live server (hard to trigger on demand; the shaped objects and the real WriteConflict share the same fields); a grant-time veto probe has no counterpart in this repo, since the veto check takes the caller's own `attempt`.

## 2026-11-23: review-finding checks

Suite: 38 tests before, 74 after (`npx vitest run`; `review.test.ts` on real Payload 3.92 and in-memory MongoDB, `lint.test.ts` on text).

- **Promise and test.** Each check has a quiet case on a fixed variant and a firing case on a broken one. Response difference: same refusal passes; a message that says why, an event row only one identity leaves, a different status, shape or allowed-versus-refused each fire; ids and dates are masked; two server errors and equal roles are not checked. Transactions: ignored fires, refusing at start-up or at the write passes, transactions on or an unrelated error is not checked (uses an instance booted with `transactionOptions: false`). Back doors: bulk hole, access-only rule under `overrideAccess`, and a hook that needs a transaction each fire only their own probes; `holdsForServerCode` off skips the override probes. Host rules: truthy test fires on `{}`, a throw and a narrow where; `mayWiden` changes the result; the option is put back. Lint: truthy use, stored answer, negation, ternary, paginated find; quiet on `=== true`, `pagination: false`, `findByID`, comments and files without hooks; folder walk skips tests and node_modules.
- **Added after review (same day).** Value-only differences (1 against 0, true against false, a count read afterwards); crashed probes in every check (a plain error for one or both identities, NoSuchTransaction in a hook, a wrong slug, Mongo's own transaction messages, a throwing `beginTransaction`) are not-checked and never pass; server-code bulk commits, a create with `disableTransaction` and `overrideAccess` fire on the matching broken variants; `null-after-start` fires for a start-up-only guard and passes for a per-request guard; veto mode (true and a throw must refuse); the extra host answers; lint of helper files and of a find after another query.
- **Skipped.** REST and GraphQL variants of the probes (callers can pass their own `run`); Payload internals; the formatting of `how` text beyond the parts a test matches.
- **Clean-up.** Every Payload instance is destroyed and the Mongo server stopped in `afterAll`; the folder test removes its own temp folder.

## 2026-11-11: only an exact `true` from `access`

Suite: 36 tests before, 38 after (`npx vitest run`; `alerts.test.ts` on real Payload 3.92 and in-memory MongoDB with made-up alerts and users).

- **The change.** `hasAccess` in `src/alerts.ts`: signed in, and `access(req)` answered exactly `true`; a throw or rejection is `false`. The alerts collection's read and update and the retest endpoint use it, so the site's answer never reaches Payload as access.
- **Tests.** "refuses reads, snoozes and retests with 403 for anything but true…": `1`, `'yes'`, `{}`, a query-shaped object, a throw and a rejection each get 403 on find, findByID, a snooze and the retest endpoint, no suite runs and the alert is unchanged. "lets an exact true read every alert, and refuses someone not signed in even then".
- **Mutation checks.** 5, each a Python string replace restored byte for byte (SHA-256 checked); all 5 fail the suite: truthy passing; errors rethrown; the sign-in check dropped; the old pass-through in the collection's access; the old truthy check in the retest endpoint.
- **Skipped.** No default to test: `access` is required and there's no fallback, so the "member of a second auth collection under the default" case doesn't apply; the site's own rule decides who that is. The "Retest selected" button only calls the endpoint and has no access decision of its own.

## 2026-11-10: 0.2.0

28 tests: `access.test.ts` (5), `credentials.test.ts` (4), `checks.test.ts` (10), `alerts.test.ts` (9, real Payload 3.92 and in-memory MongoDB).

| Promise | Test |
| --- | --- |
| Headers, cookie flags, CORS, open redirects, GraphQL introspection, admin indexing: pass and fail cases | checks: one test each |
| A check whose request fails is "not checked", never passed | checks: "a check whose request fails…" |
| Secrets in bundles and scripts in user text are found without copying them | checks: "client secrets…", "user-written content…" |
| SVG and unrestricted uploads flagged | checks: "uploads…" |
| One alert per finding; updated on re-run; resolved on pass; plain passes not stored | alerts: "opens one alert per finding…" |
| A throwing suite is recorded "not checked" | alerts: "a suite that throws…" |
| Critical alerts reported once | alerts: "tells someone about a new critical alert once…" |
| Bulk snooze over a selection holds through later runs; reason, future end and 90-day limit enforced | alerts: "bulk snooze" (2) |
| No access, no alerts; edits change only the snooze | alerts: "people without access…" |
| Retest runs only the selected alerts' suites; endpoint refuses without access or a selection | alerts: "retest a selection" (2) |

Checked outside the tests: the admin list, Retest selected (with its result kept across the reload) and a bulk snooze sent the way bulk Edit sends it, in a real Payload admin on a local copy of a site with made-up findings. This also found that Payload hid the snooze refusals ("Something went wrong"); they now show the reason. axe on the list found issues only in Payload's own list markup.

Gaps: dependency advisories (planned); GraphQL depth and complexity (planned); the admin's bulk Edit drawer was opened but driven by the request, not by clicks.

## 2026-11-09: first audit (0.1.0)

| Promise | Tests (`test/access.test.ts`) |
| --- | --- |
| Catches a private related record's id in a public read (regression) | "catches the private-parent read leak…" |
| Catches a refusal that reveals what it protects (regression) | "catches the loop answer in a refusal…" |
| Fails writes that should be refused | "fails a write that should have been refused" |
| Never reports an unchecked path as passed | "never reports something it couldn’t check…" |
| Ranks failures by severity; plain report with reproduction steps | "puts failures first, worst first…" |
| Untrusted credentials: a gate that trusts a cookie's presence is caught (regression: the maintenance gate, medium); a verifying gate passes; a forged role cookie revealing data is high; forged tokens look real; failures are "not checked" | `test/credentials.test.ts` |

- Gaps skipped: `payloadReadPaths` against a real Payload (it only calls the Local API with the viewer's access; covered when a site runs it in its own tests).
- Planned checks in `CHECKLIST.md` get tests as they're automated.

## 2026-11-25 (K768)

- Covered: `runContextLeakCheck` fails on a leaky afterChange hook in a 2-note bulk update and names the key (not the probe), passes when the hook isolates `req` or is off, honors `ignore`, reports a removed key, and is not-checked when the operation throws (`test/review.test.ts` section 6). Lint rule `context-on-shared-req`: seven cases, flagged and quiet (`test/lint.test.ts`).
- Gaps skipped: nested context objects changed in place below the first level (the check compares one level deep, and says so in the docs).

## 2026-12-13: authCollection

`forgedCredentials` gained an `authCollection` option so the forged tokens name the site's own login collection.

**Gap added:** a credentials test checks the collection claim by default and when set.

**Skipped:** how a real site's auth reacts to the claim.
