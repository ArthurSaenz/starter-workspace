import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import { AuthError } from '../../errors.js'
import type { PermissionRequest } from '../../permissions.js'
import { createPermissions } from '../../permissions.js'
import { gatewayEvent } from '../../testing/gateway-event.js'
import { fromEngine } from '../engine-source.js'
import type { GatewaySession } from '../gateway-context.js'
import { fromGateway } from '../gateway-context.js'
import type { GuardOptions } from '../guard.js'
import { createGuard } from '../guard.js'
import type { GuardEvent } from '../session-source.js'

const SCHEDULE: GuardEvent = { source: 'aws.events' }
const context = { awsRequestId: 'r1' }

const setup = (options: Partial<GuardOptions<GatewaySession, { statusCode: number }>> = {}) => {
  const onDecision = vi.fn()

  const guard = createGuard({
    source: fromGateway(),
    onDenied: (error: AuthError) => {
      return { statusCode: error.status }
    },
    onDecision,
    ...options,
  })

  const handler = vi.fn(async (_event: GuardEvent, request: { session: GatewaySession | null; context: unknown }) => {
    return { statusCode: 200, sub: request.session?.sub }
  })

  return { guard, handler, onDecision }
}

const hasBilling = (session: GatewaySession): boolean => {
  return session.roles.includes('billing')
}

