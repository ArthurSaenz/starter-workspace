import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useLayerExpected } from './layer-env.js'

// `kind` removes the guess a consumer would otherwise make about temporal aggregation (SUM vs gauge)
const handOverMock = vi.fn(async (records: readonly unknown[]) => {
  return { accepted: records.length, rejected: 0, unreachable: false }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const { Observability } = await import('../facade.js')
const { METRIC_KIND, METRIC_UNIT } = await import('../interfaces.js')

interface StoredMetric {
  name: string
  unit: string
  kind?: string
  value: number[]
}

const flushed = (): StoredMetric[] => {
  const batch = handOverMock.mock.calls.at(-1)?.[0] ?? []

  return (batch as StoredMetric[]).filter((record) => {
    return 'unit' in record
  })
}

const newObservability = (): InstanceType<typeof Observability> => {
  return new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
}

beforeEach(() => {
  handOverMock.mockClear()
})

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('metric instrument kind', () => {
  it('emits UCUM units, not CloudWatch PascalCase', async () => {
    const obs = newObservability()
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    metrics.addMetric('renderTime', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 12)
    await obs.flush()

    const units = flushed().map((record) => {
      return record.unit
    })

    // OTel mandates UCUM for `Instrument.unit`; 'Count'/'Milliseconds' are the old encoding.
    expect(units).toContain('1')
    expect(units).toContain('ms')
    expect(units).not.toContain('Count')
    expect(units).not.toContain('Milliseconds')
  })

  it('records a timer as a histogram, never a counter', async () => {
    const obs = newObservability()
    const { metrics } = obs

    metrics.startTimer('dbQuery')()
    await obs.flush()

    const timer = flushed().find((record) => {
      return record.name === 'dbQuery'
    })

    // a duration is a distribution; were this a counter, SUM(duration) would measure volume, not speed
    expect(timer?.kind).toBe(METRIC_KIND.Histogram)
    expect(timer?.unit).toBe(METRIC_UNIT.Milliseconds)
  })

  it('every emitted metric carries a kind', async () => {
    const obs = newObservability()
    const { metrics } = obs

    metrics.addMetric('a', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    metrics.addMetric('b', METRIC_UNIT.Percent, METRIC_KIND.Gauge, 42)
    metrics.startTimer('c')()
    await obs.flush()

    // a record with no kind lands as `agg_value = NULL` and reads as "no anomaly" forever
    for (const record of flushed()) {
      expect(record.kind, `${record.name} was emitted with no kind`).toBeDefined()
    }
  })

  it('does not merge two instruments that differ only by kind', async () => {
    const obs = newObservability()
    const { metrics } = obs

    // same name, same unit, different instrument: merging them would produce a value array no aggregation fits
    metrics.addMetric('queueDepth', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    metrics.addMetric('queueDepth', METRIC_UNIT.Count, METRIC_KIND.Gauge, 7)
    await obs.flush()

    const queueRecords = flushed().filter((record) => {
      return record.name === 'queueDepth'
    })

    expect(queueRecords).toHaveLength(2)
    expect(
      queueRecords.map((record) => {
        return record.kind
      }),
    ).toEqual(expect.arrayContaining([METRIC_KIND.Counter, METRIC_KIND.Gauge]))
  })

  it('still merges repeated adds of the SAME instrument', async () => {
    const obs = newObservability()
    const { metrics } = obs

    metrics.addMetric('latency', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 10)
    metrics.addMetric('latency', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 20)
    await obs.flush()

    const latency = flushed().filter((record) => {
      return record.name === 'latency'
    })

    expect(latency).toHaveLength(1)
    expect(latency[0]?.value).toEqual([10, 20])
  })

  it('tags its own loss self-metrics as counters', async () => {
    const obs = newObservability()
    const { metrics } = obs

    handOverMock.mockResolvedValueOnce({ accepted: 0, rejected: 0, unreachable: true })
    metrics.addMetric('someMetric', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    await obs.flush()

    // the unreachable-handover metric is pushed onto the buffer during the failed flush, ships next drain
    await obs.flush()

    const loss = flushed().find((record) => {
      return record.name === 'observability.handover.unreachable'
    })

    expect(loss?.kind).toBe(METRIC_KIND.Counter)
    expect(loss?.unit).toBe(METRIC_UNIT.Count)
  })
})

describe('pushInternalCounter options', () => {
  interface InternalRecord extends StoredMetric {
    temporality?: string
  }

  const internalRecord = (name: string): InternalRecord | undefined => {
    return flushed().find((record) => {
      return record.name === name
    })
  }

  it('defaults to a delta Count counter', async () => {
    const obs = newObservability()

    obs.metrics.pushInternalCounter('observability.test.default', 2)
    await obs.flush()

    expect(internalRecord('observability.test.default')).toEqual(
      expect.objectContaining({ unit: METRIC_UNIT.Count, kind: METRIC_KIND.Counter, temporality: 'delta', value: [2] }),
    )
  })

  it('honours unit, kind and temporality', async () => {
    const obs = newObservability()

    obs.metrics.pushInternalCounter('observability.test.gauge', 7, undefined, {
      unit: METRIC_UNIT.Milliseconds,
      kind: METRIC_KIND.Gauge,
      temporality: 'cumulative',
    })
    await obs.flush()

    expect(internalRecord('observability.test.gauge')).toEqual(
      expect.objectContaining({
        unit: METRIC_UNIT.Milliseconds,
        kind: METRIC_KIND.Gauge,
        temporality: 'cumulative',
        value: [7],
      }),
    )
  })
})
