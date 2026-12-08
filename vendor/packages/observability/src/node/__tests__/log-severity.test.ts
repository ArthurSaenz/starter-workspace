import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { LogLevel } from '../interfaces.js'
import { useLayerExpected } from './layer-env.js'

// these pin that OTel's numeric severity is always present, on its fixed scale, and derived from `level`
const handOverMock = vi.fn(async (records: readonly unknown[]) => {
  return { accepted: records.length, rejected: 0, unreachable: false }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const { BufferedLogger } = await import('../logger.js')
const { Observability } = await import('../facade.js')
const { SEVERITY_NUMBER } = await import('../interfaces.js')

interface StoredLog {
  level: LogLevel
  message: string
  severityNumber?: number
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

beforeEach(() => {
  handOverMock.mockClear()
})

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('log severityNumber', () => {
  it('stamps OTel severity numbers on every level', async () => {
    const logs = await emitAndDrain((logger) => {
      logger.debug('d')
      logger.info('i')
      logger.warn('w')
      logger.error('e')
    })

    const byLevel = new Map(
      logs.map((record) => {
        return [record.level, record.severityNumber]
      }),
    )

    // OTel's fixed scale — these are not an internal ranking and must not be renumbered contiguously.
    expect(byLevel.get('DEBUG')).toBe(5)
    expect(byLevel.get('INFO')).toBe(9)
    expect(byLevel.get('WARN')).toBe(13)
    expect(byLevel.get('ERROR')).toBe(17)
  })

  it('never emits a log without a severity number', async () => {
    const logs = await emitAndDrain((logger) => {
      logger.info('plain')
      logger.error('boom', { dealId: 'D-1' })
    })

    expect(logs.length).toBeGreaterThan(0)
    for (const record of logs) {
      expect(record.severityNumber, `${record.level} log had no severityNumber`).toBeDefined()
    }
  })

  it('keeps the number consistent with the text level', async () => {
    const logs = await emitAndDrain((logger) => {
      logger.warn('careful')
    })

    // `level` is authoritative if these ever disagree; assert the relationship, not a hardcoded pair
    for (const record of logs) {
      expect(record.severityNumber).toBe(SEVERITY_NUMBER[record.level])
    }
  })

  it('orders severities so a numeric threshold selects error-or-worse', async () => {
    const logs = await emitAndDrain((logger) => {
      logger.info('fine')
      logger.error('bad')
    })

    const atLeastError = logs.filter((record) => {
      return (record.severityNumber ?? 0) >= SEVERITY_NUMBER.ERROR
    })

    // This is the query shape the lake gains: no `IN ('ERROR','FATAL')` string list to keep in sync.
    expect(
      atLeastError.map((record) => {
        return record.level
      }),
    ).toEqual(['ERROR'])
  })
})
