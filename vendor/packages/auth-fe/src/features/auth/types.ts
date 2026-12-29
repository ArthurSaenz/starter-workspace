import type { ReactNode } from 'react'

import type {
  AuthClient,
  AuthClientError,
  AuthRedirectError,
  AuthResult,
  AuthStatus,
} from '../../lib/auth-types.js'

export type {
  AuthClient,
  AuthClientError,
  AuthErrorCode,
  AuthRedirectError,
  AuthResult,
  AuthSession,
  AuthStatus,
  MagicLinkInput,
  RefreshOutcome,
} from '../../lib/auth-types.js'

/** Each is relative to `basePath`. */
export interface AuthPaths {
  /** POST `{ email, redirectTo? }`: emails the sign-in link. */
  requestMagicLink: string
  /** GET `?token=`: exchanges the link's token for the session cookies. */
  verifyMagicLink: string
  /** GET: the signed-in user. */
  me: string
  /** POST: rotates the session from the refresh-token cookie. */
  refresh: string
  /** POST: ends the session. */
  logout: string
  /** GET `?redirectTo=`: the API's Google OAuth start. */
  googleStart: string
}

export interface AuthClientOptions<TUser> {
  /** Where the API mounts its auth routes; `/api/v1/auth` by default. */
  basePath?: string
  /** Prefix for every request; `''` (same origin) by default. */
  baseUrl?: string
  /** For an API that mounts some routes elsewhere under `basePath`. */
  paths?: Partial<AuthPaths>
  /** Turns on `signIn.google`. The API must have Google configured too. */
  google?: boolean
  /** Defaults to the global `fetch`, looked up at call time. */
  fetch?: typeof fetch
  credentials?: RequestCredentials
  /** Performs the full-page Google redirect; defaults to `location.assign`, looked up at call time. */
  navigate?: (url: string) => void
  /** For tests and SSR. Omitted: not known yet. `null`: signed out. */
  initialSession?: { user: TUser } | null
}

export interface AuthProviderContainerProps<TUser> {
  client: AuthClient<TUser>
  children?: ReactNode
}

export interface AuthFormRenderProps {
  status: AuthStatus
  loading: boolean
  sentToEmail: string | null
  /** Choose the text by `error.code`. */
  error: AuthClientError | null
  onSubmit: (values: { email: string }) => Promise<AuthResult<{ email: string }>>
  onUseDifferentEmail: () => void
  /** `null` unless the client has `google: true`. */
  google: { onStart: () => void } | null
  authError: AuthRedirectError | null
}

export interface AuthFormContainerProps {
  /** Where to land after sign-in; passed through `safeRedirect`. */
  redirectTo?: string
  /** Fired when the session is (or becomes) authenticated, with the safe redirect target. */
  onAuthenticated: (target: string) => void
  /** The router's `auth_error` search param; an unknown value renders as `null`. */
  authError?: string | null
  render: (props: AuthFormRenderProps) => ReactNode
}

export interface AuthVerifyRenderProps {
  status: 'idle' | 'loading' | 'error'
  /**
   * `null` for a page opened without a token. `SESSION_UNAVAILABLE` means the link worked: offer to
   * open the app (`getSession`, then navigate), not to send a new link.
   */
  error: AuthClientError | null
}

export interface AuthVerifyContainerProps {
  token?: string
  /** Fallback target when the verify response carries no `redirectTo`. */
  redirectTo?: string
  /** Fired once the token is verified and the user is loaded, with the safe redirect target. */
  onVerified: (target: string) => void
  render: (props: AuthVerifyRenderProps) => ReactNode
}

export interface SessionRenderProps<TUser> {
  user: TUser
  /** Signs out, then calls `onSignedOut`. */
  onSignOut: () => Promise<void>
}

export interface UserMenuContainerProps<TUser> {
  onSignedOut: () => void | Promise<void>
  render: (props: SessionRenderProps<TUser>) => ReactNode
}

export interface RequireAuthContainerProps<TUser> {
  /** Fired when the session resolves unauthenticated — typically a redirect to the sign-in page. */
  onUnauthenticated: () => void
  onSignedOut: () => void | Promise<void>
  /** Shown while the session is unknown, loading, or unauthenticated (redirect in flight). */
  fallback: ReactNode
  /** Authorization on top of authentication; every signed-in user passes when omitted. */
  hasAccess?: (user: TUser) => boolean
  /** Rendered for a signed-in user `hasAccess` rejects; the children never mount. */
  renderDenied?: (props: SessionRenderProps<TUser>) => ReactNode
  children?: ReactNode
}
