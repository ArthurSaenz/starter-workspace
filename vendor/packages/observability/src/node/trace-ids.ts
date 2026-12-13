const TRACE_ID_RE = /^[0-9a-f]{32}$/
const SPAN_ID_RE = /^[0-9a-f]{16}$/
const ALL_ZERO_TRACE_ID = '0'.repeat(32)
const ALL_ZERO_SPAN_ID = '0'.repeat(16)

/** W3C: 32 lowercase hex, and the all-zero id is reserved as "invalid". */
export const hasValidTraceId = (value: unknown): value is string => {
  return typeof value === 'string' && TRACE_ID_RE.test(value) && value !== ALL_ZERO_TRACE_ID
}

/** W3C: 16 lowercase hex, and the all-zero id is reserved as "invalid". */
export const hasValidSpanId = (value: unknown): value is string => {
  return typeof value === 'string' && SPAN_ID_RE.test(value) && value !== ALL_ZERO_SPAN_ID
}
