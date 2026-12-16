/**
 * The layer's active span, read through `@opentelemetry/api`'s own cross-copy contract instead of the
 * package: every 1.x copy registers on `Symbol.for('opentelemetry.js.api.1')` and keys the span with
 * `Symbol.for('OpenTelemetry Context Key SPAN')` precisely so separate copies interoperate. Not a
 * dependency because vitest declares the API as an optional peer — adding it forks vitest's peer
 * context, and pnpm's global virtual store then links `@vitest/browser` to the stale copy. Never
 * throws: every caller runs on a request path or inside the SDK's span lifecycle.
 */
import { hasValidSpanId, hasValidTraceId } from './trace-ids.js'

/** The ids a log, metric or span record is stamped with. */
export interface ActiveSpanContext {
  traceId: string
  spanId: string
}

interface OtelContext {
  getValue: (key: symbol) => unknown
}

interface OtelContextManager {
  active: () => OtelContext
}

export const API_GLOBAL_KEY = Symbol.for('opentelemetry.js.api.1')
export const SPAN_KEY = Symbol.for('OpenTelemetry Context Key SPAN')

const getContextManager = (): OtelContextManager | undefined => {
  const api = (globalThis as Record<symbol, { context?: OtelContextManager } | undefined>)[API_GLOBAL_KEY]

  return api?.context
}

/** `undefined` with no layer attached or outside an invocation — callers fall through, never fail. */
export const getActiveSpanContext = (): ActiveSpanContext | undefined => {
  try {
    const span = getContextManager()?.active().getValue(SPAN_KEY) as
      { spanContext?: () => Partial<ActiveSpanContext> } | undefined

    const spanContext = span?.spanContext?.()

    if (hasValidTraceId(spanContext?.traceId) && hasValidSpanId(spanContext.spanId)) {
      return { traceId: spanContext.traceId, spanId: spanContext.spanId }
    }

    return undefined
  } catch {
    return undefined
  }
}

/**
 * The W3C `traceparent` of the layer's active span, for an outbound message: `SQSWrapper` writes it to the
 * `traceparent` message attribute and the consumer's handler continues the trace. `undefined` with no layer.
 */
export const getActiveTraceparent = (): string | undefined => {
  const active = getActiveSpanContext()

  return active ? `00-${active.traceId}-${active.spanId}-01` : undefined
}
