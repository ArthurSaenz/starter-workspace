import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'

import * as publicApi from '../index.js'
import { createAuthClient } from '../services/main.js'
import type { AuthClient, AuthResult } from '../types.js'
import { URLS, USER, createApi, createTestClient, errorResponse, okResponse, unauthorized } from './fixtures.js'
import type { TestUser } from './fixtures.js'

describe('public surface', () => {
  it('exports one way to do each thing', () => {
    expect(Object.keys(publicApi).sort()).toEqual([
      'AuthFormContainer',
      'AuthProvider',
      'AuthVerifyContainer',
      'RequireAuthContainer',
      'UserMenuContainer',
      'createAuthClient',
      'parseAuthRedirectError',
      'safeRedirect',
    ])
  })

  it('types the user and narrows the result without annotations', () => {
    const { auth } = createTestClient()

    expectTypeOf<ReturnType<typeof auth.useSession>['user']>().toEqualTypeOf<TestUser | null>()
    expectTypeOf(auth.getSession).returns.resolves.toEqualTypeOf<AuthResult<{ user: TestUser } | null>>()

    const read = async () => {
      const { data, error } = await auth.verifyMagicLink({ token: 't' })

      if (error) {
        expectTypeOf(data).toEqualTypeOf<null>()

        return
      }

      expectTypeOf(data.user).toEqualTypeOf<TestUser>()
      expectTypeOf(data.redirectTo).toEqualTypeOf<string | undefined>()
    }

    expect(read).toBeTypeOf('function')
  })
})

describe('requests', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('posts the magic-link request as JSON, same-origin, omitting an empty redirectTo', async () => {
    const { auth, api } = createTestClient()

    await auth.signIn.magicLink({ email: 'a@b.com' })
    await auth.signIn.magicLink({ email: 'a@b.com', redirectTo: '/chat' })

    expect(api.fetchMock.mock.calls).toEqual([
      [
        URLS.requestMagicLink,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'a@b.com' }),
        },
      ],
      [
        URLS.requestMagicLink,
        expect.objectContaining({ body: JSON.stringify({ email: 'a@b.com', redirectTo: '/chat' }) }),
      ],
    ])
  })

  it('uses the global fetch installed at call time', async () => {
    const auth = createAuthClient<TestUser>()

    vi.stubGlobal('fetch', createApi().fetch)

    expect(await auth.getSession()).toEqual({ data: { user: USER }, error: null })
  })

  it('builds every URL from baseUrl, basePath and paths', async () => {
    const urls: string[] = []

    const auth = createAuthClient<TestUser>({
      baseUrl: 'https://api.example.com',
      basePath: '/v2/auth',
      paths: { requestMagicLink: '/magic-link/request' },
      credentials: 'include',
      fetch: async (input, init) => {
        urls.push(`${init?.method} ${init?.credentials} ${String(input)}`)

        return okResponse({ ok: true })
      },
    })

    await auth.signIn.magicLink({ email: 'a@b.com' })
    await auth.refreshSession()
    await auth.verifyMagicLink({ token: 'a b&c' })
    await auth.signOut()

    expect(urls).toEqual([
      'POST include https://api.example.com/v2/auth/magic-link/request',
      'POST include https://api.example.com/v2/auth/refresh',
      'GET include https://api.example.com/v2/auth/magic-link/verify?token=a%20b%26c',
      'GET include https://api.example.com/v2/auth/me',
      'POST include https://api.example.com/v2/auth/logout',
    ])
  })

  it('sends content-type on POSTs only', async () => {
    const { auth, api } = createTestClient()

    await auth.getSession()
    await auth.signOut()

    const contentTypes = api.fetchMock.mock.calls.map((call) => {
      return new Headers(call[1]?.headers).get('content-type')
    })

    expect(contentTypes).toEqual([null, 'application/json'])
  })
})

