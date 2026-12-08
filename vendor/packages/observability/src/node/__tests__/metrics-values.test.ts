import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_BUFFERED_RECORDS } from '../buffer.js'
import { Observability } from '../facade.js'
import { METRIC_KIND, METRIC_UNIT, SIGNAL } from '../interfaces.js'
import { MAX_PENDING_KEYS } from '../metrics.js'
import { MAX_RECORD_BYTES, recordByteLength } from '../record-size.js'
import type { CollectorRecord } from '../record-size.js'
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

beforeEach(() => {
  handOverMock.mockReset()
  handOverMock.mockImplementation(async (records: readonly unknown[]) => {
    return { accepted: records.length, rejected: 0, unreachable: false }
  })
})

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('metric value normalization', () => {
  it('stores a scalar addMetric as a number[]', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    await obs.flush()

    const metric = capturedRecords().find((record) => {
      return 'unit' in record
    })

    expect(Array.isArray(metric?.value)).toBe(true)
    expect(metric?.value).toEqual([1])
  })

  it('appends repeated same-name adds into one record before flush', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('latency', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 10)
    metrics.addMetric('latency', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 20)
    metrics.addMetric('latency', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 30)
    await obs.flush()

    const metricRecords = capturedRecords().filter((record) => {
      return 'unit' in record
    })

    expect(metricRecords).toHaveLength(1)
    expect(metricRecords[0]?.value).toEqual([10, 20, 30])
  })

  it('drops a metric with unserializable dimensions instead of throwing into the handler', () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const cyclic: { self?: unknown } = {}

    cyclic.self = cyclic

    const addCyclic = () => {
      obs.metrics.addMetric('bad', METRIC_UNIT.Count, METRIC_KIND.Counter, 1, {
        dimensions: cyclic as unknown as Record<string, string>,
      })
    }

    const addBigInt = () => {
      obs.metrics.addMetric('bad', METRIC_UNIT.Count, METRIC_KIND.Counter, 1, {
        dimensions: { id: 1n } as unknown as Record<string, string>,
      })
    }

    expect(addCyclic).not.toThrow()
    expect(addBigInt).not.toThrow()
  })
})

describe('metric namespace', () => {
  it('emits the configured namespace on every MetricRecord', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    await obs.flush()

    const metric = capturedRecords().find((record) => {
      return 'unit' in record
    })

    expect(metric?.namespace).toBe('acme')
  })
})

describe('metric value cap', () => {
  it('stops appending past the cap and counts the dropped values', () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs
    const buffer = metrics.buffer
    const total = 1005

    for (let i = 0; i < total; i++) {
      metrics.addMetric('latency', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, i)
    }

    const stored = buffer.drain().find((record) => {
      return (record as { name?: string }).name === 'latency'
    })

    expect((stored as { value?: number[] }).value).toHaveLength(1000)
    expect(buffer.takeLossCounts().dropped).toBe(total - 1000)
  })
})

const newObservability = (): Observability => {
  return new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
}

/** Fills through the buffer, not the logger, so no log-level gate decides what lands. Synchronous on purpose: an `await` lets the mid-run slice drain the buffer and the fill is undone. */
const fillWithLogs = (obs: Observability, count: number, message = 'filler'): void => {
  for (let index = 0; index < count; index += 1) {
    obs.metrics.buffer.push({
      signal: SIGNAL.Logs,
      service: 'orders',
      origin: 'backend',
      ts: new Date().toISOString(),
      level: 'INFO',
      message,
    })
  }
}

const droppedIn = (records: StoredRecord[]): number[] | undefined => {
  return records.find((record) => {
    return record.name === 'observability.buffer.dropped'
  })?.value as number[] | undefined
}

const metricsNamed = (records: StoredRecord[], name: string): StoredRecord[] => {
  return records.filter((record) => {
    return 'unit' in record && record.name === name
  })
}

describe('metric loss accounting', () => {
  it('counts every value refused by a full buffer and never aggregates into the refused record', async () => {
    const obs = newObservability()
    const refusedValues = 51

    fillWithLogs(obs, MAX_BUFFERED_RECORDS)

    for (let index = 0; index < refusedValues; index += 1) {
      obs.metrics.addMetric('latency', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, index)
    }

    await obs.flush()

    const records = capturedRecords()

    expect(metricsNamed(records, 'latency')).toHaveLength(0)
    expect(droppedIn(records)).toStrictEqual([refusedValues])
  })

  it('stores a key past the distinct-key cap without counting it as lost', async () => {
    const obs = newObservability()

    for (let index = 0; index <= MAX_PENDING_KEYS; index += 1) {
      obs.metrics.addMetric('perKey', METRIC_UNIT.Count, METRIC_KIND.Counter, 1, { dimensions: { k: String(index) } })
    }

    await obs.flush()

    const records = capturedRecords()

    expect(metricsNamed(records, 'perKey')).toHaveLength(MAX_PENDING_KEYS + 1)
    expect(droppedIn(records)).toBeUndefined()
  })

  it('rejects non-finite values and negative counter increments, counting each', async () => {
    const obs = newObservability()
    const { metrics } = obs

    metrics.addMetric('bad', METRIC_UNIT.Count, METRIC_KIND.Counter, Number.NaN)
    metrics.addMetric('bad', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, Number.POSITIVE_INFINITY)
    metrics.addMetric('bad', METRIC_UNIT.Count, METRIC_KIND.Counter, -1)
    metrics.addMetric('inFlight', METRIC_UNIT.Count, METRIC_KIND.UpDownCounter, -1)
    await obs.flush()

    const records = capturedRecords()

    expect(metricsNamed(records, 'bad')).toHaveLength(0)
    expect(metricsNamed(records, 'inFlight')[0]?.value).toStrictEqual([-1])
    expect(droppedIn(records)).toStrictEqual([3])
  })

  it('seals a record the size ladder emptied, counting the emptied and every later value', async () => {
    // 23 JSON chars: longer than the `,"_truncated":true` the ladder adds, so emptying `value` is what makes it fit.
    const wideValue = -1.234567890123456e-300
    const probe = newObservability()

    probe.metrics.addMetric('wide', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, wideValue, {
      dimensions: { pad: 'x' },
    })

    const [probeRecord] = probe.metrics.buffer.drain()
    const baseBytes = recordByteLength(probeRecord as CollectorRecord)
    const pad = 'x'.repeat(MAX_RECORD_BYTES - baseBytes + 2)

    const obs = newObservability()

    obs.metrics.addMetric('wide', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, wideValue, { dimensions: { pad } })
    obs.metrics.addMetric('wide', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 1, { dimensions: { pad } })
    await obs.flush()

    const records = capturedRecords()
    const wide = metricsNamed(records, 'wide')

    expect(wide).toHaveLength(1)
    expect(wide[0]?._truncated).toBe(true)
    expect(wide[0]?.value).toStrictEqual([])
    expect(droppedIn(records)).toStrictEqual([2])
  })
})

describe('counter aggregation', () => {
  it('sums counter increments in place, unbounded by the gauge/histogram value cap', async () => {
    const obs = newObservability()
    const increments = 5000

    for (let index = 0; index < increments; index += 1) {
      obs.metrics.addMetric('bookings', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    }

    await obs.flush()

    const records = capturedRecords()
    const bookings = metricsNamed(records, 'bookings')

    expect(bookings).toHaveLength(1)
    expect(bookings[0]?.value).toStrictEqual([increments])
    expect(droppedIn(records)).toBeUndefined()
  })
})
