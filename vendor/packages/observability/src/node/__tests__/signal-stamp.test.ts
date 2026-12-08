import { describe, expect, it, vi } from 'vitest'

import type { OtelReadableSpan } from '../otel-exporter.js'
import { useLayerExpected } from './layer-env.js'

const handOverMock = vi.fn(async (records: readonly unknown[]) => {
  return { accepted: records.length, rejected: 0, unreachable: false }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

// Dynamic, as in `log-level.test.ts`: a static import is hoisted above `handOverMock` and the mock
// factory then reads it before initialization.
const { ObservabilityBuffer } = await import('../buffer.js')
const { SIGNAL } = await import('../interfaces.js')
const { BufferedLogger } = await import('../logger.js')
const { Metrics } = await import('../metrics.js')
const { Observability } = await import('../facade.js')
const { createOtelSpanProcessor, toTraceRecord } = await import('../otel-exporter.js')

/**
 * `signal` is a REQUIRED field on every canonical record, stated by the producer rather than
 * re-derived downstream from the record's shape. The compiler already refuses an emit site that omits
 * it; what it cannot check is that the site stamps the RIGHT one, since a wrong literal still types.
 * That is what these assert, per producer.
 */

/** Only `signal` is read here; the rest of the record is other stories' business. */
interface SignalledRecord {
  signal?: unknown
  name?: unknown
}

const SIGNALS: readonly unknown[] = Object.values(SIGNAL)

const span = (name: string): OtelReadableSpan => {
  return {
    name,
    startTime: [1_772_000_000, 0],
    endTime: [1_772_000_000, 500_000_000],
    status: { code: 1 },
    attributes: {},
    spanContext: () => {
      return { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: 'b7ad6b7169203331' }
    },
  }
}

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('every producer stamps `signal` on the records it emits', () => {
  it('bufferedLogger stamps `logs` on every level', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'orders' }, buffer)

    logger.debug('d')
    logger.info('i')
    logger.warn('w')
    logger.error('e')
    logger.fatal('f')

    const drained = buffer.drain() as unknown as SignalledRecord[]

    expect(drained).toHaveLength(5)
    for (const record of drained) {
      expect(record.signal).toBe(SIGNAL.Logs)
    }
  })

  it('metrics stamps `metrics` on a caller metric and on a timer', () => {
    const buffer = new ObservabilityBuffer()
    const metrics = new Metrics({ serviceName: 'orders', namespace: 'acme' }, buffer)

    metrics.addMetric('successfulBooking', '1', 'counter', 1)
    metrics.startTimer('createOrder')()

    const drained = buffer.drain() as unknown as SignalledRecord[]

    expect(drained.length).toBeGreaterThanOrEqual(2)
    for (const record of drained) {
      expect(record.signal).toBe(SIGNAL.Metrics)
    }
  })

  // These bypass `addMetric` entirely (they must not aggregate into a caller's pending key), so they
  // are an independent chance to omit the field — which is how `kind` was once omitted here.
  it('metrics stamps `metrics` on its own internal loss counters', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    obs.metrics.buffer.incrementDropped(3)
    // the counter is pushed BEFORE the drain, so it rides THIS handover
    await obs.flush()

    const batch = (handOverMock.mock.calls.at(-1)?.[0] ?? []) as SignalledRecord[]

    const counters = batch.filter((record) => {
      return record.name === 'observability.buffer.dropped'
    })

    expect(counters).toHaveLength(1)
    expect(counters[0]?.signal).toBe(SIGNAL.Metrics)
  })

  it('toTraceRecord stamps `traces`', () => {
    const record = toTraceRecord(span('createOrder'), {
      service: 'orders',
    }) as unknown as SignalledRecord

    expect(record.signal).toBe(SIGNAL.Traces)
  })

  it('the OTel span processor stamps `traces` on what it lands in the buffer', () => {
    const buffer = new ObservabilityBuffer()

    const processor = createOtelSpanProcessor({
      buffer,
      service: 'orders',
    })

    processor.onEnd(span('GET /orders'))

    const drained = buffer.drain() as unknown as SignalledRecord[]

    expect(drained).toHaveLength(1)
    expect(drained[0]?.signal).toBe(SIGNAL.Traces)
  })

  // The transform routes on this field, so a record carrying a value outside the four would be
  // quarantined there rather than written — assert the vocabulary, not just presence.
  it('every record reaching the buffer carries a signal from the closed vocabulary', () => {
    const buffer = new ObservabilityBuffer()

    new BufferedLogger({ serviceName: 'orders' }, buffer).info('i')
    new Metrics({ serviceName: 'orders', namespace: 'acme' }, buffer).addMetric('m', '1', 'counter', 1)
    createOtelSpanProcessor({
      buffer,
      service: 'orders',
    }).onEnd(span('op'))

    const drained = buffer.drain() as unknown as SignalledRecord[]

    expect(drained).toHaveLength(3)
    for (const record of drained) {
      expect(SIGNALS).toContain(record.signal)
    }
  })
})
