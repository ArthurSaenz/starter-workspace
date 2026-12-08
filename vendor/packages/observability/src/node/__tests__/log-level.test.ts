import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { captureStderr } from './capture-stderr.js'
import { useLayerExpected } from './layer-env.js'

const handOverMock = vi.fn(async (records: readonly unknown[]) => {
  return { accepted: records.length, rejected: 0, unreachable: false }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const { Observability, LOG_LEVEL_ENV } = await import('../facade.js')
const { BufferedLogger } = await import('../logger.js')
const { ObservabilityBuffer } = await import('../buffer.js')
const { Logger: PowertoolsLogger } = await import('@aws-lambda-powertools/logger')

interface StoredLog {
  level?: string
  message?: string
}

/** Same drain trick as `log-severity.test.ts`: `flush` hands over the whole shared buffer. */
const emitAndDrain = async (
  obs: InstanceType<typeof Observability>,
  emit: (logger: InstanceType<typeof Observability>['logger']) => void,
): Promise<StoredLog[]> => {
  emit(obs.logger)
  await obs.flush()

  const batch = handOverMock.mock.calls.at(-1)?.[0] ?? []

  return (batch as StoredLog[]).filter((record) => {
    return 'level' in record
  })
}

// asserted through an INJECTED Powertools double — Powertools writes to stderr directly, so spying
// stdout observes nothing.
const powertoolsSpy = (): { error: ReturnType<typeof vi.fn> } => {
  return {
    error: vi.fn(),
    getPersistentLogAttributes: vi.fn(() => {
      return {}
    }),
    createChild: vi.fn(),
  } as never
}

beforeEach(() => {
  handOverMock.mockClear()
  delete process.env[LOG_LEVEL_ENV]
})

afterEach(() => {
  delete process.env[LOG_LEVEL_ENV]
})

describe('oBS_LOG_LEVEL — facade default and override', () => {
  useLayerExpected()

  it('defaults to INFO when unset: debug is suppressed, info is kept', async () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const logs = await emitAndDrain(obs, (logger) => {
      logger.debug('too quiet to keep')
      logger.info('kept by default')
    })

    const levels = logs.map((record) => {
      return record.level
    })

    expect(levels).not.toContain('DEBUG')
    expect(levels).toContain('INFO')
  })

  it('oBS_LOG_LEVEL=DEBUG lowers the floor so debug records are kept', async () => {
    process.env[LOG_LEVEL_ENV] = 'DEBUG'

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const logs = await emitAndDrain(obs, (logger) => {
      logger.debug('now kept')
    })

    expect(
      logs.map((record) => {
        return record.level
      }),
    ).toContain('DEBUG')
  })

  it('an unrecognized OBS_LOG_LEVEL falls back to INFO', async () => {
    process.env[LOG_LEVEL_ENV] = 'VERBOSE'

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const logs = await emitAndDrain(obs, (logger) => {
      logger.debug('still too quiet')
      logger.info('still kept')
    })

    const levels = logs.map((record) => {
      return record.level
    })

    expect(levels).not.toContain('DEBUG')
    expect(levels).toContain('INFO')
  })
})

describe('oBS_LOG_LEVEL — ERROR/FATAL clamp (prod paging must survive any configured level)', () => {
  useLayerExpected()

  it('a configured level of FATAL still writes error() to CloudWatch', () => {
    const powertools = powertoolsSpy()

    const logger = new BufferedLogger(
      { serviceName: 'orders', logLevel: 'FATAL', redactionDenyList: [] },
      new ObservabilityBuffer(),
      powertools as never,
    )

    logger.error('boom')

    // Without the clamp in logger.ts, a FATAL-only threshold gates `.error()` out before it is written —
    // silently killing the prod `?ERROR` CloudWatch paging path.
    expect(powertools.error).toHaveBeenCalledTimes(1)
    expect(powertools.error).toHaveBeenCalledWith('boom')
  })

  it('a configured level of FATAL still writes fatal() to CloudWatch via error()', () => {
    const powertools = powertoolsSpy()

    const logger = new BufferedLogger(
      { serviceName: 'orders', logLevel: 'FATAL', redactionDenyList: [] },
      new ObservabilityBuffer(),
      powertools as never,
    )

    logger.fatal('worse')

    expect(powertools.error).toHaveBeenCalledTimes(1)
    expect(powertools.error.mock.calls[0]?.[1]).toMatchObject({ lakeLevel: 'FATAL' })
  })

  it('a FATAL-only threshold still suppresses WARN and below', () => {
    const powertools = powertoolsSpy()
    const buffer = new ObservabilityBuffer()

    const logger = new BufferedLogger(
      { serviceName: 'orders', logLevel: 'FATAL', redactionDenyList: [] },
      buffer,
      powertools as never,
    )

    logger.debug('quiet')
    logger.info('quiet')
    logger.warn('quiet')

    expect(powertools.error).not.toHaveBeenCalled()
    expect(buffer.drain()).toHaveLength(0)
  })
})

/**
 * The prod `?ERROR` CloudWatch subscription filter pages off this line. Asserted on the REAL emitted line,
 * at every configured level and with the layer attached, because the clamp that keeps ERROR/FATAL above
 * the gate is what makes this hold.
 */
describe('the ERROR/FATAL CloudWatch line survives every configured level', () => {
  useLayerExpected()

  const configuredLevels = ['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const

  for (const configured of configuredLevels) {
    it(`writes error() once with the literal ERROR token when configured at ${configured}`, () => {
      const logger = new BufferedLogger(
        { serviceName: 'orders', logLevel: configured, redactionDenyList: [] },
        new ObservabilityBuffer(),
        new PowertoolsLogger({ serviceName: 'orders', logLevel: 'ERROR' }),
      )

      const lines = captureStderr(() => {
        logger.error('boom')
      })

      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('ERROR')
      expect(lines[0]).not.toContain('lakeLevel')
    })

    it(`writes fatal() once with the literal ERROR token when configured at ${configured}`, () => {
      const logger = new BufferedLogger(
        { serviceName: 'orders', logLevel: configured, redactionDenyList: [] },
        new ObservabilityBuffer(),
        new PowertoolsLogger({ serviceName: 'orders', logLevel: 'ERROR' }),
      )

      const lines = captureStderr(() => {
        logger.fatal('worse')
      })

      expect(lines).toHaveLength(1)
      // FATAL rides out on `.error()` on purpose: a `"level":"CRITICAL"` line carries no ERROR token
      // and would be the one severity that never pages.
      expect(lines[0]).toContain('ERROR')
      expect(lines[0]).toContain('"lakeLevel":"FATAL"')
      expect(lines[0]).not.toContain('CRITICAL')
    })
  }
})
