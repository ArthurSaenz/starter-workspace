import jwt from 'jsonwebtoken'
import { Buffer } from 'node:buffer'
import { describe, expect, it, vi } from 'vitest'

import { ACCESS_SECRET, IDENTITY } from '../../__tests__/helpers/fakes.js'
import { createGatewayAuthorizer } from '../gateway-authorizer.js'
import type { GatewayAuthorizerOptions, GatewayVerdict } from '../gateway-authorizer.js'
import { fromGateway } from '../gateway-context.js'

const ORIGIN = 'https://admin.example.com'
const METHOD_ARN = 'arn:aws:execute-api:eu-west-1:123:api/stage/GET/orders'
const READ_ONLY = 'e2e-readonly'

const UNSIGNED_HEADER = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')

const signToken = (claims: Record<string, unknown> = {}, secret = ACCESS_SECRET): string => {
  return jwt.sign({ sub: 'u1', roles: ['operator'], iss: IDENTITY.issuer, aud: IDENTITY.audience, ...claims }, secret)
}

/** A base role, plus a read-only session whose restriction wins over every other role. */
const authorize: GatewayAuthorizerOptions['authorize'] = ({ session, method }): GatewayVerdict => {
  if (session.roles.includes(READ_ONLY)) {
    return method === 'GET' ? { effect: 'allow', roles: [READ_ONLY] } : { effect: 'deny', reason: 'read_only_session' }
  }

  return session.roles.includes('operator')
    ? { effect: 'allow', roles: session.roles }
    : { effect: 'unauthorized', reason: 'not_allowed' }
}

const setup = (overrides: Partial<GatewayAuthorizerOptions> = {}) => {
  const onDecision = vi.fn()

  const authorizer = createGatewayAuthorizer({
    ...IDENTITY,
    accessSecret: ACCESS_SECRET,
    accessCookieName: 'session',
    trustedOrigins: [ORIGIN],
    authorize,
    onDecision,
    ...overrides,
  })

  const call = (headers: Record<string, string> | null, httpMethod = 'GET') => {
    return authorizer({ headers, httpMethod, methodArn: METHOD_ARN })
  }

  return { call, onDecision }
}

const cookie = (token: string) => {
  return { Cookie: `other=1; session=${token}` }
}

const bearer = (token: string) => {
  return { Authorization: `Bearer ${token}` }
}

const policy = (effect: string, principalId = 'u1') => {
  return {
    principalId,
    policyDocument: {
      Version: '2012-10-17',
      Statement: [{ Action: 'execute-api:Invoke', Effect: effect, Resource: METHOD_ARN }],
    },
  }
}

const request = { method: 'GET', methodArn: METHOD_ARN }

