import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  OTHER_USER,
  USER,
  createTestClient,
  deferred,
  disableLocks,
  errorResponse,
  flush,
  okResponse,
  sessionOf,
  unauthorized,
} from './fixtures.js'
import type { TestUser } from './fixtures.js'

const STAMP_KEY = 'auth:session-refreshed-at:/api/v1/auth'
const SIGNED_IN = { initialSession: { user: USER } }

type Answer = () => Response | Promise<Response>

/** Answers `answers` in turn, the last one from then on. */
const inTurn = (...answers: Answer[]): Answer => {
  let index = 0

  return () => {
    const answer = answers[Math.min(index, answers.length - 1)]!

    index += 1

    return answer()
  }
}

const userAnswer = (user: TestUser): Answer => {
  return () => {
    return okResponse(user)
  }
}

const refreshed = () => {
  return okResponse({ ok: true })
}

const noContent = () => {
  return new Response(null, { status: 204 })
}

describe('/me answers', () => {
  const outages: [string, Answer, string][] = [
    [
      'a 403 that is not NOT_INVITED',
      () => {
        return errorResponse(403, { type: 'FORBIDDEN' })
      },
      'FORBIDDEN',
    ],
    [
      '429',
      () => {
        return errorResponse(429, { type: 'RATE_LIMITED' })
      },
      'RATE_LIMITED',
    ],
    [
      '503',
      () => {
        return errorResponse(503)
      },
      'UNKNOWN',
    ],
    [
      'a network failure',
      () => {
        throw new TypeError('offline')
      },
      'NETWORK_ERROR',
    ],
    [
      'a bad body',
      () => {
        return okResponse([])
      },
      'INVALID_RESPONSE',
    ],
  ]

  it.each(outages)('%s keeps a signed-in user', async (_label, me, code) => {
    const { auth } = createTestClient({ me }, SIGNED_IN)

    expect((await auth.getSession()).error?.code).toBe(code)
    expect(sessionOf(auth)).toEqual({ user: USER, status: 'authenticated', code })
  })

  it.each(outages)('%s leaves an unknown visitor signed out, with the reason', async (_label, me, code) => {
    const { auth } = createTestClient({ me })

    await auth.getSession()

    expect(sessionOf(auth)).toEqual({ user: null, status: 'unauthenticated', code })
  })

  it('a 401 with an unreachable refresh keeps a signed-in user', async () => {
    const { auth } = createTestClient(
      {
        me: unauthorized,
        refresh: () => {
          return errorResponse(503)
        },
      },
      SIGNED_IN,
    )

    expect((await auth.getSession()).error).toMatchObject({ code: 'UNKNOWN', status: 503 })
    expect(sessionOf(auth)).toEqual({ user: USER, status: 'authenticated', code: 'UNKNOWN' })
  })

  it('a 401 with an unreachable refresh leaves an unknown visitor signed out, with the reason', async () => {
    const { auth } = createTestClient({
      me: unauthorized,
      refresh: () => {
        return errorResponse(429, { type: 'RATE_LIMITED' })
      },
    })

    expect((await auth.getSession()).error?.code).toBe('RATE_LIMITED')
    expect(sessionOf(auth)).toEqual({ user: null, status: 'unauthenticated', code: 'RATE_LIMITED' })
  })

  it('answers the second error when /me fails in another way after a good refresh', async () => {
    const { auth, api } = createTestClient(
      {
        me: inTurn(unauthorized, () => {
          return errorResponse(503, { type: 'MAINTENANCE' })
        }),
        refresh: refreshed,
      },
      SIGNED_IN,
    )

    expect((await auth.getSession()).error).toMatchObject({ code: 'MAINTENANCE', status: 503 })
    expect(sessionOf(auth)).toEqual({ user: USER, status: 'authenticated', code: 'MAINTENANCE' })
    expect(api.countOf('me')).toBe(2)
  })

  it.each(['signOut', 'expireSession'] as const)('%s clears the error', async (action) => {
    const { auth } = createTestClient(
      {
        me: () => {
          return errorResponse(503)
        },
      },
      SIGNED_IN,
    )

    await auth.getSession()
    expect(sessionOf(auth).code).toBe('UNKNOWN')

    await auth[action]()
    expect(sessionOf(auth)).toEqual({ user: null, status: 'unauthenticated', code: null })
  })

  it('403 NOT_INVITED signs out and says why', async () => {
    const { auth, api } = createTestClient(
      {
        me: () => {
          return errorResponse(403, { type: 'NOT_INVITED' })
        },
      },
      SIGNED_IN,
    )

    expect((await auth.getSession()).error?.code).toBe('NOT_INVITED')
    expect(sessionOf(auth)).toEqual({ user: null, status: 'unauthenticated', code: 'NOT_INVITED' })
    expect(api.countOf('refresh')).toBe(0)
  })

  it('clears the error on the next good answer, and when a sign-in starts', async () => {
    const down = () => {
      return errorResponse(503)
    }

    const { auth } = createTestClient({ me: inTurn(down, userAnswer(USER), down) }, SIGNED_IN)

    await auth.getSession()
    await auth.getSession()
    expect(sessionOf(auth).code).toBeNull()

    await auth.getSession()
    expect(sessionOf(auth).code).toBe('UNKNOWN')

    await auth.signIn.magicLink({ email: 'a@b.com' })
    expect(sessionOf(auth).code).toBeNull()
  })
})

