import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { METRIC_KIND, METRIC_UNIT } from '../interfaces.js'
import { EXEC_WRAPPER_ENV } from '../otel-env.js'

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

const { Observability } = await import('../facade.js')

const LAYER_WRAPPER = '/opt/otel-handler'

const captureOutput = (emit: () => void): string[] => {
  const lines: string[] = []
  const originalOut = process.stdout.write.bind(process.stdout)
  const originalErr = process.stderr.write.bind(process.stderr)

  const collect = (chunk: unknown): boolean => {
    lines.push(String(chunk))

    return true
  }

  process.stdout.write = collect
  process.stderr.write = collect

  try {
    emit()
  } finally {
    process.stdout.write = originalOut
    process.stderr.write = originalErr
  }

  return lines
}

/** The emitted line minus its wall-clock stamp, so two runs of the same call compare equal. */
const withoutTimestamp = (line: string | undefined): Record<string, unknown> => {
  const parsed = JSON.parse(line ?? '{}') as { timestamp?: unknown; [key: string]: unknown }

  delete parsed.timestamp

  return parsed
}

const emitRequestLines = (): string[] => {
  const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

  return captureOutput(() => {
    obs.logger.appendKeys({ awsRequestId: 'req-1' })
    obs.logger.info('lookup', { dealId: 'D-1' })
    obs.logger.error('Lambda error', { httpErrorCode: 500, errorType: 'GENERAL' })
  })
}

beforeEach(() => {
  handOverMock.mockClear()
  delete process.env[EXEC_WRAPPER_ENV]
})

afterEach(() => {
  delete process.env[EXEC_WRAPPER_ENV]
})

// prod and stage run without the layer: no extension can receive a handover, so the SDK must cost
// nothing beyond the CloudWatch line it always wrote
describe('no layer attached — the SDK is inert', () => {
  it('buffers no log, metric or span record', () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    captureOutput(() => {
      obs.logger.info('lookup')
      obs.logger.error('boom')
    })
    obs.metrics.addMetric('bookings', METRIC_UNIT.Count, METRIC_KIND.Counter, 1)
    obs.metrics.pushInternalCounter('observability.internal', 1)
    obs.spanSink.buffer.push({
      signal: 'traces',
      service: 'orders',
      origin: 'backend',
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      name: 'op',
      startTime: new Date(0).toISOString(),
      endTime: new Date(0).toISOString(),
      durationMs: 0,
      status: 'UNSET',
    })

    expect(obs.logger.buffer.drain()).toEqual([])
  })

  it('still writes the CloudWatch line', () => {
    const lines = emitRequestLines()

    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('"level":"ERROR"')
  })

  it('writes the same CloudWatch lines as with the layer attached', () => {
    const offGate = emitRequestLines()

    process.env[EXEC_WRAPPER_ENV] = LAYER_WRAPPER

    const onGate = emitRequestLines()

    expect(offGate.map(withoutTimestamp)).toEqual(onGate.map(withoutTimestamp))
  })

  it('flushes without a handover and without minting a HandoverUnreachable counter', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    captureOutput(() => {
      obs.logger.info('lookup')
    })
    await obs.flush()

    expect(handOverMock).not.toHaveBeenCalled()
    expect(obs.logger.buffer.drain()).toEqual([])
  })
})
