/** W3C trace context: mints trace/span ids, formats `traceparent`, and wraps `fetch` so every outbound call carries it. */
import { bytesToHex, safeRandomBytes } from './safe-globals.js'

const TRACE_ID_BYTES = 16
const SPAN_ID_BYTES = 8
const DEFAULT_SAMPLE_RATE = 1

// routed through `safeRandomBytes`, not `crypto.getRandomValues` directly: this runs at module scope
// above initObservability's SSR guard/try, so a bare `crypto` deref would white-screen the app
const randomHex = (byteLen: number): string => {
  return bytesToHex(safeRandomBytes(byteLen))
}

export const mintTraceId = (): string => {
  return randomHex(TRACE_ID_BYTES)
}
export const mintSpanId = (): string => {
  return randomHex(SPAN_ID_BYTES)
}

export const formatTraceparent = (traceId: string, spanId: string, sampled: boolean): string => {
  return `00-${traceId}-${spanId}-${sampled ? '01' : '00'}`
}

// module-level: a browser has no `AsyncLocalStorage`
let activeTraceId = ''
let activeRootSpanId = ''

/** Install the trace context for a page-view. Called at init and again on every `startView()`. */
export const setActiveTrace = (traceId: string, rootSpanId: string): void => {
  activeTraceId = traceId
  activeRootSpanId = rootSpanId
}

/** The live W3C trace-id for the current page-view. Empty before init / on the SSR path. */
export const getActiveTraceId = (): string => {
  return activeTraceId
}

/** The live `traceparent` header value; empty until a trace is installed, keeping the SSR path header-free. */
export const getActiveTraceparent = (): string => {
  if (!activeTraceId) return ''

  // Always `-01`: the browser's sampleRate only gates what THIS tab beacons. Carrying it as the W3C flag
  // made a parent-based backend sampler drop the spans of every unsampled view (~80% at prod's 0.2);
  // backend volume is OBS_SAMPLE_RATE's call at the SDK buffer, not the caller's.
  return formatTraceparent(activeTraceId, activeRootSpanId, true)
}

/** Test seam / teardown: drop the active trace so a disposed SDK stops stamping headers. */
export const resetActiveTrace = (): void => {
  activeTraceId = ''
  activeRootSpanId = ''
}

/** One head-sampling draw; `initObservability` takes it once and reuses it for every log/metric beacon. */
export const hasSampledFlag = (sampleRate?: number): boolean => {
  // Head-sampling only — not security-sensitive, so a PRNG is acceptable here.
  return Math.random() < (sampleRate ?? DEFAULT_SAMPLE_RATE)
}

// excludes cross-origin requests so the header never forces a CORS preflight the target may not allow
const resolveRequestUrl = (input: Parameters<typeof fetch>[0]): string => {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href

  return input.url
}

const targetsSameOrigin = (input: Parameters<typeof fetch>[0]): boolean => {
  if (typeof location === 'undefined') return true

  try {
    return new URL(resolveRequestUrl(input), location.href).origin === location.origin
  } catch {
    return true
  }
}

// `init.headers` is normalised through `new Headers(...)`: spreading a `Headers` instance (as
// `@wl/web-toolkit`'s HttpClient passes) yields `{}`, silently dropping every existing header.
// Without `init.headers` the base is the Request's own: any `init.headers` passed to fetch REPLACES the
// Request's headers wholesale, so seeding from nothing would strip e.g. its Authorization.
export const withTraceparent = (fetchInstance: typeof fetch, traceparent: string | (() => string)): typeof fetch => {
  return (input, init = {}) => {
    const resolved = typeof traceparent === 'function' ? traceparent() : traceparent

    const baseHeaders =
      init.headers ?? (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)

    const headers = new Headers(baseHeaders as HeadersInit | undefined)

    if (resolved && targetsSameOrigin(input)) {
      headers.set('traceparent', resolved)
    }

    return fetchInstance(input, { ...init, headers })
  }
}
