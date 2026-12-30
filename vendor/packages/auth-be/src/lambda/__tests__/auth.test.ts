import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import { createFakes, invitedUser } from '../../__tests__/helpers/fakes.js'
import type { TestUser } from '../../__tests__/helpers/fakes.js'
import { createGoogleStub, googleConfig } from '../../__tests__/helpers/google-stub.js'
import type { PermissionRequest } from '../../permissions.js'
import { createPermissions } from '../../permissions.js'
import { signInAs } from '../../testing/index.js'
import { verifyAccessToken } from '../../tokens.js'
import type { AuthConfig, DefaultMe, SendMagicLinkInput } from '../auth.js'
import { createAuth } from '../auth.js'

const ORIGIN = 'https://app.test'
const SECRETS = { access: 'a'.repeat(32), refresh: 'r'.repeat(32) }

const setup = (overrides: Partial<AuthConfig<TestUser>> = {}) => {
  const user = invitedUser()
  const fakes = createFakes([user])
  const sent: SendMagicLinkInput[] = []
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

  const config: AuthConfig<TestUser> = {
    appId: 'test-app',
    baseUrl: ORIGIN,
    secrets: SECRETS,
    users: fakes.userStore,
    storage: { magicTokens: fakes.magicTokens, sessions: fakes.sessionStore, rateLimiter: fakes.rateLimiter },
    sendMagicLink: async (input) => {
      sent.push(input)
    },
    trustedProxyHops: 0,
    logger,
    ...overrides,
  }

  return { user, fakes, sent, logger, auth: createAuth(config) }
}

const askForLink = { body: '{"email":"ada@example.com","redirectTo":"/trips"}' }

const tokenFrom = (url: string): string => {
  return new URL(url).searchParams.get('token')!
}

const cookieHeader = (cookies: string[]): string => {
  return cookies
    .map((cookie) => {
      return cookie.split(';')[0]
    })
    .join('; ')
}

