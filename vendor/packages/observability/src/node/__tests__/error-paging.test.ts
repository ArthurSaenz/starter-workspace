import { describe, expect, it } from 'vitest'

import { ObservabilityBuffer } from '../buffer.js'
import type { LogLevel } from '../interfaces.js'
import { BufferedLogger } from '../logger.js'
import { captureStderr } from './capture-stderr.js'

// Doubles only prove the write is CALLED; a floored logLevel can emit nothing while looking green, so
// every case here reads the line the real Powertools logger writes.
describe('error paging through the real Powertools logger', () => {
  const emit = (logLevel: LogLevel, method: 'error' | 'fatal'): { lines: string[]; lake: number } => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'orders', logLevel, redactionDenyList: [] }, buffer)

    const lines = captureStderr(() => {
      logger[method]('boom')
    })

    return { lines, lake: buffer.drain().length }
  }

  it('never puts a record in the lake without also paging, at ANY configured level', () => {
    const levels: LogLevel[] = ['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL']

    for (const level of levels) {
      for (const method of ['error', 'fatal'] as const) {
        const { lines, lake } = emit(level, method)

        // invariant is "written iff passed the level gate", not "paged iff lake" (buffer cap can diverge)
        expect({ level, method, paged: lines.length > 0 }).toEqual({ level, method, paged: lake > 0 })
      }
    }
  })

  it('emits a real ERROR-tokened line for a FATAL — the level the alarm most needs', () => {
    const { lines, lake } = emit('FATAL', 'fatal')

    expect(lake).toBe(1)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"level":"ERROR"')
    expect(lines[0]).toContain('"lakeLevel":"FATAL"')
  })

  it('does not page for anything below ERROR', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'orders', redactionDenyList: [] }, buffer)

    const lines = captureStderr(() => {
      logger.debug('quiet')
      logger.info('quiet')
      logger.warn('quiet')
    })

    // CloudWatch writes INFO/WARN at the Powertools level (as before the SDK); none of them pages
    expect(
      lines.filter((line) => {
        return line.includes('"level":"ERROR"')
      }),
    ).toEqual([])

    expect(buffer.drain()).toHaveLength(3)
  })
})

// The service layer only ever holds a CHILD logger (the domain base class always calls `createChild()`).
describe('error paging through child loggers', () => {
  const emitVia = (
    build: (buffer: ObservabilityBuffer) => { fatal: (message: string) => void },
  ): {
    paged: number
    lake: number
  } => {
    const buffer = new ObservabilityBuffer()
    const logger = build(buffer)

    const lines = captureStderr(() => {
      logger.fatal('boom')
    })

    return { paged: lines.length, lake: buffer.drain().length }
  }

  const parent = (buffer: ObservabilityBuffer, logLevel: 'DEBUG' | 'FATAL') => {
    return new BufferedLogger({ serviceName: 'orders', logLevel, redactionDenyList: [] }, buffer)
  }

  it('pages for a child created with an explicit FATAL level', () => {
    expect(
      emitVia((buffer) => {
        return parent(buffer, 'DEBUG').createChild({ logLevel: 'FATAL' })
      }),
    ).toEqual({ paged: 1, lake: 1 })
  })

  it('pages for the exact shape the domain base class builds', () => {
    expect(
      emitVia((buffer) => {
        const source = parent(buffer, 'FATAL')

        return source.createChild({ logLevel: source.getLevelName() })
      }),
    ).toEqual({ paged: 1, lake: 1 })
  })

  it('pages for a child created with no options', () => {
    expect(
      emitVia((buffer) => {
        return parent(buffer, 'FATAL').createChild()
      }),
    ).toEqual({ paged: 1, lake: 1 })
  })

  it('pages for a grandchild — the floor must not erode with depth', () => {
    expect(
      emitVia((buffer) => {
        return parent(buffer, 'DEBUG').createChild({ logLevel: 'FATAL' }).createChild({ logLevel: 'FATAL' })
      }),
    ).toEqual({ paged: 1, lake: 1 })
  })
})
