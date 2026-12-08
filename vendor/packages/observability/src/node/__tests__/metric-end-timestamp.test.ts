import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useLayerExpected } from './layer-env.js'

// `endTimestamp` is OTel's `time_unix_nano` — when the delta window CLOSED. `timestamp` is already the
// window START (stamped at the first sample of a pending key), so publish is the only place the end is known.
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
  timestamp: string
  endTimestamp?: string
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
  vi.useRealTimers()
})

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('metric endTimestamp', () => {
  it('stamps endTimestamp on every pending record BEFORE the pending map is cleared, so the drained record carries it', async () => {
    // `#pending` holds the buffered record references; a stamp after `clear()` would reach nothing
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-14T10:00:00.000Z'))

    const obs = newObservability()
    const { metrics } = obs

    metrics.addMetric('bookings', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    metrics.addMetric('renderTime', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 12)

    vi.setSystemTime(new Date('2026-09-14T10:00:05.000Z'))
    metrics.addMetric('bookings', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)

    vi.setSystemTime(new Date('2026-09-14T10:00:09.000Z'))
    await obs.flush()

    const records = flushed()

    expect(records).toHaveLength(2)
    for (const record of records) {
      // window START is the first sample, window END is the publish
      expect(record.timestamp).toBe('2026-09-14T10:00:00.000Z')
      expect(record.endTimestamp).toBe('2026-09-14T10:00:09.000Z')
    }
    expect(
      records.find((r) => {
        return r.name === 'bookings'
      })?.value,
    ).toStrictEqual([2])
  })

  it('closes a window at the minute boundary, so a bucket never holds a later minute', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-14T10:00:10.000Z'))

    const obs = newObservability()
    const { metrics } = obs

    metrics.addMetric('renderTime', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 1)
    vi.setSystemTime(new Date('2026-09-14T10:00:50.000Z'))
    metrics.addMetric('renderTime', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 2)
    vi.setSystemTime(new Date('2026-09-14T10:01:10.000Z'))
    metrics.addMetric('renderTime', METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, 3)
    vi.setSystemTime(new Date('2026-09-14T10:01:20.000Z'))
    await obs.flush()

    const [first, second] = flushed() as (StoredMetric & { ingestTs: string })[]

    expect(first?.value).toStrictEqual([1, 2])
    expect(first?.ingestTs).toBe('2026-09-14T10:00:10.000Z')
    expect(first?.endTimestamp).toBe('2026-09-14T10:01:00.000Z')
    expect(second?.value).toStrictEqual([3])
    expect(second?.ingestTs).toBe('2026-09-14T10:01:10.000Z')
    expect(second?.endTimestamp).toBe('2026-09-14T10:01:20.000Z')
  })

  it('starts a fresh window after publish — the next record is not re-stamped with the old end', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-14T10:00:00.000Z'))

    const obs = newObservability()
    const { metrics } = obs

    metrics.addMetric('bookings', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    vi.setSystemTime(new Date('2026-09-14T10:00:01.000Z'))
    await obs.flush()

    vi.setSystemTime(new Date('2026-09-14T10:00:02.000Z'))
    metrics.addMetric('bookings', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    vi.setSystemTime(new Date('2026-09-14T10:00:03.000Z'))
    await obs.flush()

    const [record] = flushed()

    expect(record?.timestamp).toBe('2026-09-14T10:00:02.000Z')
    expect(record?.endTimestamp).toBe('2026-09-14T10:00:03.000Z')
  })

  it('stamps endTimestamp equal to timestamp on internal counters, which never sit in the pending map', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-14T10:00:00.000Z'))

    const obs = newObservability()
    const { metrics } = obs

    metrics.pushInternalCounter('observability.buffer.dropped', 1, { reason: 'test' })

    vi.setSystemTime(new Date('2026-09-14T10:00:07.000Z'))
    await obs.flush()

    const [record] = flushed()

    expect(record?.timestamp).toBe('2026-09-14T10:00:00.000Z')
    expect(record?.endTimestamp).toBe(record?.timestamp)
  })

  it('stamps the loss counters minted inside publish the same way', async () => {
    const obs = newObservability()
    const { metrics } = obs

    // a record with no traceId is unbucketable and kept, so force loss via the buffer cap instead
    metrics.buffer.incrementDropped(3)
    await obs.flush()

    const [record] = flushed()

    expect(record?.name).toBe('observability.buffer.dropped')
    expect(record?.endTimestamp).toBe(record?.timestamp)
  })
})
