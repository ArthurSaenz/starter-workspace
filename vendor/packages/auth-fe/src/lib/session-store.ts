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
import { createCookieQueue } from './cookie-queue.js'
import { createRefreshClock } from './refresh-clock.js'
import { ANSWER_LIMIT_MS, CALLER_LIMIT_MS, withTimeout } from './timing.js'

type SessionResult<TUser> = AuthResult<{ user: TUser } | null>
type VerifyResult<TUser> = AuthResult<{ user: TUser; redirectTo?: string }>
type RefreshAnswer = { outcome: 'refreshed' | 'expired' } | { outcome: 'unreachable'; error: AuthClientError }

export interface SessionStoreOptions<TUser> {
  /** Names the lock and the storage key; clients of one API share them across tabs. */
  scope: string
  initialSession?: { user: TUser } | null
}

export interface SessionActions<TUser> extends SessionStore<TUser> {
  sendMagicLink: (input: MagicLinkInput) => Promise<AuthResult<{ email: string }>>
  verifyMagicLink: (token: string) => Promise<VerifyResult<TUser>>
  signOut: () => Promise<AuthResult<null>>
  refreshSession: () => Promise<RefreshOutcome>
  expireSession: () => void
  /** Changes whenever the session starts or ends, so late answers can tell that they are late. */
  getGeneration: () => number
}

const SIGNED_OUT = { user: null, status: 'unauthenticated', error: null } as const
const UNKNOWN = { user: null, status: 'unknown', error: null } as const

const toInitialSession = <TUser>(initial: { user: TUser } | null | undefined): AuthSession<TUser> => {
  if (initial === undefined) return UNKNOWN

  return initial ? { user: initial.user, status: 'authenticated', error: null } : SIGNED_OUT
}

/** 403 `NOT_INVITED` counts: the server has already revoked every session of that user. */
const hasEndedSession = (error: AuthClientError): boolean => {
  return error.status === 401 || (error.status === 403 && error.code === 'NOT_INVITED')
}

const timeoutError = (action: string, limitMs: number): AuthClientError => {
  return { code: 'TIMEOUT', message: `Auth API: no answer to ${action} in ${limitMs / 1000} s` }
}

