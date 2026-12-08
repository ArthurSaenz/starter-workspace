import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useLayerExpected } from './layer-env.js'

// golden cross-signal / cross-tier join: drives the REAL backend SDK so the log + metric are the actual emitted bytes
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

beforeEach(() => {
  handOverMock.mockReset()
  handOverMock.mockImplementation(async (records: readonly unknown[]) => {
    return { accepted: records.length, rejected: 0, unreachable: false }
  })
})

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736'
const SPAN_ID = '00f067aa0ba902b7'
const TRACEPARENT = `00-${TRACE}-${SPAN_ID}-01`
const W3C_TRACE = /^[0-9a-f]{32}$/

interface StoredRecord {
  eventId: string
  traceId?: string
  level?: string
  message?: string
  name?: string
  /** Present on span records only — how the span is picked out of the drained buffer. */
  spanId?: string
  value?: number | number[]
  unit?: string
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

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('golden cross-signal / cross-tier join (SDK-produced records)', () => {
  it('one traceId joins the SDK-emitted log + metric with a FE event + span; dedup avoids double-count', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const wrapped = withObservability(obs)(async () => {
      obs.logger.appendKeys({ traceId: obs.tracer.getRootTraceId() })

      obs.logger.error('Failed to connect to database')
      obs.metrics.addMetric('failedBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
      // the OTel processor is the span producer; this is the exact call the layer makes on span end
      createOtelSpanProcessor(obs.spanSink).onEnd({
        name: 'db.orders.find',
        kind: 2,
        // the layer adopts the inbound traceparent when it opens the span
        spanContext: () => {
          return { traceId: TRACE, spanId: '1'.repeat(16) }
        },
        startTime: [1_700_000_000, 0],
        endTime: [1_700_000_000, 5_000_000],
      })
    })

    await wrapped({ headers: { traceparent: TRACEPARENT } } as never, {} as never)

    const emitted = drainCapturedRecords()

    const backendLog = emitted.find((r) => {
      return r.level !== undefined && r.message !== undefined
    })

    const backendMetric = emitted.find((r) => {
      return r.name === 'failedBooking'
    })

    expect(backendLog, 'SDK emitted a log record').toBeDefined()
    expect(backendMetric, 'SDK emitted a metric record').toBeDefined()

    expect(backendLog?.traceId).toBe(TRACE)
    expect(backendMetric?.traceId).toBe(TRACE)

    expect(Array.isArray(backendMetric?.value)).toBe(true)

    // the FE event stays a collector-shaped literal: the collector's mapAndRedact lives in apps/client/api,
    // outside lib-core's module graph, so it cannot be SDK-produced here without a cross-package dependency
    const frontendEvent = { _v: '1', service: 'website-ui', origin: 'web', eventId: 'fe1', traceId: TRACE }

    // the span's own OTel traceId ('fff…') deliberately does NOT land; the mapper takes it from the sink
    const backendSpan = emitted.find((r) => {
      return r.spanId !== undefined
    })

    expect(backendSpan, 'SDK emitted a span record').toBeDefined()
    expect(backendSpan?.traceId).toBe(TRACE)

    const joinIds = [backendLog, backendMetric, frontendEvent, backendSpan].map((r) => {
      return r?.traceId
    })

    expect(new Set(joinIds).size).toBe(1)
    expect(W3C_TRACE.test(joinIds[0] as string)).toBe(true)

    // dedup on eventId before an UNNEST-flatten SUM: a redelivered metric must not double-count
    const redelivered = { ...(backendMetric as StoredRecord) } // same eventId as a redelivery would produce
    const stream = [backendMetric as StoredRecord, redelivered]

    const deduped = [
      ...new Map(
        stream.map((r) => {
          return [r.eventId, r]
        }),
      ).values(),
    ]

    const unnestSum = (rows: StoredRecord[]): number => {
      return rows
        .flatMap((r) => {
          return Array.isArray(r.value) ? r.value : [r.value ?? 0]
        })
        .reduce((s, v) => {
          return s + Number(v)
        }, 0)
    }

    expect(unnestSum(stream)).toBe(2) // naive double-counts the redelivery
    expect(unnestSum(deduped)).toBe(1) // eventId dedup keeps exactly one
  })
})
