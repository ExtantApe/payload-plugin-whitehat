# Review-finding checks

Runtime checks and a small source lint for classes of bug that matter in Payload plugins. They are plain functions a plugin repo runs in its own Vitest suite or CI against a Payload instance. Like the rest of Whitehat they report and never fix, and findings carry a severity. The probes do write: they try to create, change and delete rows in the collections you name, and an update or delete that gets through isn't undone, so run them on a throwaway database with made-up users and records (the in-memory MongoDB the plugin's own tests use is the usual choice) and give them a `seed`.

`runServerBackDoorCheck` and the checks in sections 7 to 10 write by themselves. Each one refuses to run, and makes no database call, unless its options include `allowWrites: true`. Inside a site suite the suite must also be declared `{ run, writes: true }`, with `allowWriteProbes: true`. The other checks only run the callbacks you give them, and Whitehat can't stop those callbacks from writing.

When one of the writing checks finishes with a target, even after an error, it deletes the records it made itself: the ids your `seed` returned, and the record each of its own creates, its create probes and Payload's own duplicate returned. In the existence check, Payload's duplicate counts when it comes from `payloadIdOperations` unchanged, for the same Payload and collection. It never deletes a record that was there when it started. In the checks in sections 7 to 9, rows that appear in the checked collection during a check and that the check didn't make itself (from your writes, operations, hooks or other writers) are listed by id in a `left-behind` finding and never deleted. Rows added to other collections aren't seen. Rows that appear at other moments, such as while your `seed` runs, during the create-rules check's two test creates, while a check reads the stored record, or during clean-up aren't listed, and they aren't deleted either. `runServerBackDoorCheck` doesn't list other rows. Your delete hooks, `afterDelete` included, run during clean-up. A record it can't delete is listed by id in an extra `clean-up` finding.

A probe counts something as refused only when it sees a refusal (`isRefusal`): the marker (see below), or an error whose `status` is exactly the integer 401, 403 or 404 with nothing nested in it. Everything else is `not-checked`: a message, a name such as Forbidden or NotFound at another status, a validation error (400, 422), a database error, a wrong collection slug. A check that cannot judge never reports a pass. Pass your own `isRefusal` where a site refuses some other way.

```ts
import { runContextLeakCheck, runHostRuleCheck, runResponseDifferenceProbe, runServerBackDoorCheck, runTransactionCheck, runUrlSchemeCheck, lintDirectory, formatReport } from '@extantape/payload-plugin-whitehat'
```

Turn findings into a test failure with `expect(findings.filter((f) => f.status !== 'pass')).toEqual([])`, and print `formatReport(findings)` to see them. `not-checked` should fail the suite too: a probe that couldn't run proves nothing.

## 1. `runResponseDifferenceProbe`

Runs each operation as two identities that differ in one property, for example one refused by a host veto hook and one that simply isn't allowed. Only a refusal (the marker, or a bare 401, 403 or 404) counts as refused: a validation error, a database error and any other crash are `not-checked`, so a typo in a probe's data can't turn a hole into a pass. Flags any difference the caller can see: whether it was allowed, the refusal's message, the status, the shape and the values of what came back (a count of 1 against 0, a flag true against false), or what changed in the state `observe` reads (rows created, history, events). If the two answers differ, the answer is an oracle.

```ts
await runResponseDifferenceProbe({
  identities: [vetoed, notAllowed], // { role, user } each, with different roles
  operations: [{
    id: 'invite',
    title: 'Inviting someone',
    run: (who) => payload.create({ collection: 'invites', data: { target: who.user.id }, user: actor, overrideAccess: false }),
    observe: async () => (await payload.count({ collection: 'invite-events', overrideAccess: true })).totalDocs,
  }],
})
```

Each identity's own user id, other ids, dates and long numbers are masked before comparing. Pass `mask` for anything else that is meant to differ. Run it for writes (create, update, invite-style) and for reads. If either identity gets an error that isn't a refusal, even the same crash for both, the operation is `not-checked`.

## 2. `runTransactionCheck`

Two modes. In the default `off-at-start` mode, `start` boots the instance with transactions off (the Mongo adapter with `transactionOptions: false`, so `beginTransaction` answers null). The plugin must refuse to start, or `write` (a write the plugin protects with a transaction) must be refused. A write that goes through is the finding.

