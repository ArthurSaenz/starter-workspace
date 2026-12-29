import { describe, expect, it, vi } from 'vitest'

import { createAuthClient } from '../services/main.js'
import type { AuthClientOptions } from '../types.js'
import { URLS, USER, createApi, deferred, errorResponse, okResponse, sessionOf, unauthorized } from './fixtures.js'
import type { TestUser } from './fixtures.js'

const refreshed = () => {
  return okResponse({ ok: true })
}

/** An auth client whose host API answers each `answers` in turn, the last one from then on. */
const createHost = (
  answers: (() => Response | Promise<Response>)[],
  overrides: Parameters<typeof createApi>[0] = {},
  options: AuthClientOptions<TestUser> = {},
) => {
  const api = createApi({ refresh: refreshed, ...overrides })
  const hostCalls: string[] = []

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    const isAuthCall = Object.values(URLS).includes(url.split('?')[0]!) && init?.credentials === 'same-origin'

    if (isAuthCall) return api.fetch(input, init)

    hostCalls.push(input instanceof Request ? await input.text() : url)

    return answers[Math.min(hostCalls.length, answers.length) - 1]!()
  })

  const auth = createAuthClient<TestUser>({ fetch: fetchMock, initialSession: { user: USER }, ...options })

  return { auth, api, hostCalls }
}

describe('auth.fetch', () => {
  it('passes a good answer through', async () => {
    const { auth, api, hostCalls } = createHost([refreshed])

    expect((await auth.fetch('/api/v1/trips')).status).toBe(200)
    expect([hostCalls.length, api.countOf('refresh')]).toEqual([1, 0])
  })

  it('refreshes once on a 401 and repeats once', async () => {
    const { auth, api, hostCalls } = createHost([unauthorized, refreshed])

    expect((await auth.fetch(new URL('/api/v1/trips', window.location.href))).status).toBe(200)
    expect([hostCalls.length, api.countOf('refresh')]).toEqual([2, 1])
  })

  it('sends the body of a Request intact both times', async () => {
    const { auth, hostCalls } = createHost([unauthorized, refreshed])

    await auth.fetch(new Request('/api/v1/trips', { method: 'POST', body: 'payload' }))

    expect(hostCalls).toEqual(['payload', 'payload'])
  })

  it('does not repeat a stream, which the first send has spent', async () => {
    const { auth, hostCalls } = createHost([unauthorized])

    const response = await auth.fetch('/api/v1/trips', { method: 'POST', body: new Blob(['payload']).stream() })

    expect([response.status, hostCalls.length]).toEqual([401, 1])
  })

  it.each([
    ['another origin', 'https://bucket.s3.amazonaws.com/file'],
    ['the refresh route', `${URLS.refresh}?by=host`],
    ['the logout route', URLS.logout],
    ['the link request route', URLS.requestMagicLink],
    ['the verify route', `${URLS.verifyMagicLink}?token=t`],
  ])('leaves a 401 from %s alone', async (_label, url) => {
    const { auth, api } = createHost([unauthorized])

    expect((await auth.fetch(url)).status).toBe(401)
    expect(api.countOf('refresh')).toBe(0)
  })

  it('covers a host route under basePath', async () => {
    const { auth, hostCalls } = createHost([unauthorized, refreshed])

    expect((await auth.fetch(`${URLS.me}/export`)).status).toBe(200)
    expect(hostCalls).toHaveLength(2)
  })

  it('covers the origin of baseUrl, not of the page', async () => {
    const { auth, hostCalls } = createHost([unauthorized], {}, { baseUrl: 'https://api.example.com' })

    await auth.fetch('/api/v1/trips')

    expect(hostCalls).toHaveLength(1)
  })

  it('ends the session when a refreshed one is refused again', async () => {
    const { auth, api } = createHost([unauthorized], { me: unauthorized })

    expect((await auth.fetch('/api/v1/trips')).status).toBe(401)
    expect(sessionOf(auth).status).toBe('unauthenticated')
    expect(api.countOf('logout')).toBe(0)
  })

  it('answers the first 401 and keeps the user when the refresh is unreachable', async () => {
    const { auth, hostCalls } = createHost([unauthorized], {
      refresh: () => {
        return errorResponse(503)
      },
    })

    expect((await auth.fetch('/api/v1/trips')).status).toBe(401)
    expect(hostCalls).toHaveLength(1)
    expect(sessionOf(auth).status).toBe('authenticated')
  })

  it('does not touch a 403', async () => {
    const { auth, api } = createHost([
      () => {
        return errorResponse(403)
      },
    ])

    expect((await auth.fetch('/api/v1/trips')).status).toBe(403)
    expect(api.countOf('refresh')).toBe(0)
  })

  it('neither refreshes nor repeats when somebody else has signed in before the 401', async () => {
    const first = deferred()
    const { auth, api, hostCalls } = createHost([first.handler, refreshed])
    const pending = auth.fetch('/api/v1/trips')

    await auth.verifyMagicLink({ token: 't' })
    first.resolve(unauthorized())

    expect((await pending).status).toBe(401)
    expect([hostCalls.length, api.countOf('refresh')]).toEqual([1, 0])
  })

  it('sends no refresh for a 401 that arrives after the sign-out', async () => {
    const first = deferred()
    const { auth, api, hostCalls } = createHost([first.handler, refreshed])
    const pending = auth.fetch('/api/v1/trips')

    await auth.signOut()
    first.resolve(unauthorized())

    expect((await pending).status).toBe(401)
    expect([hostCalls.length, api.countOf('refresh')]).toEqual([1, 0])
  })

  it('does not repeat when somebody else signs in during the refresh', async () => {
    const link = deferred()
    const { auth, hostCalls } = createHost([unauthorized, refreshed], { verifyMagicLink: link.handler })
    const verifying = auth.verifyMagicLink({ token: 't' })
    const pending = auth.fetch('/api/v1/trips')

    await vi.waitFor(() => {
      expect(hostCalls).toHaveLength(1)
    })

    link.resolve(okResponse({ ok: true }))
    await verifying

    expect((await pending).status).toBe(401)
    expect(hostCalls).toHaveLength(1)
  })

  it('does not end the session of somebody who signs in during the repeat', async () => {
    const repeat = deferred()
    const { auth, hostCalls } = createHost([unauthorized, repeat.handler])
    const pending = auth.fetch('/api/v1/trips')

    await vi.waitFor(() => {
      expect(hostCalls).toHaveLength(2)
    })

    await auth.verifyMagicLink({ token: 't' })
    repeat.resolve(unauthorized())

    expect((await pending).status).toBe(401)
    expect(sessionOf(auth).status).toBe('authenticated')
  })
})
