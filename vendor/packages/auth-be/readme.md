# @wl/auth-be

Passwordless authentication for a Lambda API: magic link (request a link → verify it) and, when the
host configures it, Google sign-in. Either way the result is a 15-minute access JWT + a 7-day
rotating refresh JWT in `HttpOnly` cookies, refresh-token reuse detection, logout, `me`. It owns the flow and none of the storage: the host passes its user table,
token / session / rate-limit stores and mailer in as small interfaces (`src/ports.ts`). Frontend
counterpart: `@wl/auth-fe`.

A host can run several instances side by side (e.g. one over a customers table, one over a staff
table); each host's wiring is one `createAuth(...)` call. Google sign-in is optional
(see [Google sign-in](#google-sign-in)). A sibling API can call `verifySession` to
honour the same cookie.

## Quick start

Five steps from nothing to a protected endpoint. The UI and the API must share one origin
(`https://app.example.com` and `https://app.example.com/api/v1`).

**1. Describe auth in one file.** `db`, `mail` and `trips` stand for your own code.

```ts
// auth.ts
import { createAuth } from '@wl/auth-be'
import { createMemoryStorage } from '@wl/auth-be/testing'

export const auth = createAuth({
  appId: 'my-app',
  baseUrl: process.env['APP_URL'],
  secrets: { access: process.env['ACCESS_SECRET'], refresh: process.env['REFRESH_SECRET'] },
  // Only a user with `invited: true` may sign in. Another rule: `hasAccess: (user) => …`.
  users: { findByEmail: db.findUserByEmail, findById: db.findUserById },
  // Local runs and tests only: each Lambda container would have its own copy. See "Storage" below.
  storage: createMemoryStorage(),
  sendMagicLink: async ({ email, url }) => {
    await mail.send({ to: email, subject: 'Sign in to My App', text: `Sign in: ${url}` })
  },
  // 0: nothing of yours sits in front of API Gateway. Behind CloudFront, measure it: see "Client IP".
  trustedProxyHops: 0,
})
```

**2. Mount the routes.** One file, one line per route.

```ts
// auth-routes.ts
import { auth } from './auth.js'

export const { requestMagicLink, verifyMagicLink, refresh, logout, me } = auth.handlers
```

```yaml
# serverless.yml: the paths under the default `basePath`, `/api/v1/auth`
authRequestLink: { handler: auth-routes.requestMagicLink, events: [{ http: 'POST /api/v1/auth/magic-link' }] }
authVerifyLink: { handler: auth-routes.verifyMagicLink, events: [{ http: 'GET /api/v1/auth/magic-link/verify' }] }
authRefresh: { handler: auth-routes.refresh, events: [{ http: 'POST /api/v1/auth/refresh' }] }
authLogout: { handler: auth-routes.logout, events: [{ http: 'POST /api/v1/auth/logout' }] }
authMe: { handler: auth-routes.me, events: [{ http: 'GET /api/v1/auth/me' }] }
```

**3. Protect a handler.** A caller who is not signed in gets a 401 and your code does not run.

```ts
// list-trips.ts
import { auth } from './auth.js'

export const handler = auth.protect(async (_event, { session }) => {
  return { statusCode: 200, body: JSON.stringify(await trips.list(session.user.id)) }
})

// With a rule: a signed-in user who does not pass it gets a 403.
export const report = auth.protect({ authorize: ({ user }) => user.roles.includes('admin') }, async () => {
  return { statusCode: 200, body: JSON.stringify(await trips.report()) }
})
```

**4. Add the sign-in page** with `@wl/auth-fe`: see its readme. The emailed link opens
`${baseUrl}/auth/verify?token=…`.

**5. Test it** without email. `ada` must be a user that `users` finds.

```ts
// list-trips.test.ts
import { signInAs } from '@wl/auth-be/testing'

import { auth } from './auth.js'
import { handler } from './list-trips.js'

it('lists the trips of the signed-in user', async () => {
  const { headers } = await signInAs(auth, ada)

  expect(await handler({ headers }, {})).toMatchObject({ statusCode: 200 })
})
```

### Storage

`storage` is three small stores: `{ magicTokens, sessions, rateLimiter }`, described in
[`createAuthEngine` config](#createauthengine-config). Before a deploy, write them for your
database and run the [store contract kit](#store-contract-kit) against them.

### `createAuth` options

| Key                                                                                                        | Required | Meaning                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `appId`                                                                                                    | yes      | The issuer and audience of the tokens, so another app's token never opens this one.                                                             |
| `baseUrl`                                                                                                  | yes      | Where the SPA lives. The emailed link points here, and requests from its origin are trusted.                                                    |
| `secrets`                                                                                                  | yes      | `{ access, refresh }`, at least 32 chars each and different.                                                                                    |
| `users`                                                                                                    | yes      | `{ findByEmail, findById }`. The type of `session.user` comes from here. Auth never creates a user.                                             |
| `storage`                                                                                                  | yes      | See [Storage](#storage).                                                                                                                        |
| `sendMagicLink`                                                                                            | yes      | `({ email, url, kind, expiresInMin }) => Promise<void>`. `kind` is `'sign-in'` or `'invite'`. Throw when the email was not sent.                |
| `trustedProxyHops`                                                                                         | yes      | See [Client IP](#client-ip).                                                                                                                    |
| `basePath`                                                                                                 | no       | Where the routes are mounted (default `/api/v1/auth`). A wrong value makes every refresh fail: the browser sends the refresh cookie only there. |
| `trustedOrigins`                                                                                           | no       | Other hostnames that serve this same app and API. A UI on another origin than the API stays refused.                                            |
| `toMe`                                                                                                     | no       | What `GET me` answers with (default `{ id, email, roles }`, with the roles of `rolesOf`).                                                       |
| `permissions`                                                                                              | no       | Turns on `can` in `protect`. See [Permissions](#permissions).                                                                                   |
| `google`                                                                                                   | no       | Turns on `handlers.googleStart` and `handlers.googleCallback`; without it both answer 404. See [Google sign-in](#google-sign-in).               |
| `jwt`                                                                                                      | no       | `{ issuer, audience, accessTtlSec, refreshTtlSec, refreshGraceSec }`. The first two override `appId`.                                           |
| `magicLink`                                                                                                | no       | `{ verifyPath, ttlMin, inviteTtlMin }`.                                                                                                         |
| `cookies`                                                                                                  | no       | `{ accessName, refreshName, accessPath }`. Rarely needed: see [Session cookies](#session-cookies).                                              |
| `logger`                                                                                                   | no       | Default: the console, which a Lambda writes to CloudWatch. It gets the whole errors of your stores and mailer, which can hold an email address. |
| `onDecision`                                                                                               | no       | Every outcome of `protect`, for metrics. See [Protect a handler](#protect-a-handler).                                                           |
| `hasAccess`, `rolesOf`, `onSignIn`, `uninvitedRequest`, `notInvitedMessage`, `minResponseMs`, `rateLimits` | no       | As in [`createAuthEngine` config](#createauthengine-config).                                                                                    |

- `auth.api` is the engine, for server code: `await auth.api.sendInviteLink(email)`.
  Read it inside a function: `const { api } = auth` at module level builds the engine at import.
- Put `users` before `hasAccess`, `toMe` and the like: TypeScript takes the user type from it.
- After a logout an access token already copied from the browser works until it expires (`jwt.accessTtlSec`, 15 minutes by default).
- Nothing is checked at import. With a bad config every auth route answers 500 and logs what is wrong,
  and a protected handler throws.
- Every auth route except the two Google ones refuses a request from another origin with a 403.
- A database that is down makes a protected handler throw. It is never reported as "signed out".

### When to use `createAuthEngine` instead

`createAuth` is a thin layer over it. Take the engine and [`createGuard`](#protect-a-handler) directly when
the host needs its own error class or response envelope, a request context in its stores, `validate`, a UI on
another origin, or a service behind a gateway authorizer.

## Portability contract

- Runtime dependency: `jsonwebtoken` (Google sign-in adds none: it uses `node:crypto` and the global `fetch`). No imports from `apps/*` or `packages/*`, no AWS SDK, no ORM.
  Copy `vendor/packages/auth-be` into another repo, `pnpm add jsonwebtoken`, build.
- Errors are `AuthError { code, status }` unless the host passes `createError` to map them onto its
  own error class (e.g. a `ManagedError`, so the browser sees the same `type`).
- Every store method gets the caller's context as its last argument, untouched (`TCtx`), so
  repositories that take an options bag (`{ logger }`) plug in directly.

## Public API

| Export                                                                                                                                                | What it is                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createAuth(config)`                                                                                                                                  | Auth from one config: `handlers`, `protect` and the engine as `api`. See [Quick start](#quick-start).                                                                                                                                                                                                     |
| `createAuthEngine(config)`                                                                                                                            | The engine: `requestMagicLink`, `sendInviteLink`, `verifyMagicLink`, `refreshSession`, `logout`, `requireAccessToken`, `authenticate`, `getMe`, `issueSession`, cookie helpers, and `google` when configured.                                                                                             |
| `createAuthRoutes(auth, { corsHeaders, clientIp, requestMagicLinkMessage? })`                                                                         | The five endpoints as Lambda bodies (`requestMagicLink`, `verifyMagicLink`, `refresh`, `logout`, `me`), each `{ handle, fallbackResponse?, clearCookiesOn401? }`, plus the optional `googleStart` and `googleCallback` when the engine has `google`. `clientIp` is required: see [Client IP](#client-ip). |
| `extractSourceIp(event, trustedProxyHops = 0)`                                                                                                        | The rate-limit client IP: `sourceIp`, or the X-Forwarded-For entry `trustedProxyHops` from the right.                                                                                                                                                                                                     |
| `createAuthHandlers(auth, { corsHeaders, clientIp, requestMagicLinkMessage?, context?, toErrorResponse?, onError? })`                                 | `createAuthRoutes` + `toLambdaHandler` in one call: the five endpoints as ready Lambda handlers, plus `googleStart` and `googleCallback` when the engine has `google`.                                                                                                                                    |
| `toLambdaHandler(route, options)`                                                                                                                     | A complete handler for hosts without their own controller envelope (maps `AuthError`, honours fallback / clear-cookies).                                                                                                                                                                                  |
| `verifySession(headers, { issuer, audience, accessSecret })`                                                                                          | For another service behind the same origin: the access-token payload or `null`. Fails closed.                                                                                                                                                                                                             |
| `createGuard({ source, authorize?, onDenied, onDecision? })`                                                                                          | Wraps a Lambda handler so that it refuses a caller by itself. See [Protect a handler](#protect-a-handler).                                                                                                                                                                                                |
| `fromEngine(getEngine, { trustedOrigins, context? })`, `fromGateway({ localSession? })`                                                               | Where a guard gets the caller from: the engine with a fresh user row, or the context of a gateway authorizer.                                                                                                                                                                                             |
| `createGatewayAuthorizer(options)`                                                                                                                    | A REST API `REQUEST` authorizer, the optional first layer. See [Add the gateway layer](#add-the-gateway-layer).                                                                                                                                                                                           |
| `checkRequestOrigin({ headers, trustedOrigins, allowLocalhost? })`                                                                                    | The CSRF rule for a cookie request: `ok`, `cross_site` or `bad_origin`.                                                                                                                                                                                                                                   |
| `signAccessToken` / `verifyAccessToken` / `signRefreshToken` / `verifyRefreshToken`                                                                   | HS256 with issuer + audience pinning. A signed token is `{ token, ttlSec }`, `ttlSec` being its lifetime in seconds.                                                                                                                                                                                      |
| `sanitizeRedirectUrl`, `extractAccessToken`, `extractRefreshToken`, `buildClearCookies`, …                                                            | The pure helpers the engine is built from.                                                                                                                                                                                                                                                                |
| Types `GoogleSignInConfig`, `GoogleIdentity`, `GoogleSignInError`, `GoogleSignIn`, `GoogleStartResult`, `GoogleCallbackInput`, `GoogleCallbackResult` | The Google config, the identity `resolveUser` receives, the `auth_error` reasons, and the shape of `auth.google`.                                                                                                                                                                                         |

### `createAuthEngine` config

| Key                                                                     | Required | Meaning                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`                                                                 | yes      | `{ findByEmail, findById }` → a row with `id`, `email`, `invited?`, `roles?`. The engine never creates users.                                                                                                                                                                                                                                                                                                       |
| `magicTokens`                                                           | yes      | `{ create, consumeByHash, release, invalidateByEmail }`. `consumeByHash` must be single-use (return and spend atomically); `release(tokenHash, record)` undoes a consume, never an invalidation: a store that deletes on consume re-inserts `record` only when no newer token exists for `record.email` (atomically). Only SHA-256 hashes are stored.                                                               |
| `sessions`                                                              | yes      | `{ create, findByTokenHash, rotate, findSuccessor, revokeByTokenHash, revokeAllForUser }`. `findByTokenHash` returns the row whatever its state, revoked included; `rotate` must return `null` when the row is already rotated or revoked; `findSuccessor(id)` returns the row `rotate(id, …)` inserted (e.g. via a `replaced_by` column), or `null`. Run the [store contract kit](#store-contract-kit) against it. |
| `rateLimiter`                                                           | yes      | `{ incrementAndCheck(key, limit, windowSec) }` → `{ allowed }`.                                                                                                                                                                                                                                                                                                                                                     |
| `mailer`                                                                | yes      | `{ send({ to, subject, text, html }) }`. A throw invalidates the undelivered token.                                                                                                                                                                                                                                                                                                                                 |
| `jwt`                                                                   | yes      | `{ accessSecret, refreshSecret, issuer, audience, accessTtlSec?, refreshTtlSec?, refreshGraceSec = 30 }`. Secrets ≥ 32 chars and different from each other, or construction throws.                                                                                                                                                                                                                                 |
| `magicLink`                                                             | yes      | `{ baseUrl, verifyPath = '/auth/verify', ttlMin = 15, inviteTtlMin = 4320 }`.                                                                                                                                                                                                                                                                                                                                       |
| `email`                                                                 | one of   | `{ subject, intro, linkLabel, expiryPrefix?, warning? }`: the copy for the built-in plain HTML email, HTML-escaped in its html part.                                                                                                                                                                                                                                                                                |
| `renderEmail`                                                           | one of   | `({ to, link, expMin, kind: 'sign-in' \| 'invite' }, ctx) => { to, subject, text, html }`, sync or async: host-owned templates (e.g. `@wl/auth-emails`).                                                                                                                                                                                                                                                            |
| `toMe`                                                                  | yes      | Row → the `GET me` DTO.                                                                                                                                                                                                                                                                                                                                                                                             |
| `uninvitedRequest`                                                      | no       | `'silent'` (default: public surface, same body for every address) or `'reject'` (NOT_INVITED 403, for internal tools). See "Timing" below.                                                                                                                                                                                                                                                                          |
| `hasAccess`, `rolesOf`, `onSignIn`                                      | no       | Allowlist predicate (default `invited === true`), roles claim (default `roles ?? []`), sign-in side effects.                                                                                                                                                                                                                                                                                                        |
| `minResponseMs`                                                         | no       | Floor on `requestMagicLink`'s response time, every outcome included (default 0). See "Timing" below.                                                                                                                                                                                                                                                                                                                |
| `google`                                                                | no       | `{ clientId, clientSecret, redirectUri, hostedDomains?, errorPath = '/auth/sign-in', resolveUser?, fetch? }`. Absent: the engine has no `google` member and no Google routes exist. See [Google sign-in](#google-sign-in).                                                                                                                                                                                          |
| `cookies`, `rateLimits`, `validate`, `createError`, `notInvitedMessage` | no       | Cookie names/paths (default `__Host-access_token` on `/`, `__Secure-refresh_token` on `/api/v1/auth`; see [Session cookies](#session-cookies)), budgets (5/email, 20/IP per hour…), validators, error mapping.                                                                                                                                                                                                      |

`magicLink.baseUrl` must be an absolute http(s) URL and every TTL (`jwt.*TtlSec`, `magicLink.*TtlMin`) a
positive integer, or construction throws: a bad TTL would otherwise fail only after verify spent the link.
The same goes for every `rateLimits` budget and `windowSec` (positive integers), `keyPrefix` (a non-empty
string; `null` or `undefined` keeps any default) and `jwt.refreshGraceSec` (a non-negative integer): a NaN or 0 budget would refuse every request.

Every sign-in flow takes its input object first and the host context second: `requestMagicLink(input, ctx)`,
`verifyMagicLink({ token, ...meta }, ctx)`, `refreshSession({ refreshToken, ...meta }, ctx)`.

### Invariants the engine keeps

- No user row is ever created by auth; the allowlist is re-asked at request, verify, refresh,
  `authenticate` **and** `getMe`. A refresh, `authenticate` or `getMe` by a no-longer-allowed user
  answers `NOT_INVITED` 403 and revokes all their sessions, so a later re-invite starts clean. A
  failed revoke is logged and the 403 stands. `requireAccessToken` reads the JWT only, so a revoke reaches
  it when the access token expires (`jwt.accessTtlSec`): authorise from `authenticate` where that
  lag matters.
- A replayed (already rotated) refresh token revokes every session of its user, unless it arrives
  within `jwt.refreshGraceSec` of its rotation while the successor session is still live: that is
  a second tab, and it gets an access token for the successor and no refresh cookie
  (`refreshSession` resolves `RefreshResult`: a `TokenPair`, or an `AccessOnlyPair` whose
  `refreshToken` / `refreshCookie` are `undefined`). The loser of a concurrent rotation is answered
  the same way, and fails alone (401) when there is no live successor. A thief replaying inside the
  window gets one access token, never a refresh token.
- The other direction: a thief who refreshes first with a stolen token leaves the victim's next
  refresh inside the window answered with access to the thief's session, so theft is noticed only
  once the window closes. Every grace answer logs a warning
  (`Refresh answered from the grace window with a rotated token`, data `{ userId, rotatedSessionId, successorSessionId }`).
- Only a rotated token counts as replayed. A token revoked by logout or a revoke-all has no
  successor, so a refresh racing a logout fails alone (401, warning
  `Refresh with a revoked, never-rotated token`) and the user's other sessions live on. Theft
  detection therefore rests on `findSuccessor`: a store whose `findSuccessor` always returns `null`
  turns every replay into a plain 401 and never revokes the thief's session. A store that prunes
  rotated rows' successors loses reuse detection for those tokens, so prune only rows past their
  `expiresAt`.
- The session row must belong to the refresh token's subject (`String(session.userId) === sub`),
  and so must a grace successor. A mismatch is a store bug: 401 `INVALID_REFRESH_TOKEN`, an error
  log (`Refresh token subject does not match its session row`), no rotation and no revoke-all.
  `String()` lets an adapter hand back a non-string id such as an `ObjectId`.
- Every route response and every `toLambdaHandler` error carries `Cache-Control: no-store`, over
  any value a host `corsHeaders` sets. See [Caching](#caching).
- A verify that fails on a store or `onSignIn` error after consuming the link releases it, so the user can click again; an expired link or a refused address stays spent.
- A released link re-runs `onSignIn` on the next click, so `onSignIn` must be idempotent.
- `sendInviteLink` resolves `{ emailSent }`. `false` means the mailer or the template threw and the
  link is already invalidated: show the admin that the invite did not go out. `requestMagicLink`
  stays silent whatever happens, so an anonymous caller learns nothing.
- A throwing or rejecting `onError` is ignored (it is awaited first) and a throwing `corsHeaders` yields no CORS headers: neither
  replaces the real response or error envelope.
- The redirect target is sanitised on write and on read: only an in-app path survives. Anything else
  (off-origin, a scheme, a backslash or control character, a dot segment that resolves to `//…`, a path that percent-decodes to `//…` or a backslash or fails to decode,
  over 2048 chars, not a string) is ignored, not refused: the link is still sent and lands on `/`. A link to `/` carries no `redirect` parameter.

### Timing

`silent` makes the response body the same for every address, not the response time. A known,
allowed address costs a token write and a mail send (roughly 100–300 ms), while an unknown one
returns after the lookup, so a patient caller can still tell them apart. The per-email limit
(5/hour by default) caps probes per address, and the per-IP limits only help once `clientIp` is
right. A public host that must hide membership sets `minResponseMs` above the mail path's p99, so
every request answers no sooner than that. It costs that latency on every request and a send slower
than the floor still shows; mailing from a queue (e.g. SQS) closes the gap fully. `reject` discloses
membership by design.

### Host wiring

```ts
const auth = createAuthEngine<Customer, Me, Options>({
  users: { findByEmail: repo.getByEmail, findById: repo.getById },
  magicTokens,
  sessions,
  rateLimiter,
  mailer: { send: (m) => mail.send([m.to], m.subject, m.text, m.html) },
  jwt: { accessSecret, refreshSecret, issuer: 'my-api', audience: 'my-app' },
  magicLink: { baseUrl: 'https://app.example.com' },
  email: { subject: 'Sign in', intro: 'Use the link below to sign in:', linkLabel: 'Sign in' },
  toMe: (u) => ({ id: u.id, email: u.email }),
})

// one Lambda per route
const handlers = createAuthHandlers(auth, { corsHeaders, clientIp: { trustedProxyHops: 0 } })
export const verifyMagicLink = handlers.verifyMagicLink
```

A host with its own controller envelope takes the bare routes instead and wraps each `handle` itself,
honouring `fallbackResponse` and `clearCookiesOn401`:

```ts
const routes = createAuthRoutes(auth, { corsHeaders, clientIp: { trustedProxyHops: 0 } })
```

### Protect a handler

Every protected handler gets a guard. The guard refuses a request with no identity, whatever sits in front
of the Lambda. Inside the handler `session` is never `null`.

**One service, roles from the database** (a demotion or a revoke applies on the next request):

```ts
const adminGuard = createGuard({
  // A function: the engine throws on a missing secret, and a module must survive its import.
  source: fromEngine(() => auth, { trustedOrigins: [ADMIN_ORIGIN], context: () => ({ logger }) }),
  authorize: ({ user }) => user.roles.includes('admin'),
  onDenied: (error) => json(error.status, { type: error.code }),
})

export const handler = adminGuard(async (event, { session, context }) => {
  return json(200, await orders.list(session.user.id))
})
```

**Behind a gateway authorizer** (needs no secret; roles are as old as the token):

```ts
const staffGuard = createGuard({ source: fromGateway(), onDenied })

export const list = staffGuard(async (event, { session }) => …)
export const pay = staffGuard({ authorize: ({ roles }) => roles.includes('billing') }, async (event, { session }) => …)
// Also started by an EventBridge schedule, which has no caller: `session` is nullable here.
export const report = staffGuard({ allowSchedule: true }, async (event, { session }) => …)
```

- A route rule adds to the base `authorize`. It never replaces it.
- `onDenied` is required: only the host knows its envelope and CORS headers. It returns the response or
  throws the host's error. Return it when nothing outside the guard maps a throw to a response.
- 401 means "not signed in", 403 means "signed in but not allowed". `fromGateway` answers a missing context
  with a **403**. A deploy probe that expects the gateway's own 401 then still notices a lost authorizer.
- `fromEngine` checks the origin of a cookie request before it calls the engine. `trustedOrigins` is
  required; an empty list refuses every request that has an `Origin`. A bearer request skips the check.
- Let the types of `fromEngine` be inferred, or pass both, the user and the context: with one given, the context
  falls back to `AuthContext`.
- A store that is down throws. It is never reported as "signed out". A host that sets `createError` gets its
  own error thrown, not a call of `onDenied`.
- `onDecision` sees every outcome (`allow`, `schedule`, `deny`, `error`) with a reason, for logs and metrics.
  Its `event` holds the session cookie: do not log it whole.
- Local dev has no gateway: pass `fromGateway({ localSession })`, and return `null` from it on any deployed
  function.

`@wl/auth-be/testing` helps to keep it that way. `gatewayEvent({ sub, roles })` is the event a handler gets
behind the authorizer. `findUnprotectedRoutes(manifest, publicRoutes)` lists the routes of a parsed
`serverless.yml` that are neither protected nor on an explicit public list.

### Permissions

A role says who the caller is, a permission says what the caller may do. The host writes one table; the server
and the UI read the same one.

```ts
// permissions.ts, plain data that both sides can import
export const ROLE_PERMISSIONS = {
  operator: {},
  billing: { billing: ['read', 'write'] },
} as const
```

```ts
import { createPermissions } from '@wl/auth-be/permissions'

const permissions = createPermissions(ROLE_PERMISSIONS)

// With createAuth: roles come from `rolesOf`, or from `user.roles` without it.
const auth = createAuth({ …, permissions })
export const report = auth.protect({ can: { billing: ['read'] } }, async (event, { session }) => …)

// With createGuard: say where the session keeps its roles.
const staffGuard = createGuard({
  source: fromGateway(),
  access: { permissions, rolesOf: ({ roles }) => roles },
  onDenied,
})
export const pay = staffGuard({ can: { billing: ['write'] } }, async (event, { session }) => …)

// In a UI
const canPay = permissions.check(user?.roles, { billing: ['write'] })
```

- **The server decides.** The check in a UI only hides what would answer 403.
- A UI imports `@wl/auth-be/permissions` and never the root of the package, which holds the token code.
- The roles of one user add up. Every action of every resource in `can` is needed. For "one or the other", or a
  rule about one record, use `authorize`. Both can stand on one route, and then both must pass.
- A table cannot take a right away. Drop the roles of a restricted session before the guard, for example in
  the `authorize` of [the gateway layer](#add-the-gateway-layer).
- An unknown role grants nothing. An empty request (`can: {}`) refuses everybody. The refusal is a 403, and
  `onDecision` gets the reason `permission` (`rule` for `authorize`) and the `can` of the route.
- **A route without `can` is open to every signed-in caller**, as before. Keep a list of the routes with the
  permission each one needs, and test it against the handlers.
- A schedule let in with `allowSchedule` has no caller, so nothing is checked.
- Write the table `as const`. Then a typo in a route does not compile. A table typed as `Record<string, …>`
  accepts any name, and the typo is only a 403.
- Let the types of `createAuth` and `createGuard` be inferred, or pass all of them. With only some, the table is
  refused with "not assignable to type 'undefined'" or "'never'".

### Fresh access

A token is as old as its `accessTtlSec` allows, 15 minutes by default. For most routes that is fine: they need no
read of the store. A route that moves money, shows personal data or manages access should not wait that long.
Mark it `fresh`, and the guard asks the store again before the handler runs.

```ts
const staffGuard = createGuard({
  source: fromGateway(),
  access: { permissions, rolesOf: ({ roles }) => roles },
  // `null`: this person has no access any more.
  loadFresh: async (session) => {
    const row = await staff.find(session.sub)

    // Only what the token holds too: the gateway may have cut its roles down.
    return row && { ...session, roles: session.roles.filter((role) => row.roles.includes(role)) }
  },
  onDenied,
})

export const pay = staffGuard({ can: { billing: ['write'] }, fresh: true }, async (event, { session }) => …)
```

- The rules run twice, on the token and on the loaded session, and both must pass. So `fresh` takes access away at
  once, and a new role still needs a new token. The handler gets the loaded session, so `loadFresh` must not put
  into it what the token lacks.
- `null` is a 403 with the reason `revoked`. A store that is down throws, and the handler does not run.
- `fresh` on a guard without `loadFresh` refuses everybody, with the reason `no_fresh_source`.
- `createAuth` and `fromEngine` load the user on every request, so they need no `fresh`. `auth.protect` accepts it;
  a guard over `fromEngine` needs a `loadFresh` for it.
- A schedule let in with `allowSchedule` has no caller to load.

### Add the gateway layer

Use it when several services share one REST API and one session, or when much anonymous traffic hits
protected routes. It refuses early, before the business Lambda starts. It does not replace the guard: a
deploy or a hand edit can detach it, and then only the guard is left.

```ts
export const handler = async (event: APIGatewayRequestAuthorizerEvent) => authorizer(event)

const authorizer = createGatewayAuthorizer({
  issuer,
  audience,
  accessSecret: process.env.ACCESS_SECRET,
  trustedOrigins: [ADMIN_ORIGIN],
  // `roles` are the ones the handlers will see.
  authorize: ({ session }) =>
    session.roles.includes('operator')
      ? { effect: 'allow', roles: session.roles }
      : { effect: 'unauthorized', reason: 'not_allowed' },
})
```

- Set `AuthorizerResultTtlInSeconds: 0` and no `IdentitySource`. The policy names one method, and a cached
  policy answers for every method of the API.
- The checks run in this order: token (401), `authorize` → `unauthorized` (401), origin (403), `authorize` →
  `deny` (403).
- A missing or short secret refuses every request and reports `not_configured`. Put an alarm on it.
- API Gateway answers a refusal itself, so CORS headers for 401 and 403 belong in its `GatewayResponse`s.

### Google sign-in

Server-side authorization code flow with PKCE (S256), `state` and `nonce`: the browser only
navigates, and the ID token never reaches it. A successful sign-in opens the same session as a magic
link (same cookies, same session rows, same refresh and logout); its access token carries
`authMethod: 'google'`, and that survives a refresh. No `google` key means one switch off: the engine
has no `google` member and `createAuthRoutes` / `createAuthHandlers` return no Google routes.
Before turning it on in a stage: an OAuth client for that stage in the Google console, its client ID
and secret in the secret store, the exact callback URI registered, `__Secure-google_oauth` on the
CloudFront cookie allowlist, and outbound HTTPS for the Lambdas (below).

Wiring:

```ts
const auth = createAuthEngine<Customer, Me, Options>({
  // …as above…
  google: {
    clientId,
    clientSecret, // from Doppler, never committed
    redirectUri: 'https://app.example.com/api/v1/auth/google/callback',
    // hostedDomains: ['example.com'], // staff tools: only these Workspace domains may sign in
    // resolveUser: async (identity, ctx) => customers.findByGoogleSub(identity.sub, ctx),
  },
})

const handlers = createAuthHandlers(auth, { corsHeaders, clientIp: { trustedProxyHops: 0 } })

// The keys are optional, so narrow once; the config says Google is on.
if (!handlers.googleStart || !handlers.googleCallback) throw new Error('google sign-in is not configured')

export const googleStart = handlers.googleStart
export const googleCallback = handlers.googleCallback
```

Two serverless routes, both `GET`, both answer a `302` with `Location` and `Cache-Control: no-store`:

| Route            | Path (as you map it)                  | Reads                                          |
| ---------------- | ------------------------------------- | ---------------------------------------------- |
| `googleStart`    | any, e.g. `/api/v1/auth/google/start` | `?redirectTo=` (sanitised like a magic link's) |
| `googleCallback` | the path of `redirectUri`             | `code`, `state`, `error`                       |

Because the keys are optional, `(typeof routes)[keyof typeof routes]` now includes `undefined`. A host
that indexes the routes generically wraps it in `NonNullable<…>`.

**Google console.** Register the redirect URI verbatim, one per stage: scheme, host, path, no
trailing slash and no fragment. Google compares it byte for byte
([Web server OAuth: redirect URI validation](https://developers.google.com/identity/protocols/oauth2/web-server)),
and the same `redirectUri` goes to the authorization request and the code exchange. Construction
throws unless `redirectUri` is absolute, `https:` (or `http:` on `localhost`, `127.0.0.1` or
`*.localhost`), has no `#`, and is on the same origin as `magicLink.baseUrl`: the callback sets the
session cookies, so it must answer on the origin the SPA reads them from. `errorPath` must survive
`sanitizeRedirectUrl` unchanged and carry no `?` or `#`, and `hostedDomains`, when set, must be a non-empty list of non-empty
strings (an empty list would refuse everyone, so it throws).

**Outbound HTTPS.** The callback calls Google's token endpoint and fetches its signing keys
(`https://www.googleapis.com/oauth2/v3/certs`, cached by `Cache-Control`; a failed refresh keeps the
cached keys and retries after 60 s, logging `Google JWKS refresh failed`), with a 5 s timeout. A
Lambda in a VPC needs a NAT gateway (or an equivalent egress) for that; without one every sign-in
ends `failed` at step `token-exchange`.

**The state cookie.** `start` sets `__Secure-google_oauth`: a signed JWT holding `state`, `nonce`, the
PKCE verifier and the sanitised redirect, `HttpOnly; Secure; SameSite=Lax; Path=<the pathname of
redirectUri>; Max-Age=600`. It is cleared on every outcome. `Lax` lets it ride the top-level GET back
from Google; it binds the callback to the browser that started the flow (login CSRF). The
CloudFront behaviour for the callback must forward this cookie name, or every sign-in ends
`invalid_state`. There is one slot per browser: a second tab's start overwrites the first, whose
callback then ends `invalid_state`; the user retries in one tab.

**PKCE and leaked codes.** The authorization code reaches the callback in a query string, so it can
land in CloudFront or API Gateway access logs. The code is useless without the PKCE verifier, which
lives only in the signed cookie, and it is single-use and short-lived at Google.

**Who is let in.** `email_verified` and `hostedDomains` are always enforced (the ID token's `hd`
claim must be one of the domains, case-insensitive), and `hasAccess` always applies. No user is ever
created. The ID token is verified against Google's JWKS with RS256 only: signature, `iss`
(`https://accounts.google.com` or `accounts.google.com`), `aud` = `clientId`, `nonce`, `exp`, with
numeric `exp` and `iat` and non-empty `sub` and `email`
([OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect),
[verify an ID token](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)).

- Default (no `resolveUser`): the email must be one Google is authoritative for, a `@gmail.com`
  address or an ID token with an `hd` claim, and is matched through `users.findByEmail` (lower-cased).
  Any other address, such as a personal Google account on a custom domain, is refused.
- With `resolveUser(identity, ctx)`: its answer is final. `null` or `undefined` refuses, with no email
  fallback. It receives `{ sub, email, emailVerified, emailAuthoritative, hostedDomain }` plus the host
  context, after the `email_verified` and `hostedDomains` checks. Accepting an identity with
  `emailAuthoritative: false` is the host's risk.
- Gmail aliases are not normalised: `@googlemail.com`, dots in the local part and `+tags` do not match
  a stored `@gmail.com` row, and only case is folded.

**`sub` is the stable identifier, not the email.** Google documents that an address can be reassigned
to a different person, while `sub` never is. The email default trusts the address, so a user row
whose address Google later hands to someone else would admit that person. A host that cares links by
`sub`: add a `googleSub` column to the user table, make `resolveUser` look the row up by
`identity.sub` and, on first sign-in, bind it after matching the email (and the `hostedDomain`).

**Failures.** Every failure is a `302` to `${baseUrl}${errorPath}?auth_error=<reason>`, with
`&redirect=<encoded>` appended when the redirect is not `/` (`invalid_state` never carries one: the
redirect is unknown until the cookie proves authentic). The reason is a closed list; the log `step`
says where it broke, for log searches:

| `auth_error`    | Means                                       | Log `step`                                                                            |
| --------------- | ------------------------------------------- | ------------------------------------------------------------------------------------- |
| `cancelled`     | The user closed Google's consent screen.    | `provider-error` (logged at info)                                                     |
| `invalid_state` | No, forged, expired or mismatched state.    | `missing-cookie`, `bad-signature`, `expired`, `mismatch`                              |
| `not_allowed`   | Google answered, this user may not sign in. | `email`, `hosted-domain`, `user`                                                      |
| `rate_limited`  | The per-IP budget is spent.                 | `rate-limit`                                                                          |
| `failed`        | Anything else.                              | `provider-error` (other Google errors), `token-exchange`, `jwks`, `id-token`, `store` |

The `Google sign-in failed` log carries `{ data: { reason, step } }` and never a token, code, email or
Google `sub`; cancellations log at info, store errors at error, the rest at warn. The rate budget is
`rateLimits.perIpVerify`, keyed `${keyPrefix}:google:ip:<ip>`.

### Session cookies

Both are `HttpOnly; Secure; SameSite=Lax` with no `Domain`; a host cannot turn that off.

| Cookie                   | Path           | Prefix                                                                                                                                 |
| ------------------------ | -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `__Host-access_token`    | `/`            | `__Host-`: only this host can set it, so a sibling subdomain cannot plant one. It needs `Path=/`; another path throws at construction. |
| `__Secure-refresh_token` | `/api/v1/auth` | `__Secure-`: only over https. The narrow path keeps the long-lived token off every other request, which rules `__Host-` out.           |

Keep these names: a cookie belongs to its host, so two apps do not clash. Set your own only when two apps share
one host. A CDN that forwards cookies by name, and a WAF or log that masks them by name, must know both. Every
service that reads the access cookie must be deployed together with a change of its name. After such a change, revoke
every session opened before it: browsers can no longer sign those out, and their refresh tokens live on.

### Client IP

The per-IP rate limits key on the client IP, and for IPv6 on its `/64`: one customer owns all the addresses in it. Everything left of the hops you trust in
`X-Forwarded-For` is client-supplied, so `clientIp.trustedProxyHops` must count exactly the proxies
you run in front of API Gateway:

| Topology                                              | `trustedProxyHops`                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Regional API Gateway, called directly                 | `0`                                                                                   |
| Edge-optimized API Gateway, called directly           | `0`: AWS's own edge hop is already folded into `sourceIp` (confirm in a dev stage)    |
| CloudFront → API Gateway (regional or edge-optimized) | `N`, measured: log `X-Forwarded-For` and `sourceIp` in a dev stage and count our hops |

Precondition for any `N > 0`: the `execute-api` endpoint must not be reachable directly, or a
caller who bypasses CloudFront forges the whole chain. `0` stays spoof-proof either way, at the cost
of keying every user behind one CloudFront edge on that edge's IP.

With `0`, the routes log one warning per `createAuthRoutes` instance when the leftmost
`X-Forwarded-For` entry differs from `sourceIp`
(`X-Forwarded-For names a client other than sourceIp; check clientIp.trustedProxyHops`, data
`{ forwardedCount }`): that is what a CloudFront in front looks like. A spoofed header triggers it
too.

### Caching

`/me`, verify and refresh answer per user, so no cache may keep them. The CloudFront behaviour in
front of the auth routes must use the managed `CachingDisabled` cache policy, or a policy with
MinTTL = 0: with MinTTL above 0, CloudFront caches a response despite `Cache-Control: no-store`
([CloudFront: managing how long content stays in the cache](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Expiration.html)).
The `no-store` the engine sets is defence in depth, not the control.

A host with its own controller envelope (bare `createAuthRoutes`, no `toLambdaHandler`) gets
`no-store` on every route response, and adds `Cache-Control: no-store` to its own error responses.

### Test a protected handler

`@wl/auth-be/testing` has `signInAs(auth, user)`: it opens a real session and returns `{ headers }` for the
event. With an engine, pass `{ api: engine }`. The user must be in the `users` store, because the guard loads
the row again. `createMemoryStorage()` gives a test its own empty stores.

### Store contract kit

The types cannot say that a consume is single-use or a rotation atomic, and an in-memory fake cannot
race. `@wl/auth-be/testing` exports those rules as cases that need no test runner: each is
`{ name, securityCritical, run(makeStore) }`, and `run` rejects with `Store contract: …` when the
store breaks the rule. Every case uses fresh random emails, ids and keys, so it can run against a
shared dev database. Run them in the host's suite against the real adapter and database:

```ts
import { magicTokenStoreContract, rateLimiterContract, sessionStoreContract } from '@wl/auth-be/testing'

describe('session store', () => {
  for (const c of sessionStoreContract) it(c.name, () => c.run(makeMongoSessions))
})
```

The security-critical cases (`securityCritical: true`); a store that fails one lets a stolen or
replayed token through:

| Case                                                                                | What a failure means                                                                |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `10 concurrent consumes return the token exactly once`                              | One link signs in more than once.                                                   |
| `release after a newer token for the same email leaves the old one dead`            | A superseded link comes back to life after a failed sign-in.                        |
| `10 concurrent rotates of one id: exactly one wins and one successor row exists`    | One refresh token forks into several live sessions.                                 |
| `findByTokenHash returns a revoked row with revokedAt set`                          | A replayed token reads as unknown, and reuse goes unnoticed.                        |
| `after rotate, the old row is returned with revokedAt set`                          | A rotated token still refreshes.                                                    |
| `findSuccessor returns the successor while findByTokenHash(old) still returns old`  | A replay is a plain 401 and the thief's session lives on.                           |
| `findSuccessor returns a successor that has since been rotated, with revokedAt set` | A replay two or more rotations old is a plain 401 and the thief's session lives on. |

## Known residual risks

Accepted on purpose; each has what a host does about it.

| Risk                                                                                                                                                                                                                                    | What the host does                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cookies are fixed at `HttpOnly; Secure; SameSite=Lax`, host-only. Safari refuses a `Secure` cookie on `http://localhost`; Chrome and Firefox accept it there.                                                                           | Develop locally in Chrome or Firefox, or over https.                                                                                                                                                                     |
| Anyone can spend a victim's per-email budget (5 links/hour): in `silent` mode the caller sees OK and the victim gets nothing. Keying by email + IP would reopen mail bombing from rotating IPs.                                         | Tune `rateLimits` if it bites; staff can sign in with Google meanwhile, which has no per-email budget. Rate-limit warnings log the raw client IP, on purpose.                                                            |
| Login CSRF on verify: an attacker can make a victim's browser redeem the attacker's link and land in the attacker's account. Low impact on invite-only tools: it needs an allowed account, and the victim sees the attacker's identity. | Nothing: accepted for invite-only tools. Google sign-in does not have this half: the state cookie binds the callback to the browser that started it.                                                                     |
| The raw link token rides in a GET query string (to the SPA, then `GET verify`), so it can land in CloudFront or API Gateway access logs. It is single-use, hashed at rest, and dies in 15 min (72 h for an invite).                     | Keep query strings out of CloudFront standard logs, or restrict who reads them. A Google `code` in a log is useless: see [Google sign-in](#google-sign-in).                                                              |
| FE: on a cold load, a `/me` failure that is not a 401 (5xx, network) settles `unauthenticated`, so a blip sends the user to sign-in with valid cookies. On an open page the user stays.                                                 | Nothing: the cookies are still valid, so a reload once the API answers restores the session.                                                                                                                             |
| Email matching: the engine lower-cases the address, then calls `findByEmail(lowercased)`. A row stored as `Ada@example.com` never matches.                                                                                              | Store emails lower-cased, or look them up case-insensitively; migrate existing rows. The same holds for Google, and Gmail aliases (`@googlemail.com`, dots, `+tags`) are separate strings the engine does not normalise. |
| The Lambda adapter reads API Gateway REST (v1) events only.                                                                                                                                                                             | For HTTP API (v2), call the engine directly (see [Extending](#extending)).                                                                                                                                               |
| `rateLimits.keyPrefix` defaults to `'magic'` and also namespaces the refresh budget. The name is historical; renaming it would re-key live budgets.                                                                                     | Keep it.                                                                                                                                                                                                                 |
| A de-invited user's open tab hits `authenticate` on every request until the access token expires, and each one repeats `revokeAllForUser`.                                                                                              | Make `revokeAllForUser` a single conditional update (`UPDATE … SET revoked_at = now() WHERE user_id = ? AND revoked_at IS NULL`, Mongo `updateMany({ userId, revokedAt: null }, …)`), so the repeats stay cheap.         |
| Google's `sub`, not the address, is the stable identity; the default email match trusts an address Google may reassign.                                                                                                                 | Link by `sub`: `resolveUser` and a `googleSub` column (see [Google sign-in](#google-sign-in)).                                                                                                                           |
| One Google sign-in per browser at a time: a second tab's start overwrites the state cookie and the first tab ends `invalid_state`.                                                                                                      | Nothing: the user retries in one tab.                                                                                                                                                                                    |

## Layout

One folder per concern; `src/index.ts` is the public entry (plus `src/permissions.ts`, which a browser may import, and
`src/testing/index.ts` for the store contract kit), so files can move without touching a host.

| Path                               | Owns                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth-engine.ts`, `auth-config.ts` | The composition root: the host config and `createAuthEngine`, which wires `session/` and the sign-in method from it.                                                                                                                                                                                                                                     |
| `ports.ts`                         | What the host implements: user / token / session stores, rate limiter, mailer, logger.                                                                                                                                                                                                                                                                   |
| `errors.ts`, `tokens.ts`           | `AuthError` and its codes; JWT signing and verifying, raw link tokens.                                                                                                                                                                                                                                                                                   |
| `permissions.ts`                   | `@wl/auth-be/permissions`: the role table and its check. It imports nothing.                                                                                                                                                                                                                                                                             |
| `rate-limit.ts`                    | Budgets, their defaults, and the gate every flow counts against.                                                                                                                                                                                                                                                                                         |
| `http/`                            | Framework-free request helpers: `headers.ts`, `cookies.ts`, `redirect.ts`, `request-origin.ts`.                                                                                                                                                                                                                                                          |
| `session/`                         | What a session does whichever way it was opened: `session-issuer.ts` (mint, rotate), `session-service.ts` (refresh, logout, request readers), `verify-session.ts` (for a sibling API).                                                                                                                                                                   |
| `google/`                          | The Google sign-in method: `config.ts` (the config and its checks), `google-sign-in.ts` (start, callback, user resolution), `id-token.ts` (JWKS, ID-token verification), `state-cookie.ts`, `pkce.ts`.                                                                                                                                                   |
| `magic-link/`                      | The sign-in method: `config.ts`, `validation.ts`, `email.ts` (built-in template), `sender.ts` (mint + mail), `magic-link-flows.ts` (request, invite, verify).                                                                                                                                                                                            |
| `lambda/`                          | `auth.ts`: `createAuth`, the one-config entry over everything below. The API Gateway adapter: `client-ip.ts`, `cors-headers.ts`, `routes.ts`, `handler.ts`; the handler guard: `guard.ts`, its sources `engine-source.ts` and `gateway-context.ts`, `session-source.ts`; the authorizer: `gateway-authorizer.ts`. Nothing outside it knows about Lambda. |
| `testing/`                         | `@wl/auth-be/testing`: the store contract kit, `memory-storage.ts`, `sign-in-as.ts`, `route-coverage.ts`, `gateway-event.ts`. No runner, no dependency.                                                                                                                                                                                                  |
| `e2e-login.ts`                     | The test-only sign-in, built on `issueSession`.                                                                                                                                                                                                                                                                                                          |

Tests sit in the `__tests__/` beside the code they cover; the in-memory stores and the sign-in round
trip they share are in `src/__tests__/helpers/`. `pnpm run test-report` enforces 100% coverage.

### Extending

- Another storage, mailer or rate limiter: implement the interface in `ports.ts`; nothing else changes.
- Another transport (Express, Fastify, API Gateway v2): call the engine's methods directly, the way
  `lambda/routes.ts` does. Only `lambda/` reads a Lambda event.
- Another way to sign in (Google is one, built this way): resolve the user your own way, then call `auth.issueSession(user, meta, ctx)`
  for the same cookies and session row. `e2e-login.ts` is the worked example.
- Host-specific behaviour goes through config (`hasAccess`, `rolesOf`, `onSignIn`, `validate`,
  `renderEmail`, `createError`), never through a fork of the engine.
