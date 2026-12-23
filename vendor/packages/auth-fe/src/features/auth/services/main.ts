import type {
  AuthClient,
  AuthState,
  AuthStore,
  AuthStoreOptions,
  MagicLinkRequest,
  MagicLinkResult,
  VerifyMagicLinkResult,
} from '../types.js'
import { hasUnauthorizedStatus } from './api.js'

export const DEFAULT_REQUEST_ERROR_TEXT = 'We could not send your sign-in link. Please try again.'

/**
 * A framework-agnostic external store (`subscribe` / `getState`) holding the session and the
 * magic-link form state, with the actions that change them. React reads it through `AuthProvider`.
 *
 * @example
 *     const store = createAuthStore(createAuthClient<User>({ paths }))
 *     await store.fetchMe()
 */
export const createAuthStore = <TUser>(
  client: AuthClient<TUser>,
  options: AuthStoreOptions<TUser> = {},
): AuthStore<TUser> => {
  const { requestErrorText = DEFAULT_REQUEST_ERROR_TEXT } = options

  let state: AuthState<TUser> = {
    status: 'unknown',
    user: null,
    requestLoading: false,
    sentToEmail: null,
    requestError: null,
    isSessionLoading: false,
    ...options.initialState,
  }

  const listeners = new Set<() => void>()

  const setState = (patch: Partial<AuthState<TUser>>) => {
    state = { ...state, ...patch }

    listeners.forEach((listener) => {
      listener()
    })
  }

  // Concurrent callers (a layout, the sign-in form, the verify page, a StrictMode double-invoke)
  // collapse onto one /me call. Two concurrent 401 → refresh paths would otherwise present the same
  // refresh token twice, which a backend with reuse detection answers by revoking every session.
  let inFlightFetchMe: Promise<TUser | null> | null = null

  // A magic-link token is single-use: StrictMode's double effect (or two mounts of the verify page)
  // calling verify twice would spend it on the first request and fail the second.
  let inFlightVerify: { token: string; result: Promise<VerifyMagicLinkResult> } | null = null

  // A double click on "send link" would otherwise mail two links, the second invalidating the first.
  let inFlightSubmit: { email: string; result: Promise<MagicLinkResult> } | null = null

  // Bumped by logout, so a /me sent before it can never publish over the cleared session.
  let sessionEpoch = 0

  const loadUser = async (): Promise<TUser | null> => {
    const epoch = sessionEpoch

    setState({ isSessionLoading: true })

    try {
      let user: TUser

      try {
        user = await client.me()
      } catch (error) {
        // The short-lived access token may have expired while the refresh token is still valid —
        // on a 401, attempt a single silent refresh, then retry once.
        if (!hasUnauthorizedStatus(error) || !(await client.refresh())) throw error

        user = await client.me()
      }

      if (epoch !== sessionEpoch) return null

      setState({ user, status: 'authenticated', isSessionLoading: false })

      return user
    } catch {
      if (epoch !== sessionEpoch) return null

      setState({ user: null, status: 'unauthenticated', isSessionLoading: false })

      return null
    }
  }

  const fetchMe = (): Promise<TUser | null> => {
    if (inFlightFetchMe) return inFlightFetchMe

    const request = loadUser().finally(() => {
      if (inFlightFetchMe === request) inFlightFetchMe = null
    })

    inFlightFetchMe = request

    return request
  }

  const sendEmail = async (email: string, redirectUrl: string | undefined): Promise<MagicLinkResult> => {
    setState({ requestLoading: true, requestError: null })

    try {
      await client.requestMagicLink({ email, redirectUrl })
      setState({ sentToEmail: email, requestLoading: false })

      return { ok: true, email }
    } catch {
      setState({ requestError: requestErrorText, requestLoading: false })

      return { ok: false, email }
    }
  }

  const verifyAndLoad = async (token: string): Promise<VerifyMagicLinkResult> => {
    const epoch = sessionEpoch
    const result = await client.verifyMagicLink(token)

    if (result.ok && epoch === sessionEpoch) {
      // An in-flight /me used the pre-verify cookies, so wait it out and load again.
      await inFlightFetchMe

      if (epoch === sessionEpoch) await fetchMe()
    }

    return result
  }

  const startGoogleSignIn = client.startGoogleSignIn?.bind(client)

  return {
    getState: () => {
      return state
    },
    subscribe: (listener) => {
      listeners.add(listener)

      return () => {
        listeners.delete(listener)
      }
    },
    submitEmail: (request: MagicLinkRequest): Promise<MagicLinkResult> => {
      const email = request.email.trim().toLowerCase()

      if (inFlightSubmit?.email === email) return inFlightSubmit.result

      const result = sendEmail(email, request.redirectUrl).finally(() => {
        if (inFlightSubmit?.result === result) inFlightSubmit = null
      })

      inFlightSubmit = { email, result }

      return result
    },
    resetSentEmail: () => {
      setState({ sentToEmail: null })
    },
    fetchMe,
    verify: (token: string) => {
      if (inFlightVerify?.token === token) return inFlightVerify.result

      const result = verifyAndLoad(token).finally(() => {
        if (inFlightVerify?.result === result) inFlightVerify = null
      })

      inFlightVerify = { token, result }

      return result
    },
    logout: async () => {
      sessionEpoch += 1
      inFlightFetchMe = null

      try {
        await client.logout()
      } catch {
        // Ignore network failures: logout must always clear the local session.
      } finally {
        // A load started after this logout keeps its flag until it settles.
        setState({ user: null, status: 'unauthenticated', ...(inFlightFetchMe ? {} : { isSessionLoading: false }) })
      }
    },
    refresh: () => {
      return client.refresh()
    },
    ...(startGoogleSignIn ? { startGoogleSignIn } : {}),
  }
}
