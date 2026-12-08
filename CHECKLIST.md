# Whitehat checklist

What Whitehat looks for. Every incident or new advisory adds a row, reviewed in a pull request; that's how it learns. "Automated" means `runAccessCheck` or a helper does it today; "planned" means it's listed so it isn't forgotten, and is done by hand until then.

Default severities: critical (data or accounts at risk now), high (private data reachable), medium (weakens a defence), low (hygiene), info (worth knowing).

| Id | Check | Default severity | Status |
| --- | --- | --- | --- |
| access-read | Canaries: records only some roles may see never appear on any read path (list, by id, depth 0–2, REST, GraphQL) for other roles | high | automated |
| access-write | Forbidden writes are refused, and refusals don't reveal what they protect | high | automated |
| private-relations | A related record the reader can't see doesn't leak its id or fields through the record that refers to it (regression, 2026-11-09) | high | automated (canary) |
| refusal-oracle | A refusal's message doesn't answer a question about records the person can't see (regression, 2026-11-09) | high | automated (write probe) |
| trusted-api-writes | REST, GraphQL and admin writes run the same checks as the Local API with access on (regression, 2026-11-09) | high | automated (write probe) |
| untrusted-credentials | Pages, routes, endpoints, server actions and gates verify a session instead of trusting its presence: fake, expired, malformed and foreign session cookies, forged role, tenant or preview cookies, forged x-forwarded-* and Vercel bypass headers get nothing more than a signed-out visitor (regression: a maintenance gate that let any `payload-token` cookie through, 2026-11-09) | high if data or an action; medium for a courtesy gate | automated |
| headers | Security headers: CSP, framing, nosniff, referrer, permissions, HSTS | medium | automated (`checkHeaders`) |
| cookies | Session cookies are Secure, HttpOnly and SameSite | high | automated (`checkCookies`) |
| cors | CORS and CSRF origins are a short, explicit list | medium | automated (`checkCors`) |
| rate-limits | Sign-in, password reset and public forms are rate-limited | medium | planned |
| uploads | Upload types and sizes are limited; SVGs can't run scripts | high | automated (`checkUploads`, from the config) |
| ssrf | Fields that take a URL can't make the server fetch private addresses | high | planned |
| stored-xss | User-written text can't carry scripts or event handlers into pages | high | automated (`scanUserContent`: flags, never copies the text) |
| unsafe-url-scheme | Link fields (url, href, link, website, or ones the caller names) don't keep `javascript:`, `data:`, `vbscript:`, protocol-relative or user-and-password links (in any case, with control characters or newlines mixed in, or with backslashes) through the Local API, REST or GraphQL; only `allowSchemes` (default http and https) pass, and so do relative paths, `#` links and `?` links. Link fields in arrays, blocks, many-valued or localized fields are reported not checked (K892, 2026-12-08) | high | automated (`runUrlSchemeCheck`) |
| guessable-ids | Records reachable by guessing ids in URLs are only ones meant to be public | medium | planned |
| open-redirect | Redirect parameters only go to the site's own pages | medium | automated (`checkOpenRedirects`) |
| graphql-limits | GraphQL depth and complexity are capped; introspection off in production | medium | automated for introspection (`checkGraphql`); depth and complexity planned |
| admin-exposure | The admin isn't indexable and refuses people without an admin role | medium | automated for indexing (`checkAdminExposure`); role refusal is the access check |
| client-secrets | No secret or server-only value reaches a client bundle | critical | automated (`checkClientSecrets`: patterns, never copies a match) |
| dependencies | Dependencies have no known advisories (grouped; snoozable with a reason and an end date) | low–critical | planned |
| response-difference | The same operation, run as two identities that differ in one property (one refused by a host veto, one simply not allowed), gets the same status, message, returned shape and values, and readable result (rows created, history, events). A difference is an oracle that tells the caller which identity is which. | high | automated (`runResponseDifferenceProbe`; values are compared, not only shapes) |
| transactions-required | A plugin that relies on transactions refuses to start, or refuses writes, when the database adapter has transactions off (`transactionOptions: false`, `beginTransaction` answers null). A write that still succeeds means the setting looks on but isn't | high | automated (`runTransactionCheck`, both modes: off at start, and null after start) |
| server-code-back-door | Bulk update and delete with a `where`, `disableTransaction: true`, and (for rules meant to hold in server code) `overrideAccess: true` don't skip a protected collection's rules; each probe re-reads the rows, so a rule that quietly puts the old value back counts as held | high | automated (`runServerBackDoorCheck`) |
| host-rule-replaces-default | A host's access or veto hook answering `{}`, null, 0, an empty string, a throw, a narrow where, 1, `'yes'`, `[]`, false, undefined or a function leaves the plugin's default restriction in place; only an exact `true` counts as yes (a function does not), a veto lets only null and undefined (or answers the plugin documents as go ahead) through and must refuse every other answer, a throw included, and a host answer can only widen within the defaults | high | automated (`runHostRuleCheck`) |
| truthy-host-answer | Code never treats a host hook's answer as yes because it is truthy; it compares with `=== true` | medium | automated (`lintSource`, a heuristic) |
| paginated-find-in-transaction | A hook doesn't start a transaction with a paginated `payload.find` (its query and count race on one Mongo session and throw NoSuchTransaction); it passes `pagination: false` | medium | automated (`lintSource`, a heuristic) |
| context-flag-leak | A plugin's internal local API calls don't leave `context` flags on the caller's `req.context` (Payload merges a call's context into a shared `req`, so a skip flag would turn hooks off for the rest of the request); internal calls pass `isolateObjectProperty(req, ['context'])`, nested writes in hooks pass a child request, and code doesn't write to `req.context` without a `whitehat-allow` comment saying why (K892) | high | automated (`runContextLeakCheck` at runtime; `lintSource` rule `context-on-shared-req`, a heuristic) |
| no-change-write-read | A write that changes nothing, or is turned into a no-op, doesn't return a record the caller can't read | high | automated (`runNoChangeWriteCheck`) |
| no-change-write-review | By hand: every other write path (endpoints, GraphQL, server actions) answers a no-op without the record, including records holding only booleans, small numbers or very short text, which the check can't recognize | high | by hand |
| existence-answer | Someone who isn't allowed gets the same answer for a real id and a made-up one | medium | automated (`runExistenceAnswerCheck`) |
| existence-side-effects | By hand: timing, lock rows, logs, emails and rate limits don't differ between a real id and a made-up one; these can't be checked reliably at runtime | medium | by hand |
| duplicate-create-rules | Duplicating a record follows the create rules for the data being copied | high | automated (`runDuplicateCreateRulesCheck`) |
| duplicate-field-copy | Duplicating doesn't copy fields the person can't read | high | automated (`runDuplicateFieldCopyCheck`) |
| duplicate-review | By hand: every copy button and copy endpoint is listed for the checks; hooks that fill or change data after the create rule ran, and create rules that trust a value the client sends and a hook later replaces, are read through | high | by hand |