A start-up check can't see a per-request guard. With `mode: 'null-after-start'`, `start` boots a normal instance and the check makes `beginTransaction` answer null for the write only (and puts it back afterwards). A plugin that checked once at start-up, or that reads `req.transactionID` without awaiting it, passes start-up and fails here. Run both modes.

**Start-up guards in a host plugin.** Throw the marker from the guard. A plugin throws it itself and never imports whitehat: `new APIError('This change needs a transaction, so it wasn’t made.', 403, { refusal: 'transactions-required' })`. Whitehat trusts that shape and nothing a message says. A bare 401, 403 or 404 also counts. Anything else, a plain Error, an `APIError` left at its default 500, or a 403 that wraps another error, is `not-checked`, because driver and wrapper faults are plain text too.

A refusal is exactly one of two things.

1. **The marker.** `status` is 403 as a plain own number (not a getter). `data` is a plain object whose prototype is `Object.prototype` and whose own keys are exactly `['refusal']`, with `refusal === 'transactions-required'`. `cause` is absent or is `data` itself (Payload 3.92's `APIError` sets `cause: data`). There is no `errors`. The error's own keys are only `message`, `stack`, `name`, `status`, `statusCode`, `data`, `isPublic`, `isOperational`, and `cause` when it is `data`. A class instance, Proxy, array, null-prototype object, extra or inherited key, symbol key or getter in `data` is not the marker, and a 403 whose `data` carries a `refusal` key in any other shape is not a refusal at all. The marker on a validation error or a driver error (a `Mongo...` name, `codeName`, `errorLabels`, a server `errmsg` with a `code`) is not a refusal either.
2. **A bare 401, 403 or 404.** `status` or `statusCode` is an integer 401, 403 or 404 held as a plain own number, and the error's own keys come only from the same list, with the value types above (without `cause` unless it is `data`, and `data` absent, null or a plain object of plain values without a `refusal` key). Any other own key, such as `errors`, `cause` with a value, `originalError`, `details` or a Symbol key, could hide a nested error, so the answer is unknown and not a refusal; a Proxy is not read at all. Nothing is judged by a message or a name. Forbidden, UnauthorizedError and NotFound at any other status are not refusals, and neither is a text that says "needs a transaction". A status counts only as a real integer: the string `'403'`, `403n`, `[403]` and an object with a `valueOf` are not one. An unreadable property or a cycle reads as unknown.

**NotFound and the auth errors count as refusals.** Payload's `NotFound` (404), `AuthenticationError` and `LockedAuth` (401, 403) and `UnverifiedEmail` (403) are bare 401, 403 or 404 errors, so they count like `Forbidden`. A missing target (a wrong id or slug that answers 404) therefore makes the host-rule baseline read as refused, and a probe that points at a record that doesn't exist reads as refused for the same reason. Check that the target exists (a `seed`) before trusting a pass. This has been true since the first rounds and is recorded here so it isn't a surprise.

A custom `refusal` or `isRefusal` function is the caller's own rule, but a database error is tested first and is never rescued by it. It must be a function: any other type (a RegExp, a string) is a config error and throws, instead of turning results into not-checked. Any other error, transactions that turn out to be on, or a `beginTransaction` that throws, is `not-checked`.

**Round 18 (2026-11-24, Simon's review of round 17).** An error with no message no longer gets its text from `Object.prototype.toString`, which reads `Symbol.toStringTag` through an ordinary lookup and so ran an own or inherited accessor. The text is empty instead. No verdict used that text. The only getter that runs is still V8's `stack`.

**Round 17 (2026-11-24, Simon's review of round 16).** An error is read once, from property descriptors only (own, then down the prototype chain), and every check judges that snapshot and never touches the live error again. The only getter that runs is V8's `stack`, read first. Any other accessor, or a Proxy, reads as unknown, which is not a refusal and counts as a possible database error. Text conversion is only for primitives, so an object's `toString` and `toJSON` are never called. The marker shape is unchanged.

**Round 16 (2026-11-24, Simon's review of round 15).** `stack` is read first and once, before the inheritance check and the key list. A `stack` getter that adds `originalError`, as an own key or through `setPrototypeOf`, can no longer slip past. (Round 16 did not cover inherited getters on `code`, `codeName`, `errmsg` and `errorLabels`; round 17 does.)

**Round 15 (2026-11-24, Simon's review of round 14).** The prototype chain is not trusted. If `data`, `cause`, `errors`, `status`, `statusCode` or another nested-error key sits on a prototype, even as a getter, the error is unknown on both paths. An inherited `message` or `name` must be plain text, and a Proxy or a chain deeper than 50 is unknown. Subclasses with ordinary text `name` or `message` on the prototype still pass. An inherited text `message` or `name` is still read as text; inherited getters on `code`, `codeName`, `errmsg` and `errorLabels` were closed in round 17.

**Round 14 (2026-11-24, Simon's review of round 13).** The allow-list checks values. `message`, `stack` and `name` are text, `status` and `statusCode` are integers and agree with each other, `isPublic` and `isOperational` are booleans, and no key is a getter (V8's own `stack` accessor is read once and must give text). On a bare 401, 403 or 404, `data` is absent, null or a plain object of text, numbers, booleans and null, so a driver error inside `data` or any listed key is unknown, not a refusal.

**Round 13 (2026-11-24, Simon's review of round 12).** The marker is settled and stricter. `TransactionsRequired` is no longer exported, since a class with no status counted only through a loose check. The marker needs a 403 `status`, a plain `data` of exactly `{ refusal: 'transactions-required' }` and the own-key list above; the bare 401, 403 and 404 path got the same own-key list, so a nested error under an unlisted key, a Map or Set subclass or a Proxy array can no longer hide beside it. The marker shape is no longer open.

**Round 12 (2026-11-24, the owner's choice in Simon's chat: "Switch to marker (Recommended)").** The earlier text rules are gone: the sentence splitter, the list of Mongo wording, the cue words (needs, requires, must ...) and the name list. Driver and server messages vary too much to list, and each review round found another wording that slipped through. A plugin now says no with one error it throws itself. Organizations, positions and sharing are not changed in this PR: each needs a one-line throw of the marker as a follow-up, and until then their refusals are `not-checked` unless they carry a bare 401, 403 or 404.

## 3. `runServerBackDoorCheck`

For each protected collection (`slug`, the `identity` that must be refused, a `protectedWhere` that matches only protected rows, a guarded `data` change, and a `seed` that puts the rows back) it tries bulk update and bulk delete with a `where`, update and delete by id with `disableTransaction: true`, and, if you give a `create` that must be refused, that create with `disableTransaction: true`. With `holdsForServerCode: true` it adds the same by id and create with `overrideAccess: true`, and bulk update and delete as server code (`overrideAccess: true`, no user), which catch a rule that commits one document at a time. Bulk operations answer with `{ docs, errors }` rather than throwing, so a rule that guards only single writes lets them through. Set `holdsForServerCode` only for rules meant to hold in hooks even when server code skips access. 

After each probe the rows are read again, so an answer without an error is not taken as "allowed": an update counts as let through only if a field in `data` changed, a delete only if the row is gone, a create only if the new row exists. A hook that quietly puts the old value back passes (the report says silent lock). When an update changes nothing and wasn't refused, the check writes `data` straight through the database adapter to prove `data` can change the row; if a key isn't a field or can't be written, the probe is `not-checked`, since a typo would otherwise read as a lock. `seed` puts the rows back afterwards. The check needs `{ allowWrites: true }` as its third argument.

Bulk operations report refusals in an `errors` list whose entries have only a message (and an id). An entry counts as a refusal only when `isRefusal` accepts it, which means it is the marker or a bare 401, 403 or 404 `status`. The message is never read, so Payload's standard "You are not allowed to perform this action" entry is `not-checked` until the plugin adds a status or the marker, or you pass an `isRefusal` that recognizes it.

## 4. `runHostRuleCheck`

For each host access or veto option: `install(answer)` sets the host's answer (`HOST_ANSWERS`: `true`, `{}`, null, 0, an empty string, a throw, a narrow where, 1, `'yes'`, `[]`, false, undefined and a function), and `attempt` does something the plugin's default refuses. With no host answer the attempt must be refused (otherwise `not-checked`). After that only answers in `mayWiden` (default `['true']`) may turn it into an allow. Everything else, a function included, must keep the default. For a plugin's own floor, a rule no host may open, pass `mayWiden: []`: then every answer, `true`, `{}` and null included, must keep the refusal. Leaving `mayWiden` out lets `true` widen it, and the check would report that as a pass. A `veto` option follows the strict-answers rule below. `install(undefined)` runs first and last, so the option is put back.

For a veto hook, set `kind: 'veto'`. The rule is different: `attempt` is something the default allows, and only the answers in `goAhead` (default `null` and `undefined`) may leave it allowed. `goAhead` takes only `null`, `undefined` and `false`; any other entry throws a config error before anything runs. Every other answer must refuse it: `true`, a reason string, `{}`, `[]`, 1, 0, an empty string, false, a function, a narrow where and a throw (a broken veto fails closed). If a plugin documents another answer as go ahead, list it in `goAhead`; the report then says that answer was allowed by contract. Put the veto's own moment in `attempt`: if the host veto runs when the holder accepts a grant (as the positions plugin's does), `attempt` must make the holder accept it. A probe that tests the veto when someone grants would see nothing, and a granter could not learn the veto's answer anyway.

## 5. `lintDirectory` and `lintSource`

A heuristic read of source text (never an edit) of every source file, helpers included. It flags a host hook's answer used as a truth value instead of `=== true`, a paginated `payload.find` passing `req`, without `pagination: false`, as the first query of its function, and a local API call that passes both `context` and the shared `req` (`context-on-shared-req`). A `req` made with `isolateObjectProperty(req, ['context'])`, in the call or assigned to `req` earlier in the file, is skipped. A find that follows another query in the same function is skipped.

`context-on-shared-req` also covers two more shapes of the same mistake (K892, 2026-12-08):

- **A nested write in a hook that hands on the hook's own `req`.** In a plugin that writes context flags anywhere in the folder, a `payload.create`, `update`, `delete`, `duplicate`, `updateGlobal` or `restoreVersion` inside a hook that passes `req`, `req: req` or `req: args.req` shares one `req.context` with the outer operation. Pass a child request instead: `req: isolateObjectProperty(req, ['context'])`, or a helper that makes one (`req: childReq(req)`, `...internalCall(req)`). A hook here is a function that takes `req` from a destructured argument (`async ({ doc, req }) => {...}`), callbacks inside it included. Reads, endpoints and helpers that take `req` as their own parameter, and functions that assign a new `req` first, are skipped to keep false hits down.
- **A write to `req.context`.** `req.context.x = ...`, `req.context[key] = ...`, `req.context = {...}`, compound assignments and `Object.assign(req.context, ...)`. The same writes through a hook's `context` argument count too, since Payload hands hooks `req.context` itself (`async ({ doc, context }) => { context.flag = true }`), and so do writes through `context` taken from `req` (`const { context } = req`, `const context = req.context`). Any of these also counts as the plugin writing context flags, for the nested-write shape above. Making sure the object exists (`req.context ??= {}`) is skipped, and so is a `context` that comes from somewhere else.

The lint also follows `const { context } = args` and `const { req: { context } } = args`. It flags `delete`, `++`, `--`, compound assignments, and writes to nested properties on that shared context.

Some code shares `req.context` on purpose, such as a per-request queue that only the plugin's own hooks read. Say so in a comment at the end of the hit's own line, or on the line directly above when that line holds only the comment, and the hit is skipped:

```ts
// whitehat-allow context-on-shared-req: a per-request queue only our afterChange reads
req.context[AFTER_COMMIT] = []
```

The comment must name the rule and give a reason. A comment that follows code on the line above belongs to that line, and the phrase inside a string doesn't count. It works for `context-on-shared-req` only; other rules use the allow list in the CI test below. `lintDirectory` lists the skipped hits in its pass finding, so they stay visible. `lintSource` drops them without saying so; use `lintDirectory` to see them.

A run that reads no source files is `not-checked`. Each hit names `file:line`. A hit says look here; a clean run isn't proof. Limits:

- It can't see whether a transaction is open or what calls the function, and it doesn't follow calls into other functions.
- It misses a host hook held under another name.
- It only knows `req` by that name. A hook that renames it (`({ req: request })`) or a helper that calls it something else isn't followed, and neither is a `context` destructured under another name.
- Nested writes are found as `payload.create(...)` and the like. A Payload instance kept under another name (`const p = req.payload; p.update(...)`) isn't seen.
- Only `args.req` and `hookArgs.req` count as a hook's own argument object. A hook whose argument has another name (`(a) => ... req: a.req`) isn't read as a hook.
- Hooks written as a single expression without braces aren't read as hooks.

To run it on every PR, use the test file in [Running the lint in CI](#running-the-lint-in-ci).

## 6. `runContextLeakCheck`

Payload merges the `context` of a local API call into `req.context` whenever the call passes `req`, and the merged keys stay for every later operation on that request. A plugin that writes an internal row with `context: { skipX: true }` and the caller's `req` turns its own hooks off for the rest of the request. That's how a lock or audit hook gets skipped on a bulk update's second document.

The check makes a request with `createLocalReq` (carrying one probe key), copies its `req.context`, runs your `operation(req)`, and compares the keys one level deep. Any key added, changed or removed is a fail (default severity high), listed by name. Values are never printed. Keys the plugin is meant to leave, by contract, go in `ignore`. If the request can't be made, or the operation throws, the result is `not-checked`: an operation that stopped early may not have reached the write that leaks.

```ts
const [finding] = await runContextLeakCheck({
  payload,
  user: editor,
  operation: (req) => payload.update({ collection: 'notes', where: { id: { exists: true } }, data: { title: 'x' }, req }),
})
```

The fix in the plugin is `req: isolateObjectProperty(req, ['context'])` (exported by `payload`) on the internal call. It only sees what one operation leaves behind, so give it the operations that run your hooks: a bulk update, a create, a delete.

## 7. `runNoChangeWriteCheck`

A write that changes nothing, or that your code turns into a no-op, must not answer with a record the caller can't read. Give it a record and an identity that can't read it. It sends an empty update by id and an empty bulk update, plus the ones you add: `updates` for local updates (the record's own values, or changes your code drops without refusing) and `writes` for your own REST calls, GraphQL calls, endpoints and functions. Return the parsed body or the `Response` from each.

```ts
await runNoChangeWriteCheck(payload, [{
  collection: 'parcels', identity: stranger, id: parcel.id,
  updates: [{ id: 'same-label', data: { label: parcel.label } }],
  writes: [{ id: 'cancel-endpoint', run: (who, id) => cancelThroughYourRoute(who, id) }],
  seed: async () => (await makeParcel()).id,
}], { allowWrites: true })
```

Rows that appear in the collection while it runs, and that it didn't make (from your writes, updates or hooks, for example), are listed by id in a `left-behind` finding and aren't deleted. Remove them in your test's clean-up.

Give `madeUpId` so a refusal's wording can be compared with a made-up record's. Without it, a message that might describe the record is not checked.

It fails when the answer, or a refusal's message, data or headers, holds a value stored on the record. Ids the caller sent, values it sent and its own details don't count. It passes on a recognized refusal, or an answer with no record in it (null, empty lists, a message, the id asked about). Everything else is `not-checked`, so give records distinctive made-up text: it can't recognize a record from booleans or small numbers, and values under 6 characters count only when they appear on their own.

## 8. `runExistenceAnswerCheck`

Someone who isn't allowed must get the same answer for a real id and a made-up one. `payloadIdOperations` lists Payload's own operations on an id (read, empty update, the access lookup behind `/access/:id`, duplicate, delete). Add your endpoints and functions that take an id. The probe runs with access on, and one that gets through changes or removes the record, so give a `seed`.

```ts
await runExistenceAnswerCheck(payload, [{
  collection: 'parcels', identity: stranger,
  realId: parcel.id, madeUpId: '0123456789abcdef01234567',
  operations: [...payloadIdOperations(payload, { collection: 'parcels' }), { id: 'track', run: (who, id) => trackThroughYourRoute(who, id) }],
  seed: async () => (await makeParcel()).id,
}], { allowWrites: true })
```

Rows that appear in the collection while it runs, and that it didn't make, are listed by id in a `left-behind` finding and aren't deleted. Remove them in your test's clean-up.

It compares whether the call was allowed, the status, the message and data, the body and the headers, after masking each answer's own id. Each operation runs with the made-up id, the real one, then the made-up one again. If the two made-up answers differ, or both ids get an error that isn't a refusal, the result is `not-checked`. A difference that comes from Payload or from your access rules is still a difference the caller can see, so it fails. It doesn't compare timing or side effects.

## 9. Duplicating a record

Payload asks the create access rule about the data sent along with a duplicate, which is usually empty. The record being copied is read and written afterwards. Two checks cover what that can skip. Both use `payload.duplicate` with access on, or your own `duplicate` function, and both pass a collection with `disableDuplicate: true` when you give no function of your own. Rows your own `duplicate` function adds are read to judge the copy, listed in a `left-behind` finding and never deleted.

`runDuplicateCreateRulesCheck` needs `refusedData`, the guarded values the source stores, and `allowedData`, a create the same identity may make. It confirms that the second create works and the first is refused, then duplicates. It fails when a new record holds the refused values, even if the call then threw.

`runDuplicateFieldCopyCheck` takes `unreadableFields`, dotted paths of fields on the source that the identity can't read. It fails when the new record or the answer holds the source's value, including inside longer text such as a copy suffix. It passes only when a new record leaves the field empty. A different value, or no copy at all, is `not-checked`. Seed values that differ from the field's default.

```ts
await runDuplicateCreateRulesCheck(payload, [{
  collection: 'cards', identity: member, sourceId: goldCard.id,
  refusedData: { tier: 'gold' }, allowedData: { title: 'Plain card', tier: 'plain' },
}], { allowWrites: true })
await runDuplicateFieldCopyCheck(payload, [{ collection: 'cards', identity: member, sourceId: goldCard.id, unreadableFields: ['backstage'] }], { allowWrites: true })
```

Add the overrides a copy needs, such as a new value for a unique field, in `data`. Leave the fields under test out of it.

## 10. `runUrlSchemeCheck`

A field that holds a link ends up in an `href` or a redirect, so it must not keep a value that runs script or sends the reader somewhere else. For each target collection the check finds text fields whose name or label holds url, href, link or website (inside groups and named tabs too), adds the dotted paths you list in `fields` (any type), and leaves out `ignoreFields`. Into each one it writes `UNSAFE_URL_CANARIES`: `javascript:alert(1)`, `data:text/html,x`, `vbscript:x`, `//evil.example`, ` java\tscript:x` (a leading space and a tab), `https://user:pw@example.com`, and variants of those in mixed case, with a control character in front, with a newline inside the scheme, and as protocol-relative links written with backslashes. It also writes `mailto:` and `tel:` links unless their scheme is in `allowSchemes`.

Each value goes through the Local API as the identity with access on (create, update by id and a bulk update), through REST create, update and bulk update when you give `rest`, and through GraphQL create and update when you give `graphql`. After each write it reads the row from the database adapter (no hooks) and again as the identity.

- **Fail:** the stored value, or what the identity reads back, is the canary unchanged, or something the plugin made of it that is still unsafe, such as `javascript:x` after the spaces were trimmed. This holds even when the write answered with an error.
- **Pass:** the write was refused (a recognized refusal, or a validation error such as Payload's 400), or it went through and the field reads back empty, unchanged or as a safe link. A relative path (`/about`), a `#` link and a `?` link are safe.
- **Not checked:** any other error. Before the canaries, a safe link (`https://example.com/whitehat-control`) must be stored through the same path; where it isn't, every canary on that path is not checked, since a field that refuses everything proves nothing.

```ts
await runUrlSchemeCheck(payload, [{
  collection: 'links', identity: editor,
  data: { title: 'Made-up link' }, // the rest of a valid row
  fields: ['backupUrl'], ignoreFields: ['linkLabel'],
}], {
  allowWrites: true,
  rest: (path, init, who) => handleEndpoints({ config: payload.config, request: new Request(`http://localhost${path}`, { ...init, headers: { ...init.headers, authorization: `JWT ${tokenFor(who)}` } }) }),
  graphql: false, // this site has no GraphQL route
})
```

**Schemes.** `allowSchemes` defaults to `['http', 'https']`. A field that is meant to take `mailto:` or `tel:` links passes them explicitly, `allowSchemes: ['http', 'https', 'mailto', 'tel']`, and then those two canaries aren't written. Whether the menu plugin's link fields take them is still to be decided, so it hasn't been set for any plugin yet. `javascript`, `vbscript`, `data`, `file` and `blob` are a config error, and so is a list without `http` or `https`. A user name or password before the host is unsafe whatever the scheme.

**REST and GraphQL.** Leave `rest` or `graphql` out and that path is reported not checked, once per collection. Pass `false` to leave it out on purpose. GraphQL is skipped without a finding when the site or the collection has it turned off. `rest` gets a path starting with the API route (`/api/links?depth=0`) and returns the `Response`; add the identity's credentials there. `graphql` gets a mutation document and returns its result (`{ data, errors }`).

**Bulk errors.** A bulk update's error entries carry only a message, so an entry counts as refused when `isRefusal` accepts it or when it carries Payload's own validation text ("The following field is invalid").

**Fields it can't probe.** A link-like field inside an array or a block, a text field with `hasMany`, and a localized field (or one inside a localized group or tab) are each reported not checked, by path, so you can review them by hand. The check writes and reads one locale only, so a localized field could keep a canary in another locale without it seeing. It also can't see a page that builds the link from other fields.

**Clean-up.** Each update probe makes its own row to update, as server code with `data`. Those rows and the row each create answered with are deleted when the collection is done, even after an error, and nothing else is. Any other row that appears in the collection while a create or an update runs (a copy or a revision a hook made) is judged like the written row, so a copy that keeps the canary fails, then listed by id in a `left-behind` finding and left in place for you to remove. Rows that were there when it started are never touched.

## What to review by hand

The lint can miss these cases.

- A value used through another variable, such as an alias of `req`.
- Property names computed at runtime.
- Code written in syntax the lint cannot read.
- Code run from a string, such as with `eval`.

Runtime checks cover only the paths and answers they exercise. `CHECKLIST.md` lists the review items that go with sections 7 to 9.

## Running the lint in CI

The lint needs no Payload instance or database. Add `@extantape/payload-plugin-whitehat` as a dev dependency and save this as `test/whitehat-lint.test.ts`:

```ts
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { formatReport, lintDirectory } from '@extantape/payload-plugin-whitehat'
import { expect, it } from 'vitest'

// Hits that someone has read and judged safe. One entry allows one hit.
// file: relative to the scanned folder. rule: the finding's check.
// line: the flagged line's source text, without its indentation. reason: why it is safe.
const ALLOWED: { file: string; rule: string; line: string; reason: string }[] = []

it('Whitehat reads the plugin source and finds nothing new', () => {
  const root = fileURLToPath(new URL('../src', import.meta.url))
  const unused = [...ALLOWED]
  // Only a pass or an allowed hit gets through. A run that read no source files is not-checked, so it fails.
  const unexpected = lintDirectory(root).filter((finding) => {
    if (finding.status === 'pass') return false
    if (finding.status !== 'fail') return true
    const colon = finding.path.lastIndexOf(':')
    const file = finding.path.slice(0, colon)
    const number = Number(finding.path.slice(colon + 1))
    const text = readFileSync(join(root, file), 'utf8').split('\n')[number - 1]?.trim()
    const match = unused.findIndex((a) => a.file === file && a.rule === finding.check && a.line === text && a.reason.trim() !== '')
    if (match < 0) return true
    unused.splice(match, 1)
    return false
  })
  expect(unexpected, formatReport(unexpected)).toEqual([])
  expect(unused, 'Allowed entries that match no hit. Remove or update them.').toEqual([])
})
```

The lint reads text, so some hits will be false. Read the code first, then add an entry to `ALLOWED` that says why it is safe. The test fails on any other hit, on one more identical hit than you have entries for, and on an entry that matches no hit. An entry holds only the file, the rule and the flagged line's text. A change on the lines around it, or the same line moved elsewhere in that file, keeps the entry matching, so reread your entries when you edit that code.

This needs a Whitehat release newer than 0.4.0: up to 0.4.0, `lintDirectory` reports a pass for a folder with no source files. Point the path at the folder that holds the plugin's source. A folder that doesn't exist throws, which fails the test too.

It runs on every PR when both of these are true: the repo's Vitest `include` pattern picks up the file, and the CI workflow triggers on `pull_request` and runs `npm test` (or `pnpm -r test`) after installing dependencies. Open the first PR's log and check that the file is listed.

## Running them in a plugin PR

1. Add `@extantape/payload-plugin-whitehat` as a dev dependency of the plugin.
2. Put the checks in a `test/review.test.ts` that boots the plugin on Payload with in-memory MongoDB, as its other tests do. This repo's `test/review.test.ts` and `test/fixtures/fixturePlugin.ts` are a worked example, including a deliberately broken and a fixed variant of each check.
3. CI already runs `npm test`, so nothing else is needed. The checks fail the run when they find something.
4. A new finding class goes into `CHECKLIST.md` and gets a broken and a fixed fixture, the same way.
