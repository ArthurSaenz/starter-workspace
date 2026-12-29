import { describe, expect, it } from 'vitest'

import { createSessionStore } from '../../../lib/session-store.js'
import { createAuthApi } from '../services/api.js'
import {
  OTHER_USER,
  USER,
  createApi,
  createTestClient,
  deferred,
  errorResponse,
  flush,
  okResponse,
  unauthorized,
} from './fixtures.js'
import type { TestUser } from './fixtures.js'

const SIGNED_IN = { user: USER, status: 'authenticated', error: null }
const SIGNED_OUT = { user: null, status: 'unauthenticated', error: null }

const createStore = (overrides: Parameters<typeof createApi>[0] = {}, initialSession?: { user: TestUser } | null) => {
  const api = createApi(overrides)
  const store = createSessionStore(createAuthApi<TestUser>({}, api.fetch), { scope: '/api/v1/auth', initialSession })

  return { api, store }
}

/** Answers `answers` in turn, the last one from then on. */
const inTurn = (...answers: (() => Response | Promise<Response>)[]) => {
  let index = 0

  return () => {
    const answer = answers[Math.min(index, answers.length - 1)]!

    index += 1

    return answer()
  }
}

const userAnswer = (user: TestUser) => {
  return () => {
    return okResponse(user)
  }
}

const refreshed = () => {
  return okResponse({ ok: true })
}

describe('initial session', () => {
  it('is unknown, signed out or signed in', () => {
    expect(createStore().store.getSession()).toEqual({ user: null, status: 'unknown', error: null })
    expect(createStore({}, null).store.getSession()).toEqual(SIGNED_OUT)
    expect(createStore({}, { user: USER }).store.getSession()).toEqual(SIGNED_IN)
  })
})

describe('signIn.magicLink', () => {
  it('normalises the email and tracks the form', async () => {
    const answer = deferred()
    const { api, store } = createStore({ requestMagicLink: answer.handler })
    const pending = store.sendMagicLink({ email: '  User@Example.com ' })

    expect(store.getForm()).toEqual({ loading: true, sentToEmail: null, error: null })

    answer.resolve(okResponse({}))

    expect(await pending).toEqual({ data: { email: 'user@example.com' }, error: null })
    expect(store.getForm()).toEqual({ loading: false, sentToEmail: 'user@example.com', error: null })
    expect(api.bodyOf('requestMagicLink')).toEqual({ email: 'user@example.com' })

    store.resetSentEmail()

    expect(store.getForm().sentToEmail).toBeNull()
  })

  it('keeps the error until the next attempt', async () => {
    const { store } = createStore({
      requestMagicLink: inTurn(() => {
        return errorResponse(429, { type: 'RATE_LIMITED' })
      }, refreshed),
    })

    await store.sendMagicLink({ email: 'a@b.com' })

    expect(store.getForm()).toMatchObject({ loading: false, sentToEmail: null, error: { code: 'RATE_LIMITED' } })

    await store.sendMagicLink({ email: 'a@b.com' })

    expect(store.getForm().error).toBeNull()
  })

  it('shares one request between overlapping calls for one email only', async () => {
    const { api, store } = createStore()
    const first = store.sendMagicLink({ email: 'a@b.com' })

    expect(store.sendMagicLink({ email: ' A@b.com' })).toBe(first)

    await Promise.all([first, store.sendMagicLink({ email: 'c@d.com' })])
    expect(api.countOf('requestMagicLink')).toBe(2)

    await store.sendMagicLink({ email: 'a@b.com' })
    expect(api.countOf('requestMagicLink')).toBe(3)
  })

  it('never touches the session object, so its readers do not re-render', async () => {
    const { store } = createStore({}, { user: USER })
    const before = store.getSession()

    await store.sendMagicLink({ email: 'a@b.com' })

    expect(store.getSession()).toBe(before)
  })
})

describe('getSession', () => {
  it('signs in when /me answers', async () => {
    const { store } = createStore()

    expect(await store.loadSession()).toEqual({ data: { user: USER }, error: null })
    expect(store.getSession()).toEqual(SIGNED_IN)
  })

  it('shares one request between concurrent callers, and sends a new one after', async () => {
    const { api, store } = createStore()

    await Promise.all([store.loadSession(), store.loadSession()])
    expect(api.countOf('me')).toBe(1)

    await store.loadSession()
    expect(api.countOf('me')).toBe(2)
  })

  it('refreshes once on a 401 and asks again', async () => {
    const { api, store } = createStore({ me: inTurn(unauthorized, userAnswer(USER)), refresh: refreshed })

    expect((await store.loadSession()).data).toEqual({ user: USER })
    expect([api.countOf('me'), api.countOf('refresh')]).toEqual([2, 1])
  })

  it('signs out when the session is over', async () => {
    const { api, store } = createStore({ me: unauthorized }, { user: USER })

    expect(await store.loadSession()).toEqual({ data: null, error: null })
    expect(store.getSession()).toEqual(SIGNED_OUT)
    expect(api.countOf('me')).toBe(1)
  })

  it('signs out when a refreshed session is refused again', async () => {
    const { store } = createStore({ me: unauthorized, refresh: refreshed }, { user: USER })

    expect(await store.loadSession()).toEqual({ data: null, error: null })
    expect(store.getSession()).toEqual(SIGNED_OUT)
  })
})