describe('results', () => {
  const html = () => {
    return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })
  }

  const failures: [string, () => Response, { code: string; status?: number }][] = [
    [
      '403',
      () => {
        return errorResponse(403, { type: 'FORBIDDEN', message: 'no' })
      },
      { code: 'FORBIDDEN', status: 403 },
    ],
    [
      '429',
      () => {
        return errorResponse(429, { type: 'RATE_LIMITED' })
      },
      { code: 'RATE_LIMITED', status: 429 },
    ],
    [
      '500 without a type',
      () => {
        return errorResponse(500)
      },
      { code: 'UNKNOWN', status: 500 },
    ],
    [
      'a network failure',
      () => {
        throw new TypeError('offline')
      },
      { code: 'NETWORK_ERROR' },
    ],
  ]

  const badBodies: [string, () => Response, { code: string; status?: number }][] = [
    ['an HTML page', html, { code: 'INVALID_RESPONSE', status: 200 }],
    [
      'a body that is not the JSON it claims',
      () => {
        return new Response('{oops', { status: 200, headers: { 'content-type': 'application/json' } })
      },
      { code: 'INVALID_RESPONSE', status: 200 },
    ],
    [
      'JSON null',
      () => {
        return okResponse(null)
      },
      { code: 'INVALID_RESPONSE', status: 200 },
    ],
    [
      'a JSON array',
      () => {
        return okResponse([])
      },
      { code: 'INVALID_RESPONSE', status: 200 },
    ],
  ]

  const unauthorizedCase: (typeof failures)[number] = ['401', unauthorized, { code: 'UNAUTHENTICATED', status: 401 }]

  it.each([unauthorizedCase, ...failures])('signIn.magicLink answers an error on %s', async (_label, answer, error) => {
    const { auth } = createTestClient({ requestMagicLink: answer })

    expect(await auth.signIn.magicLink({ email: 'a@b.com' })).toEqual({
      data: null,
      error: { message: expect.any(String), ...error },
    })
  })

  it.each([unauthorizedCase, ...failures, ...badBodies])(
    'verifyMagicLink answers an error on %s',
    async (_label, answer, error) => {
      const { auth } = createTestClient({ verifyMagicLink: answer })

      expect(await auth.verifyMagicLink({ token: 't' })).toEqual({
        data: null,
        error: { message: expect.any(String), ...error },
      })
    },
  )

  it.each([...failures, ...badBodies])('getSession answers an error on %s', async (_label, answer, error) => {
    const { auth, api } = createTestClient({ me: answer })

    expect(await auth.getSession()).toEqual({ data: null, error: { message: expect.any(String), ...error } })
    expect(api.countOf('refresh')).toBe(0)
  })

  it('getSession answers a signed-out visitor with neither data nor error', async () => {
    const { auth } = createTestClient({ me: unauthorized })

    expect(await auth.getSession()).toEqual({ data: null, error: null })
  })

  it.each([unauthorizedCase, ...failures])('signOut answers an error on %s', async (_label, answer, error) => {
    const { auth } = createTestClient({ logout: answer })

    expect(await auth.signOut()).toEqual({ data: null, error: { message: expect.any(String), ...error } })
  })

  it('peekSession tells what is known and asks nothing', async () => {
    const { api, auth } = createTestClient()

    expect(auth.peekSession()).toEqual({ user: null, status: 'unknown', error: null })
    expect(api.countOf('me')).toBe(0)

    await auth.getSession()

    expect(auth.peekSession()).toEqual({ user: USER, status: 'authenticated', error: null })
    expect(api.countOf('me')).toBe(1)
  })

  it('takes the message from the error body, for logs', async () => {
    const { auth } = createTestClient({ requestMagicLink: unauthorized })

    expect((await auth.signIn.magicLink({ email: 'a@b.com' })).error?.message).toBe('Missing access token')
  })

  it('answers, and does not hang, for a token that cannot be encoded', async () => {
    const { auth } = createTestClient({
      verifyMagicLink: () => {
        return errorResponse(401, { type: 'INVALID_OR_EXPIRED_TOKEN' })
      },
    })

    expect((await auth.verifyMagicLink({ token: '\uD800' })).error?.code).toBe('INVALID_OR_EXPIRED_TOKEN')
  })

  it('refuses a 2xx verify body without ok: true', async () => {
    const { auth, api } = createTestClient({
      verifyMagicLink: () => {
        return okResponse({ ok: false })
      },
    })

    expect((await auth.verifyMagicLink({ token: 't' })).error?.code).toBe('INVALID_RESPONSE')
    expect(api.countOf('me')).toBe(0)
  })
})

describe('refreshSession', () => {
  it.each([
    [
      '2xx',
      () => {
        return okResponse({ ok: true })
      },
      'refreshed',
    ],
    ['401', unauthorized, 'expired'],
    [
      '403 NOT_INVITED',
      () => {
        return errorResponse(403, { type: 'NOT_INVITED' })
      },
      'expired',
    ],
    [
      'any other 403',
      () => {
        return errorResponse(403, { type: 'FORBIDDEN' })
      },
      'unreachable',
    ],
    [
      '429',
      () => {
        return errorResponse(429)
      },
      'unreachable',
    ],
    [
      '500',
      () => {
        return errorResponse(500)
      },
      'unreachable',
    ],
    [
      'a network failure',
      () => {
        throw new TypeError('offline')
      },
      'unreachable',
    ],
  ])('reads %s', async (_label, refresh, outcome) => {
    const { auth } = createTestClient({ refresh })

    expect(await auth.refreshSession()).toBe(outcome)
  })
})

describe('signIn.google', () => {
  it('throws when Google is off', () => {
    const { auth } = createTestClient()

    expect(() => {
      auth.signIn.google()
    }).toThrow('google is not enabled')
  })

  it('navigates to the start path with a safe redirectTo', () => {
    const navigate = vi.fn()
    const auth = createAuthClient({ google: true, baseUrl: 'https://api.example.com', navigate })

    auth.signIn.google({ redirectTo: '/trips' })
    auth.signIn.google({ redirectTo: '//evil.com' })
    auth.signIn.google({ redirectTo: '/' })
    auth.signIn.google()

    expect(navigate.mock.calls).toEqual([
      ['https://api.example.com/api/v1/auth/google/start?redirectTo=%2Ftrips'],
      ['https://api.example.com/api/v1/auth/google/start'],
      ['https://api.example.com/api/v1/auth/google/start'],
      ['https://api.example.com/api/v1/auth/google/start'],
    ])
  })

  it('defaults to a full-page location.assign', () => {
    const before = window.location.href

    // A fragment-only target keeps the assign a same-document navigation, so the test page survives it.
    createAuthClient({ google: true, basePath: '', paths: { googleStart: '#google-start' } }).signIn.google()

    expect(window.location.hash).toBe('#google-start')

    window.history.replaceState(null, '', before)
  })
})

describe('methods taken out of the object', () => {
  it('work without it', async () => {
    const { auth } = createTestClient()
    const { getSession, signOut, signIn }: AuthClient<TestUser> = auth
    const { magicLink } = signIn

    expect((await magicLink({ email: 'a@b.com' })).error).toBeNull()
    expect((await getSession()).data).toEqual({ user: USER })
    expect((await signOut()).error).toBeNull()
  })
})
