import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Metric } from 'web-vitals'

type VitalHandler = (metric: Metric) => void

// Map (not a Record) sidesteps the eslint dot-notation vs TS noPropertyAccessFromIndexSignature fight
const handlers = new Map<string, VitalHandler>()
const subscriptions = vi.fn()

const register = (name: string) => {
  return (handler: VitalHandler) => {
    subscriptions(name)
    handlers.set(name, handler)
  }
}

vi.mock('web-vitals', () => {
  return {
    onCLS: register('CLS'),
    onINP: register('INP'),
    onLCP: register('LCP'),
    onFCP: register('FCP'),
    onTTFB: register('TTFB'),
  }
})

const REGISTRY_KEY = Symbol.for('observability/web/vitals')

const metricOf = (value: number): Metric => {
  return { value } as Metric
}

describe('installWebVitals', () => {
  const metric = vi.fn()

  beforeEach(() => {
    metric.mockClear()
    subscriptions.mockClear()
    handlers.clear()
    delete (globalThis as Record<symbol, unknown>)[REGISTRY_KEY]
  })

  afterEach(() => {
    vi.resetModules()
  })

  it('subscribes to all five web vitals', async () => {
    const { installWebVitals } = await import('../vitals.js')

    installWebVitals({ metric })

    expect([...handlers.keys()].sort()).toEqual(['CLS', 'FCP', 'INP', 'LCP', 'TTFB'])
  })

  it('reports CLS as unitless None and the timing vitals as Milliseconds', async () => {
    const { installWebVitals } = await import('../vitals.js')

    installWebVitals({ metric })
    handlers.get('CLS')?.(metricOf(0.12))
    handlers.get('LCP')?.(metricOf(2140))

    // UCUM units (OTel requires UCUM); histogram because a vital is one sample per page-view
    expect(metric).toHaveBeenCalledWith('web_vital.cls', '1', 'histogram', 0.12)
    expect(metric).toHaveBeenCalledWith('web_vital.lcp', 'ms', 'histogram', 2140)
  })

  it('subscribes once per page and routes to the latest SDK on re-init, even from a second module copy', async () => {
    const first = await import('../vitals.js')
    const previous = vi.fn()

    const teardownPrevious = first.installWebVitals({ metric: previous })

    teardownPrevious()
    vi.resetModules()
    const second = await import('../vitals.js')

    second.installWebVitals({ metric })
    handlers.get('INP')?.(metricOf(180))

    expect(subscriptions).toHaveBeenCalledTimes(5)
    expect(previous).not.toHaveBeenCalled()
    expect(metric).toHaveBeenCalledWith('web_vital.inp', 'ms', 'histogram', 180)
  })

  it('stops reporting after teardown, so a disposed SDK receives nothing', async () => {
    const { installWebVitals } = await import('../vitals.js')

    const teardown = installWebVitals({ metric })

    teardown()
    handlers.get('LCP')?.(metricOf(2140))

    expect(metric).not.toHaveBeenCalled()
  })

  it('a stale teardown does not detach the SDK that replaced it', async () => {
    const { installWebVitals } = await import('../vitals.js')
    const previous = vi.fn()

    const teardownPrevious = installWebVitals({ metric: previous })

    installWebVitals({ metric })
    teardownPrevious()
    handlers.get('FCP')?.(metricOf(900))

    expect(metric).toHaveBeenCalledWith('web_vital.fcp', 'ms', 'histogram', 900)
  })
})
