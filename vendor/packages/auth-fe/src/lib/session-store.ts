import { fail, ok } from './auth-result.js'
import type {
  AuthApi,
  AuthClientError,
  AuthFormState,
  AuthResult,
  AuthSession,
  MagicLinkInput,
  RefreshOutcome,
  SessionStore,
} from './auth-types.js'

type SessionResult<TUser> = AuthResult<{ user: TUser } | null>
type VerifyResult<TUser> = AuthResult<{ user: TUser; redirectTo?: string }>

export interface SessionActions<TUser> extends SessionStore<TUser> {
  sendMagicLink: (input: MagicLinkInput) => Promise<AuthResult<{ email: string }>>
  verifyMagicLink: (token: string) => Promise<VerifyResult<TUser>>
  signOut: () => Promise<AuthResult<null>>
  refreshSession: () => Promise<RefreshOutcome>
  expireSession: () => void
}

const SIGNED_OUT = { user: null, status: 'unauthenticated', error: null } as const

const toInitialSession = <TUser>(initial: { user: TUser } | null | undefined): AuthSession<TUser> => {
  if (initial === undefined) return { user: null, status: 'unknown', error: null }

  return initial ? { user: initial.user, status: 'authenticated', error: null } : SIGNED_OUT
}

/** 403 `NOT_INVITED` counts: the server has already revoked every session of that user. */
const hasEndedSession = (error: AuthClientError): boolean => {
  return error.status === 401 || (error.status === 403 && error.code === 'NOT_INVITED')
}

/** The session and the sign-in form's state, with the actions that change them. */
export const createSessionStore = <TUser>(
  api: AuthApi<TUser>,
  initialSession?: { user: TUser } | null,
): SessionActions<TUser> => {
  // Two objects, so a change of the form never re-renders a reader of the session.
  let session = toInitialSession(initialSession)
  let form: AuthFormState = { loading: false, sentToEmail: null, error: null }

  const listeners = new Set<() => void>()

  const notify = () => {
    listeners.forEach((listener) => {
      listener()
    })
  }

  const setSession = (next: AuthSession<TUser>) => {
    session = next
    notify()
  }

  const setForm = (patch: Partial<AuthFormState>) => {
    form = { ...form, ...patch }
    notify()
  }

  // Concurrent callers (a layout, the sign-in form, a StrictMode double-invoke) share one /me.
  let inFlightLoad: Promise<SessionResult<TUser>> | null = null

  // Two refreshes with one token look like theft to the API, which then revokes every session.
  let inFlightRefresh: Promise<AuthResult<null>> | null = null

  // A token is single-use: StrictMode's double effect would spend it on the first request.
  let inFlightVerify: { token: string; result: Promise<VerifyResult<TUser>> } | null = null

  // A double click on "send link" would mail two links, the second invalidating the first.
  let inFlightSend: { email: string; result: Promise<AuthResult<{ email: string }>> } | null = null

  // Bumped by a sign-out, so a /me sent before it can never publish over the cleared session.
  let sessionEpoch = 0

  const refresh = (): Promise<AuthResult<null>> => {
    inFlightRefresh ??= api.refresh().finally(() => {
      inFlightRefresh = null
    })

    return inFlightRefresh
  }

  const load = async (): Promise<SessionResult<TUser>> => {
    const epoch = sessionEpoch
    let result = await api.me()

    if (result.error?.status === 401 && !(await refresh()).error) result = await api.me()

    if (epoch !== sessionEpoch) return ok(null)

    if (!result.error) {
      setSession({ user: result.data, status: 'authenticated', error: null })

      return ok({ user: result.data })
    }

    // A 401 is an answer ("signed out"), everything else is a failure to find out.
    const error = result.error.status === 401 ? null : result.error

    setSession({ ...SIGNED_OUT, error })

    return error ? fail(error) : ok(null)
  }

  const loadSession = (): Promise<SessionResult<TUser>> => {
    if (inFlightLoad) return inFlightLoad

    const request = load().finally(() => {
      if (inFlightLoad === request) inFlightLoad = null
    })

    inFlightLoad = request

    return request
  }

  const sendAndTrack = async (email: string, redirectTo?: string): Promise<AuthResult<{ email: string }>> => {
    setForm({ loading: true, error: null })

    const { error } = await api.requestMagicLink({ email, redirectTo })

    if (error) {
      setForm({ loading: false, error })

      return fail(error)
    }

    setForm({ loading: false, sentToEmail: email })

    return ok({ email })
  }

  const verifyAndLoad = async (token: string): Promise<VerifyResult<TUser>> => {
    const epoch = sessionEpoch
    const verified = await api.verifyMagicLink(token)

    if (verified.error) return fail(verified.error)

    // An in-flight /me used the cookies from before the link, so wait it out and load again.
    await inFlightLoad

    const loaded = epoch === sessionEpoch ? await loadSession() : ok(null)

    if (loaded.data) return ok({ user: loaded.data.user, ...verified.data })

    return fail({
      code: 'SESSION_UNAVAILABLE',
      message: loaded.error?.message ?? 'The link was accepted, but there is no session',
      ...(loaded.error?.status === undefined ? {} : { status: loaded.error.status }),
    })
  }

  const expireSession = () => {
    sessionEpoch += 1
    inFlightLoad = null
    setSession(SIGNED_OUT)
  }

  return {
    getSession: () => {
      return session
    },
    getForm: () => {
      return form
    },
    subscribe: (listener) => {
      listeners.add(listener)

      return () => {
        listeners.delete(listener)
      }
    },
    loadSession,
    resetSentEmail: () => {
      setForm({ sentToEmail: null })
    },
    sendMagicLink: (input) => {
      const email = input.email.trim().toLowerCase()

      if (inFlightSend?.email === email) return inFlightSend.result

      const result = sendAndTrack(email, input.redirectTo).finally(() => {
        if (inFlightSend?.result === result) inFlightSend = null
      })

      inFlightSend = { email, result }

      return result
    },
    verifyMagicLink: (token) => {
      if (inFlightVerify?.token === token) return inFlightVerify.result

      const result = verifyAndLoad(token).finally(() => {
        if (inFlightVerify?.result === result) inFlightVerify = null
      })

      inFlightVerify = { token, result }

      return result
    },
    signOut: async () => {
      sessionEpoch += 1
      inFlightLoad = null

      const result = await api.logout()

      expireSession()

      return result
    },
    refreshSession: async () => {
      const { error } = await refresh()

      if (!error) return 'refreshed'

      return hasEndedSession(error) ? 'expired' : 'unreachable'
    },
    expireSession,
  }
}
