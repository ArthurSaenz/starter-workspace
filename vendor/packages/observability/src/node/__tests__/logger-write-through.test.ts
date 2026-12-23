import process from 'node:process'
import { describe, expect, it, vi } from 'vitest'

import { ObservabilityBuffer } from '../buffer.js'
import type { StampedLog } from '../buffer.js'
import type { LogLevel } from '../interfaces.js'
import { handOverRecords } from '../local-transport.js'
import { BufferedLogger } from '../logger.js'
import { useLayerExpected } from './layer-env.js'

interface PowertoolsDouble {
  debug: ReturnType<typeof vi.fn>
  info: ReturnType<typeof vi.fn>
  warn: ReturnType<typeof vi.fn>
  error: ReturnType<typeof vi.fn>
  getPersistentLogAttributes: ReturnType<typeof vi.fn>
  createChild: ReturnType<typeof vi.fn>
}

const powertoolsDouble = (): PowertoolsDouble => {
  const double: PowertoolsDouble = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    getPersistentLogAttributes: vi.fn(() => {
      return {}
    }),
    createChild: vi.fn(() => {
      return double
    }),
  }

  return double
}

const buildLogger = (
  logLevel: LogLevel,
  powertools: PowertoolsDouble,
  buffer = new ObservabilityBuffer(),
): BufferedLogger => {
  return new BufferedLogger({ serviceName: 'orders', logLevel, redactionDenyList: [] }, buffer, powertools as never)
}

/** Powertools splits levels across stdout and stderr, so both are captured. */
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

describe('lG-1 off-gate (no layer): every record is written through Powertools at its own level', () => {
  it('writes debug/info/warn/error with the caller extra, and still buffers each record', () => {
    const powertools = powertoolsDouble()
    const buffer = new ObservabilityBuffer()
    const logger = buildLogger('DEBUG', powertools, buffer)

    logger.debug('d', { step: 1 } as never)
    logger.info('i', { dealId: 'D-1' } as never)
    logger.warn('w')
    logger.error('e', { error: new Error('boom') })

    expect(powertools.debug).toHaveBeenCalledWith('d', { step: 1 })
    expect(powertools.info).toHaveBeenCalledWith('i', { dealId: 'D-1' })
    expect(powertools.warn).toHaveBeenCalledWith('w')
    expect(powertools.error).toHaveBeenCalledTimes(1)

    expect(powertools.error.mock.calls[0]?.[1]).toEqual({
      error: { name: 'Error', message: 'boom', stack: expect.any(String) },
    })

    expect(buffer.drain()).toHaveLength(4)
  })

  // The configured level is the LAKE floor; CloudWatch is filtered by the Powertools instance's own level.
  it('applies the configured floor to the lake only — every line still reaches Powertools', () => {
    const powertools = powertoolsDouble()
    const buffer = new ObservabilityBuffer()
    const logger = buildLogger('WARN', powertools, buffer)

    logger.debug('d')
    logger.info('i')
    logger.warn('w')

    expect(powertools.debug).toHaveBeenCalledTimes(1)
    expect(powertools.info).toHaveBeenCalledTimes(1)
    expect(powertools.warn).toHaveBeenCalledTimes(1)
    expect(buffer.drain()).toHaveLength(1)
  })

  it('routes FATAL through error() with lakeLevel, once — no second line', () => {
    const powertools = powertoolsDouble()
    const logger = buildLogger('INFO', powertools)

    logger.fatal('worse', { code: 7 } as never)

    expect(powertools.error).toHaveBeenCalledTimes(1)
    expect(powertools.error).toHaveBeenCalledWith('worse', { code: 7, lakeLevel: 'FATAL' })
  })

  it('reaches the real output stream at INFO through the real Powertools logger', () => {
    const logger = new BufferedLogger(
      { serviceName: 'orders', logLevel: 'INFO', redactionDenyList: [] },
      new ObservabilityBuffer(),
    )

    const lines = captureOutput(() => {
      logger.debug('hidden')
      logger.info('Request start', { dealId: 'D-1' } as never)
      logger.error('boom')
    })

    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('"level":"INFO"')
    expect(lines[0]).toContain('"dealId":"D-1"')
    expect(lines[1]).toContain('"level":"ERROR"')
  })

  it('a no-arg child inherits the parent level and writes through too', () => {
    const logger = new BufferedLogger(
      { serviceName: 'orders', logLevel: 'INFO', redactionDenyList: [] },
      new ObservabilityBuffer(),
    )

    const child = logger.createChild()

    const lines = captureOutput(() => {
      child.debug('hidden')
      child.info('from a repository')
    })

    expect(child.getLevelName()).toBe('INFO')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('from a repository')
  })

  // the domain base class passes the parent's LAKE level; honouring it would put CloudWatch back on OBS_LOG_LEVEL.
  it('a child keeps the parent CloudWatch level whatever lake level it is given', () => {
    const logger = new BufferedLogger(
      { serviceName: 'orders', logLevel: 'DEBUG', redactionDenyList: [] },
      new ObservabilityBuffer(),
    )

    const child = logger.createChild({ logLevel: 'DEBUG' })

    const lines = captureOutput(() => {
      child.debug('below the CloudWatch level')
      child.info('kept')
    })

    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"level":"INFO"')
  })
})

