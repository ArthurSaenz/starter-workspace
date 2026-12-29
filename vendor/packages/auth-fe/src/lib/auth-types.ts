// The hooks in src/lib/ need these, and a feature's private files are off-limits to them.
export type AuthStatus = 'unknown' | 'authenticated' | 'unauthenticated'

/** The API's `auth_error` reason after a Google sign-in redirect. */
export type AuthRedirectError = 'cancelled' | 'invalid_state' | 'not_allowed' | 'rate_limited' | 'failed'

/** The `type` values the API answers with. Source: `vendor/packages/auth-be/src/errors.ts`. */
export type AuthErrorCode =
  | 'INVALID_ACCESS_TOKEN'
  | 'INVALID_REFRESH_TOKEN'
  | 'INVALID_OR_EXPIRED_TOKEN'
  | 'INVALID_REQUEST'
  | 'UNAUTHENTICATED'
  | 'USER_NOT_FOUND'
  | 'NOT_INVITED'
  | 'RATE_LIMITED'
  | 'NOT_FOUND'
  | 'FORBIDDEN'

export interface AuthClientError {
  /** The error body's `type`, or the client's own code when no usable answer came. */
  code:
    | AuthErrorCode
    /** The link was accepted, but the user could not be loaded. The link is spent; the session may exist. */
    | 'SESSION_UNAVAILABLE'
    | 'NETWORK_ERROR'
    | 'TIMEOUT'
    | 'INVALID_RESPONSE'
    | 'UNKNOWN'
    // Keeps the suggestions above while a host's own `type` still fits.
    | (string & {})
  /** For logs. Choose the text on screen by `code`. */
  message: string
  /** Absent when no answer came. */
  status?: number
}

export type AuthResult<T> = { data: T; error: null } | { data: null; error: AuthClientError }

/** What `useSession` returns. */
export interface AuthSession<TUser> {
  user: TUser | null
  status: AuthStatus
  /** Why the session could not be loaded; `null` for a plain signed-out visitor. */
  error: AuthClientError | null
}

export interface MagicLinkInput {
  email: string
  /** The in-app path to land on after the link is opened. */
  redirectTo?: string
}

/** The sign-in form's state. Kept next to the session so "check your inbox" survives a closed prompt. */
export interface AuthFormState {
  loading: boolean
  sentToEmail: string | null
  error: AuthClientError | null
}

/** Internal: what the hooks and the containers read. Hosts use the {@link AuthClient}. */
export interface SessionStore<TUser> {
  getSession: () => AuthSession<TUser>
  getForm: () => AuthFormState
  subscribe: (listener: () => void) => () => void
  loadSession: () => Promise<AuthResult<{ user: TUser } | null>>
  resetSentEmail: () => void
}

export interface AuthClient<TUser> {
  signIn: {
    /**
     * Emails a sign-in link. Trims and lower-cases the email. Overlapping calls for one address share
     * a request, because a second link would invalidate the first.
     */
    magicLink: (input: MagicLinkInput) => Promise<AuthResult<{ email: string }>>
    /** Leaves the page for Google, so it returns nothing. Throws unless the client has `google: true`. */
    google: (input?: { redirectTo?: string }) => void
  }
  /**
   * Exchanges the emailed token for a session and loads the user. Concurrent calls with one token
   * share a request, because the token is single-use. `redirectTo` is what the server sent, if anything.
   */
  verifyMagicLink: (input: { token: string }) => Promise<AuthResult<{ user: TUser; redirectTo?: string }>>
  /** Loads the user. Signed out is `{ data: null, error: null }`; `error` means it could not find out. */
  getSession: () => Promise<AuthResult<{ user: TUser } | null>>
  /** The session as last known, with no request. For code outside React, such as a route guard. */
  peekSession: () => AuthSession<TUser>
  /** Ends the session. The browser is signed out even when `error` is set. */
  signOut: () => Promise<AuthResult<null>>
  /** Rotates the cookies. No `{ data, error }`: all three answers are normal outcomes. */
  refreshSession: () => Promise<RefreshOutcome>
  /**
   * `fetch` for your own API: a 401 gets one refresh and one repeat. Other origins pass through, and
   * nothing is repeated once another user has signed in.
   */
  fetch: typeof fetch
  /** Signs out on screen only, with no request, so it returns nothing. */
  expireSession: () => void
  /** The session, typed. Loads it when nobody has yet. */
  useSession: () => AuthSession<TUser>
}

/** `expired`: the server ended the session. `unreachable`: offline, 429, 5xx; the session may be fine. */
export type RefreshOutcome = 'refreshed' | 'expired' | 'unreachable'

/** The auth endpoints as calls that never reject. */
export interface AuthApi<TUser> {
  requestMagicLink: (input: MagicLinkInput) => Promise<AuthResult<null>>
  verifyMagicLink: (token: string) => Promise<AuthResult<{ redirectTo?: string }>>
  me: () => Promise<AuthResult<TUser>>
  refresh: () => Promise<AuthResult<null>>
  logout: () => Promise<AuthResult<null>>
  googleStartUrl: string
  /** The routes that write cookies or send a link; {@link AuthClient.fetch} leaves their 401 alone. */
  authUrls: string[]
}