describe('createGuard', () => {
  it('runs the handler with the event, the session and the Lambda context', async () => {
    const { guard, handler, onDecision } = setup()
    const event = gatewayEvent({ sub: 'u1', roles: ['operator'] })
    const session = { sub: 'u1', roles: ['operator'] }

    expect(await guard(handler)(event, context)).toEqual({ statusCode: 200, sub: 'u1' })
    expect(handler).toHaveBeenCalledExactlyOnceWith(event, { session, context })
    expect(onDecision).toHaveBeenCalledExactlyOnceWith({ outcome: 'allow', session, event })
  })

  it('refuses a caller the source refuses and never runs the handler', async () => {
    const { guard, handler, onDecision } = setup()

    expect(await guard(handler)({}, context)).toEqual({ statusCode: 403 })
    expect(handler).not.toHaveBeenCalled()

    expect(onDecision).toHaveBeenCalledExactlyOnceWith({ outcome: 'deny', reason: 'no_gateway_context', event: {} })
  })

  it.each([
    ['both rules agree', ['operator', 'billing'], 200],
    ['only the route rule agrees', ['billing'], 403],
    ['only the base rule agrees', ['operator'], 403],
  ])('needs the base rule and the route rule: %s', async (_name, roles, statusCode) => {
    const { guard, handler, onDecision } = setup({
      authorize: (session) => {
        return session.roles.includes('operator')
      },
    })

    const event = gatewayEvent({ sub: 'u1', roles })

    expect(await guard({ authorize: hasBilling }, handler)(event, context)).toMatchObject({ statusCode })
    expect(handler).toHaveBeenCalledTimes(statusCode === 200 ? 1 : 0)

    if (statusCode === 403) {
      expect(onDecision).toHaveBeenCalledExactlyOnceWith({
        outcome: 'deny',
        reason: 'rule',
        session: { sub: 'u1', roles },
        event,
      })
    }
  })

  it('refuses when an untyped rule returns a promise', async () => {
    const { guard, handler } = setup({
      authorize: (async () => {
        return true
      }) as unknown as () => boolean,
    })

    expect(await guard(handler)(gatewayEvent({ sub: 'u1' }), context)).toEqual({ statusCode: 403 })
  })

  it('gives onDenied a FORBIDDEN 403 for a failed rule', async () => {
    const onDenied = vi.fn()
    const event = gatewayEvent({ sub: 'u1' })

    await setup({ onDenied }).guard({ authorize: hasBilling }, setup().handler)(event, context)

    expect(onDenied).toHaveBeenCalledExactlyOnceWith(expect.any(AuthError), event)
    expect(onDenied.mock.calls[0]![0]).toMatchObject({ code: 'FORBIDDEN', status: 403 })
  })

  it('lets onDenied throw the host error', async () => {
    const { guard, handler } = setup({
      onDenied: () => {
        throw new Error('host error')
      },
    })

    await expect(guard(handler)({}, context)).rejects.toThrow('host error')
    expect(handler).not.toHaveBeenCalled()
  })

  it('reports and throws on what the source could not decide', async () => {
    const down = new Error('db down')

    const { guard, handler, onDecision } = setup({
      source: {
        read: async () => {
          throw down
        },
      },
    })

    await expect(guard(handler)({}, context)).rejects.toBe(down)
    expect(handler).not.toHaveBeenCalled()
    expect(onDecision).toHaveBeenCalledExactlyOnceWith({ outcome: 'error', error: down, event: {} })
  })

  it('works without onDecision', async () => {
    const { guard, handler } = setup({ onDecision: undefined })
    const allowed = gatewayEvent({ sub: 'u1' })

    expect(await guard(handler)(allowed, context)).toMatchObject({ statusCode: 200 })
    expect(await guard(handler)({}, context)).toEqual({ statusCode: 403 })
    expect(await guard({ authorize: hasBilling }, handler)(allowed, context)).toEqual({ statusCode: 403 })
    expect(await guard({ allowSchedule: true }, handler)(SCHEDULE, context)).toMatchObject({ statusCode: 200 })
  })

  it('throws the source error without onDecision too', async () => {
    const { guard, handler } = setup({
      onDecision: undefined,
      source: { read: vi.fn().mockRejectedValue(new Error('db down')) },
    })

    await expect(guard(handler)({}, context)).rejects.toThrow('db down')
  })

  it('reads nothing when it is created', () => {
    const read = vi.fn()

    setup({ source: { read } }).guard(setup().handler)

    expect(read).not.toHaveBeenCalled()
  })

  describe('a schedule', () => {
    it('runs with a null session when the handler allows it, past the role rule', async () => {
      const { guard, handler, onDecision } = setup()

      await guard({ allowSchedule: true, authorize: hasBilling }, handler)(SCHEDULE, context)

      expect(handler).toHaveBeenCalledExactlyOnceWith(SCHEDULE, { session: null, context })
      expect(onDecision).toHaveBeenCalledExactlyOnceWith({ outcome: 'schedule', event: SCHEDULE })
    })

    it('is refused when the handler does not allow it', async () => {
      const { guard, handler } = setup()

      expect(await guard(handler)(SCHEDULE, context)).toEqual({ statusCode: 403 })
      expect(await guard({ allowSchedule: false }, handler)(SCHEDULE, context)).toEqual({ statusCode: 403 })
      expect(handler).not.toHaveBeenCalled()
    })

    it.each<[string, GuardEvent]>([
      ['an HTTP request that claims the source', { source: 'aws.events', requestContext: {} }],
      ['another event source', { source: 'aws.s3' }],
      ['no source', {}],
    ])('does not cover %s', async (_name, event) => {
      const { guard, handler } = setup()

      expect(await guard({ allowSchedule: true }, handler)(event, context)).toEqual({ statusCode: 403 })
      expect(handler).not.toHaveBeenCalled()
    })
  })

  it('types the session from the source, nullable only for a schedule', () => {
    const { guard } = setup()

    guard(async (_event: GuardEvent, { session }) => {
      expectTypeOf(session).toEqualTypeOf<GatewaySession>()
    })

    guard({ authorize: hasBilling }, async (_event: GuardEvent, { session }) => {
      expectTypeOf(session).toEqualTypeOf<GatewaySession>()
    })

    guard({ allowSchedule: true }, async (_event: GuardEvent, { session }) => {
      expectTypeOf(session).toEqualTypeOf<GatewaySession | null>()
    })

    const throwing = createGuard({
      source: fromGateway(),
      onDenied: (error): never => {
        throw error
      },
    })

    const handler: (event: GuardEvent, lambda: { awsRequestId: string }) => Promise<number> = throwing(
      async (_event: GuardEvent, request) => {
        expectTypeOf(request.context).toEqualTypeOf<{ awsRequestId: string }>()

        return 1
      },
    )

    expectTypeOf(handler).returns.resolves.toEqualTypeOf<number>()

    // @ts-expect-error a source that reads a cookie must say which origins it trusts
    fromEngine(vi.fn(), {})
  })
})

