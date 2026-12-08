import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_BUFFERED_BYTES, MAX_BUFFERED_RECORDS, ObservabilityBuffer } from '../buffer.js'
import { Observability } from '../facade.js'
import { METRIC_KIND, METRIC_TEMPORALITY, METRIC_UNIT, SIGNAL } from '../interfaces.js'
import type { HandoverResult } from '../local-transport.js'
import { SLOW_SPAN_CAP_ENV, SLOW_SPAN_MS_ENV, SPAN_BUDGET_ENV, admitSpan } from '../span-budget.js'
import { useLayerExpected } from './layer-env.js'
import { clearSpanBudget, fakeSpan } from './otel-context.js'

// vi.hoisted: vi.mock's factory is lifted above imports, so a plain const would still be in its TDZ
const { handOverMock } = vi.hoisted(() => {
  return {
    handOverMock: vi.fn(async (records: readonly unknown[]): Promise<HandoverResult> => {
      return { accepted: records.length, rejected: 0, unreachable: false }
    }),
  }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

beforeEach(() => {
  handOverMock.mockReset()
  handOverMock.mockImplementation(async (records: readonly unknown[]) => {
    return { accepted: records.length, rejected: 0, unreachable: false }
  })
})

// Large enough to exhaust the byte budget in a few dozen logs, small enough to stay under the per-record limit.
const LARGE_LOG_BYTES = 512 * 1024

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

const droppedIn = (records: readonly unknown[] | undefined): number[] | undefined => {
  return (records as { name?: string; value?: number[] }[] | undefined)?.find((record) => {
    return record.name === 'observability.buffer.dropped'
  })?.value
}

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('flush loss reporting', () => {
  it('records observability.handover.unreachable when the extension cannot be reached', async () => {
    // the init-race / crashed-extension case: every record is lost; the only evidence is this self-metric
    handOverMock.mockResolvedValueOnce({ accepted: 0, rejected: 1, unreachable: true })

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)

    await expect(obs.flush()).resolves.toBeUndefined()

    const selfMetric = metrics.buffer.drain().find((record) => {
      return (record as { name?: string }).name === 'observability.handover.unreachable'
    })

    expect(selfMetric).toBeDefined()
  })

  it('records observability.handover.timeout, not unreachable, when the receiver never acks in time', async () => {
    // a timeout leaves the records unconfirmed but proves a listener was there — a different triage path
    handOverMock.mockResolvedValueOnce({ accepted: 0, rejected: 1, unreachable: true, timedOut: true })

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    await obs.flush()

    const names = metrics.buffer.drain().map((record) => {
      return (record as { name?: string }).name
    })

    expect(names).toContain('observability.handover.timeout')
    expect(names).not.toContain('observability.handover.unreachable')
  })

  it('records observability.handover.unacked, and no loss counter, when the body left but the ack was late', async () => {
    handOverMock.mockResolvedValueOnce({ accepted: 0, rejected: 0, unreachable: false, unacked: 2 })

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    await obs.flush()

    const drained = metrics.buffer.drain() as { name?: string; value?: number[] }[]

    const names = drained.map((record) => {
      return record.name
    })

    expect(names).toEqual(['observability.handover.unacked'])
    expect(drained[0]?.value).toStrictEqual([2])
  })

  it('books only the rejected records as lost, not the whole handover', async () => {
    // a multi-body handover whose second body was refused: the first body's records were acked
    handOverMock.mockImplementationOnce(async (records: readonly unknown[]) => {
      return { accepted: records.length - 1, rejected: 1, unreachable: true }
    })

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    metrics.addMetric('failedBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    await obs.flush()

    const selfMetric = (metrics.buffer.drain() as { name?: string; value?: number[] }[]).find((record) => {
      return record.name === 'observability.handover.unreachable'
    })

    expect(selfMetric?.value).toStrictEqual([1])
  })

  it('records observability.handover.rejected when the extension refuses some records', async () => {
    handOverMock.mockResolvedValueOnce({ accepted: 0, rejected: 3, unreachable: false })

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    await obs.flush()

    const selfMetric = metrics.buffer.drain().find((record) => {
      return (record as { name?: string }).name === 'observability.handover.rejected'
    })

    expect(selfMetric).toBeDefined()
    // must be an ARRAY: value is array<double> at rest, and the table sets no ignore.malformed.json
    expect((selfMetric as { value?: unknown }).value).toStrictEqual([3])
  })

  it('reports nothing when the extension accepts everything', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const { metrics } = obs

    metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    await obs.flush()

    expect(metrics.buffer.drain()).toHaveLength(0)
  })

  // A-D2: pushed AFTER the drain, these counters sat in the buffer until the container got another
  // event — and on a `final` flush that is usually never, so the loss they describe was itself lost.
  it('puts the buffer-loss counters in THIS handover, not the next one, even with the record cap full', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const overflow = 7

    fillWithLogs(obs, MAX_BUFFERED_RECORDS + overflow)

    await obs.flush()

    // One handover: the reserved loss counter crossing the high-water mark must not queue another slice.
    expect(handOverMock).toHaveBeenCalledTimes(1)
    const handed = handOverMock.mock.calls.at(-1)?.[0] as { name?: string }[]

    expect(droppedIn(handed)).toStrictEqual([overflow])
    // First, not last: the extension refuses the tail of a batch past its own 10,000-record cycle.
    expect(handed[0]?.name).toBe('observability.buffer.dropped')
    // Nothing is stranded for a later invocation.
    expect(obs.metrics.buffer.drain()).toHaveLength(0)
  })

  it('reports byte-budget refusals with the budget exhausted', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const largeMessage = 'x'.repeat(LARGE_LOG_BYTES)
    const attempts = Math.ceil(MAX_BUFFERED_BYTES / LARGE_LOG_BYTES) + 4

    fillWithLogs(obs, attempts, largeMessage)

    await obs.flush()

    const handed = handOverMock.mock.calls.at(-1)?.[0] as { message?: string }[]

    const storedLogs = handed.filter((record) => {
      return record.message === largeMessage
    }).length

    expect(storedLogs).toBeLessThan(attempts)
    expect(droppedIn(handed)).toStrictEqual([attempts - storedLogs])
  })

  it('stores nothing for a reserved push on a disabled buffer', () => {
    const buffer = new ObservabilityBuffer({
      isEnabled: () => {
        return false
      },
    })

    const pushed = buffer.push(
      {
        signal: SIGNAL.Metrics,
        service: 'orders',
        origin: 'backend',
        timestamp: new Date().toISOString(),
        name: 'observability.buffer.dropped',
        value: [1],
        unit: METRIC_UNIT.Count,
        kind: METRIC_KIND.Counter,
        temporality: METRIC_TEMPORALITY.Delta,
      },
      { reserved: true },
    )

    expect(pushed).toBeUndefined()
    expect(buffer.drain()).toHaveLength(0)
  })
})