describe('refresh', () => {
  it('that the server refuses ends the session on screen', async () => {
    const { auth } = createTestClient({}, SIGNED_IN)

    expect(await auth.refreshSession()).toBe('expired')
    expect(sessionOf(auth)).toEqual({ user: null, status: 'unauthenticated', code: null })
  })

  it('is shared by two tabs for 5 s', async () => {
    const first = createTestClient({ refresh: refreshed })
    const second = createTestClient({ refresh: refreshed })

    expect(await Promise.all([first.auth.refreshSession(), second.auth.refreshSession()])).toEqual([
      'refreshed',
      'refreshed',
    ])

    expect(first.api.countOf('refresh') + second.api.countOf('refresh')).toBe(1)
  })

  it.each([
    ['older than 5 s', -6_000],
    ['in the future', 60_000],
  ])('ignores a stamp %s', async (_label, offset) => {
    localStorage.setItem(STAMP_KEY, String(Date.now() + offset))

    const { auth, api } = createTestClient({ refresh: refreshed })

    await auth.refreshSession()

    expect(api.countOf('refresh')).toBe(1)
  })

  it('asks the server again after a sign-out, however fresh the last rotation', async () => {
    const { auth, api } = createTestClient({ refresh: inTurn(refreshed, unauthorized) }, SIGNED_IN)

    await auth.refreshSession()
    await auth.signOut()

    expect(await auth.refreshSession()).toBe('expired')
    expect(api.countOf('refresh')).toBe(2)
  })

  it('works per tab with storage blocked', async () => {
    const blocked = () => {
      throw new DOMException('blocked', 'SecurityError')
    }

    const spies = [
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked),
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked),
      vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(blocked),
    ]

    const { auth } = createTestClient({ refresh: refreshed })

    expect(await auth.refreshSession()).toBe('refreshed')
    expect((await auth.signOut()).error).toBeNull()

    for (const spy of spies) {
      spy.mockRestore()
    }
  })

  it('still runs, once, when the lock is refused', async () => {
    const request = vi.spyOn(navigator.locks, 'request').mockRejectedValue(new DOMException('no', 'SecurityError'))
    const { auth, api } = createTestClient({ refresh: refreshed })

    expect(await auth.refreshSession()).toBe('refreshed')
    expect(api.countOf('refresh')).toBe(1)

    request.mockRestore()
  })

  it('does not run twice when the lock breaks after the start', async () => {
    const request = vi.spyOn(navigator.locks, 'request').mockImplementation((async (
      _name: string,
      callback: () => Promise<void>,
    ) => {
      await callback()

      throw new DOMException('stolen', 'AbortError')
    }) as unknown as LockManager['request'])

    const { auth, api } = createTestClient()

    await auth.verifyMagicLink({ token: 't' })
    await flush()

    expect(api.countOf('verifyMagicLink')).toBe(1)

    request.mockRestore()
  })
})

