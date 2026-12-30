# @wl/auth-fe

Sign-in for a React app: magic link, optional Google, the session and an authenticated `fetch`, in one object.
It renders no markup of its own. The API is `@wl/auth-be`.

## Quick start

**1. Create it once.**

```ts
// lib/auth-client.ts
import { createAuthClient } from '@wl/auth-fe'

export const auth = createAuthClient<User>({ basePath: '/api/v1/auth' })
export const { useSession } = auth
```

**2. Add the sign-in page and the page the emailed link opens** (`/auth/verify?token=…`).

```tsx
<AuthProvider client={auth}>{children}</AuthProvider> // once, at the root: the containers need it

<AuthFormContainer
  redirectTo={search.redirect}
  onAuthenticated={(to) => navigate({ to, replace: true })}
  render={(form) => <SignInForm {...form} />}
/>

<AuthVerifyContainer
  token={search.token}
  redirectTo={search.redirect}
  onVerified={(to) => navigate({ to, replace: true })}
  render={({ status, error }) => <VerifyStatus status={status} code={error?.code} />}
/>
```

**3. Read the user anywhere.** No type annotation, no provider, no first load to start by hand.

```tsx
const { user, status, error } = useSession()
```

**4. Call your API.** A 401 gets one refresh and one repeat.

```ts
const response = await auth.fetch('/api/v1/trips')
```

## Methods

| Method                                     | `data` on success                                                          |
| ------------------------------------------ | -------------------------------------------------------------------------- |
| `signIn.magicLink({ email, redirectTo? })` | `{ email }`, trimmed and lower-cased                                       |
| `signIn.google({ redirectTo? })`           | returns nothing: the page leaves for Google. Throws without `google: true` |
| `verifyMagicLink({ token })`               | `{ user, redirectTo? }`                                                    |
| `getSession()`                             | `{ user }`, or `null` when signed out                                      |
| `signOut()`                                | `null`. The browser is signed out even when `error` is set                 |
| `useSession()`                             | returns `{ user, status, error }`                                          |
| `peekSession()`                            | returns `{ user, status, error }` as last known, with no request           |
| `fetch(input, init?)`                      | returns the `Response`                                                     |
| `refreshSession()`                         | returns `'refreshed'`, `'expired'` or `'unreachable'`. For a keepalive     |
| `expireSession()`                          | returns nothing. Signs out on screen, with no request                      |

The first five answer `{ data, error }` (except `signIn.google`) and never reject. No method reads `this`.

### Errors

`error` is `{ code, message, status? }`. `message` is for logs; choose the text on screen by `code`:

| `code`                             | Meaning                                                                                                                                                                |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the API's own, e.g. `RATE_LIMITED` | The `type` of the error body.                                                                                                                                          |
| `SESSION_UNAVAILABLE`              | The link was accepted, but the user could not be loaded. The link is spent, so do not offer a new one: a button that calls `getSession()` and then navigates is right. |
| `NETWORK_ERROR`, `TIMEOUT`         | No answer, or none in time: 10 s for a refresh or a sign-out, 30 s for the rest.                                                                                       |
| `INVALID_RESPONSE`, `UNKNOWN`      | A 2xx with an unexpected body; a failure without a `type`.                                                                                                             |

`getSession()` answers a signed-out visitor with `{ data: null, error: null }`. An `error` means it could not find out.

### Options

