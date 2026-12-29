import { describe, expect, it, vi } from 'vitest'

import { gatewayEvent } from '../../testing/gateway-event.js'
import { fromGateway } from '../gateway-context.js'
import type { GuardEvent } from '../session-source.js'

const NO_CONTEXT = {
  refusal: expect.objectContaining({ name: 'AuthError', code: 'FORBIDDEN', status: 403 }),
  reason: 'no_gateway_context',
}

const withAuthorizer = (authorizer: Record<string, unknown> | null | undefined): GuardEvent => {
  return { requestContext: { authorizer } }
}

describe('fromGateway', () => {
  it('reads the caller and the roles', () => {
    expect(fromGateway().read(gatewayEvent({ sub: 'u1', roles: ['operator', 'billing'] }))).toEqual({
      session: { sub: 'u1', roles: ['operator', 'billing'] },
    })
  })

  it.each([
    ['an empty string', ''],
    ['missing', undefined],
    ['not a string', ['billing']],
  ])('reads no roles when they are %s', (_name, roles) => {
    expect(fromGateway().read(withAuthorizer({ principalId: 'u1', roles }))).toEqual({
      session: { sub: 'u1', roles: [] },
    })
  })

  it.each<[string, GuardEvent]>([
    ['no requestContext', {}],
    ['a null requestContext', { requestContext: null }],
    ['no authorizer', { requestContext: {} }],
    ['a null authorizer', withAuthorizer(null)],
    ['no principal', withAuthorizer({ roles: 'operator' })],
    ['an empty principal', withAuthorizer({ principalId: '', roles: 'operator' })],
    ['a principal that is not a string', withAuthorizer({ principalId: 7, roles: 'operator' })],
  ])('refuses an event with %s as 403', (_name, event) => {
    expect(fromGateway().read(event)).toEqual(NO_CONTEXT)
  })

  it('asks for a local session only when the gateway sent none', () => {
    const local = { sub: 'local', roles: ['operator'] }

    const localSession = vi.fn(() => {
      return local
    })

    const source = fromGateway({ localSession })

    expect(source.read(gatewayEvent({ sub: 'u1' }))).toEqual({ session: { sub: 'u1', roles: [] } })
    expect(localSession).not.toHaveBeenCalled()
    expect(source.read({})).toEqual({ session: local })
  })

  it('refuses when the local session is null, as on a deployed function', () => {
    const source = fromGateway({
      localSession: () => {
        return null
      },
    })

    expect(source.read({})).toEqual(NO_CONTEXT)
  })
})
