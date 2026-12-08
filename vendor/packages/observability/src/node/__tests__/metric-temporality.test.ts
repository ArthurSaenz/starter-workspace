import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useLayerExpected } from './layer-env.js'

// F-07: `v_metrics_1m` SUMs `counter` rows, which is correct ONLY for delta temporality — and nothing
// at rest recorded which it was. These pin that EVERY emitted metric declares it, including the SDK's
// own loss counters, which bypass `addMetric` and were the path by which `kind` once went missing.
const handOverMock = vi.fn(async (records: readonly unknown[]) => {
  return { accepted: records.length, rejected: 0, unreachable: false }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const { Observability } = await import('../facade.js')
const { METRIC_KIND, METRIC_TEMPORALITY, METRIC_UNIT } = await import('../interfaces.js')

interface StoredMetric {
  name: string
  unit: string
  kind?: string
  temporality?: string
}

const drainedMetrics = (): StoredMetric[] => {
  const batch = handOverMock.mock.calls.at(-1)?.[0] ?? []

  return (batch as StoredMetric[]).filter((record) => {
    return 'unit' in record
  })
}

beforeEach(() => {
  handOverMock.mockClear()
})

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('metricRecord.temporality (F-07)', () => {
  it('stamps delta on every metric an emitter produces, whatever the instrument kind', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    metrics.addMetric('queueDepth', METRIC_UNIT.Count, METRIC_KIND.UpDownCounter, 3)
    metrics.addMetric('cacheRatio', METRIC_UNIT.Percent, METRIC_KIND.Gauge, 0.9)
    metrics.startTimer('handlerDurationMs')()

    await obs.flush()

    const emitted = drainedMetrics()

    expect(emitted).toHaveLength(4)
    expect(
      emitted.every((record) => {
        return record.temporality === METRIC_TEMPORALITY.Delta
      }),
    ).toBe(true)
  })

  // The SDK's own loss counters are minted outside `addMetric`, so they are a separate chance to omit
  // the field. `kind` was already lost exactly here once.
  it('stamps it on the SDK loss counters too, which bypass addMetric', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.buffer.incrementDropped(2)
    // the loss counter is pushed BEFORE the drain (A-D2), so it rides THIS flush — unlike the
    // handover-failure counter below, which can only be known after the handover returns
    await obs.flush()

    const dropped = drainedMetrics().find((record) => {
      return record.name === 'observability.buffer.dropped'
    })

    expect(dropped).toBeDefined()
    expect(dropped?.kind).toBe(METRIC_KIND.Counter)
    expect(dropped?.temporality).toBe(METRIC_TEMPORALITY.Delta)
  })

  it('stamps it on the handover-failure counter, which is minted after delivery returns', async () => {
    handOverMock.mockResolvedValueOnce({ accepted: 0, rejected: 0, unreachable: true })

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    await obs.flush()
    // the failure counter lands in the buffer AFTER the first handover, so drain a second time
    await obs.flush()

    const unreachable = drainedMetrics().find((record) => {
      return record.name === 'observability.handover.unreachable'
    })

    expect(unreachable).toBeDefined()
    expect(unreachable?.temporality).toBe(METRIC_TEMPORALITY.Delta)
  })

  it('is a scalar string, not a map or array — a non-scalar leaf can error every query on the partition', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    await obs.flush()

    expect(typeof drainedMetrics()[0]?.temporality).toBe('string')
  })
})
