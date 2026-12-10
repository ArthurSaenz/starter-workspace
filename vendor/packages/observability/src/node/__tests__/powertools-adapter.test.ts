import { Logger as PowertoolsLogger } from '@aws-lambda-powertools/logger'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PowertoolsLoggerAdapter } from '../powertools-adapter.js'
import { captureStderr } from './capture-stderr.js'

/**
 * A vendor double. `critical` is present ON PURPOSE so "the adapter never calls it" is an assertion
 * about behaviour rather than about a method that happens not to exist on the stub.
 */
const vendorSpy = () => {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    critical: vi.fn(),
    appendKeys: vi.fn(),
    resetKeys: vi.fn(),
    addContext: vi.fn(),
    createChild: vi.fn(),
    getLevelName: vi.fn(() => {
      return 'INFO'
    }),
  }
}

const adapterOver = (vendor: ReturnType<typeof vendorSpy>): PowertoolsLoggerAdapter => {
  return new PowertoolsLoggerAdapter({ serviceName: 'orders' }, vendor as never)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('powertoolsLoggerAdapter — verbatim delegation', () => {
  it('forwards a message with no extra as a single argument', () => {
    const vendor = vendorSpy()

    adapterOver(vendor).debug('plain')

    // NOT `debug('plain', undefined)`: the vendor parameter is a rest tuple, so an explicit
    // `undefined` is not a legal argument and would change the emitted line.
    expect(vendor.debug.mock.calls[0]).toEqual(['plain'])
  })

  it('forwards a message with extra as two arguments', () => {
    const vendor = vendorSpy()

    adapterOver(vendor).info('with extra', { orderId: '7' } as never)

    expect(vendor.info.mock.calls[0]).toEqual(['with extra', { orderId: '7' }])
  })

  it('routes warn and error to their own vendor methods', () => {
    const vendor = vendorSpy()
    const adapter = adapterOver(vendor)

    adapter.warn('w')
    adapter.error('e')

    expect(vendor.warn).toHaveBeenCalledTimes(1)
    expect(vendor.error).toHaveBeenCalledTimes(1)
  })

  it('delegates appendKeys, resetKeys and addContext', () => {
    const vendor = vendorSpy()
    const adapter = adapterOver(vendor)

    adapter.appendKeys({ functionName: 'getDeals' })
    adapter.resetKeys()
    adapter.addContext({ awsRequestId: 'r-1' })

    expect(vendor.appendKeys).toHaveBeenCalledWith({ functionName: 'getDeals' })
    expect(vendor.resetKeys).toHaveBeenCalledTimes(1)
    expect(vendor.addContext).toHaveBeenCalledWith({ awsRequestId: 'r-1' })
  })

  it('returns the vendor level name unchanged — no narrowing', () => {
    const vendor = vendorSpy()

    // CRITICAL and SILENT are vendor levels with no counterpart on the buffered ladder; `LogLevelName`
    // is the union that covers both, so neither is rewritten on the way out.
    vendor.getLevelName.mockReturnValue('CRITICAL')

    expect(adapterOver(vendor).getLevelName()).toBe('CRITICAL')
  })
})

describe('powertoolsLoggerAdapter — fatal must page', () => {
  it('routes fatal through error, never critical', () => {
    const vendor = vendorSpy()

    adapterOver(vendor).fatal('worse')

    expect(vendor.critical).not.toHaveBeenCalled()
    expect(vendor.error).toHaveBeenCalledTimes(1)
    expect(vendor.error.mock.calls[0]?.[1]).toMatchObject({ lakeLevel: 'FATAL' })
  })

  it('keeps the caller extra alongside the severity', () => {
    const vendor = vendorSpy()

    adapterOver(vendor).fatal('worse', { orderId: '7' } as never)

    expect(vendor.error.mock.calls[0]?.[1]).toEqual({ orderId: '7', lakeLevel: 'FATAL' })
  })

  it('a caller-supplied lakeLevel cannot override the true severity', () => {
    const vendor = vendorSpy()

    adapterOver(vendor).fatal('worse', { lakeLevel: 'INFO' } as never)

    // This is the case the spread ORDER exists for: severity last. With `{ lakeLevel: 'FATAL', ...extra }`
    // the caller would silently mislabel the record in the 180-day lake.
    expect(vendor.error.mock.calls[0]?.[1]).toMatchObject({ lakeLevel: 'FATAL' })
  })

  it('emits a real line carrying the literal ERROR token the prod filter matches', () => {
    const adapter = new PowertoolsLoggerAdapter(
      { serviceName: 'orders' },
      new PowertoolsLogger({ serviceName: 'orders' }),
    )

    const lines = captureStderr(() => {
      adapter.fatal('worse', { lakeLevel: 'INFO' } as never)
    })

    expect(lines).toHaveLength(1)
    // The prod CloudWatch subscription filter is the literal `?ERROR` (`logs_alarms.tf`). A
    // `"level":"CRITICAL"` line would make FATAL the one severity that never pages.
    expect(lines[0]).toContain('ERROR')
    expect(lines[0]).toContain('"lakeLevel":"FATAL"')
    expect(lines[0]).not.toContain('CRITICAL')
  })
})

describe('powertoolsLoggerAdapter — createChild', () => {
  it('passes an explicit level through and wraps the child in an adapter', () => {
    const vendor = vendorSpy()
    const childVendor = vendorSpy()

    vendor.createChild.mockReturnValue(childVendor)

    const child = adapterOver(vendor).createChild({ logLevel: 'WARN' })

    expect(vendor.createChild).toHaveBeenCalledWith({ logLevel: 'WARN' })
    expect(child).toBeInstanceOf(PowertoolsLoggerAdapter)

    child.warn('from the child')

    expect(childVendor.warn).toHaveBeenCalledTimes(1)
  })

  it('calls the vendor with NO argument when no level is given', () => {
    const vendor = vendorSpy()

    vendor.createChild.mockReturnValue(vendorSpy())

    adapterOver(vendor).createChild()

    // `exactOptionalPropertyTypes` rejects `{ logLevel: undefined }`, and an empty object is not the
    // same call as no argument at all.
    expect(vendor.createChild.mock.calls[0]).toEqual([])
  })

  it('gives the child a working fatal — the vendor child has none', () => {
    const vendor = vendorSpy()
    const childVendor = vendorSpy()

    vendor.createChild.mockReturnValue(childVendor)

    adapterOver(vendor).createChild({ logLevel: 'ERROR' }).fatal('worse')

    expect(childVendor.critical).not.toHaveBeenCalled()
    expect(childVendor.error.mock.calls[0]?.[1]).toMatchObject({ lakeLevel: 'FATAL' })
  })
})
