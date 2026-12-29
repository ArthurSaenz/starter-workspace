import { describe, expect, it, vi } from 'vitest'

import { cookieValue, signIn } from '../../__tests__/helpers/engine.js'
import type { TestUser } from '../../__tests__/helpers/fakes.js'
import { createFakes, invitedUser } from '../../__tests__/helpers/fakes.js'
import { createAuthEngine } from '../../auth-engine.js'
import { AuthError } from '../../errors.js'
import { fromEngine } from '../engine-source.js'

const ORIGIN = 'https://admin.example.com'
const policy = { trustedOrigins: [ORIGIN] }

const setup = async (user = invitedUser()) => {
  const fakes = createFakes([user])
  const { auth, result } = await signIn(fakes)
  const token = cookieValue(result.accessCookie)

  const source = fromEngine<TestUser>(() => {
    return auth
  }, policy)

  return {
    fakes,
    auth,
    source,
    cookie: { cookie: `__Host-access_token=${token}` },
    bearer: { authorization: `Bearer ${token}` },
  }
}

describe('fromEngine', () => {
  it('gives the freshly loaded user and no token roles', async () => {
    const { source, cookie, fakes } = await setup()

    fakes.users.set('u1', invitedUser({ roles: ['admin'] }))

    expect(await source.read({ headers: cookie })).toEqual({
      session: { sub: 'u1', user: expect.objectContaining({ id: 'u1', roles: ['admin'] }) },
    })
  })

  it.each([
    ['cross_site', { 'sec-fetch-site': 'same-site' }],
    ['bad_origin', { origin: 'https://evil.example' }],
  ])('refuses a cookie request as %s before it reaches the engine', async (reason, headers) => {
    const { source, cookie, auth } = await setup()

    const authenticate = vi.fn(auth.authenticate)

    const guarded = fromEngine(() => {
      return { cookies: auth.cookies, authenticate }
    }, policy)

    const refused = { refusal: expect.objectContaining({ code: 'FORBIDDEN', status: 403 }), reason }

    expect(await guarded.read({ headers: { ...cookie, ...headers } })).toEqual(refused)
    expect(authenticate).not.toHaveBeenCalled()
    expect(await source.read({ headers: { ...cookie, ...headers } })).toEqual(refused)
  })

  it('skips the origin rule for a bearer token', async () => {
    const { source, bearer } = await setup()

    expect(await source.read({ headers: { ...bearer, origin: 'https://evil.example' } })).toHaveProperty('session')
  })

  it('allows a localhost origin only when the policy says so', async () => {
    const { source, cookie, auth } = await setup()
    const headers = { ...cookie, origin: 'https://admin.localhost' }

    const local = fromEngine(
      () => {
        return auth
      },
      { ...policy, allowLocalhost: true },
    )

    expect(await source.read({ headers })).toHaveProperty('refusal')
    expect(await local.read({ headers })).toHaveProperty('session')
  })

  it('refuses a request with no token, a bad token and an unknown user, each with its own reason', async () => {
    const { source, cookie, fakes } = await setup()

    expect(await source.read({})).toMatchObject({ refusal: { status: 401 }, reason: 'unauthenticated' })

    expect(await source.read({ headers: { authorization: 'Bearer nope' } })).toMatchObject({
      refusal: { status: 401 },
      reason: 'invalid_access_token',
    })

    fakes.users.clear()

    expect(await source.read({ headers: cookie })).toMatchObject({ refusal: { status: 401 }, reason: 'user_not_found' })
  })

  it('keeps the 403 of a user who lost access', async () => {
    const { source, cookie, fakes } = await setup()

    fakes.users.set('u1', invitedUser({ invited: false }))

    expect(await source.read({ headers: cookie })).toMatchObject({ refusal: { status: 403 }, reason: 'not_invited' })
  })

  it('throws a store failure instead of refusing', async () => {
    const { source, cookie, fakes } = await setup()

    fakes.userStore.findById.mockRejectedValueOnce(new Error('db down'))

    await expect(source.read({ headers: cookie })).rejects.toThrow('db down')
  })

  it('throws an AuthError of 500 and above', async () => {
    const broken = new AuthError({ message: 'broken', code: 'UNAUTHENTICATED', status: 500 })

    const source = fromEngine(() => {
      return { cookies: { accessName: '__Host-access_token' }, authenticate: vi.fn().mockRejectedValue(broken) }
    }, policy)

    await expect(source.read({})).rejects.toBe(broken)
  })

  it('throws the error of a host that maps its own', async () => {
    class HostError extends Error {}

    const { config } = createFakes()

    const auth = createAuthEngine({
      ...config,
      createError: (init) => {
        return new HostError(init.code)
      },
    })

    const source = fromEngine(() => {
      return auth
    }, policy)

    await expect(source.read({})).rejects.toBeInstanceOf(HostError)
  })

  it('gives the engine the context, so a revoke of every session is logged', async () => {
    const fakes = createFakes([invitedUser({ invited: false })])
    const warn = vi.fn()
    const auth = createAuthEngine(fakes.config)
    const { accessToken } = await auth.issueSession(invitedUser())
    const event = { headers: { authorization: `Bearer ${accessToken}` } }

    const context = vi.fn(() => {
      return { logger: { info: vi.fn(), warn, error: vi.fn() } }
    })

    const source = fromEngine(
      () => {
        return auth
      },
      { ...policy, context },
    )

    expect(await source.read(event)).toMatchObject({ reason: 'not_invited' })
    expect(context).toHaveBeenCalledWith(event)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('revoking every session'), expect.anything())
  })

  it('does not build the engine before the first request', () => {
    const getEngine = vi.fn()

    fromEngine(getEngine, policy)

    expect(getEngine).not.toHaveBeenCalled()
  })
})
