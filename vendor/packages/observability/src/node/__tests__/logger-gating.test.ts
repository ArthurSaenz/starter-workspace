import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useLayerExpected } from './layer-env.js'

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
  return new Observability({ serviceName: 'orders', namespace: 'acme' })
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

  it('folds top-level business identifiers into `context.data` beside the nested ones', () => {
    const buffer = new ObservabilityBuffer()
    const ids = { orderId: '6750a1b2c3d4e5f601234567', packageId: 'PKG-42', paxFileId: '881234', dealId: 'D-1' }

    const logger = new BufferedLogger({ serviceName: 'orders', logLevel: 'INFO' }, buffer)

    logger.info('order placed', { ...ids, order: { orderId: 'nested' } } as never)

    const context = (buffer.drain()[0] as { context?: { data?: unknown } }).context

    expect(context).toEqual({ data: { ...ids, order: { orderId: 'nested' } } })
  })
})

describe('context shape on a bare logger and the facade logger', () => {
  // Without the layer the facade buffers nothing, and an assertion on its batch would pass vacuously.
  useLayerExpected()

  it('shapes `context` the same way on a bare logger and the facade logger', async () => {
    const bareBuffer = new ObservabilityBuffer()
    const bare = new BufferedLogger({ serviceName: 'orders', logLevel: 'INFO' }, bareBuffer)

    bare.info('bare', { customerNote: 'call me', passengerName: 'Dana' } as never)

    const bareContext = (bareBuffer.drain()[0] as { context?: unknown }).context

    // A key off the closed shape is never a top-level column: it folds into `data`, under the deny-list.
    expect(bareContext).toEqual({ data: { customerNote: 'call me', passengerName: '[denied]' } })

    const obs = facade()

    obs.logger.info('facade', { customerNote: 'call me', passengerName: 'Dana' } as never)
    await obs.flush()

    const batch = (handOverMock.mock.calls.at(-1)?.[0] ?? []) as {
      level?: string
      context?: unknown
    }[]

    const record = batch.find((entry) => {
      return entry.level === 'INFO'
    })

    expect(record?.context).toEqual(bareContext)
  })
})
