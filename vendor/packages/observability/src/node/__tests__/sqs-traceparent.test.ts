import type { Context } from 'aws-lambda'
import { afterEach, describe, expect, it } from 'vitest'

import { API_GLOBAL_KEY, SPAN_KEY, getActiveTraceparent } from '../active-span.js'
import { Observability } from '../facade.js'
import { withObservability } from '../handler.js'
import { extractInboundW3cContext } from '../inbound-context.js'
import { TRACE_CARRIER, classifyTraceCarrier, inboundTraceparent, normalizedHeaders } from '../inbound-headers.js'
import { installContextManager } from './otel-context.js'

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'
const OTHER_TRACE_ID = '1'.repeat(32)
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`
const SIBLING_TRACEPARENT = `00-${TRACE_ID}-${'2'.repeat(16)}-01`
const OTHER_TRACEPARENT = `00-${OTHER_TRACE_ID}-00f067aa0ba902b7-01`

const sqsEvent = (...traceparents: (string | undefined)[]) => {
  return {
    Records: traceparents.map((traceparent) => {
      return { messageAttributes: traceparent ? { traceparent: { stringValue: traceparent } } : {} }
    }),
  }
}

const rootTraceIdInside = async (event: unknown): Promise<string> => {
  const obs = new Observability({ serviceName: 'orders', namespace: 'test' })

  return withObservability(obs)(async () => {
    return obs.tracer.getRootTraceId()
  })(event, {} as Context)
}

describe('inboundTraceparent', () => {
  it('reads the SQS message attribute when the event has no header', () => {
    expect(inboundTraceparent(sqsEvent(TRACEPARENT))).toBe(TRACEPARENT)
  })

  it('takes the first message of a batch whose messages share one trace id', () => {
    expect(inboundTraceparent(sqsEvent(TRACEPARENT, SIBLING_TRACEPARENT))).toBe(TRACEPARENT)
  })

  it.each([
    ['messages of different traces', sqsEvent(TRACEPARENT, OTHER_TRACEPARENT)],
    ['one message without the attribute', sqsEvent(TRACEPARENT, undefined)],
    ['a malformed attribute beside a valid one', sqsEvent(TRACEPARENT, 'garbage')],
    ['no records', { Records: [] }],
    ['records that are not objects', { Records: [null, 42] }],
  ])('finds no traceparent for %s', (_label, event) => {
    expect(inboundTraceparent(event)).toBeUndefined()
  })

  it('prefers the HTTP header', () => {
    expect(inboundTraceparent({ headers: { Traceparent: OTHER_TRACEPARENT }, ...sqsEvent(TRACEPARENT) })).toBe(
      OTHER_TRACEPARENT,
    )
  })

  it('counts an SQS traceparent as the traceparent carrier', () => {
    const event = sqsEvent(TRACEPARENT)
    const headers = normalizedHeaders(event)

    expect(classifyTraceCarrier(headers, inboundTraceparent(event, headers))).toBe(TRACE_CARRIER.Traceparent)
  })
})

describe('an SQS consumer invocation', () => {
  it('continues the trace of its message', async () => {
    await expect(rootTraceIdInside(sqsEvent(TRACEPARENT))).resolves.toBe(TRACE_ID)
  })

  it('keeps its own trace for a batch of different traces', async () => {
    const traceId = await rootTraceIdInside(sqsEvent(TRACEPARENT, OTHER_TRACEPARENT))

    expect(traceId).toMatch(/^[0-9a-f]{32}$/)
    expect([TRACE_ID, OTHER_TRACE_ID]).not.toContain(traceId)
  })
})

describe('extractInboundW3cContext for SQS', () => {
  let uninstall: (() => void) | undefined

  afterEach(() => {
    uninstall?.()
    uninstall = undefined
  })

  it('parents the invocation span on the message traceparent', () => {
    uninstall = installContextManager()

    const span = extractInboundW3cContext(sqsEvent(TRACEPARENT)).getValue(SPAN_KEY) as {
      spanContext: () => { traceId: string; spanId: string; isRemote: boolean }
    }

    expect(span.spanContext()).toMatchObject({ traceId: TRACE_ID, spanId: '00f067aa0ba902b7', isRemote: true })
  })
})

describe('getActiveTraceparent', () => {
  let uninstall: (() => void) | undefined

  afterEach(() => {
    uninstall?.()
    uninstall = undefined
  })

  it('is undefined without the layer', () => {
    expect(getActiveTraceparent()).toBeUndefined()
  })

  it('carries the ids of the span the consumer was parented on', () => {
    uninstall = installContextManager()

    const context = extractInboundW3cContext(sqsEvent(TRACEPARENT))

    const api = (globalThis as Record<symbol, { context: { with: <T>(ctx: unknown, run: () => T) => T } }>)[
      API_GLOBAL_KEY
    ]

    expect(
      api?.context.with(context, () => {
        return getActiveTraceparent()
      }),
    ).toBe(TRACEPARENT)
  })
})
