import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ObservabilityBuffer } from '../buffer.js'
import { Observability } from '../facade.js'
import { withObservability } from '../handler.js'
import { METRIC_KIND, METRIC_UNIT } from '../interfaces.js'
import { BufferedLogger } from '../logger.js'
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

const SPAN_ID = '00f067aa0ba902b7'

const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`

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

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  // restoreAllMocks does NOT undo stubGlobal, so a stubbed global would leak into later tests
  vi.unstubAllGlobals()
})

describe('cloudWatch backward compatibility with the layer attached', () => {
  useLayerExpected()

  it('writes every log line to CloudWatch, no EMF line, and still hands the lake its copy', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const lines: string[] = []

    const collect = (chunk: unknown): boolean => {
      lines.push(String(chunk))

      return true
    }

    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(collect)
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(collect)

    const wrapped = withObservability(obs)(async () => {
      obs.logger.appendKeys({ traceId: obs.tracer.getRootTraceId(), requestId: 'req-1' })
      obs.logger.info('Request start')
      obs.logger.warn('Slow query', { durationMs: 3200 })
      obs.metrics.addMetric('failedBooking', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
      const stop = obs.metrics.startTimer('dbQueryDuration')

      stop()
    })

    try {
      await wrapped({ headers: { traceparent: TRACEPARENT } } as never, {} as never)
    } finally {
      outSpy.mockRestore()
      errSpy.mockRestore()
    }

    const logLines = (message: string): string[] => {
      return lines.filter((line) => {
        return line.includes(`"message":"${message}"`)
      })
    }

    expect(logLines('Request start')).toHaveLength(1)
    expect(logLines('Slow query')).toHaveLength(1)
    // metrics go only to the lake — an EMF `_aws` envelope on stdout would bill CloudWatch twice
    expect(
      lines.filter((line) => {
        return line.includes('"_aws"')
      }),
    ).toEqual([])
    expect(handOverMock).toHaveBeenCalledTimes(1)
    expect(capturedRecords().length).toBeGreaterThan(0)
  })

  // asserted through an INJECTED Powertools double: Powertools writes to stderr directly, so spying stdout observes nothing
  const powertoolsSpy = (): Record<'debug' | 'info' | 'warn' | 'error', ReturnType<typeof vi.fn>> => {
    return {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      getPersistentLogAttributes: vi.fn(() => {
        return {}
      }),
      createChild: vi.fn(),
    } as never
  }

  it('redacts the lake copy; the CloudWatch line carries the caller extra as the pre-release logger did', () => {
    const powertools = powertoolsSpy()
    const buffer = new ObservabilityBuffer()

    const logger = new BufferedLogger(
      { serviceName: 'orders', redactionAllowList: ['data'] },
      buffer,
      powertools as never,
    )

    logger.error('failed', { data: { contact: 'someone@example.com' } })

    const [record] = buffer.drain() as StoredRecord[]

    expect(JSON.stringify(record)).toContain('[email]')
    expect(JSON.stringify(record)).not.toContain('someone@example.com')
    expect(powertools.error).toHaveBeenCalledWith('failed', { data: { contact: 'someone@example.com' } })
  })

  it('adds no SDK keys to the line — Powertools warns once per reserved key it drops', () => {
    const powertools = powertoolsSpy()

    const logger = new BufferedLogger(
      { serviceName: 'orders', redactionDenyList: [] },
      new ObservabilityBuffer(),
      powertools as never,
    )

    logger.error('Boom')

    expect(powertools.error.mock.calls[0]).toEqual(['Boom'])
  })
})
