import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useLayerExpected } from './layer-env.js'
import { clearOtelSink } from './otel-context.js'

// `serviceVersion` is the deploy axis on every signal: parsed ONCE from the env the layer stamps on spans,
// so a log, a metric and the span they join on can never name different versions.
const handOverMock = vi.fn(async (records: readonly unknown[]) => {
  return { accepted: records.length, rejected: 0, unreachable: false }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const { Observability } = await import('../facade.js')
const { BufferedLogger } = await import('../logger.js')
const { createOtelSpanProcessor } = await import('../otel-exporter.js')
const { OTEL_RESOURCE_ATTRIBUTES_ENV } = await import('../otel-env.js')
const { METRIC_KIND, METRIC_UNIT } = await import('../interfaces.js')

interface StoredRecord {
  signal?: unknown
  serviceVersion?: unknown
  serviceNamespace?: unknown
  scopeName?: unknown
}

const flushed = (): StoredRecord[] => {
  return (handOverMock.mock.calls.at(-1)?.[0] ?? []) as StoredRecord[]
}

const bySignal = (signal: string): StoredRecord[] => {
  return flushed().filter((record) => {
    return record.signal === signal
  })
}

const rootSpan = {
  name: 'invoke',
  spanContext: () => {
    return { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }
  },
  startTime: [1_700_000_000, 0] as const,
  endTime: [1_700_000_000, 1_000_000] as const,
}

const originalEnv = process.env[OTEL_RESOURCE_ATTRIBUTES_ENV]

beforeEach(() => {
  handOverMock.mockClear()
  clearOtelSink()
})

afterEach(() => {
  if (originalEnv === undefined) {
    delete process.env[OTEL_RESOURCE_ATTRIBUTES_ENV]
  } else {
    process.env[OTEL_RESOURCE_ATTRIBUTES_ENV] = originalEnv
  }
})

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('bufferedLogger serviceVersion', () => {
  it('stamps serviceVersion on every record when configured', () => {
    const logger = new BufferedLogger({ serviceName: 'orders', serviceVersion: 'abc123' })

    logger.info('one')
    logger.warn('two')

    const records = logger.buffer.drain() as StoredRecord[]

    expect(records).toHaveLength(2)
    for (const record of records) {
      expect(record.serviceVersion).toBe('abc123')
    }
  })

  it('omits the key entirely when unconfigured — never undefined', () => {
    const logger = new BufferedLogger({ serviceName: 'orders' })

    logger.info('one')

    const [record] = logger.buffer.drain() as StoredRecord[]

    expect(record && 'serviceVersion' in record).toBe(false)
  })

  it('never emits scopeName — the column is reserved for a second producer', () => {
    const logger = new BufferedLogger({ serviceName: 'orders', serviceVersion: 'abc123' })

    logger.info('one')

    const [record] = logger.buffer.drain() as StoredRecord[]

    expect(record && 'scopeName' in record).toBe(false)
  })
})

describe('metrics serviceVersion', () => {
  it('stamps serviceVersion on aggregated records AND internal counters', async () => {
    process.env[OTEL_RESOURCE_ATTRIBUTES_ENV] = 'service.version=abc123'

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    obs.metrics.addMetric('bookings', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    obs.metrics.pushInternalCounter('observability.buffer.dropped', 1)
    await obs.flush()

    const records = bySignal('metrics')

    expect(records).toHaveLength(2)
    for (const record of records) {
      expect(record.serviceVersion).toBe('abc123')
    }
  })

  it('omits the key entirely when unconfigured', async () => {
    delete process.env[OTEL_RESOURCE_ATTRIBUTES_ENV]

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    obs.metrics.addMetric('bookings', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    obs.metrics.pushInternalCounter('observability.buffer.dropped', 1)
    await obs.flush()

    for (const record of bySignal('metrics')) {
      expect('serviceVersion' in record).toBe(false)
    }
  })
})

describe('observability facade — one parse feeds logs, metrics and spans', () => {
  it('reads OTEL_RESOURCE_ATTRIBUTES at construction and stamps all three signals', async () => {
    process.env[OTEL_RESOURCE_ATTRIBUTES_ENV] =
      'service.name=orders,service.namespace=client-api,service.version=deadbeef'

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    obs.logger.info('hello')
    obs.logger.createChild().info('child')
    obs.metrics.addMetric('bookings', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    obs.metrics.pushInternalCounter('observability.buffer.dropped', 1)
    // the span's resource comes from the SPAN (the layer reads the same env), not the facade
    createOtelSpanProcessor(obs.spanSink).onEnd({
      ...rootSpan,
      resource: { attributes: { 'service.version': 'deadbeef', 'service.namespace': 'client-api' } },
    })
    await obs.flush()

    const stamped = [...bySignal('logs'), ...bySignal('metrics'), ...bySignal('traces')]

    expect(stamped).toHaveLength(5)
    for (const record of stamped) {
      expect(record.serviceVersion).toBe('deadbeef')
      expect(record.serviceNamespace).toBe('client-api')
    }
  })

  it('omits serviceVersion from every signal when the env is absent', async () => {
    delete process.env[OTEL_RESOURCE_ATTRIBUTES_ENV]

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    obs.logger.info('hello')
    obs.metrics.addMetric('bookings', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    createOtelSpanProcessor(obs.spanSink).onEnd(rootSpan)
    await obs.flush()

    const records = flushed()

    expect(records).toHaveLength(3)
    for (const record of records) {
      expect('serviceVersion' in record).toBe(false)
    }
  })

  it('treats an env with no service.version like an absent one', async () => {
    process.env[OTEL_RESOURCE_ATTRIBUTES_ENV] = 'service.name=orders'

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    obs.logger.info('hello')
    await obs.flush()

    expect('serviceVersion' in (bySignal('logs')[0] ?? {})).toBe(false)
  })
})
