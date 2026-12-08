import { beforeEach, describe, expect, it, vi } from 'vitest'

import { formatTraceparent, mintSpanId, mintTraceId } from '../../web/trace.js'
import { useLayerExpected } from './layer-env.js'

// golden CROSS-TIER (S4) fixture: a live FE→BE round trip in one process, not hand-authored records
// the SDK hands records to the observability extension over loopback; this captures them at handover
const handOverMock = vi.fn(async (records: readonly unknown[]) => {
  return { accepted: records.length, rejected: 0, unreachable: false }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const { Observability } = await import('../facade.js')
const { withObservability } = await import('../handler.js')
const { METRIC_KIND, METRIC_UNIT } = await import('../interfaces.js')
const { createOtelSpanProcessor } = await import('../otel-exporter.js')

type SpanSink = import('../buffer.js').SpanSink

beforeEach(() => {
  handOverMock.mockReset()
  handOverMock.mockImplementation(async (records: readonly unknown[]) => {
    return { accepted: records.length, rejected: 0, unreachable: false }
  })
})

const W3C_TRACE = /^[0-9a-f]{32}$/

interface StoredRecord {
  eventId: string
  traceId?: string
  level?: string
  message?: string
  name?: string
  value?: number | number[]
  unit?: string
  spanId?: string
  durationMs?: number
  [key: string]: unknown
}

const drainCapturedRecords = (): StoredRecord[] => {
  const records: StoredRecord[] = []

  for (const call of handOverMock.mock.calls) {
    for (const record of (call[0] ?? []) as StoredRecord[]) {
      records.push(record)
    }
  }

  return records
}

// emits a span the way production does: through the OTel span processor, not a hand-written emitter
// `traceId` is the invocation's: the layer adopts an inbound `traceparent` when it opens the span.
const emitOtelSpan = (sink: SpanSink, traceId: string, name: string, attributes?: Record<string, unknown>): void => {
  createOtelSpanProcessor(sink).onEnd({
    name,
    kind: 2,
    spanContext: () => {
      return { traceId, spanId: '1'.repeat(16) }
    },
    startTime: [1_700_000_000, 0],
    endTime: [1_700_000_000, 5_000_000],
    ...(attributes ? { attributes } : {}),
  })
}

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('golden cross-tier join (live FE→BE round trip, S4)', () => {
  it('the id a real FE web trace mints joins the SDK-emitted log + metric + span on the backend', async () => {
    const feTraceId = mintTraceId()
    const feSpanId = mintSpanId()
    const feTraceparent = formatTraceparent(feTraceId, feSpanId, true)

    expect(W3C_TRACE.test(feTraceId)).toBe(true)
    expect(feTraceparent).toBe(`00-${feTraceId}-${feSpanId}-01`)
    expect(feTraceparent.split('-')[1]).toBe(feTraceId)

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const handler = withObservability(obs)(async () => {
      // the wrapper adopts the inbound trace before seeding the root span
      obs.logger.appendKeys({ traceId: obs.tracer.getRootTraceId() })
      obs.logger.error('Failed to load booking')
      obs.metrics.addMetric('checkoutFailure', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
      emitOtelSpan(obs.spanSink, obs.tracer.getRootTraceId(), 'db.orders.find')

      return { statusCode: 200 }
    })

    await handler({ headers: { traceparent: feTraceparent } } as never, {} as never)

    const emitted = drainCapturedRecords()

    const backendLog = emitted.find((r) => {
      return r.level !== undefined && r.message !== undefined
    })

    const backendMetric = emitted.find((r) => {
      return r.name === 'checkoutFailure' && r.unit !== undefined
    })

    const spans = emitted.filter((r) => {
      return r.spanId !== undefined && r.durationMs !== undefined
    })

    const backendSpan = spans.find((r) => {
      return r.name === 'db.orders.find'
    })

    expect(backendLog, 'SDK emitted a log record').toBeDefined()
    expect(backendMetric, 'SDK emitted a metric record').toBeDefined()
    expect(backendSpan, 'SDK emitted the handler span record').toBeDefined()

    expect(backendLog?.traceId).toBe(feTraceId)
    expect(backendMetric?.traceId).toBe(feTraceId)
    expect(backendSpan?.traceId).toBe(feTraceId)

    const joinIds = [feTraceId, backendLog?.traceId, backendMetric?.traceId, backendSpan?.traceId]

    expect(new Set(joinIds).size).toBe(1)
    expect(W3C_TRACE.test(joinIds[0] as string)).toBe(true)

    // every span in the batch (including the middleware's root span) must carry the same adopted id
    expect(spans.length).toBeGreaterThanOrEqual(1)
    for (const span of spans) {
      expect(span.traceId).toBe(feTraceId)
    }
  })
})
