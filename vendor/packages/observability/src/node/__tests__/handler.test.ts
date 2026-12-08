import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SpanSink } from '../buffer.js'
import { Observability } from '../facade.js'
import { TIMEOUT_FLUSH_MARGIN_MS, withObservability } from '../handler.js'
import { METRIC_KIND, METRIC_UNIT } from '../interfaces.js'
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

const RESCUE_DELAY_MS = 600

const SPAN_ID = '00f067aa0ba902b7'

const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`

const XRAY_ROOT = '1-5759e988-bd862e3fe1be46a994272793'

const XRAY_ROOT_W3C = '5759e988bd862e3fe1be46a994272793'

const W3C_TRACE = /^[0-9a-f]{32}$/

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
  // no ambient X-Ray root unless a test asks for one; a stray shell value would silently turn mint assertions into adopt assertions
  vi.stubEnv('_X_AMZN_TRACE_ID', '')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  // restoreAllMocks does NOT undo stubGlobal, so a stubbed global would leak into later tests
  vi.unstubAllGlobals()
})

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('withObservability handler wrapper', () => {
  it('drains root + child + log + metric in ONE batch, all sharing the invocation traceId', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const wrapped = withObservability(obs)(async () => {
      obs.logger.appendKeys({ traceId: obs.tracer.getRootTraceId() })
      obs.logger.info('handler ran')
      obs.metrics.addMetric('successfulBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
      emitOtelSpan(obs.spanSink, obs.tracer.getRootTraceId(), 'MongoConnector - findOne', { 'db.system': 'mongodb' })

      return 'ok'
    })

    await wrapped({ headers: { traceparent: TRACEPARENT } } as never, {} as never)

    expect(handOverMock).toHaveBeenCalledTimes(1)

    const records = capturedRecords()

    const log = records.find((record) => {
      return 'level' in record
    })

    // by name: the inbound trace-carrier counter is also in the batch, and carries no traceId by design
    const metric = records.find((record) => {
      return record.name === 'successfulBooking'
    })

    const spans = records.filter((record) => {
      return 'spanId' in record && 'durationMs' in record
    })

    const child = spans.find((record) => {
      return record.name === 'MongoConnector - findOne'
    })

    // no first-party ROOT span is asserted: instrumentation-aws-lambda opens the root outside this process
    expect(log?.traceId).toBe(TRACE_ID)
    expect(metric?.traceId).toBe(TRACE_ID)
    expect(child?.traceId).toBe(TRACE_ID)
    expect(spans).toHaveLength(1)
  })

  it('adopts an inbound traceparent, else mints — X-Amzn Root is no longer consulted', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const seen: string[] = []

    const wrapped = withObservability(obs)(async () => {
      seen.push(obs.tracer.getRootTraceId())

      return 'ok'
    })

    await wrapped({ headers: { traceparent: TRACEPARENT } } as never, {} as never)
    await wrapped({ headers: { 'x-amzn-trace-id': `Root=${XRAY_ROOT}` } } as never, {} as never)

    expect(seen[0]).toBe(TRACE_ID)
    expect(seen[1]).not.toBe(XRAY_ROOT_W3C)
    expect(seen[1]).toMatch(W3C_TRACE)
  })

  it('mints DISTINCT trace-ids across two warm-container invocations (resetMintedTraceId)', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const ids: string[] = []

    const wrapped = withObservability(obs)(async () => {
      ids.push(obs.tracer.getRootTraceId())

      return 'ok'
    })

    await wrapped({ headers: {} } as never, {} as never)
    await wrapped({ headers: {} } as never, {} as never)

    expect(ids[0]).toMatch(W3C_TRACE)
    expect(ids[1]).not.toBe(ids[0])
  })

  it('re-propagates when the handler throws, and still drains the batch', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const boom = new Error('boom')

    const wrapped = withObservability(obs)(async () => {
      throw boom
    })

    await expect(wrapped({ headers: {} } as never, {} as never)).rejects.toThrow(boom)
    expect(handOverMock).toHaveBeenCalled()
  })

  it('still runs the handler when an event cannot even be read for its trace header', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const hostile = {
      get headers(): never {
        throw new Error('hostile getter')
      },
    }

    const wrapped = withObservability(obs)(async () => {
      return 'ok-result'
    })

    const context = {
      getRemainingTimeInMillis: (): never => {
        throw new Error('broken context')
      },
    }

    await expect(wrapped(hostile as never, context as never)).resolves.toBe('ok-result')
  })

  it('never fails the request when Firehose delivery throws (telemetry is best-effort)', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    handOverMock.mockRejectedValueOnce(new Error('extension unreachable'))

    const wrapped = withObservability(obs)(async () => {
      obs.logger.info('x')

      return 'ok-result'
    })

    await expect(wrapped({ headers: {} } as never, {} as never)).resolves.toBe('ok-result')
  })

  it('resets logger keys between warm invocations (no key bleed)', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    await withObservability(obs)(async () => {
      obs.logger.appendKeys({ leakedKey: 'from-invocation-1' })
      obs.logger.info('first')

      return 'ok'
    })({ headers: {} } as never, {} as never)

    await withObservability(obs)(async () => {
      obs.logger.info('second')

      return 'ok'
    })({ headers: {} } as never, {} as never)

    const second = capturedRecords().find((record) => {
      return record.message === 'second'
    })

    expect(second).toBeDefined()
    expect(JSON.stringify(second)).not.toContain('leakedKey')
  })

  it('flushes shortly before the Lambda deadline while the handler is still pending (fake timers)', async () => {
    vi.useFakeTimers()
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const context = {
      getRemainingTimeInMillis: () => {
        return TIMEOUT_FLUSH_MARGIN_MS + RESCUE_DELAY_MS
      },
    }

    let release: () => void = () => {}

    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const wrapped = withObservability(obs)(async () => {
      obs.logger.info('near-deadline log')
      await gate

      return 'ok'
    })

    const pending = wrapped({ headers: {} } as never, context as never)

    await vi.advanceTimersByTimeAsync(RESCUE_DELAY_MS)
    expect(handOverMock).toHaveBeenCalledTimes(1)

    // a hard timeout runs neither the return nor the finally, so this is the only hand-over that happens
    expect(
      capturedRecords().map((record) => {
        return record.message
      }),
    ).toContain('near-deadline log')

    release()
    await pending
    vi.useRealTimers()
  })

  it('resolves only after the final hand-over, which is what puts the records in before runtimeDone', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    let release: () => void = () => {}

    handOverMock.mockImplementationOnce(async (records: readonly unknown[]) => {
      await new Promise<void>((resolve) => {
        release = resolve
      })

      return { accepted: records.length, rejected: 0, unreachable: false }
    })

    let settled = false

    const wrapped = withObservability(obs)(async () => {
      obs.logger.info('handled')

      return 'ok'
    })

    const pending = wrapped({ headers: {} } as never, {} as never).then(() => {
      settled = true
    })

    await vi.waitFor(() => {
      expect(handOverMock).toHaveBeenCalledTimes(1)
    })
    expect(settled).toBe(false)

    release()
    await pending
    expect(settled).toBe(true)
  })

  it('clears the timer on normal completion — no double flush at the deadline', async () => {
    vi.useFakeTimers()
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const context = {
      getRemainingTimeInMillis: () => {
        return 1000
      },
    }

    const wrapped = withObservability(obs)(async () => {
      obs.logger.info('happy path log')

      return 'ok'
    })

    await wrapped({ headers: {} } as never, context as never)
    expect(handOverMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5000)
    expect(handOverMock).toHaveBeenCalledTimes(1)

    vi.useRealTimers()
  })
  // inside the margin a rescue would fire at once, before the handler emitted anything worth rescuing
  it('schedules no rescue flush when the invocation starts inside the margin', async () => {
    vi.useFakeTimers()
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const context = {
      getRemainingTimeInMillis: () => {
        return TIMEOUT_FLUSH_MARGIN_MS
      },
    }

    let release: () => void = () => {}

    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const pending = withObservability(obs)(async () => {
      obs.logger.info('inside the margin')
      await gate

      return 'ok'
    })({ headers: {} } as never, context as never)

    await vi.advanceTimersByTimeAsync(TIMEOUT_FLUSH_MARGIN_MS)
    expect(handOverMock).not.toHaveBeenCalled()

    release()
    await pending
    expect(handOverMock).toHaveBeenCalledTimes(1)

    vi.useRealTimers()
  })
})