describe('createGatewayAuthorizer', () => {
  it.each([
    ['cookie', cookie],
    ['bearer', bearer],
  ])('allows a valid %s for the exact method only', (reason, headers) => {
    const { call, onDecision } = setup()

    expect(call(headers(signToken({ roles: ['operator', 'billing'] })))).toEqual({
      ...policy('Allow'),
      context: { roles: 'operator,billing' },
    })

    expect(onDecision).toHaveBeenCalledExactlyOnceWith({
      ...request,
      outcome: 'allow',
      reason,
      session: { sub: 'u1', roles: ['operator', 'billing'] },
    })
  })

  it.each([
    ['no token', 'no_token', {}],
    ['no headers', 'no_token', null],
    ['a Basic header', 'no_token', { Authorization: 'Basic dXNlcjpwYXNz' }],
    ['a token of another secret', 'token_invalid', bearer(signToken({}, 'b'.repeat(32)))],
    ['alg none', 'token_invalid', bearer(`${UNSIGNED_HEADER}.${signToken().split('.')[1]}.`)],
    ['a wrong issuer', 'token_invalid', cookie(signToken({ iss: 'other' }))],
    ['a wrong audience', 'token_invalid', cookie(signToken({ aud: 'other' }))],
    ['no subject', 'token_invalid', cookie(signToken({ sub: '' }))],
    ['garbage', 'token_invalid', cookie('not-a-jwt')],
    ['an expired token', 'token_expired', cookie(signToken({ exp: 1 }))],
  ])('answers %s with a 401', (_name, reason, headers) => {
    const { call, onDecision } = setup()

    expect(() => {
      return call(headers)
    }).toThrow(/^Unauthorized$/)

    expect(onDecision).toHaveBeenCalledExactlyOnceWith({ ...request, outcome: 'unauthorized', reason })
  })

  it.each([undefined, '', 'a'.repeat(31)])('answers 401 on each request with the secret %j', (accessSecret) => {
    const { call, onDecision } = setup({ accessSecret })

    expect(() => {
      return call(bearer(signToken()))
    }).toThrow(/^Unauthorized$/)

    expect(onDecision).toHaveBeenCalledExactlyOnceWith({
      ...request,
      outcome: 'unauthorized',
      reason: 'not_configured',
    })
  })

  it.each([
    ['no roles claim', undefined],
    ['an empty list', []],
    ['another role', ['billing']],
    ['a near miss', ['operator-x']],
    ['a role smuggled inside a comma', ['billing,operator']],
    ['a claim that is not a list', 'operator'],
  ])('answers 401 when authorize refuses %s, before the origin rule', (_name, roles) => {
    const { call, onDecision } = setup()

    expect(() => {
      return call({ ...cookie(signToken({ roles })), Origin: 'https://evil.example' })
    }).toThrow(/^Unauthorized$/)

    expect(onDecision).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: 'unauthorized', reason: 'not_allowed', session: expect.anything() }),
    )
  })

  it.each([
    ['cross_site', { 'Sec-Fetch-Site': 'same-site' }],
    ['bad_origin', { Origin: 'https://evil.example' }],
  ])('denies a cookie request as %s with no context, before a deny of authorize', (reason, headers) => {
    const { call, onDecision } = setup()
    const token = signToken({ roles: [READ_ONLY] })

    expect(call({ ...cookie(token), ...headers }, 'POST')).toEqual(policy('Deny'))

    expect(onDecision).toHaveBeenCalledExactlyOnceWith({
      ...request,
      method: 'POST',
      outcome: 'deny',
      reason,
      session: { sub: 'u1', roles: [READ_ONLY] },
    })
  })

  it('skips the origin rule for a bearer token', () => {
    expect(setup().call({ ...bearer(signToken()), Origin: 'https://evil.example' })).toMatchObject(policy('Allow'))
  })

  it('accepts the trusted origin, and localhost only when allowed', () => {
    const local = { ...cookie(signToken()), Origin: 'https://admin.localhost' }

    expect(setup().call({ ...cookie(signToken()), Origin: ORIGIN })).toMatchObject(policy('Allow'))
    expect(setup().call(local)).toEqual(policy('Deny'))
    expect(setup({ allowLocalhost: true }).call(local)).toMatchObject(policy('Allow'))
  })

  it('denies what authorize denies', () => {
    const { call, onDecision } = setup()

    expect(call(bearer(signToken({ roles: [READ_ONLY] })), 'POST')).toEqual(policy('Deny'))

    expect(onDecision).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: 'deny', reason: 'read_only_session' }),
    )
  })

  it('denies a verdict it does not know', () => {
    const { call } = setup({
      authorize: () => {
        return { effect: 'Allow', roles: ['operator'] } as unknown as GatewayVerdict
      },
    })

    expect(call(bearer(signToken()))).toEqual(policy('Deny'))
  })

  it.each([
    ['no claim', undefined, []],
    ['entries that are not strings', ['operator', 7, null], ['operator']],
  ])('gives authorize clean roles for %s', (_name, roles, expected) => {
    const spy = vi.fn(authorize!)

    try {
      setup({ authorize: spy }).call(bearer(signToken({ roles })))
    } catch {
      // The verdict is not the point here.
    }

    expect(spy).toHaveBeenCalledExactlyOnceWith({ ...request, session: { sub: 'u1', roles: expected } })
  })

  it('hands on the effective roles of the verdict, not the roles of the token', () => {
    const { call, onDecision } = setup()

    expect(call(bearer(signToken({ roles: ['operator', 'billing', READ_ONLY] }))).context).toEqual({ roles: READ_ONLY })
    expect(onDecision).toHaveBeenCalledWith(expect.objectContaining({ session: { sub: 'u1', roles: [READ_ONLY] } }))
  })

  it('drops a role with a comma, from the token and from the verdict', () => {
    const { call } = setup({
      authorize: ({ session }) => {
        return { effect: 'allow', roles: [...session.roles, 'x,admin', ''] }
      },
    })

    expect(call(bearer(signToken({ roles: ['operator', 'y,billing'] }))).context).toEqual({ roles: 'operator' })
  })

  it('adds the host context but never lets it set the roles or the principal', () => {
    const { call } = setup({
      context: (session) => {
        return { staffId: session.sub, roles: 'admin', principalId: 'someone-else' }
      },
    })

    expect(call(bearer(signToken()))).toEqual({ ...policy('Allow'), context: { staffId: 'u1', roles: 'operator' } })
  })

  it('works with the defaults: own roles, the default cookie name, no hooks', () => {
    const authorizer = createGatewayAuthorizer({ ...IDENTITY, accessSecret: ACCESS_SECRET, trustedOrigins: [] })
    const event = { httpMethod: 'GET', methodArn: METHOD_ARN }

    expect(
      authorizer({ ...event, headers: { cookie: `__Host-access_token=${signToken({ roles: ['x'] })}` } }).context,
    ).toEqual({
      roles: 'x',
    })

    expect(authorizer({ ...event, headers: { cookie: `__Host-access_token=${signToken()}`, origin: ORIGIN } })).toEqual(
      policy('Deny'),
    )

    expect(() => {
      return authorizer(event)
    }).toThrow(/^Unauthorized$/)
  })

  it('never gives onDecision the token', () => {
    const { call, onDecision } = setup()
    const token = signToken()

    call(cookie(token))

    expect(JSON.stringify(onDecision.mock.calls)).not.toContain(token)
  })

  it('round-trips through the handler side', () => {
    const { principalId, context } = setup().call(bearer(signToken({ roles: ['operator', 'billing'] })))

    expect(fromGateway().read({ requestContext: { authorizer: { ...context, principalId } } })).toEqual({
      session: { sub: 'u1', roles: ['operator', 'billing'] },
    })
  })
})