describe('span drop reporting', () => {
  const SLOW_MS = 500
  const FAST_DURATIONS_MS = [3, 9]
  const SLOW_DURATIONS_MS = [700, 1200]
  // count, duration and max duration, for each of the two {reason, span} tallies
  const EXPECTED_DROP_RECORDS = 6

  interface DropRecord {
    name?: string
    value?: number[]
    unit?: string
    kind?: string
    temporality?: string
    dimensions?: { reason?: string; span?: string }
  }

  const dropRecordsIn = (call: number): DropRecord[] => {
    return ((handOverMock.mock.calls[call]?.[0] ?? []) as DropRecord[]).filter((record) => {
      return record.name?.startsWith('observability.otel.span_dropped') === true
    })
  }

  const recordNamed = (records: DropRecord[], name: string, reason: string): DropRecord | undefined => {
    return records.find((record) => {
      return record.name === name && record.dimensions?.reason === reason
    })
  }

  beforeEach(() => {
    clearSpanBudget()
    vi.stubEnv(SPAN_BUDGET_ENV, '1')
    vi.stubEnv(SLOW_SPAN_MS_ENV, String(SLOW_MS))
    vi.stubEnv(SLOW_SPAN_CAP_ENV, '1')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    clearSpanBudget()
  })

  it('publishes count, duration and max duration per {reason, span} on the next handover, then resets', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    // the first span of each class is kept; the rest are dropped
    admitSpan(fakeSpan({ durationMs: 1 }) as never)
    admitSpan(fakeSpan({ durationMs: SLOW_MS }) as never)

    for (const durationMs of [...FAST_DURATIONS_MS, ...SLOW_DURATIONS_MS]) {
      admitSpan(fakeSpan({ durationMs }) as never)
    }

    await obs.flush()

    const records = dropRecordsIn(0)

    expect(records).toHaveLength(EXPECTED_DROP_RECORDS)
    expect(recordNamed(records, 'observability.otel.span_dropped', 'budget')).toEqual(
      expect.objectContaining({
        value: [2],
        unit: METRIC_UNIT.Count,
        kind: METRIC_KIND.Counter,
        temporality: METRIC_TEMPORALITY.Delta,
        dimensions: { reason: 'budget', span: 'mongodb.find' },
      }),
    )
    expect(recordNamed(records, 'observability.otel.span_dropped_duration', 'budget')).toEqual(
      expect.objectContaining({
        value: [12],
        unit: METRIC_UNIT.Milliseconds,
        kind: METRIC_KIND.Counter,
        dimensions: { reason: 'budget', span: 'mongodb.find' },
      }),
    )
    expect(recordNamed(records, 'observability.otel.span_dropped_max_duration', 'slow_cap')).toEqual(
      expect.objectContaining({
        value: [1200],
        unit: METRIC_UNIT.Milliseconds,
        kind: METRIC_KIND.Gauge,
        temporality: METRIC_TEMPORALITY.Delta,
        dimensions: { reason: 'slow_cap', span: 'mongodb.find' },
      }),
    )

    await obs.flush()

    expect(dropRecordsIn(1)).toEqual([])
  })
})