| Option           | Default           | Meaning                                                                                                                                         |
| ---------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `basePath`       | `/api/v1/auth`    | Where the API mounts its auth routes.                                                                                                           |
| `paths`          | see right         | Routes mounted elsewhere, relative to `basePath`. Defaults: `/magic-link`, `/magic-link/verify`, `/me`, `/refresh`, `/logout`, `/google/start`. |
| `baseUrl`        | `''`              | Another origin for the API.                                                                                                                     |
| `google`         | `false`           | Turns on `signIn.google`. See [Google](#google).                                                                                                |
| `credentials`    | `same-origin`     | For every auth request.                                                                                                                         |
| `fetch`          | the global        | Looked up at call time, so a stub installed later works.                                                                                        |
| `navigate`       | `location.assign` | The full-page redirect to Google.                                                                                                               |
| `initialSession` | not known yet     | `{ user }` or `null` (signed out), for tests and SSR.                                                                                           |

## Session rules

- **A dropped connection is not a sign-out.** On an open page only a 401 or a 403 `NOT_INVITED` ends the session.
  After any other failure `useSession` keeps the user and sets `error`.
- **One refresh.** Parallel callers share a request, and tabs that ask within 5 s share its result. Do not write
  another refresh next to it: the API reads one token sent twice as theft and ends every session of the user.
- **Refresh, verify and sign-out take turns**, across tabs, because each one writes the cookies.
- **`auth.fetch`** covers the API's origin, except the routes that send a link, verify, refresh or log out. It
  repeats nothing once another user has signed in in this tab, and it does not repeat a `ReadableStream` body.
- **Sign-out** changes the screen when the logout has settled. On a dead connection that takes up to 20 s:
  disable the button while the promise is open.

Known limits:

- A refresh answer lost on the way leaves the browser with a rotated token. The next refresh works only within
  the API's grace window (30 s by default); a later one ends every session of the user.
- A refresh in another tab that takes over 10 s can outlive a sign-out. After `NETWORK_ERROR` or `TIMEOUT` from
  `signOut` the session on the server may still live.
- Without Web Locks (an insecure origin) or with storage blocked, all of this holds per tab.
- When another tab signs in as somebody else, this tab shows the old user until its next `getSession()`, and its
  requests, a repeat by `auth.fetch` included, already carry the new cookies.
- Two versions of the UI open side by side, before and after an upgrade to this client, do not take turns with each
  other. The API's grace window covers a double refresh.
- A cold load during an outage shows the sign-in page, with `error` set.

## Containers

All take render props, and need `<AuthProvider client={auth}>` above them.

- `AuthFormContainer({ redirectTo?, onAuthenticated, authError?, render })`. `render` gets
  `{ status, loading, sentToEmail, error, onSubmit({ email }), onUseDifferentEmail, google, authError }`. The
  form state outlives the component, so "check your inbox" survives a closed prompt.
- `AuthVerifyContainer({ token?, redirectTo?, onVerified, render })`. `render` gets `{ status, error }` with status
  `idle`, `loading` or `error`; without a token `error` is `null`. The server's `redirectTo` wins over the prop.
- `UserMenuContainer({ onSignedOut, render })`. Renders nothing unless signed in; `render` gets `{ user, onSignOut }`.
- `RequireAuthContainer({ onUnauthenticated, onSignedOut, fallback, hasAccess?, renderDenied?, children })`. Mounts
  `children` only for a signed-in user whom `hasAccess` accepts. This is display, not a control: the API must refuse.

To hide what a role may not do, check the table of the server with
[`@wl/auth-be/permissions`](../auth-be/readme.md#permissions). `me` must answer with `roles`:

```tsx
const { user } = auth.useSession()
const canPay = permissions.check(user?.roles, { billing: ['write'] })
```

Every target handed to a callback went through `safeRedirect`: an in-app path, else `/`.

## Google

```tsx
export const auth = createAuthClient<User>({ google: true })

<AuthFormContainer
  redirectTo={search.redirect}
  authError={search.auth_error}
  onAuthenticated={(to) => navigate({ to, replace: true })}
  render={(form) => (
    <>
      {form.authError && <p>{AUTH_ERROR_TEXT[form.authError]}</p>}
      <SignInForm {...form} />
      {form.google && <button onClick={form.google.onStart}>Continue with Google</button>}
    </>
  )}
/>
```

The page leaves for Google and comes back signed in, or to the sign-in page with `?auth_error=<reason>`:

| Reason          | Show                                                     |
| --------------- | -------------------------------------------------------- |
| `cancelled`     | The user closed Google's screen: usually nothing.        |
| `invalid_state` | The attempt expired or came from another tab: try again. |
| `not_allowed`   | This Google account may not sign in here.                |
| `rate_limited`  | Too many attempts: wait a little.                        |
| `failed`        | Something went wrong: try again, or use the email link.  |

Drop `auth_error` from the URL once it is shown, or a reload shows it again. Google refuses OAuth inside a
WebView: in a native build leave `google` off and use the magic link.

## Test a component

Stub the network, not the client: the containers accept only what `createAuthClient` made.

```tsx
const auth = createAuthClient<User>({ initialSession: { user }, fetch: fakeFetch })
```

A component that imports the app's own `auth` reads the global `fetch`, so stub that one, and set the state with
`auth.getSession()` or `auth.expireSession()`.

## Portability

No runtime dependencies and no imports from `apps/*` or `packages/*`; `react` 19 is the only peer. To reuse it,
copy `src` and `tsconfig*.json`. The API must use cookie sessions and answer:

- `POST /magic-link { email, redirectTo? }`, `POST /refresh`, `POST /logout`
- `GET /magic-link/verify?token=` with `{ ok: true, redirectTo? }`
- `GET /me` with the user object, unwrapped
- failures with `{ type, message }`

## Layout

- `src/features/auth/services/`: `main.ts` (`createAuthClient`), `api.ts` (the requests), `libs.ts` (`safeRedirect`).
- `src/features/auth/containers/`: the provider and the four containers.
- `src/lib/`: `session-store.ts` (state, generations), `cookie-queue.ts` (turns), `refresh-clock.ts` (the stamp tabs
  share), `auth-fetch.ts`, `auth-context.ts` (hooks), `auth-types.ts`.

## Commands

```bash
pnpm --filter @wl/auth-fe run build        # tsc -b → dist (apps consume dist: rebuild after edits)
pnpm --filter @wl/auth-fe run ts-check
pnpm --filter @wl/auth-fe run eslint-check
pnpm --filter @wl/auth-fe run test
```
