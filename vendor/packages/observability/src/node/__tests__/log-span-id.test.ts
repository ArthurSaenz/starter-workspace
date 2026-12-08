import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { useLayerExpected } from './layer-env.js'
import { installContextManager, withActiveSpan } from './otel-context.js'

// F-05: OTel's logs data model carries TraceId AND SpanId. The web SDK already put a `spanId` on the
// wire and the backend had no field at all, so a log could only ever be joined to a whole invocation,
// never to the span it happened inside. These pin the backend half of that fix.
const handOverMock = vi.fn(async (records: readonly unknown[]) => {
  return { accepted: records.length, rejected: 0, unreachable: false }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const { BufferedLogger } = await import('../logger.js')
const { Observability } = await import('../facade.js')

const ROOT_TRACE_ID = 'a'.repeat(32)
const ROOT_SPAN_ID = 'b'.repeat(16)
const CHILD_SPAN_ID = 'c'.repeat(16)

interface StoredLog {
  level: string
  message: string
  spanId?: string
}

const emitAndDrain = async (emit: (logger: InstanceType<typeof BufferedLogger>) => void): Promise<StoredLog[]> => {
  const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
  const logger = new BufferedLogger({ serviceName: 'orders', logLevel: 'DEBUG' }, obs.metrics.buffer)

  emit(logger)
  await obs.flush()

  const batch = handOverMock.mock.calls.at(-1)?.[0] ?? []

  return (batch as StoredLog[]).filter((record) => {
    return 'level' in record
  })
}

let uninstallContextManager: () => void

beforeAll(() => {
  uninstallContextManager = installContextManager()
})

beforeEach(() => {
  handOverMock.mockClear()
})

afterAll(() => {
  uninstallContextManager()
})

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('logRecord.spanId (F-05)', () => {
  it('carries the active span id on a log emitted inside a span', async () => {
    const [log] = await withActiveSpan(ROOT_TRACE_ID, ROOT_SPAN_ID, () => {
      return emitAndDrain((logger) => {
        logger.info('inside the span')
      })
    })

    expect(log?.spanId).toBe(ROOT_SPAN_ID)
  })

  it('carries the INNERMOST span id inside a nested span, so a line joins to the call it happened in', async () => {
    const [log] = await withActiveSpan(ROOT_TRACE_ID, ROOT_SPAN_ID, () => {
      return withActiveSpan(ROOT_TRACE_ID, CHILD_SPAN_ID, () => {
        return emitAndDrain((logger) => {
          logger.info('inside a db call')
        })
      })
    })

    expect(log?.spanId).toBe(CHILD_SPAN_ID)
  })

  it('returns to the parent span id once the nested span is left', async () => {
    const [log] = await withActiveSpan(ROOT_TRACE_ID, ROOT_SPAN_ID, () => {
      withActiveSpan(ROOT_TRACE_ID, CHILD_SPAN_ID, () => {})

      return emitAndDrain((logger) => {
        logger.info('after the db call returned')
      })
    })

    expect(log?.spanId).toBe(ROOT_SPAN_ID)
  })

  // Positive control for the OMISSION half: an `undefined` here would serialize as `"spanId":null`
  // on every log line the backend writes outside a span, which is both a per-line byte cost and a
  // value readers must special-case. Asserting `in` rather than `toBeUndefined()` is the whole point —
  // `toBeUndefined()` passes for both an omitted key and an explicit `undefined`.
  it('oMITS the key entirely — never undefined — when no span is active', async () => {
    const [log] = await emitAndDrain((logger) => {
      logger.info('outside any span')
    })

    expect(log).toBeDefined()
    expect('spanId' in (log as object)).toBe(false)
  })

  it('stops stamping once the span context is left, so a warm container cannot inherit a stale span id', async () => {
    await withActiveSpan(ROOT_TRACE_ID, ROOT_SPAN_ID, () => {
      return emitAndDrain((logger) => {
        logger.info('during the invocation')
      })
    })

    const [log] = await emitAndDrain((logger) => {
      logger.info('after the invocation')
    })

    expect('spanId' in (log as object)).toBe(false)
  })

  it('stamps it on a child logger too — repositories only ever hold a child', async () => {
    const [log] = await withActiveSpan(ROOT_TRACE_ID, ROOT_SPAN_ID, () => {
      return emitAndDrain((logger) => {
        logger.createChild().info('from a repository')
      })
    })

    expect(log?.spanId).toBe(ROOT_SPAN_ID)
  })
})
