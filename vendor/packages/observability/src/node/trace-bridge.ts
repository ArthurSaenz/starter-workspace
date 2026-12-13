import type { TraceParent } from './interfaces.js'
import { hasValidSpanId, hasValidTraceId } from './trace-ids.js'

const VERSION_RE = /^[0-9a-f]{2}$/
const FLAGS_RE = /^[0-9a-f]{2}$/
const INVALID_VERSION = 'ff'

const MIN_TRACEPARENT_PARTS = 4
const BASE_VERSION = '00'

/**
 * Parses an inbound `traceparent` header into its `TraceParent`, or undefined if malformed.
 * Per W3C forward-compat, versions above `00` may carry extra trailing fields; `00` must not.
 */
export const parseTraceparent = (header: unknown): TraceParent | undefined => {
  // a non-HTTP event can carry anything under `headers`, and this runs outside the handler's try
  if (typeof header !== 'string') {
    return undefined
  }

  const parts = header.split('-')

  if (parts.length < MIN_TRACEPARENT_PARTS) {
    return undefined
  }

  const [version, traceId, spanId, flags] = parts as [string, string, string, string]

  // version `00` is exactly 4 fields; extra trailing parts make it malformed
  if (version === BASE_VERSION && parts.length !== MIN_TRACEPARENT_PARTS) {
    return undefined
  }

  const isValid =
    VERSION_RE.test(version) &&
    version !== INVALID_VERSION &&
    hasValidTraceId(traceId) &&
    hasValidSpanId(spanId) &&
    FLAGS_RE.test(flags)

  return isValid ? { version, traceId, spanId, flags } : undefined
}
