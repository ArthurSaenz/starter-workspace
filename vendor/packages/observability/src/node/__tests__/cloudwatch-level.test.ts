import { afterEach, describe, expect, it, vi } from 'vitest'

import { LOG_LEVEL_ENV, Observability } from '../facade.js'
import { useLayerExpected } from './layer-env.js'

const POWERTOOLS_LOG_LEVEL_ENV = 'POWERTOOLS_LOG_LEVEL'

afterEach(() => {
  vi.unstubAllEnvs()
})

/** Powertools splits levels across stdout and stderr; both are CloudWatch. */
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

const levelsWritten = (emit: (obs: Observability) => void): string[] => {
  const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

  return captureOutput(() => {
    emit(obs)
  }).map((line) => {
    return (JSON.parse(line) as { level?: string }).level ?? ''
  })
}

// OBS_LOG_LEVEL is the LAKE floor (DEBUG on every non-prod stage); CloudWatch keeps the level the
// pre-release `new Logger({ serviceName })` had — Powertools' own env, else INFO.
describe('cloudWatch level is independent of OBS_LOG_LEVEL', () => {
  useLayerExpected()

  it('keeps CloudWatch at INFO while the lake floor is DEBUG', () => {
    vi.stubEnv(LOG_LEVEL_ENV, 'DEBUG')

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const levels = captureOutput(() => {
      obs.logger.debug('lake only')
      obs.logger.createChild({ logLevel: 'DEBUG' }).debug('lake only, via a child')
      obs.logger.info('both')
    })

    expect(levels).toHaveLength(1)
    expect(levels[0]).toContain('"level":"INFO"')
    expect(obs.logger.buffer.drain()).toHaveLength(3)
  })

  it('still follows POWERTOOLS_LOG_LEVEL, as it did before the SDK', () => {
    vi.stubEnv(POWERTOOLS_LOG_LEVEL_ENV, 'DEBUG')

    expect(
      levelsWritten((obs) => {
        obs.logger.debug('debug')
      }),
    ).toEqual(['DEBUG'])
  })

  it('never lets a Powertools level above ERROR silence the paging line', () => {
    vi.stubEnv(POWERTOOLS_LOG_LEVEL_ENV, 'SILENT')

    expect(
      levelsWritten((obs) => {
        obs.logger.warn('quiet')
        obs.logger.error('boom')
        obs.logger.fatal('worse')
      }),
    ).toEqual(['ERROR', 'ERROR'])
  })
})
