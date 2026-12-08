import { describe, expect, it } from 'vitest'

import { MAX_BUFFERED_BYTES, MAX_BUFFERED_RECORDS, ObservabilityBuffer } from '../buffer.js'
import type { BufferInput } from '../buffer.js'
import { SEVERITY_NUMBER, SIGNAL } from '../interfaces.js'
import type { LogLevel } from '../interfaces.js'

const KIB = 1024
const LARGE_RECORD_BYTES = 900 * KIB
const OVERSIZED_RECORD_BYTES = 2 * KIB * KIB

const log = (level: LogLevel, messageBytes: number): BufferInput => {
  return {
    signal: SIGNAL.Logs,
    service: 'orders',
    origin: 'backend',
    ts: new Date(0).toISOString(),
    level,
    severityNumber: SEVERITY_NUMBER[level],
    message: 'x'.repeat(messageBytes),
  }
}

// the record cap alone let a few hundred near-limit records hold gigabytes until the flush
describe('buffer byte budget', () => {
  it('drops non-ERROR records past the byte budget and counts them', () => {
    const buffer = new ObservabilityBuffer()
    const fitting = Math.floor(MAX_BUFFERED_BYTES / LARGE_RECORD_BYTES)
    const overflow = 3

    for (let pushed = 0; pushed < fitting + overflow; pushed += 1) {
      buffer.push(log('INFO', LARGE_RECORD_BYTES))
    }

    expect(fitting + overflow).toBeLessThan(MAX_BUFFERED_RECORDS)
    expect(buffer.takeLossCounts().dropped).toBeGreaterThanOrEqual(overflow)
    expect(buffer.drain().length).toBeLessThan(fitting + overflow)
  })

  it('still admits an ERROR past the budget — it is the line that explains the invocation', () => {
    const buffer = new ObservabilityBuffer()
    const fitting = Math.ceil(MAX_BUFFERED_BYTES / LARGE_RECORD_BYTES)

    for (let pushed = 0; pushed < fitting; pushed += 1) {
      buffer.push(log('INFO', LARGE_RECORD_BYTES))
    }
    buffer.push(log('ERROR', KIB))

    const levels = buffer.drain().map((record) => {
      return 'level' in record ? record.level : undefined
    })

    expect(levels).toContain('ERROR')
  })

  it('starts a fresh budget after the drain', () => {
    const buffer = new ObservabilityBuffer()
    const fitting = Math.floor(MAX_BUFFERED_BYTES / LARGE_RECORD_BYTES)

    for (let pushed = 0; pushed < fitting; pushed += 1) {
      buffer.push(log('INFO', LARGE_RECORD_BYTES))
    }
    buffer.drain()
    buffer.takeLossCounts()
    buffer.push(log('INFO', LARGE_RECORD_BYTES))

    expect(buffer.takeLossCounts().dropped).toBe(0)
    expect(buffer.drain()).toHaveLength(1)
  })
})

// the delivery stream rejects a backend record over its limit exactly as it does a collector one
describe('backend record size bound', () => {
  it('truncates an oversized record at push instead of buffering it whole', () => {
    const buffer = new ObservabilityBuffer()

    buffer.push(log('INFO', OVERSIZED_RECORD_BYTES))

    const [stored] = buffer.drain() as { message?: string; _truncated?: boolean }[]

    expect(stored?._truncated).toBe(true)
    expect(stored?.message?.length).toBeLessThan(OVERSIZED_RECORD_BYTES)
  })
})
