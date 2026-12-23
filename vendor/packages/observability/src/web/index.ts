/** Public browser entry (`./web`); `initObservability()` wires capture internally and returns the SDK. One page-view = one `viewId` + one `traceId`, re-minted together by `startView()`. */
import { DEFAULT_CONTEXT_DENY_LIST, DENIED, hasDeniedKey, toDenyKeySet } from '../shared/deny-keys.js'
import { TRACEPARENT_HEADER } from '../shared/records.js'
import type {
  FrontendEvent,
  IObservabilityWeb,
  InteractionType,
  MetricDimensions,
  ObservabilityWebConfig,
} from '../shared/records.js'
import { createBreadcrumbRing } from './capture/breadcrumbs.js'
import { createErrorDeduper, getErrorFingerprint } from './capture/error-dedupe.js'
import { installGlobalErrorCapture } from './capture/global-errors.js'
import { installWebVitals } from './capture/vitals.js'
import { OBSERVABILITY_DEFAULTS, buildFrontendContext } from './config.js'
import { detectOrigin } from './platform.js'
import { redactContext, scrubText, stripUrlQuery } from './redact.js'
import { safeRandomId } from './safe-globals.js'
import {
  getActiveTraceId,
  getActiveTraceparent,
  hasSampledFlag,
  mintSpanId,
  mintTraceId,
  resetActiveTrace,
  setActiveTrace,
} from './trace.js'
import { getUtf8ByteLength } from './transport/beacon.js'
import { createQueue } from './transport/queue.js'

const nowIso = (): string => {
  return new Date().toISOString()
}

const noop = (): void => {}

// `appVersion` rides every envelope, so an unbounded value would eat the per-beacon event budget
const MAX_CONTEXT_VALUE_LENGTH = 32

// soft per-item cap, well under the beacon size limit and the collector's hard 1MB Firehose limit
const MAX_PAYLOAD_BYTES = 32_000
// Only these payload fields can grow without bound (user-supplied maps); they are what a byte cap drops.
const UNBOUNDED_PAYLOAD_KEYS = ['dimensions', 'attributes', 'metadata', 'context'] as const

/** Enforce the soft per-item byte cap; over-cap items keep their scalar fields and shed only the unbounded maps. */
const capPayloadSize = (item: FrontendEvent): FrontendEvent => {
  if (getUtf8ByteLength(JSON.stringify(item)) <= MAX_PAYLOAD_BYTES) return item

  const payload = { ...item.payload }

  for (const key of UNBOUNDED_PAYLOAD_KEYS) {
    if (key in payload) delete payload[key]
  }

  return { ...item, payload }
}

/** The context deny rules for a flat string map: a denied key leaves the tab as `[denied]`, every other value is scrubbed. */
const redactStringValue = (key: string, value: string, personDeny: ReadonlySet<string>): string => {
  return hasDeniedKey(key, personDeny) ? DENIED : scrubText(value)
}

/** Redacts metric dimensions before they leave the tab; the collector re-redacts and owns key allow-listing. */
const scrubDimensions = (dimensions: MetricDimensions, personDeny: ReadonlySet<string>): MetricDimensions => {
  const scrubbed: MetricDimensions = {}

  for (const [key, value] of Object.entries(dimensions)) {
    if (value !== undefined) scrubbed[key] = redactStringValue(key, value, personDeny)
  }

  return scrubbed
}

/** Redacts caller-supplied `trackInteraction` attributes/metadata, which reach the collector as free-form strings. */
const scrubStringMap = (map: Record<string, string>, personDeny: ReadonlySet<string>): Record<string, string> => {
  const scrubbed: Record<string, string> = {}

  for (const [key, value] of Object.entries(map)) {
    scrubbed[key] = redactStringValue(key, value, personDeny)
  }

  return scrubbed
}

// Teardown of the previously-built instance; re-run on re-init to keep HMR / remount idempotent.
let disposeActive: (() => void) | undefined

// re-minted on every SPA navigation; every emit reads it live so it's attributed to the current view
let currentViewId = ''

/** Wraps a public SDK method so a throw inside it (an unserialisable context, a hostile `toJSON`) never reaches the app's `window.onerror` or error boundary. */
const swallowErrors = <A extends unknown[]>(fn: (...args: A) => void): ((...args: A) => void) => {
  return (...args) => {
    try {
      fn(...args)
    } catch {
      // silent on purpose, as in the init catch below
    }
  }
}

