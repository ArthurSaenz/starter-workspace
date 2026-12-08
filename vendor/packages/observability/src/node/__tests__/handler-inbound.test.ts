import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Observability } from '../facade.js'
import { withObservability } from '../handler.js'
import { SLOW_SPAN_CAP_ENV, SLOW_SPAN_MS_ENV, SPAN_BUDGET_ENV, admitSpan } from '../span-budget.js'
import { useLayerExpected } from './layer-env.js'
import { clearSpanBudget, fakeSpan } from './otel-context.js'

// vi.hoisted: vi.mock's factory is lifted above imports, so a plain const would still be in its TDZ
const { handOverMock } = vi.hoisted(() => {
  return {
    handOverMock: vi.fn(async (records: readonly unknown[]) => {
      return { accepted: records.length, rejected: 0, unreachable: false }
    }),
  }
})

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

const CARRIER_METRIC = 'observability.inbound.trace_carrier'
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
const XRAY_ROOT = 'Root=1-5759e988-bd862e3fe1be46a994272793'
const XRAY_PARENT = 'Parent=53995c3f42cd8ad8'
const XRAY_FULL = `${XRAY_ROOT};${XRAY_PARENT};Sampled=1`
const BUDGET = 2

interface CarrierRecord {
  name?: string
  value?: number[]
  unit?: string
  dimensions?: Record<string, unknown>
  [key: string]: unknown
}

const carrierRecords = (): CarrierRecord[] => {
  return handOverMock.mock.calls
    .flatMap((call) => {
      return call[0] as CarrierRecord[]
    })
    .filter((record) => {
      return record.name === CARRIER_METRIC
    })
}

const invokeWith = async (event: unknown): Promise<void> => {
  const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

  const wrapped = withObservability(obs)(async () => {
    return 'ok'
  })

  await wrapped(event as never, {} as never)
}

beforeEach(() => {
  handOverMock.mockClear()
  clearSpanBudget()
  vi.stubEnv('_X_AMZN_TRACE_ID', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  clearSpanBudget()
})

// The lake records exist only where the extension is attached; off-gate the SDK buffers nothing.
useLayerExpected()

describe('withObservability per-invocation resets', () => {
  it('gives the second of two sequential invocations a full span budget', async () => {
    vi.stubEnv(SPAN_BUDGET_ENV, String(BUDGET))
    vi.stubEnv(SLOW_SPAN_MS_ENV, '500')
    vi.stubEnv(SLOW_SPAN_CAP_ENV, '1')

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const admitted: boolean[][] = []

    const wrapped = withObservability(obs)(async () => {
      admitted.push(
        Array.from({ length: BUDGET + 1 }, () => {
          return admitSpan(fakeSpan() as never)
        }),
      )

      return 'ok'
    })

    await wrapped({ headers: {} } as never, {} as never)
    await wrapped({ headers: {} } as never, {} as never)

    expect(admitted).toEqual([
      [true, true, false],
      [true, true, false],
    ])
  })

  it('runs both resets when reading the headers throws', async () => {
    vi.stubEnv(SPAN_BUDGET_ENV, String(BUDGET))

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const hostileEvent = {
      get headers(): never {
        throw new Error('hostile event')
      },
    }

    const ids: string[] = []
    const admitted: boolean[] = []

    const wrapped = withObservability(obs)(async () => {
      ids.push(obs.tracer.getRootTraceId())
      admitted.push(admitSpan(fakeSpan() as never), admitSpan(fakeSpan() as never))

      return 'ok'
    })

    const resetMint = vi.spyOn(obs.tracer, 'resetMintedTraceId')

    await wrapped({ headers: {} } as never, {} as never)
    await expect(wrapped(hostileEvent as never, {} as never)).resolves.toBe('ok')

    expect(resetMint).toHaveBeenCalledTimes(2)
    expect(ids[1]).not.toBe(ids[0])
    expect(admitted).toEqual([true, true, true, true])
  })
})

describe('inbound trace-carrier probe', () => {
  it.each([
    ['traceparent', { traceparent: TRACEPARENT }],
    ['xray', { 'X-Amzn-Trace-Id': XRAY_FULL }],
    ['both', { traceparent: TRACEPARENT, 'x-amzn-trace-id': XRAY_FULL }],
    ['xray', { 'x-amzn-trace-id': `${XRAY_ROOT};${XRAY_PARENT};Sampled=0` }],
  ])('reports %s with dimensions exactly { carrier }', async (carrier, headers) => {
    await invokeWith({ headers })

    const records = carrierRecords()

    expect(records).toHaveLength(1)
    expect(records[0]?.value).toEqual([1])
    expect(records[0]?.unit).toBe('1')
    expect(records[0]?.dimensions).toEqual({ carrier })
  })

  it.each([
    ['no headers', {}],
    ['an API-Gateway Root-only header', { 'x-amzn-trace-id': XRAY_ROOT }],
    ['an X-Ray header without Parent', { 'x-amzn-trace-id': `${XRAY_ROOT};Sampled=1` }],
    ['an X-Ray header without Sampled', { 'x-amzn-trace-id': `${XRAY_ROOT};${XRAY_PARENT}` }],
    ['an X-Ray header without Root', { 'x-amzn-trace-id': `${XRAY_PARENT};Sampled=1` }],
    ['an X-Ray header with Sampled=?', { 'x-amzn-trace-id': `${XRAY_ROOT};${XRAY_PARENT};Sampled=?` }],
    ['a malformed Root', { 'x-amzn-trace-id': `Root=1-5759e98-bd862e3fe1be46a994272793;${XRAY_PARENT};Sampled=1` }],
    ['a malformed traceparent', { traceparent: '00-zz-00f067aa0ba902b7-01' }],
  ])('emits nothing for %s', async (_label, headers) => {
    await invokeWith({ headers })

    expect(carrierRecords()).toEqual([])
  })

  it('emits nothing for a non-HTTP event', async () => {
    await invokeWith({ Records: [] })

    expect(carrierRecords()).toEqual([])
  })

  it('never writes a header value into the record', async () => {
    await invokeWith({ headers: { traceparent: TRACEPARENT, 'x-amzn-trace-id': XRAY_FULL } })

    const serialized = JSON.stringify(carrierRecords())

    expect(serialized).not.toContain('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(serialized).not.toContain('5759e988')
  })
})
