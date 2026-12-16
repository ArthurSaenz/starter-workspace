import { TRACEPARENT_HEADER } from './interfaces.js'
import { parseTraceparent } from './trace-bridge.js'
import { hasValidSpanId, hasValidTraceId } from './trace-ids.js'

export type HeaderBag = Record<string, unknown>

export const XRAY_HEADER = 'x-amzn-trace-id'

/** The SQS message attribute a sender writes `tracer.getTraceparent()` to. */
export const SQS_TRACEPARENT_ATTRIBUTE = 'traceparent'

export const TRACE_CARRIER = {
  Traceparent: 'traceparent',
  Xray: 'xray',
  Both: 'both',
} as const

export type TraceCarrier = (typeof TRACE_CARRIER)[keyof typeof TRACE_CARRIER]

/** `1-<8 hex epoch>-<24 hex>`: the X-Ray trace id format. */
const XRAY_ROOT_RE = /^1-([0-9a-f]{8})-([0-9a-f]{24})$/
const XRAY_SAMPLED_VALUES: ReadonlySet<string> = new Set(['0', '1'])

/** Lower-case the header keys so a case-insensitive lookup is a single map read (APIGW varies casing). */
export const normalizedHeaders = (event: unknown): HeaderBag => {
  const headers = (event as { headers?: HeaderBag } | undefined)?.headers
  const normalized: HeaderBag = {}

  if (!headers) {
    return normalized
  }

  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value
  }

  return normalized
}

interface SqsRecordShape {
  messageAttributes?: Record<string, { stringValue?: unknown } | undefined>
}

/**
 * The `traceparent` of an SQS batch whose messages all belong to one trace; each message has its own
 * span id, so they are matched on the trace id and the first one is the parent. A mixed batch has no
 * single trace to continue.
 */
const sqsTraceparent = (event: unknown): unknown => {
  const records = (event as { Records?: unknown } | undefined)?.Records

  if (!Array.isArray(records) || records.length === 0) {
    return undefined
  }

  const traceparents = (records as SqsRecordShape[]).map((record) => {
    return record?.messageAttributes?.[SQS_TRACEPARENT_ATTRIBUTE]?.stringValue
  })

  const traceIds = new Set(
    traceparents.map((traceparent) => {
      return parseTraceparent(traceparent)?.traceId
    }),
  )

  return traceIds.size === 1 ? traceparents[0] : undefined
}

/**
 * The one inbound `traceparent` of an invocation: the HTTP header, else the SQS message attribute.
 * The handler (logs, metrics) and the layer's context extractor (spans) both read it here, so they
 * cannot disagree. Returned unparsed; a present header wins even when malformed.
 */
export const inboundTraceparent = (event: unknown, headers: HeaderBag = normalizedHeaders(event)): unknown => {
  return headers[TRACEPARENT_HEADER] ?? sqsTraceparent(event)
}

/**
 * Mirrors the conditions under which the layer's `xray` propagator yields a context: Root, Parent and
 * Sampled all valid. The Root-only header API Gateway adds is rejected there, so it is no carrier here.
 */
const hasAdoptableXrayHeader = (header: unknown): boolean => {
  if (typeof header !== 'string') {
    return false
  }

  const fields = new Map<string, string>()

  for (const part of header.split(';')) {
    const [key, value] = part.split('=')

    if (key && value !== undefined) {
      fields.set(key.trim(), value.trim())
    }
  }

  const root = XRAY_ROOT_RE.exec(fields.get('Root') ?? '')
  const sampled = fields.get('Sampled')

  return (
    root !== null &&
    hasValidTraceId(`${root[1]}${root[2]}`) &&
    hasValidSpanId(fields.get('Parent')) &&
    sampled !== undefined &&
    XRAY_SAMPLED_VALUES.has(sampled)
  )
}

/** `undefined` ⇒ the invocation carries nothing a propagator would adopt. Reads presence only, never echoes a value. */
export const classifyTraceCarrier = (
  headers: HeaderBag,
  traceparent: unknown = headers[TRACEPARENT_HEADER],
): TraceCarrier | undefined => {
  const hasTraceparent = parseTraceparent(traceparent) !== undefined
  const hasXray = hasAdoptableXrayHeader(headers[XRAY_HEADER])

  if (hasTraceparent && hasXray) {
    return TRACE_CARRIER.Both
  }

  if (hasTraceparent) {
    return TRACE_CARRIER.Traceparent
  }

  return hasXray ? TRACE_CARRIER.Xray : undefined
}