const currentRoute = (): string | undefined => {
  if (typeof window === 'undefined') return undefined

  return stripUrlQuery(window.location.href)
}

/** No-op SDK returned on the SSR/non-browser path and whenever init fails; a telemetry SDK must never take the app down. */
export const createInertSdk = (traceId: string): IObservabilityWeb => {
  return {
    log: noop,
    metric: noop,
    captureError: noop,
    trackInteraction: noop,
    startView: noop,
    getTraceId: () => {
      return traceId
    },
    getTraceparent: () => {
      return ''
    },
    flush: noop,
    setContext: noop,
  }
}

export const initObservability = (config: ObservabilityWebConfig): IObservabilityWeb => {
  const traceId = mintTraceId()

  // Vike SSR evaluates this module with no `window`; wiring listeners here would throw and 500 the page
  if (typeof window === 'undefined' || config.enabled === false) {
    return createInertSdk(traceId)
  }

  // `initObservability()` runs at module scope before any error boundary mounts, so an uncaught throw
  // here would white-screen the app; degrade to the inert SDK instead.
  try {
    // tear down a previous instance so re-init (HMR / a re-mounted federated remote) does not double-register
    disposeActive?.()

    const origin = detectOrigin()
    const context = buildFrontendContext(config.context)
    // Derived ONCE: the gate below and the stamp on every emitted record must be the same number,
    // or the stamp is a wrong denominator that reads as authoritative.
    const logRate = config.sampleRate ?? 1
    const personDeny = toDenyKeySet(config.redactionDenyList ?? DEFAULT_CONTEXT_DENY_LIST)

    // Local to this tab: gates log/metric beacons only, never the outbound traceparent flag (see trace.ts).
    const sampled = hasSampledFlag(logRate)

    setActiveTrace(traceId, mintSpanId())
    currentViewId = safeRandomId()
    // per-view emit order; reset with the viewId, since the collector orders events within one view
    let viewSeq = 0

    const queue = createQueue(config, context, origin)
    const breadcrumbs = createBreadcrumbRing(OBSERVABILITY_DEFAULTS.breadcrumbLimit)

    const dedupeError = createErrorDeduper({
      windowMs: OBSERVABILITY_DEFAULTS.errorDedupeWindowMs,
      maxFingerprints: OBSERVABILITY_DEFAULTS.errorDedupeMaxFingerprints,
    })

    // stamps correlation ids at EMIT time (not init), so a late callback from a prior view is
    // attributed to the view current when it emits; `traceIdOverride` is the one exception, for a
    // caller that must keep the trace context it started in

    const enqueue = (
      signal: FrontendEvent['signal'],
      payload: Record<string, unknown>,
      traceIdOverride?: string,
      // The probability the CALLER was gated on, so the reader can recover true volume. Omitted means 1,
      // which is why `captureError` passes nothing: it bypasses the gate, so claiming a rate would
      // assert a reduction that never happened.
      rate?: number,
    ): void => {
      queue.push(
        capPayloadSize({
          signal,
          ts: nowIso(),
          traceId: traceIdOverride ?? getActiveTraceId(),
          eventId: safeRandomId(),
          viewId: currentViewId,
          seq: viewSeq,
          ...(rate !== undefined && rate < 1 ? { sampleRate: rate } : {}),
          payload,
        }),
        // read at emit, not init: after an SPA navigation the envelope must carry the page the event happened on
        currentRoute(),
      )

      viewSeq += 1
    }

    const log: IObservabilityWeb['log'] = swallowErrors((level, message, context) => {
      if (!sampled) return
      const redacted = redactContext(context, personDeny)

      enqueue(
        'logs',
        { level, message: scrubText(message), ...(redacted ? { context: redacted } : {}) },
        undefined,
        logRate,
      )
    })

    const metric: IObservabilityWeb['metric'] = swallowErrors((name, unit, kind, value, dimensions) => {
      if (!sampled) return

      enqueue(
        'metrics',
        {
          name,
          value,
          unit,
          kind,
          ...(dimensions ? { dimensions: scrubDimensions(dimensions, personDeny) } : {}),
        },
        undefined,
        logRate,
      )
    })

    const captureError: IObservabilityWeb['captureError'] = swallowErrors((thrown, context) => {
      const error = thrown instanceof Error ? thrown : new Error(String(thrown))
      // always captured — a crash is never worth dropping (bypasses sampleRate) — but a repeat of the same
      // error inside the dedupe window is only counted, onto the next copy that is sent
      const { isEmitted, suppressedRepeats } = dedupeError(getErrorFingerprint(error), Date.now())

      if (!isEmitted) return

      const redacted = redactContext(context, personDeny)
      const message = scrubText(error.message)
      const trail = breadcrumbs.tail()

      const extra = {
        ...(trail.length > 0 ? { breadcrumbs: trail } : {}),
        ...(suppressedRepeats > 0 ? { suppressedRepeats: String(suppressedRepeats) } : {}),
      }

      const hasContext = redacted !== undefined || Object.keys(extra).length > 0

      enqueue('logs', {
        level: 'ERROR',
        message,
        error: { name: error.name, message, ...(error.stack ? { stack: scrubText(error.stack) } : {}) },
        ...(hasContext ? { context: { ...(redacted ?? {}), ...extra } } : {}),
      })
    })

    const trackInteraction: IObservabilityWeb['trackInteraction'] = swallowErrors((interactionType, name, options) => {
      breadcrumbs.record({ eventType: interactionType, name, ts: nowIso() })

      if (!sampled) return
      const route = currentRoute()

      enqueue(
        'interactions',
        {
          interactionType,
          name,
          ...(route ? { route } : {}),
          ...(options?.attributes ? { attributes: scrubStringMap(options.attributes, personDeny) } : {}),
          ...(options?.metadata ? { metadata: scrubStringMap(options.metadata, personDeny) } : {}),
        },
        undefined,
        logRate,
      )
    })

    // navigation is recorded as a breadcrumb only: no app tracks events, so shipping one per view would be pure cost
    const startView: IObservabilityWeb['startView'] = swallowErrors(() => {
      setActiveTrace(mintTraceId(), mintSpanId())
      currentViewId = safeRandomId()
      viewSeq = 0
      breadcrumbs.record({ eventType: 'nav' satisfies InteractionType, name: 'nav', ts: nowIso() })
    })

    const getTraceId: IObservabilityWeb['getTraceId'] = () => {
      return getActiveTraceId()
    }

    const getTraceparent: IObservabilityWeb['getTraceparent'] = () => {
      return getActiveTraceparent()
    }

    const flush: IObservabilityWeb['flush'] = swallowErrors(() => {
      queue.flush()
    })

    // Mutates the object `createQueue` holds, so the next flush carries it; a copy would never be sent.
    const setContext: IObservabilityWeb['setContext'] = swallowErrors((partial) => {
      if (typeof partial.appVersion !== 'string') return
      Object.assign(context, { appVersion: partial.appVersion.slice(0, MAX_CONTEXT_VALUE_LENGTH) })
    })

    const sdk: IObservabilityWeb = {
      log,
      metric,
      captureError,
      trackInteraction,
      startView,
      getTraceId,
      getTraceparent,
      flush,
      setContext,
    }

    const teardownGlobalErrors = installGlobalErrorCapture(sdk)

    const teardownVitals = installWebVitals(sdk)

    breadcrumbs.record({ eventType: 'view' satisfies InteractionType, name: 'view', ts: nowIso() })

    disposeActive = () => {
      queue.destroy()
      teardownGlobalErrors()
      teardownVitals()
      breadcrumbs.clear()
      resetActiveTrace()
      currentViewId = ''
    }

    return sdk
  } catch {
    // silent on purpose: a console call here could itself run in a context where logging throws
    disposeActive = undefined

    return createInertSdk(traceId)
  }
}

export { DEFAULT_CONTEXT_DENY_LIST, TRACEPARENT_HEADER }

export type {
  CollectorPayload,
  FrontendContext,
  FrontendEvent,
  FrontendVitalEvent,
  InteractionType,
  IObservabilityWeb,
  LogLevel,
  MetricDimensions,
  MetricUnit,
  ObservabilityWebConfig,
  SignalOrigin,
  SignalType,
  SpanAttributes,
  SpanStatus,
  TrackInteractionOptions,
  WebVitalName,
} from '../shared/records.js'
/** The active W3C `traceparent` header value; empty until the browser SDK inits. */
export { getActiveTraceparent } from './trace.js'
export { getActiveTraceId, withTraceparent } from './trace.js'
