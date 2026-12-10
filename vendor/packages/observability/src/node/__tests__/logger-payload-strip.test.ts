import { describe, expect, it, vi } from 'vitest'

import { ObservabilityBuffer } from '../buffer.js'
import type { StampedLog } from '../buffer.js'
import type { LogLevel } from '../interfaces.js'
import { BufferedLogger } from '../logger.js'
import { PowertoolsLoggerAdapter } from '../powertools-adapter.js'

const LEVELS = ['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const satisfies readonly LogLevel[]

const METHOD_BY_LEVEL = {
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
  FATAL: 'fatal',
} as const

const POWERTOOLS_METHOD_BY_LEVEL = {
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
  FATAL: 'error',
} as const

const powertoolsDouble = () => {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    critical: vi.fn(),
    getPersistentLogAttributes: vi.fn(() => {
      return {}
    }),
  }
}

// An empty deny-list on purpose: the strip must not depend on `payload` being a denied key.
const buildLogger = (powertools: ReturnType<typeof powertoolsDouble>, buffer: ObservabilityBuffer): BufferedLogger => {
  return new BufferedLogger(
    { serviceName: 'orders', logLevel: 'DEBUG', redactionDenyList: [] },
    buffer,
    powertools as never,
  )
}

const EXTRA = { data: { step: 1 }, payload: { response: { body: 'secret-ish', kind: 'text' } } } as const

describe('an author payload reaches neither sink', () => {
  describe.each(LEVELS)('%s', (level) => {
    const method = METHOD_BY_LEVEL[level]
    const powertoolsMethod = POWERTOOLS_METHOD_BY_LEVEL[level]

    it('buffer enabled: not in the lake record, not on the CloudWatch line', () => {
      const powertools = powertoolsDouble()
      const buffer = new ObservabilityBuffer()

      buildLogger(powertools, buffer)[method]('m', { ...EXTRA })

      const [record] = buffer.drain() as StampedLog[]

      expect(record).toBeDefined()
      expect(record).not.toHaveProperty('payload')
      expect(record?.context).toEqual({ data: { step: 1 } })
      expect(powertools[powertoolsMethod].mock.calls[0]?.[1]).not.toHaveProperty('payload')
      expect(powertools[powertoolsMethod].mock.calls[0]?.[1]).toMatchObject({ data: { step: 1 } })
    })

    it('buffer disabled: not on the CloudWatch line', () => {
      const powertools = powertoolsDouble()

      const buffer = new ObservabilityBuffer({
        isEnabled: () => {
          return false
        },
      })

      buildLogger(powertools, buffer)[method]('m', { ...EXTRA })

      expect(buffer.drain()).toEqual([])
      expect(powertools[powertoolsMethod].mock.calls[0]?.[1]).not.toHaveProperty('payload')
      expect(powertools[powertoolsMethod].mock.calls[0]?.[1]).toMatchObject({ data: { step: 1 } })
    })

    it('via PowertoolsLoggerAdapter: not on the CloudWatch line', () => {
      const powertools = powertoolsDouble()

      new PowertoolsLoggerAdapter({ serviceName: 'orders' }, powertools as never)[method]('m', { ...EXTRA })

      expect(powertools[powertoolsMethod].mock.calls[0]?.[1]).not.toHaveProperty('payload')
      expect(powertools[powertoolsMethod].mock.calls[0]?.[1]).toMatchObject({ data: { step: 1 } })
    })
  })

  it('keeps the FATAL lakeLevel marker and never calls critical', () => {
    const powertools = powertoolsDouble()

    buildLogger(powertools, new ObservabilityBuffer()).fatal('m', {
      payload: { response: { body: 'x', kind: 'text' } },
    })

    expect(powertools.error.mock.calls[0]).toEqual(['m', { lakeLevel: 'FATAL' }])
    expect(powertools.critical).not.toHaveBeenCalled()
  })

  it('keeps the one-argument line when payload was the only key', () => {
    const powertools = powertoolsDouble()

    new PowertoolsLoggerAdapter({ serviceName: 'orders' }, powertools as never).info('m', {
      payload: { response: { body: 'x', kind: 'text' } },
    })

    expect(powertools.info.mock.calls[0]).toEqual(['m'])
  })
})
