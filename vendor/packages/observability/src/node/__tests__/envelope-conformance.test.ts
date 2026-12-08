import { beforeEach, describe, expect, it, vi } from 'vitest'

import { Observability } from '../facade.js'
import { withObservability } from '../handler.js'
import { METRIC_KIND, METRIC_UNIT, SCHEMA_VERSION } from '../interfaces.js'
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

const METRIC_UNITS = new Set<string>(Object.values(METRIC_UNIT))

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

const validateMetric = (record: StoredRecord): string[] => {
  const errors = validateEnvelope(record)

  if (!METRIC_UNITS.has(record.unit as string)) {
    errors.push(`metric.unit invalid: ${String(record.unit)}`)
  }
  if (!(typeof record.value === 'number' || Array.isArray(record.value))) {
    errors.push('metric.value must be number|number[]')
  }
  if (typeof record.timestamp !== 'string') {
    errors.push('metric.timestamp missing')
  }

  return errors
}

beforeEach(() => {
  handOverMock.mockReset()
  handOverMock.mockImplementation(async (records: readonly unknown[]) => {
    return { accepted: records.length, rejected: 0, unreachable: false }
  })
})

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('sDK-emitted record envelope', () => {
  it('logRecord and MetricRecord pass the canonical envelope + per-signal rules', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const wrapped = withObservability(obs)(async () => {
      obs.logger.appendKeys({ traceId: obs.tracer.getRootTraceId(), requestId: 'req-1', method: 'createOrder' })
      obs.logger.info('Order created', { orderId: 'ord_123' })
      obs.metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1, {
        dimensions: { region: 'eu-west-1', dealType: 'RoundTrip' },
        metadata: { orderId: 'ord_123' },
      })
    })

    await wrapped({ headers: { traceparent: TRACEPARENT } } as never, {} as never)

    const records = capturedRecords()

    const log = records.find((record) => {
      return 'level' in record
    })

    const metric = records.find((record) => {
      return 'unit' in record
    })

    expect(log).toBeDefined()
    expect(metric).toBeDefined()
    expect(validateLog(log as StoredRecord)).toEqual([])
    expect(validateMetric(metric as StoredRecord)).toEqual([])
    expect(log?.traceId).toBe(TRACE_ID)
    expect(log?.method).toBe('createOrder')
    expect(log?.requestId).toBe('req-1')
  })
})
