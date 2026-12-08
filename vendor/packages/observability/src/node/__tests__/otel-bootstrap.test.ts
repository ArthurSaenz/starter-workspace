import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SLOW_SPAN_CAP_ENV, SLOW_SPAN_MS_ENV, SPAN_BUDGET_ENV, resetSpanBudget } from '../span-budget.js'
import { useLayerExpected } from './layer-env.js'
import { HTTP_SCOPE, LAMBDA_SCOPE, clearOtelSink, clearSpanBudget, fakeSpan } from './otel-context.js'

const handOverMock = vi.fn(async (records: readonly unknown[]) => {
  return { accepted: records.length, rejected: 0, unreachable: false }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const { createLazyOtelSpanProcessor, registerOtelSink } = await import('../otel-bootstrap.js')
const { Observability } = await import('../facade.js')

const PRE_SINK_DROPPED_KEY = Symbol.for('observability/node/otel/pre-sink-dropped')
const PRESINK_METRIC = 'observability.otel.presink_dropped'

const droppedSpan = {
  name: 'early',
  spanContext: () => {
    return { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }
  },
  startTime: [1_700_000_000, 0] as const,
  endTime: [1_700_000_000, 1_000_000] as const,
}

const closeSpansBeforeSink = (count: number): void => {
  const processor = createLazyOtelSpanProcessor()

  for (let i = 0; i < count; i++) {
    processor.onEnd(droppedSpan as never)
  }
}

const presinkRecords = (): { name?: unknown; value?: unknown }[] => {
  const records = (handOverMock.mock.calls.at(-1)?.[0] ?? []) as { name?: unknown; value?: unknown }[]

  return records.filter((record) => {
    return record.name === PRESINK_METRIC
  })
}

const emptySink = {
  service: 'orders',
  buffer: {
    push: vi.fn(),
    drain: vi.fn(() => {
      return []
    }),
  },
}

// the buffer is inert off-layer, so the counter would never be minted
useLayerExpected()

beforeEach(() => {
  handOverMock.mockClear()
  clearOtelSink()
  ;(globalThis as Record<symbol, unknown>)[PRE_SINK_DROPPED_KEY] = 0
})

describe('pre-sink span drops', () => {
  it('counts a span that ends with no sink, without throwing', () => {
    expect(() => {
      closeSpansBeforeSink(2)
    }).not.toThrow()
    expect((globalThis as Record<symbol, unknown>)[PRE_SINK_DROPPED_KEY]).toBe(2)
  })

  it('registerOtelSink returns the count and resets it', () => {
    closeSpansBeforeSink(3)

    expect(registerOtelSink(emptySink as never)).toBe(3)
    expect(registerOtelSink(emptySink as never)).toBe(0)
  })

  it('the facade emits the count once when > 0', async () => {
    closeSpansBeforeSink(3)

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    await obs.flush()

    const records = presinkRecords()

    expect(records).toHaveLength(1)
    expect(records[0]?.value).toEqual([3])
  })

  it('the facade emits nothing at 0', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    await obs.flush()

    expect(presinkRecords()).toHaveLength(0)
  })
})

describe('span budget in the lazy processor', () => {
  const pushingSink = () => {
    return {
      service: 'orders',
      buffer: {
        push: vi.fn(),
        drain: vi.fn(() => {
          return []
        }),
      },
    }
  }

  beforeEach(() => {
    clearSpanBudget()
    vi.stubEnv(SPAN_BUDGET_ENV, '1')
    vi.stubEnv(SLOW_SPAN_MS_ENV, '500')
    vi.stubEnv(SLOW_SPAN_CAP_ENV, '1')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    clearSpanBudget()
  })

  it('consults the budget before the sink: a dropped leaf span never reaches the buffer', () => {
    const sink = pushingSink()

    registerOtelSink(sink as never)

    const processor = createLazyOtelSpanProcessor()

    processor.onEnd(fakeSpan() as never)
    processor.onEnd(fakeSpan() as never)
    processor.onEnd(fakeSpan({ scope: HTTP_SCOPE }) as never)

    expect(sink.buffer.push).toHaveBeenCalledTimes(2)
  })

  it('keeps the span when the budget throws', () => {
    const sink = pushingSink()

    registerOtelSink(sink as never)

    const processor = createLazyOtelSpanProcessor()
    const { instrumentationScope, ...rest } = fakeSpan()
    let scopeReads = 0

    // throws on the budget's read only, so the exporter's later read can still map the span
    const hostileSpan = {
      ...rest,
      get instrumentationScope() {
        scopeReads += 1

        if (scopeReads === 1) {
          throw new Error('hostile accessor')
        }

        return instrumentationScope
      },
    }

    // the budget is spent, so only a throw inside it can let this leaf span through
    processor.onEnd(fakeSpan() as never)

    expect(() => {
      processor.onEnd(hostileSpan as never)
    }).not.toThrow()
    expect(sink.buffer.push).toHaveBeenCalledTimes(2)
  })
})

describe('span budget through the real buffer and handover', () => {
  const MONGO_SPANS = 70_000
  const SLOW_SPANS = 50
  const ERROR_SPANS = 3
  const HTTP_SPANS = 200
  const BUDGET = 1000
  const SLOW_MS = 500
  const SLOW_DURATION_MS = 600
  const LONGEST_SLOW_MS = 4321

  const handedOverRecords = (): {
    name?: string
    durationMs?: number
    value?: number[]
    dimensions?: unknown
    unit?: string
    kind?: string
  }[] => {
    return handOverMock.mock.calls.flatMap((call) => {
      return call[0] as never[]
    })
  }

  const metricValue = (name: string, reason: string): number[] | undefined => {
    return handedOverRecords().find((record) => {
      return record.name === name && (record.dimensions as { reason?: string } | undefined)?.reason === reason
    })?.value
  }

  beforeEach(() => {
    clearSpanBudget()
    vi.stubEnv(SPAN_BUDGET_ENV, String(BUDGET))
    vi.stubEnv(SLOW_SPAN_MS_ENV, String(SLOW_MS))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    clearSpanBudget()
  })

  it('pushes budget + slow + ERROR + non-leaf spans and counts the rest as budget drops', async () => {
    vi.stubEnv(SLOW_SPAN_CAP_ENV, String(BUDGET))

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const processor = createLazyOtelSpanProcessor()

    resetSpanBudget()

    for (let index = 0; index < MONGO_SPANS; index++) {
      if (index < SLOW_SPANS) {
        processor.onEnd(fakeSpan({ durationMs: SLOW_DURATION_MS }) as never)
      } else if (index < SLOW_SPANS + ERROR_SPANS) {
        processor.onEnd(fakeSpan({ error: true }) as never)
      } else {
        processor.onEnd(fakeSpan() as never)
      }
    }

    for (let index = 0; index < HTTP_SPANS; index++) {
      processor.onEnd(fakeSpan({ scope: HTTP_SCOPE, name: 'POST' }) as never)
    }

    processor.onEnd(fakeSpan({ scope: LAMBDA_SCOPE, name: 'handler', kind: 1 }) as never)

    await obs.flush()

    const spans = handedOverRecords().filter((record) => {
      return 'durationMs' in record
    })

    expect(spans).toHaveLength(BUDGET + SLOW_SPANS + ERROR_SPANS + HTTP_SPANS + 1)
    expect(metricValue('observability.otel.span_dropped', 'budget')).toEqual([
      MONGO_SPANS - SLOW_SPANS - ERROR_SPANS - BUDGET,
    ])
    expect(
      handedOverRecords().some((record) => {
        return record.name === 'observability.buffer.dropped'
      }),
    ).toBe(false)
  })

  it('with cap 10, drops 40 of 50 slow spans as slow_cap, keeps every later ERROR span and records the max', async () => {
    const SLOW_CAP = 10
    const LATE_ERROR_SPANS = 5

    vi.stubEnv(SLOW_SPAN_CAP_ENV, String(SLOW_CAP))

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const processor = createLazyOtelSpanProcessor()

    resetSpanBudget()

    for (let index = 0; index < SLOW_SPANS; index++) {
      const durationMs = index === SLOW_SPANS - 1 ? LONGEST_SLOW_MS : SLOW_DURATION_MS

      processor.onEnd(fakeSpan({ durationMs }) as never)
    }

    for (let index = 0; index < LATE_ERROR_SPANS; index++) {
      processor.onEnd(fakeSpan({ error: true, durationMs: SLOW_DURATION_MS }) as never)
    }

    await obs.flush()

    const spans = handedOverRecords().filter((record) => {
      return 'durationMs' in record
    })

    expect(spans).toHaveLength(SLOW_CAP + LATE_ERROR_SPANS)
    expect(metricValue('observability.otel.span_dropped', 'slow_cap')).toEqual([SLOW_SPANS - SLOW_CAP])
    expect(metricValue('observability.otel.span_dropped_max_duration', 'slow_cap')).toEqual([LONGEST_SLOW_MS])
    expect(metricValue('observability.otel.span_dropped', 'error_cap')).toBeUndefined()
  })
})