const TABLE = { operator: {}, billing: { billing: ['read', 'write'] } } as const

const onDenied = (error: AuthError) => {
  return { statusCode: error.status }
}

const rolesOf = ({ roles }: GatewaySession) => {
  return roles
}

const setupAccess = () => {
  const onDecision = vi.fn()
  const access = { permissions: createPermissions(TABLE), rolesOf }

  const run = vi.fn(async (_event: GuardEvent, _request: unknown) => {
    return { statusCode: 200 }
  })

  const authorize = (session: GatewaySession): boolean => {
    return session.sub !== 'blocked'
  }

  return { run, onDecision, guard: createGuard({ source: fromGateway(), access, authorize, onDenied, onDecision }) }
}

describe('can', () => {
  it('lets a caller with the permission in and reports what the route asked for', async () => {
    const { guard, run, onDecision } = setupAccess()
    const event = gatewayEvent({ sub: 'u1', roles: ['operator', 'billing'] })
    const can = { billing: ['read'] } as const

    expect(await guard({ can }, run)(event, context)).toEqual({ statusCode: 200 })

    expect(onDecision).toHaveBeenCalledExactlyOnceWith({
      outcome: 'allow',
      session: { sub: 'u1', roles: ['operator', 'billing'] },
      event,
      can,
    })
  })

  it('refuses a caller without it, with its own reason', async () => {
    const { guard, run, onDecision } = setupAccess()
    const event = gatewayEvent({ sub: 'u1', roles: ['operator'] })
    const can = { billing: ['write'] } as const

    expect(await guard({ can }, run)(event, context)).toEqual({ statusCode: 403 })
    expect(run).not.toHaveBeenCalled()

    expect(onDecision).toHaveBeenCalledExactlyOnceWith({
      outcome: 'deny',
      reason: 'permission',
      session: { sub: 'u1', roles: ['operator'] },
      event,
      can,
    })
  })

  it('reports the permission when the source refuses, and no `can` when the route asks for none', async () => {
    const { guard, run, onDecision } = setupAccess()
    const can = { billing: ['read'] } as const

    await guard({ can }, run)({}, context)
    expect(await guard(run)(gatewayEvent({ sub: 'u1' }), context)).toEqual({ statusCode: 200 })

    expect(onDecision.mock.calls[0]![0]).toStrictEqual({
      outcome: 'deny',
      reason: 'no_gateway_context',
      event: {},
      can,
    })

    expect(onDecision.mock.calls[1]![0]).toMatchObject({ outcome: 'allow' })
    expect(onDecision.mock.calls[1]![0]).not.toHaveProperty('can')
  })

  it.each([
    ['the base rule', 'blocked', ['billing'], true, 'rule'],
    ['the route rule', 'u1', ['billing'], false, 'rule'],
    ['the permission', 'u1', ['operator'], true, 'permission'],
    ['the route rule before the permission', 'u1', ['operator'], false, 'rule'],
  ])('adds to authorize: refused by %s', async (_name, sub, roles, routeRule, reason) => {
    const { guard, run, onDecision } = setupAccess()

    const authorize = () => {
      return routeRule
    }

    const handler = guard({ authorize, can: { billing: ['read'] } }, run)

    expect(await handler(gatewayEvent({ sub, roles }), context)).toEqual({ statusCode: 403 })
    expect(run).not.toHaveBeenCalled()
    expect(onDecision.mock.calls[0]![0]).toMatchObject({ outcome: 'deny', reason })
  })

  it('refuses everybody on an empty or a lost `can`', async () => {
    const { guard, run } = setupAccess()
    const event = gatewayEvent({ sub: 'u1', roles: ['billing'] })

    expect(await guard({ can: {} }, run)(event, context)).toEqual({ statusCode: 403 })
    // @ts-expect-error untyped code can still pass it
    expect(await guard({ can: undefined }, run)(event, context)).toEqual({ statusCode: 403 })
    expect(run).not.toHaveBeenCalled()
  })

  it('checks a `can` that the rules object inherits', async () => {
    const { guard, run } = setupAccess()
    const rules = Object.create({ can: { billing: ['read'] } }) as { can: { billing: ['read'] } }

    expect(await guard(rules, run)(gatewayEvent({ sub: 'u1', roles: ['operator'] }), context)).toEqual({
      statusCode: 403,
    })
  })

  it('lets a real schedule past it, and not the same event over HTTP', async () => {
    const { guard, run } = setupAccess()
    const handler = guard({ allowSchedule: true, can: { billing: ['read'] } }, run)

    expect(await handler(SCHEDULE, context)).toEqual({ statusCode: 200 })
    expect(await handler({ ...SCHEDULE, requestContext: {} }, context)).toEqual({ statusCode: 403 })
    expect(run).toHaveBeenCalledExactlyOnceWith(SCHEDULE, { session: null, context })
  })

  it('refuses on a guard without a table, and does not compile there', async () => {
    const { run } = setupAccess()
    const guard = createGuard({ source: fromGateway(), onDenied })

    // @ts-expect-error `can` needs `access`
    const handler = guard({ can: { billing: ['read'] } }, run)

    expect(await handler(gatewayEvent({ sub: 'u1', roles: ['billing'] }), context)).toEqual({ statusCode: 403 })
  })

  it('takes inferred types or all of them, and refuses a table with only some', () => {
    const { guard, run } = setupAccess()
    const access = { permissions: createPermissions(TABLE), rolesOf }
    const source = fromGateway()

    interface Denied {
      statusCode: number
    }

    const explicit = createGuard<GatewaySession, Denied, PermissionRequest<typeof TABLE>>({ source, access, onDenied })

    explicit({ can: { billing: ['write'] } }, run)
    expectTypeOf(guard).toExtend<typeof explicit>()

    // @ts-expect-error the request type is missing
    createGuard<GatewaySession, Denied>({ source, access, onDenied })
    createGuard<GatewaySession, Denied>({ source, onDenied })

    // @ts-expect-error a table needs to know where the roles are
    createGuard({ source, access: { permissions: createPermissions(TABLE) }, onDenied })

    // @ts-expect-error a typo in the resource
    guard({ can: { biling: ['read'] } }, run)
    // @ts-expect-error a typo in the action
    guard({ can: { billing: ['raed'] } }, run)
    // @ts-expect-error an empty list asks for nothing
    guard({ can: { billing: [] } }, run)
  })
})

