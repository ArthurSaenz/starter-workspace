import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { SpanSink } from '../buffer.js'
import { Observability } from '../facade.js'
import { withObservability } from '../handler.js'
import { SCHEMA_VERSION } from '../interfaces.js'
import { createOtelSpanProcessor } from '../otel-exporter.js'
import { useLayerExpected } from './layer-env.js'

// vi.hoisted: vi.mock's factory is lifted above imports, so a plain const would still be in its TDZ
const { handOverMock } = vi.hoisted(() => {
  return {
    handOverMock: vi.fn(async (records: readonly unknown[]) => {
      return { accepted: records.length, rejected: 0, unreachable: false }
    }),
  }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'

const SPAN_ID = '00f067aa0ba902b7'

const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`

const W3C_TRACE = /^[0-9a-f]{32}$/

const LOG_LEVELS = new Set(['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'])

const ORIGINS = new Set(['backend', 'web', 'mobile'])

interface StoredRecord {
  _v?: unknown
  // Optional here on purpose: this shape is a cast target for `StampedRecord`, and comparability
  // tolerates optional-vs-required. Omitting it entirely makes the whole cast illegal, since `signal`
  // is a REQUIRED record field that no index signature can stand in for.
  signal?: unknown
  service?: unknown
  origin?: unknown
  eventId?: unknown
  ingestTs?: unknown
  traceId?: unknown
  level?: unknown
  message?: unknown
  ts?: unknown
  unit?: unknown
  value?: unknown
  timestamp?: unknown
  namespace?: unknown
  context?: unknown
  metadata?: unknown
  _truncated?: unknown
  name?: unknown
  method?: unknown
  requestId?: unknown
  spanId?: unknown
  parentSpanId?: unknown
  status?: unknown
  durationMs?: unknown
  [key: string]: unknown
}

const capturedRecords = (): StoredRecord[] => {
  const records: StoredRecord[] = []

  for (const call of handOverMock.mock.calls) {
    for (const record of (call[0] ?? []) as StoredRecord[]) {
      records.push(record)
    }
  }

  return records
}

const validateEnvelope = (record: StoredRecord): string[] => {
  const errors: string[] = []

  if (record._v !== SCHEMA_VERSION) {
    errors.push('_v must be "1"')
  }
  for (const key of ['service', 'eventId', 'ingestTs']) {
    if (typeof record[key] !== 'string' || !record[key]) {
      errors.push(`envelope field "${key}" missing/empty`)
    }
  }
  if (!ORIGINS.has(record.origin as string)) {
    errors.push('origin must be backend|web|mobile')
  }
  if (record.traceId !== undefined && !W3C_TRACE.test(record.traceId as string)) {
    errors.push('traceId must be 32-hex W3C')
  }

  return errors
}

const validateLog = (record: StoredRecord): string[] => {
  const errors = validateEnvelope(record)

  if (!LOG_LEVELS.has(record.level as string)) {
    errors.push(`log.level invalid: ${String(record.level)}`)
  }
  if (typeof record.ts !== 'string') {
    errors.push('log.ts missing')
  }

  return errors
}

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

beforeEach(() => {
  handOverMock.mockReset()
  handOverMock.mockImplementation(async (records: readonly unknown[]) => {
    return { accepted: records.length, rejected: 0, unreachable: false }
  })
})

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('log/trace correlation', () => {
  // without this, v_logs_dedup rows had a NULL traceId and could never join to v_trace_spans
  it('stamps the invocation traceId on a log record with no appendKeys call', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const wrapped = withObservability(obs)(async () => {
      obs.logger.info('Request start')
      emitOtelSpan(obs.spanSink, obs.tracer.getRootTraceId(), 'db.orders.find')
    })

    await wrapped({ headers: { traceparent: TRACEPARENT } } as never, {} as never)

    const log = capturedRecords().find((record) => {
      return 'level' in record
    }) as { traceId?: string } | undefined

    expect(log?.traceId).toBe(TRACE_ID)
  })

  it('shares ONE traceId across the log and the span of the same invocation (the join key)', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const wrapped = withObservability(obs)(async () => {
      obs.logger.info('Request start')
      emitOtelSpan(obs.spanSink, obs.tracer.getRootTraceId(), 'db.orders.find')
    })

    await wrapped({ headers: { traceparent: TRACEPARENT } } as never, {} as never)

    const records = capturedRecords()

    const log = records.find((record) => {
      return 'level' in record
    }) as { traceId?: string } | undefined

    const span = records.find((record) => {
      return 'spanId' in record
    }) as { traceId?: string } | undefined

    // equality here IS the correlate_incident join; if these diverge the query returns zero rows
    expect(log?.traceId).toBeTruthy()
    expect(span?.traceId).toBe(log?.traceId)
  })

  it('an explicitly appended traceId still wins over the fallback', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const wrapped = withObservability(obs)(async () => {
      obs.logger.appendKeys({ traceId: 'ffffffffffffffffffffffffffffffff' })
      obs.logger.info('Request start')
    })

    await wrapped({ headers: { traceparent: TRACEPARENT } } as never, {} as never)

    const log = capturedRecords().find((record) => {
      return 'level' in record
    }) as { traceId?: string } | undefined

    expect(log?.traceId).toBe('ffffffffffffffffffffffffffffffff')
  })
})

describe('cold invocation trace id', () => {
  it('mints a stable W3C traceId for logs when there is no inbound header and no X-Ray root', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const wrapped = withObservability(obs)(async () => {
      obs.logger.appendKeys({ traceId: obs.tracer.getRootTraceId(), requestId: 'req-1' })
      obs.logger.info('Order created')
    })

    await wrapped({ headers: {} } as never, {} as never)

    const log = capturedRecords().find((record) => {
      return 'level' in record
    })

    expect(log).toBeDefined()
    expect(log?.traceId).toMatch(W3C_TRACE)
    expect(validateLog(log as StoredRecord)).toEqual([])
  })
})