describe('auth.handlers', () => {
  it('serves the whole sign-in round trip', async () => {
    const { auth, sent } = setup()

    expect((await auth.handlers.requestMagicLink(askForLink)).statusCode).toBe(200)

    expect(sent).toEqual([
      {
        email: 'ada@example.com',
        url: expect.stringMatching(/^https:\/\/app\.test\/auth\/verify\?token=[\da-f]{64}&redirect=%2Ftrips$/),
        kind: 'sign-in',
        expiresInMin: 15,
      },
    ])

    const verified = await auth.handlers.verifyMagicLink({
      queryStringParameters: { token: tokenFrom(sent[0]!.url) },
    })

    expect(JSON.parse(verified.body)).toEqual({ ok: true, redirectTo: '/trips' })

    const headers = { cookie: cookieHeader(verified.multiValueHeaders!['Set-Cookie']!), origin: ORIGIN }
    const me = await auth.handlers.me({ headers })

    expect(me.headers).toEqual({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    // The row also has `name` and `invited`: a column reaches the browser only through `toMe`.
    expect(JSON.parse(me.body)).toEqual({ id: 'u1', email: 'ada@example.com', roles: ['user'] })
    expect((await auth.handlers.refresh({ headers })).statusCode).toBe(200)
    expect((await auth.handlers.logout({ headers })).statusCode).toBe(204)
  })

  it('sends an invite with its own kind and lifetime', async () => {
    const { auth, sent } = setup()

    await auth.api.sendInviteLink('ada@example.com')

    expect(sent[0]).toMatchObject({ kind: 'invite', expiresInMin: 4320 })
  })

  it('kills the link when sendMagicLink throws', async () => {
    let url = ''

    const { auth, logger } = setup({
      sendMagicLink: async (input) => {
        url = input.url

        throw new Error('mail is down')
      },
    })

    expect((await auth.handlers.requestMagicLink(askForLink)).statusCode).toBe(200)

    const verified = await auth.handlers.verifyMagicLink({ queryStringParameters: { token: tokenFrom(url) } })

    expect(verified.statusCode).toBe(401)
    expect(logger.error).toHaveBeenCalledWith('sendMagicLink failed', { error: new Error('mail is down') })
  })

  it('answers `me` with the DTO of the host', async () => {
    const fakes = createFakes([invitedUser()])

    const auth = createAuth({
      appId: 'test-app',
      baseUrl: ORIGIN,
      secrets: SECRETS,
      users: fakes.userStore,
      storage: { magicTokens: fakes.magicTokens, sessions: fakes.sessionStore, rateLimiter: fakes.rateLimiter },
      sendMagicLink: async () => {},
      trustedProxyHops: 0,
      toMe: (user) => {
        return { name: user.name }
      },
    })

    const { headers } = await signInAs(auth, invitedUser())

    expect(JSON.parse((await auth.handlers.me({ headers })).body)).toEqual({ name: 'Ada' })
    expectTypeOf(auth.api.getMe).returns.resolves.toEqualTypeOf<{ name: string }>()
  })

  it('gives a user without roles an empty list', async () => {
    const user = { id: 7, email: 'ada@example.com', invited: true }

    const { auth } = setup({
      users: {
        findByEmail: async () => {
          return null
        },
        findById: async () => {
          return user as unknown as TestUser
        },
      },
    })

    const { headers } = await signInAs(auth, user as unknown as TestUser)

    expect(JSON.parse((await auth.handlers.me({ headers })).body)).toEqual({
      id: '7',
      email: 'ada@example.com',
      roles: [],
    })
  })

  it.each(['requestMagicLink', 'verifyMagicLink', 'refresh', 'logout', 'me'] as const)(
    '%s refuses a foreign page before the engine runs',
    async (route) => {
      const { auth, user, fakes, logger } = setup()
      const { headers } = await signInAs(auth, user)

      vi.clearAllMocks()

      for (const foreign of [{ origin: 'https://evil.test' }, { 'sec-fetch-site': 'same-site' }]) {
        const result = await auth.handlers[route]({ ...askForLink, headers: { ...headers, ...foreign } })

        expect(result.statusCode).toBe(403)
        expect(JSON.parse(result.body)).toEqual({ type: 'FORBIDDEN', message: 'Request origin refused' })
      }

      expect(logger.warn).toHaveBeenCalledWith('Auth route refused the request origin', {
        data: { route, reason: 'bad_origin' },
      })

      expect(logger.error).not.toHaveBeenCalled()
      expect(fakes.userStore.findById).not.toHaveBeenCalled()
      expect(fakes.userStore.findByEmail).not.toHaveBeenCalled()
      expect(fakes.sessionStore.findByTokenHash).not.toHaveBeenCalled()
      expect(fakes.sessionStore.revokeByTokenHash).not.toHaveBeenCalled()
      expect(fakes.magicTokens.consumeByHash).not.toHaveBeenCalled()
      expect(fakes.rateLimiter.incrementAndCheck).not.toHaveBeenCalled()
    },
  )

  it('trusts the origin of a baseUrl that has a path, and trustedOrigins on top', async () => {
    const { auth, user } = setup({ baseUrl: `${ORIGIN}/admin`, trustedOrigins: ['https://other.test'] })
    const { headers } = await signInAs(auth, user)

    for (const origin of [ORIGIN, 'https://other.test']) {
      expect(
        (await auth.handlers.me({ headers: { ...headers, origin, 'sec-fetch-site': 'same-origin' } })).statusCode,
      ).toBe(200)
    }

    const crossOrigin = { ...headers, origin: 'https://other.test', 'sec-fetch-site': 'cross-site' }

    expect((await auth.handlers.me({ headers: crossOrigin })).statusCode).toBe(403)
  })

  it('answers 404 on the Google routes without a google config', async () => {
    const { auth, logger } = setup()

    for (const route of ['googleStart', 'googleCallback'] as const) {
      const result = await auth.handlers[route]({})

      expect(result.statusCode).toBe(404)
      expect(JSON.parse(result.body)).toEqual({ type: 'NOT_FOUND', message: 'Not found' })
    }

    expect(logger.error).not.toHaveBeenCalled()
  })

  it('signs in with Google, whose callback is a cross-site navigation', async () => {
    const stub = createGoogleStub()
    const { auth } = setup({ google: googleConfig(stub) })
    const headers = { 'sec-fetch-site': 'cross-site' }
    const started = await auth.handlers.googleStart({ headers, queryStringParameters: { redirectTo: '/trips' } })
    const { Location: location } = started.headers!

    const callback = await auth.handlers.googleCallback({
      headers: { ...headers, cookie: cookieHeader(started.multiValueHeaders!['Set-Cookie']!) },
      queryStringParameters: { code: stub.authorize(location!), state: new URL(location!).searchParams.get('state')! },
    })

    expect(callback).toMatchObject({ statusCode: 302, headers: { Location: `${ORIGIN}/trips` } })
  })

  it('ignores the names from before the rename: they land on /', async () => {
    const stub = createGoogleStub()
    const { auth, sent } = setup({ google: googleConfig(stub) })

    await auth.handlers.requestMagicLink({ body: '{"email":"ada@example.com","redirectUrl":"/trips"}' })
    expect(sent[0]!.url).not.toContain('redirect')

    const started = await auth.handlers.googleStart({ queryStringParameters: { redirect: '/trips' } })
    const { Location: location } = started.headers!

    const callback = await auth.handlers.googleCallback({
      headers: { cookie: cookieHeader(started.multiValueHeaders!['Set-Cookie']!) },
      queryStringParameters: { code: stub.authorize(location!), state: new URL(location!).searchParams.get('state')! },
    })

    expect(callback.headers).toMatchObject({ Location: `${ORIGIN}/` })
  })

  it('logs a store failure and answers 500, but does not log a refused sign-in', async () => {
    const { auth, fakes, user, logger } = setup()
    const { headers } = await signInAs(auth, user)

    expect((await auth.handlers.me({})).statusCode).toBe(401)
    expect(logger.error).not.toHaveBeenCalled()

    const error = new Error('db is down')

    fakes.userStore.findById.mockRejectedValueOnce(error)

    expect((await auth.handlers.me({ headers })).statusCode).toBe(500)
    expect(logger.error).toHaveBeenCalledWith('Auth route failed', { error })
  })
})

describe('config', () => {
  it.each([
    ['appId is required', { appId: '' }],
    ['secrets.access must be at least 32 chars', { secrets: { ...SECRETS, access: undefined } }],
    ['secrets.refresh must be at least 32 chars', { secrets: { ...SECRETS, refresh: 'short' } }],
    [
      'secrets.access and secrets.refresh must differ',
      { secrets: { access: SECRETS.access, refresh: SECRETS.access } },
    ],
    ['baseUrl is required', { baseUrl: undefined }],
    ['baseUrl must be an absolute http(s) URL', { baseUrl: 'app.test' }],
    ['baseUrl must be an absolute http(s) URL', { baseUrl: 'https://app.test:port' }],
    ['clientIp.trustedProxyHops must be a non-negative integer', { trustedProxyHops: -1 }],
  ] satisfies [string, Partial<AuthConfig<TestUser>>][])(
    '%s: survives the import, fails the request',
    async (text, bad) => {
      const { auth, logger } = setup(bad)

      const handler = auth.protect(async () => {
        return 'reached'
      })

      const result = await auth.handlers.me({})

      expect(result.statusCode).toBe(500)
      expect(JSON.parse(result.body)).toEqual({ type: 'INTERNAL_ERROR', message: 'Internal error' })
      expect(logger.error).toHaveBeenCalledWith('Auth is not configured', { error: new Error(`auth: ${text}`) })

      expect(() => {
        return auth.api
      }).toThrow(`auth: ${text}`)

      await expect(handler({}, {})).rejects.toThrow(`auth: ${text}`)
    },
  )

  it('names the app in the tokens, and jwt overrides it', async () => {
    const { auth, user } = setup()
    const { accessToken } = await auth.api.issueSession(user)

    expect(auth.api.identity).toEqual({ issuer: 'test-app', audience: 'test-app' })

    expect(verifyAccessToken(accessToken, SECRETS.access, { issuer: 'test-app', audience: 'test-app' })).toMatchObject({
      sub: 'u1',
    })

    expect(setup({ jwt: { issuer: 'old-api', audience: 'old-app' } }).auth.api.identity).toEqual({
      issuer: 'old-api',
      audience: 'old-app',
    })
  })

  it.each([undefined, ''])('keeps appId when the issuer and audience are %j', (empty) => {
    const jwt = { issuer: empty, audience: empty } as { issuer: string; audience: string }

    expect(setup({ jwt }).auth.api.identity).toEqual({ issuer: 'test-app', audience: 'test-app' })
  })

  it('takes stores that are getters of a class', () => {
    const { magicTokens, sessionStore, rateLimiter } = createFakes()

    class Storage {
      public readonly magicTokens = magicTokens
      public readonly rateLimiter = rateLimiter

      public get sessions() {
        return sessionStore
      }
    }

    const { auth, user } = setup({ storage: new Storage() })

    return expect(signInAs(auth, user)).resolves.toHaveProperty('headers.cookie')
  })

  it('sends the refresh cookie to basePath only', () => {
    expect(setup().auth.api.cookies.refreshPath).toBe('/api/v1/auth')

    expect(setup({ basePath: '/auth', cookies: { accessName: 'staff' } }).auth.api.cookies).toMatchObject({
      accessName: 'staff',
      refreshPath: '/auth',
    })
  })

  it('logs to the console when the host passes no logger', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fakes = createFakes()

    const auth = createAuth({
      appId: '',
      baseUrl: ORIGIN,
      secrets: SECRETS,
      users: fakes.userStore,
      storage: { magicTokens: fakes.magicTokens, sessions: fakes.sessionStore, rateLimiter: fakes.rateLimiter },
      sendMagicLink: async () => {},
      trustedProxyHops: 0,
    })

    await auth.handlers.me({})

    expect(error).toHaveBeenCalledOnce()

    error.mockRestore()
  })
})

describe('auth.protect', () => {
  const json = (body: unknown) => {
    return { statusCode: 200, body: JSON.stringify(body) }
  }

  it('hands the freshly loaded user to the handler', async () => {
    const { auth, user } = setup()
    const { headers } = await signInAs(auth, user)

    const handler = auth.protect(async (_event: { headers: Record<string, string> }, { session }) => {
      expectTypeOf(session).toEqualTypeOf<{ sub: string; user: TestUser }>()

      return json(session.user.name)
    })

    expect(await handler({ headers: { ...headers, origin: ORIGIN } }, {})).toEqual(json('Ada'))
  })

  it('answers a refusal as JSON that no cache keeps', async () => {
    const { auth, user } = setup()
    const { headers } = await signInAs(auth, user)

    const run = vi.fn(async () => {
      return json('reached')
    })

    const refused = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    const handler = auth.protect(run)

    expect(await handler({}, {})).toEqual({
      statusCode: 401,
      headers: refused,
      body: JSON.stringify({ type: 'UNAUTHENTICATED', message: 'Missing access token' }),
    })

    expect(await handler({ headers: { ...headers, origin: 'https://evil.test' } }, {})).toEqual({
      statusCode: 403,
      headers: refused,
      body: JSON.stringify({ type: 'FORBIDDEN', message: 'Request origin refused' }),
    })

    expect(run).not.toHaveBeenCalled()
  })

  it('applies a route rule and lets a schedule in only when allowed', async () => {
    const onDecision = vi.fn()
    const { auth, user } = setup({ onDecision })
    const { headers } = await signInAs(auth, user)

    const checkAdmin = ({ user: caller }: { user: TestUser }): boolean => {
      return caller.roles.includes('admin')
    }

    const handler = auth.protect({ authorize: checkAdmin, allowSchedule: true }, async (_event, { session }) => {
      expectTypeOf(session).toEqualTypeOf<{ sub: string; user: TestUser } | null>()

      return json(session)
    })

    expect(await handler({ headers }, {})).toMatchObject({ statusCode: 403 })
    expect(await handler({ source: 'aws.events' }, {})).toEqual(json(null))

    expect(
      onDecision.mock.calls.map(([decision]) => {
        return decision.outcome
      }),
    ).toEqual(['deny', 'schedule'])
  })

  it('refuses a user on the next request after a revoke, and logs it', async () => {
    const { auth, user, fakes, logger } = setup()
    const { headers } = await signInAs(auth, user)

    const handler = auth.protect(async () => {
      return json('reached')
    })

    expect(await handler({ headers }, {})).toEqual(json('reached'))

    fakes.users.set('u1', { ...user, invited: false })

    expect(await handler({ headers }, {})).toMatchObject({ statusCode: 403 })
    expect(logger.warn).toHaveBeenCalledOnce()
  })

  it('throws a store failure on, never as "signed out"', async () => {
    const { auth, user, fakes } = setup()
    const { headers } = await signInAs(auth, user)

    fakes.userStore.findById.mockRejectedValueOnce(new Error('db is down'))

    const handler = auth.protect(async () => {
      return json('reached')
    })

    await expect(handler({ headers }, {})).rejects.toThrow('db is down')
  })
})

describe('permissions', () => {
  const TABLE = { user: {}, billing: { billing: ['read', 'write'] } } as const
  const permissions = createPermissions(TABLE)

  const setupPermissions = (rolesOf?: (user: TestUser) => string[]) => {
    const user = invitedUser({ roles: ['user', 'billing'] })
    const fakes = createFakes([user])

    const config = {
      appId: 'test-app',
      baseUrl: ORIGIN,
      secrets: SECRETS,
      users: fakes.userStore,
      storage: { magicTokens: fakes.magicTokens, sessions: fakes.sessionStore, rateLimiter: fakes.rateLimiter },
      sendMagicLink: async () => {},
      trustedProxyHops: 0,
      ...(rolesOf && { rolesOf }),
    }

    const auth = createAuth({ ...config, permissions })

    const handler = auth.protect({ can: { billing: ['write'] } }, async () => {
      return { statusCode: 200, body: 'paid' }
    })

    return { user, fakes, config, auth, handler }
  }

  it('reads the roles of the loaded user, so a demotion applies on the next request', async () => {
    const { auth, user, fakes, handler } = setupPermissions()
    const { headers } = await signInAs(auth, user)

    expect(await handler({ headers }, {})).toMatchObject({ statusCode: 200 })

    fakes.users.set('u1', { ...user, roles: ['user'] })

    expect(await handler({ headers }, {})).toMatchObject({ statusCode: 403 })
  })

  it('takes `fresh`, which changes nothing here: the user is always loaded', async () => {
    const { auth, user } = setupPermissions()
    const { headers } = await signInAs(auth, user)

    const handler = auth.protect({ can: { billing: ['write'] }, fresh: true }, async (_event, { session }) => {
      return { statusCode: 200, body: session.user.email }
    })

    expect(await handler({ headers }, {})).toEqual({ statusCode: 200, body: 'ada@example.com' })
  })

  it('shows the UI the roles that `can` checks when the host maps them', async () => {
    const { auth, user, handler } = setupPermissions(() => {
      return ['user']
    })

    const { headers } = await signInAs(auth, user)

    expect(await handler({ headers }, {})).toMatchObject({ statusCode: 403 })
    expect(JSON.parse((await auth.handlers.me({ headers })).body)).toMatchObject({ roles: ['user'] })
  })

  it('takes inferred types or all of them, and refuses a table with only some', () => {
    const { auth, config } = setupPermissions()

    const handler = async () => {
      return { statusCode: 200, body: '' }
    }

    // @ts-expect-error a typo in the resource
    auth.protect({ can: { biling: ['read'] } }, handler)

    const explicit = createAuth<TestUser, DefaultMe, PermissionRequest<typeof TABLE>>({ ...config, permissions })

    explicit.protect({ can: { billing: ['read'] } }, handler)
    expectTypeOf(auth.protect).toEqualTypeOf<typeof explicit.protect>()

    // @ts-expect-error the request type is missing
    createAuth<TestUser>({ ...config, permissions })

    // @ts-expect-error `can` needs `permissions`
    createAuth(config).protect({ can: { billing: ['read'] } }, handler)
  })
})
