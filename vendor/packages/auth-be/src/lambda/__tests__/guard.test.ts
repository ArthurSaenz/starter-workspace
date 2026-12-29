import { describe, expect, expectTypeOf, it, vi } from 'vitest'

import { AuthError } from '../../errors.js'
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