/** The session and the sign-in form's state, with the actions that change them. */
export const createSessionStore = <TUser>(
  api: AuthApi<TUser>,
  options: SessionStoreOptions<TUser>,
): SessionActions<TUser> => {
  const enterQueue = createCookieQueue(`auth:${options.scope}`)
  const clock = createRefreshClock(`auth:session-refreshed-at:${options.scope}`)

  // Two objects, so a change of the form never re-renders a reader of the session.
  let session = toInitialSession(options.initialSession)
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

  // An answer that began in an older generation is about a session that is gone: it publishes nothing.
  let generation = 0
  let lastChange: 'start' | 'end' = 'end'
  let signOutCount = 0
  let hasSentLogout = false

  // Concurrent callers (a layout, the sign-in form, a StrictMode double-invoke) share one /me.
  let inFlightLoad: { generation: number; result: Promise<SessionResult<TUser>> } | null = null

  // Two refreshes with one token look like theft to the API, which then revokes every session.
  let inFlightRefresh: Promise<RefreshAnswer> | null = null

  // A token is single-use: StrictMode's double effect would spend it on the first request.
  let inFlightVerify: { token: string; result: Promise<VerifyResult<TUser>> } | null = null

  // A double click on "send link" would mail two links, the second invalidating the first.
  let inFlightSend: { email: string; result: Promise<AuthResult<{ email: string }>> } | null = null

  let inFlightSignOut: Promise<AuthResult<null>> | null = null

  const startGeneration = (change: 'start' | 'end') => {
    generation += 1
    lastChange = change

    if (change === 'start') hasSentLogout = false
  }

  const endSession = (error: AuthClientError | null) => {
    startGeneration('end')
    setSession({ ...SIGNED_OUT, error })
  }

  const settleRefresh = (error: AuthClientError | null, startedIn: number): RefreshAnswer => {
    if (error && !hasEndedSession(error)) return { outcome: 'unreachable', error }

    if (generation === startedIn) {
      if (error) {
        endSession(null)

        return { outcome: 'expired' }
      }

      clock.mark()

      return { outcome: 'refreshed' }
    }

    // Too late, but its cookies have landed over those of a new user.
    if (lastChange === 'start') void reloadSession()

    return { outcome: 'expired' }
  }

  const requestRefresh = (): Promise<RefreshAnswer> => {
    const startedIn = generation
    const signOutsBefore = signOutCount

    const request = new Promise<RefreshAnswer>((resolve) => {
      const answer = (value: RefreshAnswer) => {
        if (inFlightRefresh === request) inFlightRefresh = null

        resolve(value)
      }

      const turn = enterQueue(async () => {
        if (generation !== startedIn) return answer({ outcome: lastChange === 'start' ? 'refreshed' : 'expired' })

        if (clock.hasRecentRefresh()) return answer({ outcome: 'refreshed' })

        const { error } = await api.refresh()

        answer(settleRefresh(error, startedIn))

        // It has undone a sign-out. Still in this turn, so no other tab can use or replace the cookies first.
        if (!error && signOutCount !== signOutsBefore && hasSentLogout) await api.logout()
      })

      // A request that never settles must not be the one everybody waits for.
      void turn.then(() => {
        if (inFlightRefresh === request) inFlightRefresh = null
      })
    })

    return request
  }

  // Never aborted: a rotated cookie lost on the way makes the next refresh look like theft.
  const refresh = async (): Promise<RefreshAnswer> => {
    // The session is about to end, and a rotation now would outlive the logout.
    if (inFlightSignOut) return { outcome: 'expired' }

    inFlightRefresh ??= requestRefresh()

    return withTimeout(inFlightRefresh, CALLER_LIMIT_MS, {
      outcome: 'unreachable',
      error: timeoutError('refresh', CALLER_LIMIT_MS),
    })
  }

  const askMe = (): Promise<AuthResult<TUser>> => {
    return withTimeout(api.me(), ANSWER_LIMIT_MS, fail(timeoutError('/me', ANSWER_LIMIT_MS)))
  }

  /** `null`: there is no answer to publish, because the session has ended or changed meanwhile. */
  const askWhoIsSignedIn = async (startedIn: number): Promise<AuthResult<TUser> | null> => {
    const first = await askMe()

    if (first.error?.status !== 401 || generation !== startedIn) return first

    const answer = await refresh()

    if (answer.outcome === 'expired') return null

    if (answer.outcome === 'unreachable') return fail(answer.error)

    return generation === startedIn ? askMe() : null
  }

  const publish = (result: AuthResult<TUser>): SessionResult<TUser> => {
    if (!result.error) {
      setSession({ user: result.data, status: 'authenticated', error: null })

      return ok({ user: result.data })
    }

    const { error } = result

    if (error.status === 401) {
      endSession(null)

      return ok(null)
    }

    if (hasEndedSession(error)) endSession(error)
    // An outage says nothing about the session, so a signed-in user stays on the page.
    else setSession(session.user ? { ...session, error } : { ...SIGNED_OUT, error })

    return fail(error)
  }

  const load = async (startedIn: number): Promise<SessionResult<TUser>> => {
    const result = await askWhoIsSignedIn(startedIn)

    if (result && generation === startedIn) return publish(result)

    return lastChange === 'start' ? loadSession() : ok(null)
  }

  const loadSession = (): Promise<SessionResult<TUser>> => {
    if (inFlightLoad?.generation === generation) return inFlightLoad.result

    const request = {
      generation,
      result: load(generation).finally(() => {
        if (inFlightLoad === request) inFlightLoad = null
      }),
    }

    inFlightLoad = request

    return request.result
  }

  /** Asks again even if a /me is on its way: that one may have used the cookies from before. */
  const reloadSession = async () => {
    await inFlightLoad?.result
    await loadSession()
  }

  const sendAndTrack = async (email: string, redirectTo?: string): Promise<AuthResult<{ email: string }>> => {
    if (session.error) setSession({ ...session, error: null })

    setForm({ loading: true, error: null })

    const { error } = await withTimeout(
      api.requestMagicLink({ email, redirectTo }),
      ANSWER_LIMIT_MS,
      fail(timeoutError('the link request', ANSWER_LIMIT_MS)),
    )

    if (error) {
      setForm({ loading: false, error })

      return fail(error)
    }

    setForm({ loading: false, sentToEmail: email })

    return ok({ email })
  }

  const verifyAndLoad = async (token: string): Promise<VerifyResult<TUser>> => {
    const signOutsBefore = signOutCount

    // The cookies are set whether or not anybody still waits, so this runs for a late answer too.
    const openLink = async () => {
      const result = await api.verifyMagicLink(token)

      if (result.error) return result

      if (signOutCount === signOutsBefore) {
        clock.mark()
        startGeneration('start')
        // Never the previous user, not even while the new one loads. `unknown`, because
        // `unauthenticated` would start the host's redirect to the sign-in page.
        setSession(UNKNOWN)
      } else if (hasSentLogout) {
        // The logout went ahead of this answer, so it could not end the session the link has opened.
        await api.logout()
      } else if (lastChange === 'start') {
        // Another link was accepted since, and this one has replaced its cookies.
        void reloadSession()
      }

      return result
    }

    const verified = await new Promise<AuthResult<{ redirectTo?: string }>>((resolve) => {
      void enterQueue(() => {
        const request = openLink()

        void withTimeout(request, ANSWER_LIMIT_MS, fail(timeoutError('the link', ANSWER_LIMIT_MS))).then(resolve)

        return request
      })
    })

    if (verified.error) return fail(verified.error)

    const loaded = signOutCount === signOutsBefore ? await loadSession() : ok(null)

    if (loaded.data) return ok({ user: loaded.data.user, ...verified.data })

    return fail({
      code: 'SESSION_UNAVAILABLE',
      message: loaded.error?.message ?? 'The link was accepted, but there is no session',
      ...(loaded.error?.status === undefined ? {} : { status: loaded.error.status }),
    })
  }

  /** Sends the logout in its turn, but never later than the caller limit or the end of the page. */
  const startLogout = (): Promise<{ answer: Promise<AuthResult<null>> }> => {
    return new Promise((resolve) => {
      let answer: Promise<AuthResult<null>> | null = null

      const start = () => {
        if (answer) return answer

        clearTimeout(timer)
        window.removeEventListener('pagehide', start)
        hasSentLogout = true
        answer = api.logout()
        resolve({ answer })

        return answer
      }

      const timer = setTimeout(start, CALLER_LIMIT_MS)

      window.addEventListener('pagehide', start)
      void enterQueue(start)
    })
  }

  const signOutOnce = async (): Promise<AuthResult<null>> => {
    signOutCount += 1
    hasSentLogout = false
    startGeneration('end')

    const { answer } = await startLogout()
    const result = await withTimeout(answer, CALLER_LIMIT_MS, fail(timeoutError('sign-out', CALLER_LIMIT_MS)))

    clock.clear()
    // A second generation: a /me sent while the logout was on its way must not sign the user back in.
    endSession(null)

    // A late logout clears the cookies of whoever has signed in since.
    void answer.then(() => {
      if (lastChange === 'start') void reloadSession()
    })

    return result
  }

  return {
    getSession: () => {
      return session
    },
    getForm: () => {
      return form
    },
    getGeneration: () => {
      return generation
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
    signOut: () => {
      inFlightSignOut ??= signOutOnce().finally(() => {
        inFlightSignOut = null
      })

      return inFlightSignOut
    },
    refreshSession: async () => {
      return (await refresh()).outcome
    },
    expireSession: () => {
      endSession(null)
    },
  }
}