describe('fresh', () => {
  const setupFresh = (load?: (session: GatewaySession) => Promise<GatewaySession | null>) => {
    const loadFresh = load && vi.fn(load)
    const onDecision = vi.fn()

    const run = vi.fn(async (_event: GuardEvent, request: { session: GatewaySession | null }) => {
      return { statusCode: 200, roles: request.session?.roles }
    })

    const guard = createGuard({
      source: fromGateway(),
      access: { permissions: createPermissions(TABLE), rolesOf },
      loadFresh,
      onDenied,
      onDecision,
    })

    return { guard, run, loadFresh, onDecision }
  }

  const can = { billing: ['write'] } as const
  const event = gatewayEvent({ sub: 'u1', roles: ['operator', 'billing'] })
  const tokenSession = { sub: 'u1', roles: ['operator', 'billing'] }

  it('hands the handler the session it has just loaded', async () => {
    const { guard, run, loadFresh, onDecision } = setupFresh(async (session) => {
      return { ...session, roles: ['billing'] }
    })

    expect(await guard({ can, fresh: true }, run)(event, context)).toEqual({ statusCode: 200, roles: ['billing'] })
    expect(loadFresh).toHaveBeenCalledExactlyOnceWith(tokenSession, event)

    expect(onDecision).toHaveBeenCalledExactlyOnceWith({
      outcome: 'allow',
      session: { sub: 'u1', roles: ['billing'] },
      event,
      can,
    })
  })

  it.each([
    ['the person is gone', null, 'revoked', tokenSession],
    ['the role is gone', { sub: 'u1', roles: ['operator'] }, 'permission', { sub: 'u1', roles: ['operator'] }],
  ])('refuses at once when %s, whatever the token says', async (_name, loaded, reason, session) => {
    const { guard, run, onDecision } = setupFresh(async () => {
      return loaded
    })

    expect(await guard({ can, fresh: true }, run)(event, context)).toEqual({ statusCode: 403 })
    expect(run).not.toHaveBeenCalled()

    expect(onDecision).toHaveBeenCalledExactlyOnceWith({ outcome: 'deny', reason, session, event, can })
  })

  it.each(['base', 'route'])('asks the %s `authorize` about the loaded session too', async (place) => {
    const loaded = { sub: 'u1', roles: ['operator'] }
    const onDecision = vi.fn()
    const run = vi.fn()

    const guard = createGuard({
      source: fromGateway(),
      ...(place === 'base' && { authorize: hasBilling }),
      loadFresh: async () => {
        return loaded
      },
      onDenied,
      onDecision,
    })

    const handler = guard({ fresh: true, ...(place === 'route' && { authorize: hasBilling }) }, run)

    expect(await handler(event, context)).toEqual({ statusCode: 403 })
    expect(run).not.toHaveBeenCalled()
    expect(onDecision).toHaveBeenCalledExactlyOnceWith({ outcome: 'deny', reason: 'rule', session: loaded, event })
  })

  it('never widens a session: what the token does not allow is refused before the store is asked', async () => {
    const { guard, run, loadFresh } = setupFresh(async () => {
      return { sub: 'u1', roles: ['billing'] }
    })

    const restricted = gatewayEvent({ sub: 'u1', roles: ['read-only'] })

    expect(await guard({ can, fresh: true }, run)(restricted, context)).toEqual({ statusCode: 403 })
    expect(loadFresh).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it('fails the request when the store is down', async () => {
    const down = new Error('redis is down')

    const { guard, run, onDecision } = setupFresh(async () => {
      throw down
    })

    await expect(guard({ can, fresh: true }, run)(event, context)).rejects.toBe(down)
    expect(run).not.toHaveBeenCalled()
    expect(onDecision).toHaveBeenCalledExactlyOnceWith({ outcome: 'error', error: down, event })
  })

  it('refuses everybody when the guard cannot load anyone', async () => {
    const { guard, run, onDecision } = setupFresh()

    expect(await guard({ fresh: true }, run)(event, context)).toEqual({ statusCode: 403 })
    expect(run).not.toHaveBeenCalled()
    expect(onDecision.mock.calls[0]![0]).toMatchObject({ outcome: 'deny', reason: 'no_fresh_source' })
  })

  it('asks the store only for a route that wants it, and never for a schedule', async () => {
    const { guard, run, loadFresh } = setupFresh(async (session) => {
      return session
    })

    await guard({ can }, run)(event, context)
    await guard({ can, fresh: false }, run)(event, context)
    await guard({ can, fresh: true, allowSchedule: true }, run)(SCHEDULE, context)

    expect(run).toHaveBeenCalledTimes(3)
    expect(loadFresh).not.toHaveBeenCalled()
  })
})
