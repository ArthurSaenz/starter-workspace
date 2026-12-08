/** Web-vitals → `FrontendVitalEvent`. One event per vital per page-view, fired once its observer settles. */
import { onCLS, onFCP, onINP, onLCP, onTTFB } from 'web-vitals'
import type { Metric } from 'web-vitals'

import { WEB_VITAL_METRIC } from '../../shared/records.js'
import type { IObservabilityWeb, MetricKind, MetricUnit, WebVitalName } from '../../shared/records.js'

const UNIT_BY_VITAL: Record<WebVitalName, MetricUnit> = {
  CLS: '1', // unitless layout-shift score (UCUM dimensionless)
  INP: 'ms',
  LCP: 'ms',
  FCP: 'ms',
  TTFB: 'ms',
}

// always a histogram, never a counter: summed per minute these samples tracked page-view volume, not latency
// (traffic doubling looked like a regression, a real regression during a dip was invisible)
const VITAL_KIND: MetricKind = 'histogram'

type VitalSink = Pick<IObservabilityWeb, 'metric'>

interface VitalsRegistry {
  sink?: VitalSink
}

// web-vitals has no unsubscribe, so it is registered ONCE per page and re-init (HMR, a re-mounted
// federated remote) only swaps the sink. On `globalThis` via `Symbol.for` so a second copy of this
// module — a remote's own bundle, an HMR re-evaluation — finds the first registration, not a fresh one.
const REGISTRY_KEY: unique symbol = Symbol.for('observability/web/vitals') as never
const registryHolder = globalThis as typeof globalThis & { [REGISTRY_KEY]?: VitalsRegistry }

const report = (registry: VitalsRegistry, name: WebVitalName) => {
  return (metric: Metric) => {
    registry.sink?.metric(WEB_VITAL_METRIC[name], UNIT_BY_VITAL[name], VITAL_KIND, metric.value)
  }
}

export const installWebVitals = (sdk: VitalSink): (() => void) => {
  let registry = registryHolder[REGISTRY_KEY]

  if (!registry) {
    registry = {}
    registryHolder[REGISTRY_KEY] = registry
    onCLS(report(registry, 'CLS'))
    onINP(report(registry, 'INP'))
    onLCP(report(registry, 'LCP'))
    onFCP(report(registry, 'FCP'))
    onTTFB(report(registry, 'TTFB'))
  }

  registry.sink = sdk
  const active = registry

  return () => {
    if (active.sink === sdk) {
      delete active.sink
    }
  }
}
