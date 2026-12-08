import { afterEach, describe, expect, it, vi } from 'vitest'

import { MAX_BUFFERED_RECORDS, ObservabilityBuffer } from '../buffer.js'
import { Observability } from '../facade.js'
import { BufferedLogger } from '../logger.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  // restoreAllMocks does NOT undo stubGlobal, so a stubbed global would leak into later tests
  vi.unstubAllGlobals()
})

describe('buffer sharing and level gating', () => {
  it('shares one buffer between logger and metrics via the facade', () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    expect(obs.logger.buffer).toBe(obs.metrics.buffer)
  })

  it('gates records below the configured log level', () => {
    const logger = new BufferedLogger({ serviceName: 'orders', logLevel: 'WARN' })

    logger.debug('ignored')
    logger.info('ignored')
    logger.warn('kept')

    expect(logger.buffer.drain()).toHaveLength(1)
  })
})

describe('buffer ingestTs', () => {
  it('stamps a distinct ingestTs on each push (not one instant per drain)', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-10T00:00:00.000Z'))

    const buffer = new ObservabilityBuffer()

    buffer.push({ signal: 'logs', service: 'orders', origin: 'backend', ts: '', level: 'INFO', message: 'first' })
    vi.advanceTimersByTime(1000)
    buffer.push({ signal: 'logs', service: 'orders', origin: 'backend', ts: '', level: 'INFO', message: 'second' })

    const drained = buffer.drain()

    expect(drained[0]?.ingestTs).toBe('2026-07-10T00:00:00.000Z')
    expect(drained[1]?.ingestTs).toBe('2026-07-10T00:00:01.000Z')
    expect(drained[0]?.ingestTs).not.toBe(drained[1]?.ingestTs)

    vi.useRealTimers()
  })
})

describe('buffer record-count cap', () => {
  it('drops records past MAX_BUFFERED_RECORDS and counts them instead of growing the buffer', () => {
    const buffer = new ObservabilityBuffer()
    const overflow = 5

    for (let i = 0; i < MAX_BUFFERED_RECORDS + overflow; i += 1) {
      buffer.push({ signal: 'logs', service: 'orders', origin: 'backend', ts: '', level: 'INFO', message: `m${i}` })
    }

    expect(buffer.takeLossCounts().dropped).toBe(overflow)
    expect(buffer.drain()).toHaveLength(MAX_BUFFERED_RECORDS)
  })
})
