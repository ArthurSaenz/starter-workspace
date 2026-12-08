import { beforeEach, describe, expect, it, vi } from 'vitest'

const handOverMock = vi.fn(async (records: readonly unknown[]) => {
  return { accepted: records.length, rejected: 0, unreachable: false }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const { Observability } = await import('../facade.js')
const { BufferedLogger } = await import('../logger.js')
const { ObservabilityBuffer } = await import('../buffer.js')

const facade = (): InstanceType<typeof Observability> => {
  return new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
}

beforeEach(() => {
  handOverMock.mockClear()
})

describe('buffered logger level gating', () => {
  it('reports FATAL on an unmapped FATAL child, which is why a consumer maps the level before createChild', () => {
    const parent = new BufferedLogger({ serviceName: 'orders', logLevel: 'FATAL' }, new ObservabilityBuffer())

    // The buffered logger stores the unfloored level on the child. Gating is unaffected (see the clamp
    // below), but the reported level would differ from what the Powertools path can even accept.
    expect(parent.createChild({ logLevel: 'FATAL' }).getLevelName()).toBe('FATAL')
  })

  it('lets ERROR and FATAL through at any configured level', () => {
    const buffer = new ObservabilityBuffer()
    const logger = new BufferedLogger({ serviceName: 'orders', logLevel: 'FATAL' }, buffer)

    logger.warn('gated out')
    logger.error('clamped in')
    logger.fatal('clamped in')

    const levels = buffer.drain().map((record) => {
      return (record as { level?: string }).level
    })

    expect(levels).toEqual(['ERROR', 'FATAL'])
  })

  it('defaults a bare logger to DEBUG and the facade logger to INFO', () => {
    const bare = new BufferedLogger({ serviceName: 'orders' }, new ObservabilityBuffer())

    expect(bare.getLevelName()).toBe('DEBUG')
    expect(facade().logger.getLevelName()).toBe('INFO')
  })

  it('allow-lists `context` on both a bare logger and the facade logger', async () => {
    const bareBuffer = new ObservabilityBuffer()
    const bare = new BufferedLogger({ serviceName: 'orders', logLevel: 'INFO' }, bareBuffer)

    bare.info('bare', { customerNote: 'call me' })

    const bareContext = (bareBuffer.drain()[0] as { context?: { customerNote?: unknown } }).context

    // Deny-by-default allow-list: a key that is not named does not reach the lake.
    expect(bareContext?.customerNote).toBeUndefined()

    const obs = facade()

    obs.logger.info('facade', { customerNote: 'call me' })
    await obs.flush()

    const batch = (handOverMock.mock.calls.at(-1)?.[0] ?? []) as {
      level?: string
      context?: { customerNote?: unknown }
    }[]

    const record = batch.find((entry) => {
      return entry.level === 'INFO'
    })

    expect(record?.context?.customerNote).toBeUndefined()
  })

  it('keeps the allow-listed business identifiers in `context`, top level only', () => {
    const buffer = new ObservabilityBuffer()
    const ids = { orderId: '6750a1b2c3d4e5f601234567', packageId: 'PKG-42', paxFileId: '881234', dealId: 'D-1' }

    const logger = new BufferedLogger(
      { serviceName: 'orders', logLevel: 'INFO', redactionAllowList: Object.keys(ids) },
      buffer,
    )

    logger.info('order placed', { ...ids, order: { orderId: 'nested' } })

    const context = (buffer.drain()[0] as { context?: { order?: unknown } }).context

    expect(context).toMatchObject(ids)
    expect(context?.order).toBeUndefined()
  })
})
