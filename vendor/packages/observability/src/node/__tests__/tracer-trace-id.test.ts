import { afterEach, describe, expect, it, vi } from 'vitest'

import { Observability } from '../facade.js'
import { installContextManager, withActiveSpan } from './otel-context.js'

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'

const SPAN_ID = '00f067aa0ba902b7'

const XRAY_ROOT = '1-5759e988-bd862e3fe1be46a994272793'

const W3C_TRACE = /^[0-9a-f]{32}$/

const OTEL_ROOT_TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  // restoreAllMocks does NOT undo stubGlobal, so a stubbed global would leak into later tests
  vi.unstubAllGlobals()
})

describe('w3CTracer.getRootTraceId', () => {
  it('adopts the inbound traceparent trace-id verbatim', () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    obs.tracer.adoptInboundTrace({ version: '00', traceId: TRACE_ID, spanId: SPAN_ID, flags: '01' })

    expect(obs.tracer.getRootTraceId()).toBe(TRACE_ID)
  })

  it('iGNORES the ambient X-Ray root — our identity no longer depends on X-Ray being enabled', () => {
    vi.stubEnv('_X_AMZN_TRACE_ID', `Root=${XRAY_ROOT};Parent=53995c3f42cd8ad8;Sampled=1`)
    vi.stubGlobal('awslambda', {
      InvokeStore: {
        getXRayTraceId: () => {
          return `Root=${XRAY_ROOT}`
        },
      },
    })

    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    expect(obs.tracer.getRootTraceId()).not.toBe('5759e988bd862e3fe1be46a994272793')
    expect(obs.tracer.getRootTraceId()).toMatch(W3C_TRACE)
  })

  it("takes the layer's active span trace id, ahead of any X-Ray value", () => {
    vi.stubEnv('_X_AMZN_TRACE_ID', `Root=${XRAY_ROOT}`)
    const uninstallContextManager = installContextManager()

    try {
      const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

      expect(
        withActiveSpan(OTEL_ROOT_TRACE_ID, 'b'.repeat(16), () => {
          return obs.tracer.getRootTraceId()
        }),
      ).toBe(OTEL_ROOT_TRACE_ID)
    } finally {
      uninstallContextManager()
    }
  })

  it('mints a valid 32-hex id, stable across calls, when there is no inbound and no X-Ray root', () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const first = obs.tracer.getRootTraceId()

    expect(first).toMatch(W3C_TRACE)
    expect(obs.tracer.getRootTraceId()).toBe(first)
    expect(obs.tracer.getRootTraceId()).toBe(first)
  })

  it('mints a FRESH id after resetMintedTraceId — warm-container invocations do not collide', () => {
    // a module-scoped W3CTracer survives warm containers; without a per-invocation reset invocations would collide
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    const invocation1 = obs.tracer.getRootTraceId()

    obs.tracer.resetMintedTraceId()
    const invocation2 = obs.tracer.getRootTraceId()

    expect(invocation1).toMatch(W3C_TRACE)
    expect(invocation2).toMatch(W3C_TRACE)
    expect(invocation2).not.toBe(invocation1)
    expect(obs.tracer.getRootTraceId()).toBe(invocation2)
  })

  it('mints a DIFFERENT id per W3CTracer instance', () => {
    const a = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })
    const b = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    expect(a.tracer.getRootTraceId()).not.toBe(b.tracer.getRootTraceId())
  })

  it('no longer adopts an inbound X-Amzn-Trace-Id — X-Ray is off our identity chain entirely', () => {
    const obs = new Observability({ serviceName: 'orders', namespace: 'acme', contextAllowList: [] })

    expect('adoptXrayRootTraceId' in obs.tracer).toBe(false)
    expect(obs.tracer.getRootTraceId()).toMatch(W3C_TRACE)
  })
})