describe('taking turns', () => {
  it('a refresh queued behind a verify sends nothing: the link brought new cookies', async () => {
    const link = deferred()
    const { auth, api } = createTestClient({ verifyMagicLink: link.handler, refresh: refreshed })
    const verifying = auth.verifyMagicLink({ token: 't' })
    const refreshing = auth.refreshSession()

    link.resolve(okResponse({ ok: true }))

    expect((await verifying).data?.user).toEqual(USER)
    expect(await refreshing).toBe('refreshed')
    expect(api.countOf('refresh')).toBe(0)
  })

  it('a refresh queued behind another tab that signs in sends nothing either', async () => {
    const link = deferred()
    const signingIn = createTestClient({ verifyMagicLink: link.handler })
    const other = createTestClient({ refresh: refreshed }, SIGNED_IN)
    const verifying = signingIn.auth.verifyMagicLink({ token: 't' })

    await vi.waitFor(() => {
      expect(signingIn.api.countOf('verifyMagicLink')).toBe(1)
    })

    const refreshing = other.auth.refreshSession()

    await flush()
    link.resolve(okResponse({ ok: true }))
    await verifying

    expect(await refreshing).toBe('refreshed')
    expect(other.api.countOf('refresh')).toBe(0)
  })

  it('a refresh queued when the session is expired by hand sends nothing', async () => {
    const link = deferred()
    const { auth, api } = createTestClient({ verifyMagicLink: link.handler, refresh: refreshed }, SIGNED_IN)

    void auth.verifyMagicLink({ token: 't' })

    const refreshing = auth.refreshSession()

    auth.expireSession()
    link.resolve(errorResponse(401))

    expect(await refreshing).toBe('expired')
    expect(api.countOf('refresh')).toBe(0)
  })

  it('the logout waits for a refresh in flight, so it carries the newest cookie', async () => {
    const rotation = deferred()
    const { auth, api } = createTestClient({ refresh: rotation.handler }, SIGNED_IN)
    const refreshing = auth.refreshSession()

    await vi.waitFor(() => {
      expect(api.countOf('refresh')).toBe(1)
    })

    const signingOut = auth.signOut()

    await flush()
    expect(api.countOf('logout')).toBe(0)

    rotation.resolve(refreshed())
    await signingOut

    expect(await refreshing).toBe('expired')
    expect(api.countOf('logout')).toBe(1)
  })

  it('no refresh starts while a sign-out is pending, and the screen waits for the logout', async () => {
    const logout = deferred()
    const { auth, api } = createTestClient({ me: unauthorized, refresh: refreshed, logout: logout.handler }, SIGNED_IN)
    const signingOut = auth.signOut()

    expect(auth.signOut()).toBe(signingOut)
    expect(await auth.refreshSession()).toBe('expired')
    expect(await auth.getSession()).toEqual({ data: null, error: null })
    expect(sessionOf(auth)).toMatchObject({ status: 'authenticated' })

    logout.resolve(noContent())
    await signingOut

    expect(api.countOf('refresh')).toBe(0)
    expect(sessionOf(auth)).toMatchObject({ status: 'unauthenticated' })
  })

  it('a refresh that undoes a sign-out is logged out before another tab can use its cookies', async () => {
    const slow = deferred()
    const order: string[] = []

    const signingOut = createTestClient(
      {
        refresh: slow.handler,
        logout: () => {
          order.push('logout')

          return noContent()
        },
      },
      SIGNED_IN,
    )

    const other = createTestClient(
      {
        refresh: () => {
          order.push('refresh of the other tab')

          return unauthorized()
        },
      },
      SIGNED_IN,
    )

    void signingOut.auth.refreshSession()

    await vi.waitFor(() => {
      expect(signingOut.api.countOf('refresh')).toBe(1)
    })

    void signingOut.auth.signOut()
    // Sends the logout now, as the 10 s limit would.
    window.dispatchEvent(new Event('pagehide'))

    const refreshing = other.auth.refreshSession()

    await flush()
    slow.resolve(refreshed())

    expect(await refreshing).toBe('expired')
    expect(order).toEqual(['logout', 'logout', 'refresh of the other tab'])
  })

  it('closing the page sends a queued logout at once, and only once', async () => {
    const rotation = deferred()
    const { auth, api } = createTestClient({ refresh: rotation.handler }, SIGNED_IN)

    void auth.refreshSession()

    await vi.waitFor(() => {
      expect(api.countOf('refresh')).toBe(1)
    })

    const signingOut = auth.signOut()

    window.dispatchEvent(new Event('pagehide'))
    expect(api.countOf('logout')).toBe(1)
    expect(api.fetchMock.mock.lastCall?.[1]?.keepalive).toBe(true)

    // That refresh fails, so its answer brings no cookie and needs no second logout.
    rotation.resolve(errorResponse(503))
    await signingOut
    await flush()
    window.dispatchEvent(new Event('pagehide'))

    expect(api.countOf('logout')).toBe(1)
  })

  it('the previous user is gone from the screen as soon as the link is accepted', async () => {
    const me = deferred()
    const { auth } = createTestClient({ me: me.handler }, SIGNED_IN)
    const verifying = auth.verifyMagicLink({ token: 't' })

    await vi.waitFor(() => {
      expect(sessionOf(auth)).toMatchObject({ user: null, status: 'unknown' })
    })

    me.resolve(errorResponse(503))

    expect((await verifying).error?.code).toBe('SESSION_UNAVAILABLE')
    expect(sessionOf(auth)).toMatchObject({ user: null, status: 'unauthenticated' })
  })

  it('a getSession from before the link answers with the new user', async () => {
    const before = deferred()
    const { auth } = createTestClient({ me: inTurn(before.handler, userAnswer(OTHER_USER)) }, SIGNED_IN)
    const loading = auth.getSession()

    await auth.verifyMagicLink({ token: 't' })
    before.resolve(unauthorized())

    expect(await loading).toEqual({ data: { user: OTHER_USER }, error: null })
    expect(sessionOf(auth)).toMatchObject({ user: OTHER_USER })
  })

  it('a getSession that is refreshing when a link is accepted answers with the new user', async () => {
    const link = deferred()

    const { auth } = createTestClient(
      { verifyMagicLink: link.handler, me: inTurn(unauthorized, userAnswer(OTHER_USER)), refresh: refreshed },
      SIGNED_IN,
    )

    const verifying = auth.verifyMagicLink({ token: 't' })
    const loading = auth.getSession()

    await flush()
    link.resolve(okResponse({ ok: true }))
    await verifying

    expect((await loading).data?.user).toEqual(OTHER_USER)
  })
})

