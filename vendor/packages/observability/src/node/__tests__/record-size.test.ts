import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'

import type { LogRecord, MetricRecord } from '../interfaces.js'
import { boundRecordSize, recordByteLength } from '../record-size.js'
import type { CollectorRecord } from '../record-size.js'

const buildLog = (eventId: string, extra: Partial<LogRecord> = {}): LogRecord => {
  return {
    _v: '1',
    signal: 'logs',
    service: 'client-web',
    origin: 'web',
    eventId,
    ingestTs: '2026-01-01T00:00:00.000Z',
    ts: '2026-01-01T00:00:00.000Z',
    level: 'INFO',
    message: 'hello',
    ...extra,
  }
}

describe('boundRecordSize', () => {
  it('returns the record unchanged when it fits under 1 MB', () => {
    const record = buildLog('small')

    expect(boundRecordSize(record)).toBe(record)
  })

  it('truncates an oversized context and marks the record _truncated', () => {
    const record = buildLog('big', { context: { blob: 'y'.repeat(2 * 1024 * 1024) } })

    const bounded = boundRecordSize(record) as LogRecord

    expect(bounded).toBeDefined()
    expect(bounded._truncated).toBe(true)
    expect(bounded.context).toEqual({})
    expect(recordByteLength(bounded)).toBeLessThanOrEqual(1024 * 1024)
  })

  it('drops payload FIRST, keeping context, when payload alone brings the record under the limit', () => {
    const record = buildLog('payload', {
      context: { blob: 'c'.repeat(600 * 1024) },
      payload: { body: 'p'.repeat(600 * 1024) },
    })

    const bounded = boundRecordSize(record) as LogRecord

    expect(bounded._truncated).toBe(true)
    expect(bounded.payload).toEqual({})
    expect(bounded.context).toEqual(record.context)
    expect(recordByteLength(bounded)).toBeLessThanOrEqual(1000 * 1024)
  })

  it('replaces an oversized message with the truncation marker', () => {
    const record = buildLog('bigmsg', { message: 'z'.repeat(2 * 1024 * 1024) })

    const bounded = boundRecordSize(record) as LogRecord

    expect(bounded._truncated).toBe(true)
    expect(bounded.message).toBe('[truncated]')
  })

  it('empties an oversized metric value array', () => {
    const metric: MetricRecord = {
      _v: '1',
      signal: 'metrics',
      service: 'client-web',
      origin: 'web',
      eventId: 'm',
      ingestTs: '2026-01-01T00:00:00.000Z',
      timestamp: '2026-01-01T00:00:00.000Z',
      name: 'x',
      value: Array.from({ length: 700_000 }).fill(1) as number[],
      unit: '1',
      temporality: 'delta',
    }

    const bounded = boundRecordSize(metric) as MetricRecord

    expect(bounded._truncated).toBe(true)
    expect(bounded.value).toEqual([])
  })

  it('shrinks oversized metadata BEFORE the metric value[], preserving the measurement', () => {
    // the ladder must empty `metadata` first and keep `value: [42]`, never jump to emptying `value[]`
    const metric: MetricRecord = {
      _v: '1',
      signal: 'metrics',
      service: 'orders',
      origin: 'backend',
      eventId: 'm-meta',
      ingestTs: '2026-01-01T00:00:00.000Z',
      timestamp: '2026-01-01T00:00:00.000Z',
      namespace: 'acme',
      name: 'latency',
      value: [42],
      unit: '1',
      temporality: 'delta',
      metadata: { blob: 'y'.repeat(2 * 1024 * 1024) },
    }

    const bounded = boundRecordSize(metric) as MetricRecord

    expect(bounded).toBeDefined()
    expect(bounded._truncated).toBe(true)
    expect(bounded.metadata).toEqual({})
    expect(bounded.value).toEqual([42])
    expect(recordByteLength(bounded)).toBeLessThanOrEqual(1024 * 1024)
  })

  it('drops a record that cannot be shrunk under the limit (returns undefined)', () => {
    // `method` has no truncation step, so nothing can bring this under 1 MB
    const undroppable = buildLog('huge', { method: 'q'.repeat(2 * 1024 * 1024) })

    expect(boundRecordSize(undroppable)).toBeUndefined()
  })

  it('bounds a record between the real 1,000 KiB ceiling and the old 1 MiB constant (F-covered gap)', () => {
    // Sized so the encoded record lands at ~1,030,000 bytes: over Firehose's real 1,000 KiB (1,024,000 B)
    // ceiling but under the stale 1 MiB (1,048,576 B) constant this guarded against before the fix.
    const record = buildLog('gap', { context: { blob: 'g'.repeat(1_030_000) } })
    const rawSize = recordByteLength(record)

    // Positive control: confirms this record sits exactly in the gap the old constant missed — with the
    // old 1024*1024 bound it would have been `<= MAX_RECORD_BYTES` and passed through UNCHANGED, still
    // over Firehose's real per-record ceiling and rejected by the service.
    expect(rawSize).toBeGreaterThan(1000 * 1024)
    expect(rawSize).toBeLessThanOrEqual(1024 * 1024)

    const bounded = boundRecordSize(record) as LogRecord

    expect(bounded).toBeDefined()
    expect(bounded._truncated).toBe(true)
    expect(recordByteLength(bounded)).toBeLessThanOrEqual(1000 * 1024)
  })
})