describe('lG-1 layer attached: CloudWatch output is identical to the off-gate mode', () => {
  useLayerExpected()

  it('writes every level at its own level, ERROR exactly once, and still buffers each record', () => {
    const powertools = powertoolsDouble()
    const buffer = new ObservabilityBuffer()
    const logger = buildLogger('DEBUG', powertools, buffer)

    logger.debug('d', { step: 1 } as never)
    logger.info('i')
    logger.warn('w')
    logger.error('e')

    expect(powertools.debug).toHaveBeenCalledWith('d', { step: 1 })
    expect(powertools.info).toHaveBeenCalledWith('i')
    expect(powertools.warn).toHaveBeenCalledWith('w')
    expect(powertools.error).toHaveBeenCalledTimes(1)
    expect(powertools.error).toHaveBeenCalledWith('e')
    expect(buffer.drain()).toHaveLength(4)
  })

  it('routes FATAL through error() with lakeLevel, once', () => {
    const powertools = powertoolsDouble()
    const logger = buildLogger('DEBUG', powertools)

    logger.fatal('worse', { code: 7 } as never)

    expect(powertools.error).toHaveBeenCalledTimes(1)
    expect(powertools.error).toHaveBeenCalledWith('worse', { code: 7, lakeLevel: 'FATAL' })
  })

  it('children write through too', () => {
    const powertools = powertoolsDouble()
    const child = buildLogger('DEBUG', powertools).createChild()

    child.info('i')
    child.error('e')

    expect(powertools.info).toHaveBeenCalledTimes(1)
    expect(powertools.error).toHaveBeenCalledTimes(1)
  })

  it('still writes the line when the record build throws on a hostile extra', () => {
    const powertools = powertoolsDouble()
    const buffer = new ObservabilityBuffer()
    const logger = buildLogger('DEBUG', powertools, buffer)

    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('ownKeys trap')
        },
      },
    )

    // Real Powertools chokes on the same Proxy the record build did.
    powertools.error.mockImplementationOnce(() => {
      throw new Error('powertools choked')
    })

    expect(() => {
      logger.error('payment failed', hostile)
    }).not.toThrow()

    // `mock.calls.at(-1)` rather than a call matcher, which would itself walk the Proxy and throw.
    expect(powertools.error.mock.calls.at(-1)).toEqual(['payment failed'])
    expect(buffer.drain()).toHaveLength(0)
  })
})

describe('lV-1 createChild keeps serviceVersion', () => {
  it('stamps the parent serviceVersion on child and grandchild records', () => {
    const buffer = new ObservabilityBuffer()

    const parent = new BufferedLogger(
      { serviceName: 'orders', serviceVersion: 'abc123', redactionDenyList: [] },
      buffer,
      powertoolsDouble() as never,
    )

    parent.createChild().info('child')
    parent.createChild({ logLevel: 'INFO' }).createChild().info('grandchild')

    const versions = (buffer.drain() as StampedLog[]).map((record) => {
      return record.serviceVersion
    })

    expect(versions).toEqual(['abc123', 'abc123'])
  })
})

describe('rL-1 the logger never throws into the handler', () => {
  useLayerExpected()

  const drainOne = (emit: (logger: BufferedLogger) => void): StampedLog | undefined => {
    const buffer = new ObservabilityBuffer()
    const logger = buildLogger('DEBUG', powertoolsDouble(), buffer)

    expect(() => {
      emit(logger)
    }).not.toThrow()

    return buffer.drain()[0] as StampedLog | undefined
  }

  it('stringifies a cyclic cause', () => {
    const cause: { id: number; self?: unknown } = { id: 1 }

    cause.self = cause

    const record = drainOne((logger) => {
      logger.error('failed', { error: new Error('outer', { cause }) })
    })

    expect(record?.error?.cause).toBe('{"id":1,"self":"[cycle]"}')
  })

  it('stringifies a BigInt cause', () => {
    const record = drainOne((logger) => {
      logger.error('failed', { error: new Error('outer', { cause: { amount: 10n } }) })
    })

    expect(record?.error?.cause).toBe('{"amount":"10"}')
  })

  it('keeps an error whose message has no usable toString', () => {
    const record = drainOne((logger) => {
      logger.error('failed', { error: { message: Object.create(null) as object } })
    })

    expect(record?.error?.message).toBe('[unserializable]')
  })

  it('keeps an error whose getters throw', () => {
    const hostile = new Error('x')

    Object.defineProperty(hostile, 'message', {
      get: () => {
        throw new Error('getter blew up')
      },
    })

    const record = drainOne((logger) => {
      logger.error('failed', { error: hostile })
    })

    expect(record?.message).toBe('failed')
    expect(record?.error?.message).toBe('[unserializable]')
  })

  it('turns a BigInt context leaf into a string the handover can serialize', () => {
    const buffer = new ObservabilityBuffer()

    const logger = new BufferedLogger({ serviceName: 'orders' }, buffer, powertoolsDouble() as never)

    logger.info('paid', { data: { amount: 10n } })

    const [record] = buffer.drain()

    expect((record as StampedLog).context).toEqual({ data: { amount: '10' } })

    expect(() => {
      return JSON.stringify(record)
    }).not.toThrow()
  })

  it('still writes the line when the extra itself is hostile', () => {
    const powertools = powertoolsDouble()
    const logger = buildLogger('DEBUG', powertools)

    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('ownKeys trap')
        },
      },
    )

    powertools.info.mockImplementationOnce(() => {
      throw new Error('powertools choked')
    })

    expect(() => {
      logger.info('m', hostile)
    }).not.toThrow()

    expect(powertools.info).toHaveBeenLastCalledWith('m')
  })

  it('resolves a handover of an unserializable batch as rejected instead of rejecting', async () => {
    const records = [{ leaf: 1n }] as never

    await expect(handOverRecords(records)).resolves.toEqual({ accepted: 0, rejected: 1, unreachable: false })
  })
})
