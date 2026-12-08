import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearOtelSink, installContextManager } from './otel-context.js'

const handOverMock = vi.fn(async (records: readonly unknown[]) => {
  return { accepted: records.length, rejected: 0, unreachable: false }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const { Observability } = await import('../facade.js')
const { withObservability } = await import('../handler.js')
const { createLazyOtelSpanProcessor, registerOtelSink } = await import('../otel-bootstrap.js')

const INBOUND_TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'
const INBOUND_SPAN_ID = '00f067aa0ba902b7'
const TRACEPARENT = `00-${INBOUND_TRACE_ID}-${INBOUND_SPAN_ID}-01`
const SPAN_TRACE_ID = 'a'.repeat(32)

/** The layer's SERVER span for a request that arrived with `traceparent`: its parent is the browser's span, REMOTE. */
const remoteParentRootSpan = (traceId: string = SPAN_TRACE_ID) => {
  return {
    name: 'invoke',
    spanContext: () => {
      return { traceId, spanId: 'b'.repeat(16) }
    },
    startTime: [1_700_000_000, 0] as const,
    endTime: [1_700_000_000, 1_000_000] as const,
    parentSpanContext: { spanId: INBOUND_SPAN_ID, isRemote: true },
  }
}

let uninstallContextManager: () => void

beforeAll(() => {
  uninstallContextManager = installContextManager()
})

beforeEach(() => {
  handOverMock.mockClear()
  clearOtelSink()
})

afterAll(() => {
  uninstallContextManager()
})

describe('lazy span processor', () => {
  // The root span closes AFTER the handler returns, outside its own active context, so nothing can
  // resolve a trace id for it but the span itself — a minted id would split it from its children.
  it('stamps a span that ends outside any active context with its OWN trace id', () => {
    const push = vi.fn()

    registerOtelSink({
      service: 'orders',
      buffer: {
        push,
        drain: () => {
          return []
        },
      },
    })

    createLazyOtelSpanProcessor().onEnd(remoteParentRootSpan())

    expect(push).toHaveBeenCalledWith(expect.objectContaining({ traceId: SPAN_TRACE_ID, spanId: 'b'.repeat(16) }))
  })

  // A span can close after the next warm invocation adopted ITS traceparent; reading the inbound id at
  // end time stamped the earlier span into the later request's trace.
  it('keeps a span in its own trace when it ends after a different inbound trace was adopted', () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const push = vi.spyOn(obs.spanSink.buffer, 'push')

    obs.tracer.adoptInboundTrace({ version: '00', traceId: INBOUND_TRACE_ID, spanId: INBOUND_SPAN_ID, flags: '01' })
    createLazyOtelSpanProcessor().onEnd(remoteParentRootSpan())

    expect(push).toHaveBeenCalledWith(expect.objectContaining({ traceId: SPAN_TRACE_ID }))
  })
})

describe('withObservability inbound trace adoption', () => {
  it('stamps the inbound traceparent id on the invocation, whatever the header casing', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    let seen: string | undefined

    await withObservability(obs)(async () => {
      seen = obs.tracer.getRootTraceId()
    })({ headers: { TraceParent: TRACEPARENT } } as never, {} as never)

    expect(seen).toBe(INBOUND_TRACE_ID)
  })

  // a non-HTTP event can carry any shape under `headers`; header parsing runs outside the handler's try
  it('mints instead of throwing when a non-HTTP event carries a non-string traceparent', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    let seen: string | undefined

    await withObservability(obs)(async () => {
      seen = obs.tracer.getRootTraceId()
    })({ headers: { traceparent: 42 } } as never, {} as never)

    expect(seen).toMatch(/^[0-9a-f]{32}$/)
    expect(seen).not.toBe(INBOUND_TRACE_ID)
  })

  it('does not carry a previous invocation’s adopted parent into the next one', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const seen: string[] = []

    const wrapped = withObservability(obs)(async () => {
      seen.push(obs.tracer.getRootTraceId())
    })

    await wrapped({ headers: { traceparent: TRACEPARENT } } as never, {} as never)
    await wrapped({} as never, {} as never)

    expect(seen[0]).toBe(INBOUND_TRACE_ID)
    expect(seen[1]).not.toBe(INBOUND_TRACE_ID)
  })
})