describe('time limits', () => {
  let enableLocks = () => {}

  beforeEach(() => {
    enableLocks = disableLocks()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    enableLocks()
  })

  it('a slow refresh answers unreachable at 10 s, is not aborted and is not sent again', async () => {
    const slow = deferred()
    const { auth, api } = createTestClient({ refresh: slow.handler }, SIGNED_IN)
    const first = auth.refreshSession()
    let outcome: string | undefined

    void first.then((value) => {
      outcome = value
    })

    await vi.advanceTimersByTimeAsync(9_999)
    expect(outcome).toBeUndefined()

    await vi.advanceTimersByTimeAsync(1)
    expect(outcome).toBe('unreachable')

    const second = auth.refreshSession()

    await vi.advanceTimersByTimeAsync(1_000)
    slow.resolve(refreshed())

    expect(await second).toBe('refreshed')
    expect(api.countOf('refresh')).toBe(1)
    expect(api.fetchMock.mock.calls[0]?.[1]?.signal).toBeUndefined()
    expect(localStorage.getItem(STAMP_KEY)).not.toBeNull()
  })

  it('reports the timeout as the reason when it kept the user', async () => {
    const { auth, api } = createTestClient({ me: unauthorized, refresh: deferred().handler }, SIGNED_IN)
    const loading = auth.getSession()

    await vi.waitFor(() => {
      expect(api.countOf('refresh')).toBe(1)
    })

    await vi.advanceTimersByTimeAsync(10_000)

    expect((await loading).error).toEqual({ code: 'TIMEOUT', message: 'Auth API: no answer to refresh in 10 s' })
    expect(sessionOf(auth)).toMatchObject({ user: USER, code: 'TIMEOUT' })
  })

  it('a refresh that never settles gives up its turn at 25 s', async () => {
    const { auth, api } = createTestClient({ refresh: inTurn(deferred().handler, refreshed) }, SIGNED_IN)

    void auth.refreshSession()
    await vi.advanceTimersByTimeAsync(24_999)

    void auth.refreshSession()
    await vi.advanceTimersByTimeAsync(0)
    expect(api.countOf('refresh')).toBe(1)

    await vi.advanceTimersByTimeAsync(1)

    expect(await auth.refreshSession()).toBe('refreshed')
    expect(api.countOf('refresh')).toBe(2)
  })

  it('a sign-out sends its logout after 10 s of waiting, and again if the old refresh then succeeds', async () => {
    const slow = deferred()
    const { auth, api } = createTestClient({ refresh: slow.handler }, SIGNED_IN)

    void auth.refreshSession()
    await vi.advanceTimersByTimeAsync(0)

    const signingOut = auth.signOut()

    await vi.advanceTimersByTimeAsync(9_999)
    expect(api.countOf('logout')).toBe(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(await signingOut).toEqual({ data: null, error: null })
    expect(api.countOf('logout')).toBe(1)

    slow.resolve(refreshed())
    await vi.advanceTimersByTimeAsync(0)

    expect(api.countOf('logout')).toBe(2)
    expect(localStorage.getItem(STAMP_KEY)).toBeNull()
  })

  it('that second logout is not sent when the old refresh fails', async () => {
    const slow = deferred()
    const { auth, api } = createTestClient({ refresh: slow.handler }, SIGNED_IN)

    void auth.refreshSession()
    await vi.advanceTimersByTimeAsync(0)
    void auth.signOut()
    await vi.advanceTimersByTimeAsync(10_000)
    expect([api.countOf('refresh'), api.countOf('logout')]).toEqual([1, 1])

    slow.resolve(unauthorized())
    await vi.advanceTimersByTimeAsync(0)

    expect(api.countOf('logout')).toBe(1)
  })

  it('nor when the session was only expired on screen, even after an earlier sign-out', async () => {
    const slow = deferred()
    const { auth, api } = createTestClient({ refresh: slow.handler }, SIGNED_IN)

    await auth.signOut()
    await auth.verifyMagicLink({ token: 't' })
    await vi.advanceTimersByTimeAsync(5_000)

    void auth.refreshSession()
    await vi.advanceTimersByTimeAsync(0)
    auth.expireSession()
    slow.resolve(refreshed())
    await vi.advanceTimersByTimeAsync(0)

    expect(api.countOf('refresh')).toBe(1)
    expect(api.countOf('logout')).toBe(1)
  })

  it.each([
    ['', false],
    [' that is then expired on screen', true],
  ])('is never sent for a user who signed in through another tab%s', async (_label, isExpired) => {
    const rotation = deferred()
    const { auth, api } = createTestClient({ refresh: rotation.handler }, SIGNED_IN)

    await auth.signOut()
    // The other tab has set new cookies, and this one finds the user by asking.
    await auth.getSession()

    void auth.refreshSession()
    await vi.advanceTimersByTimeAsync(0)

    if (isExpired) auth.expireSession()

    rotation.resolve(refreshed())
    await vi.advanceTimersByTimeAsync(0)

    expect(api.routes()).toEqual(['logout', 'me', 'refresh'])
  })

  it('goes out before a queued link, so it cannot end the session that link opens', async () => {
    const slow = deferred()
    const { auth, api } = createTestClient({ refresh: slow.handler }, SIGNED_IN)

    void auth.refreshSession()
    await vi.advanceTimersByTimeAsync(0)
    void auth.signOut()
    await vi.advanceTimersByTimeAsync(10_000)

    const verifying = auth.verifyMagicLink({ token: 't' })

    slow.resolve(refreshed())

    expect((await verifying).data?.user).toEqual(USER)

    expect(api.routes()).toEqual(['refresh', 'logout', 'logout', 'verifyMagicLink', 'me'])
  })

  it('a link that answers after a newer one makes the screen ask who it is', async () => {
    const old = deferred()

    const { auth, api } = createTestClient(
      { verifyMagicLink: inTurn(old.handler, refreshed), me: inTurn(userAnswer(OTHER_USER), userAnswer(USER)) },
      SIGNED_IN,
    )

    void auth.verifyMagicLink({ token: 'old' })
    await vi.advanceTimersByTimeAsync(0)
    void auth.signOut()

    const verifying = auth.verifyMagicLink({ token: 'new' })

    await vi.advanceTimersByTimeAsync(25_000)
    expect((await verifying).data?.user).toEqual(OTHER_USER)

    old.resolve(refreshed())

    await vi.waitFor(() => {
      expect(sessionOf(auth)).toMatchObject({ user: USER })
    })

    expect(api.countOf('logout')).toBe(1)
  })

  it('a link accepted after the logout went out is logged out again', async () => {
    const link = deferred()
    const { auth, api } = createTestClient({ verifyMagicLink: link.handler }, SIGNED_IN)
    const verifying = auth.verifyMagicLink({ token: 't' })

    void auth.signOut()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(api.countOf('logout')).toBe(1)

    link.resolve(okResponse({ ok: true }))

    expect((await verifying).error?.code).toBe('SESSION_UNAVAILABLE')
    expect(api.countOf('logout')).toBe(2)
    expect(sessionOf(auth)).toMatchObject({ user: null, status: 'unauthenticated' })
  })

  it('no call hangs: /me, the link request and the link answer TIMEOUT at 30 s', async () => {
    const never = deferred().handler
    const { auth } = createTestClient({ me: never, requestMagicLink: never, verifyMagicLink: never })

    const answers = Promise.all([
      auth.getSession(),
      auth.signIn.magicLink({ email: 'a@b.com' }),
      auth.verifyMagicLink({ token: 't' }),
    ])

    await vi.advanceTimersByTimeAsync(30_000)

    expect(
      (await answers).map((answer) => {
        return answer.error?.code
      }),
    ).toEqual(['TIMEOUT', 'TIMEOUT', 'TIMEOUT'])
  })

  it('a link accepted after its caller gave up still opens the session', async () => {
    const link = deferred()
    const { auth } = createTestClient({ verifyMagicLink: link.handler }, { initialSession: null })
    const verifying = auth.verifyMagicLink({ token: 't' })

    await vi.advanceTimersByTimeAsync(30_000)
    expect((await verifying).error?.code).toBe('TIMEOUT')

    link.resolve(okResponse({ ok: true }))

    await vi.waitFor(() => {
      expect(sessionOf(auth).status).toBe('unknown')
    })

    expect((await auth.getSession()).data).toEqual({ user: USER })
  })

  it('a sign-out without an answer ends on screen after 10 s', async () => {
    const { auth } = createTestClient({ logout: deferred().handler }, SIGNED_IN)
    const signingOut = auth.signOut()

    await vi.advanceTimersByTimeAsync(9_999)
    expect(sessionOf(auth)).toMatchObject({ status: 'authenticated' })

    await vi.advanceTimersByTimeAsync(1)
    expect((await signingOut).error?.code).toBe('TIMEOUT')
    expect(sessionOf(auth)).toMatchObject({ status: 'unauthenticated', code: null })
  })

  it('a refresh that settles while the new user is loading makes the screen ask again', async () => {
    const slow = deferred()
    const me = deferred()

    const { auth, api } = createTestClient(
      { refresh: slow.handler, me: inTurn(me.handler, userAnswer(USER)) },
      SIGNED_IN,
    )

    void auth.refreshSession()
    void auth.verifyMagicLink({ token: 't' })
    await vi.advanceTimersByTimeAsync(25_000)

    await vi.waitFor(() => {
      expect(api.countOf('me')).toBe(1)
    })

    slow.resolve(refreshed())
    await vi.advanceTimersByTimeAsync(0)
    me.resolve(okResponse(OTHER_USER))

    await vi.waitFor(() => {
      expect(sessionOf(auth)).toMatchObject({ user: USER })
    })
  })

  it.each([
    ['refresh', refreshed],
    ['refresh', unauthorized],
    ['logout', noContent],
  ] as const)('a %s that settles after the next sign-in makes the screen ask who it is', async (route, answer) => {
    const slow = deferred()

    const { auth, api } = createTestClient(
      { [route]: slow.handler, me: inTurn(userAnswer(OTHER_USER), userAnswer(USER)) },
      SIGNED_IN,
    )

    if (route === 'refresh') void auth.refreshSession()
    else void auth.signOut()

    const verifying = auth.verifyMagicLink({ token: 't' })

    await vi.advanceTimersByTimeAsync(25_000)
    expect((await verifying).data?.user).toEqual(OTHER_USER)

    slow.resolve(answer())
    await vi.advanceTimersByTimeAsync(0)

    expect(api.countOf('me')).toBe(2)
    expect(sessionOf(auth)).toMatchObject({ user: USER })
    // The sign-in came later, so nothing may log it out.
    expect(api.countOf('logout')).toBe(route === 'logout' ? 1 : 0)
  })
})