describe('verifyMagicLink', () => {
  it('loads the user before it answers, and never shows authenticated without one', async () => {
    const { api, store } = createStore()
    const seen: unknown[] = []

    store.subscribe(() => {
      seen.push(store.getSession())
    })

    expect(await store.verifyMagicLink('t')).toEqual({ data: { user: USER, redirectTo: '/chat' }, error: null })
    expect(seen).not.toContainEqual(expect.objectContaining({ status: 'authenticated', user: null }))
    expect(store.getSession()).toEqual(SIGNED_IN)
    expect(api.countOf('me')).toBe(1)
  })

  it('leaves redirectTo out when the server sent none', async () => {
    const { store } = createStore({ verifyMagicLink: refreshed })

    expect((await store.verifyMagicLink('t')).data).toEqual({ user: USER })
  })

  it('leaves the session alone when the link is refused', async () => {
    const { store } = createStore({
      verifyMagicLink: () => {
        return errorResponse(401, { type: 'INVALID_OR_EXPIRED_TOKEN' })
      },
    })

    expect((await store.verifyMagicLink('bad')).error?.code).toBe('INVALID_OR_EXPIRED_TOKEN')
    expect(store.getSession().status).toBe('unknown')
  })

  it('shares one request between concurrent calls with one token, because it is single-use', async () => {
    const { api, store } = createStore()

    await Promise.all([store.verifyMagicLink('t'), store.verifyMagicLink('t'), store.verifyMagicLink('u')])
    expect(api.countOf('verifyMagicLink')).toBe(2)

    await store.verifyMagicLink('t')
    expect(api.countOf('verifyMagicLink')).toBe(3)
  })

  it.each([
    [
      'an outage',
      () => {
        return errorResponse(503)
      },
      { code: 'SESSION_UNAVAILABLE', message: expect.any(String), status: 503 },
    ],
    ['a 401', unauthorized, { code: 'SESSION_UNAVAILABLE', message: expect.any(String) }],
  ])('says the session is unavailable when /me answers %s after an accepted link', async (_label, me, error) => {
    const { store } = createStore({ me })

    expect(await store.verifyMagicLink('t')).toEqual({ data: null, error })
  })

  it('ignores a /me from before the link', async () => {
    const stale = deferred()
    const { store } = createStore({ me: inTurn(stale.handler, userAnswer(OTHER_USER)) }, { user: USER })

    void store.loadSession()

    const pending = store.verifyMagicLink('t')

    await flush()
    stale.resolve(okResponse(USER))

    expect((await pending).data?.user).toEqual(OTHER_USER)
    expect(store.getSession().user).toEqual(OTHER_USER)
  })
})

describe('signOut', () => {
  it('ends signed out even when the request fails', async () => {
    const { store } = createStore(
      {
        logout: () => {
          throw new TypeError('offline')
        },
      },
      { user: USER },
    )

    expect((await store.signOut()).error?.code).toBe('NETWORK_ERROR')
    expect(store.getSession()).toEqual(SIGNED_OUT)
  })

  it('changes the screen only when the request has settled', async () => {
    const answer = deferred()
    const { store } = createStore({ logout: answer.handler }, { user: USER })
    const pending = store.signOut()

    await flush()
    expect(store.getSession()).toEqual(SIGNED_IN)

    answer.resolve(new Response(null, { status: 204 }))
    await pending

    expect(store.getSession()).toEqual(SIGNED_OUT)
  })

  it.each([
    ['answers', okResponse(USER)],
    ['fails', errorResponse(500)],
  ])('drops a /me that %s after it', async (_label, response) => {
    const me = deferred()
    const { store } = createStore({ me: me.handler })
    const pending = store.loadSession()

    await store.signOut()
    me.resolve(response)

    expect(await pending).toEqual({ data: null, error: null })
    expect(store.getSession()).toEqual(SIGNED_OUT)
  })

  it('drops a /me sent while the logout is on its way', async () => {
    const logout = deferred()
    const me = deferred()
    const { store } = createStore({ logout: logout.handler, me: me.handler }, { user: USER })
    const signingOut = store.signOut()
    const loading = store.loadSession()

    logout.resolve(new Response(null, { status: 204 }))
    await signingOut
    me.resolve(okResponse(USER))

    expect(await loading).toEqual({ data: null, error: null })
    expect(store.getSession()).toEqual(SIGNED_OUT)
  })

  it('wins over a verify that is still on its way', async () => {
    const link = deferred()
    const { api, store } = createStore({ verifyMagicLink: link.handler })
    const verifying = store.verifyMagicLink('t')
    const signingOut = store.signOut()

    link.resolve(okResponse({ ok: true }))

    expect((await verifying).error?.code).toBe('SESSION_UNAVAILABLE')
    await signingOut
    expect(api.countOf('me')).toBe(0)
    expect(store.getSession()).toEqual(SIGNED_OUT)
  })
})

describe('expireSession', () => {
  it('signs out on screen with no request', () => {
    const { api, store } = createStore({}, { user: USER })

    store.expireSession()

    expect(store.getSession()).toEqual(SIGNED_OUT)
    expect(api.fetchMock).not.toHaveBeenCalled()
  })
})

describe('refreshSession', () => {
  it('sends one request for ten parallel calls', async () => {
    const { auth, api } = createTestClient({ refresh: refreshed })

    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () => {
        return auth.refreshSession()
      }),
    )

    expect(new Set(outcomes)).toEqual(new Set(['refreshed']))
    expect(api.countOf('refresh')).toBe(1)
  })
})

describe('subscribe', () => {
  it('notifies until unsubscribed', () => {
    const { store } = createStore()
    let count = 0

    const unsubscribe = store.subscribe(() => {
      count += 1
    })

    store.resetSentEmail()
    unsubscribe()
    store.resetSentEmail()

    expect(count).toBe(1)
  })
})