describe('recordByteLength', () => {
  it('matches JSON + trailing newline byte length', () => {
    const record = buildLog('len')

    expect(recordByteLength(record)).toBe(Buffer.byteLength(`${JSON.stringify(record)}\n`))
  })
})

describe('boundRecordSize — the reject path', () => {
  // tested against the pure function directly: a record whose bulk is in a field the ladder has no step for must be dropped
  const OVERSIZED = 1_100_000

  it('drops a record whose bulk is in a field with no truncation step', () => {
    const record = {
      _v: '1',
      service: 'probe',
      origin: 'web',
      eventId: 'evt-1',
      ingestTs: '2026-01-01T00:00:00.000Z',
      // `events` is a declared TraceRecord field and the ladder has no step for it.
      events: [{ name: 'e', timestamp: '2026-01-01T00:00:00.000Z', attributes: { blob: 'n'.repeat(OVERSIZED) } }],
    } as unknown as CollectorRecord

    expect(boundRecordSize(record)).toBeUndefined()
  })

  it('tRUNCATES rather than drops when the bulk is in a field the ladder covers', () => {
    for (const [field, build] of [
      [
        'context',
        () => {
          return { blob: 'n'.repeat(OVERSIZED) }
        },
      ],
      [
        'metadata',
        () => {
          return { blob: 'n'.repeat(OVERSIZED) }
        },
      ],
      [
        'attributes',
        () => {
          return { blob: 'n'.repeat(OVERSIZED) }
        },
      ],
    ] as const) {
      const record = {
        _v: '1',
        service: 'probe',
        origin: 'web',
        eventId: 'evt-1',
        ingestTs: '2026-01-01T00:00:00.000Z',
        [field]: build(),
      } as unknown as CollectorRecord

      const bounded = boundRecordSize(record)

      // positive control: if these came back undefined, the test above would pass for the wrong reason
      expect(bounded, `${field} should be truncated, not dropped`).toBeDefined()
      expect((bounded as unknown as { _truncated?: boolean })._truncated).toBe(true)
    }
  })

  it('drops an oversized error.cause only after cause and stack have both been cut', () => {
    const record = {
      _v: '1',
      service: 'probe',
      origin: 'backend',
      eventId: 'evt-1',
      ingestTs: '2026-01-01T00:00:00.000Z',
      error: { name: 'E', message: 'm', cause: 'n'.repeat(OVERSIZED) },
    } as unknown as CollectorRecord

    const bounded = boundRecordSize(record)

    expect(bounded).toBeDefined()
    expect((bounded as unknown as { error?: { cause?: string } }).error?.cause).toBeUndefined()
  })
})
