/**
 * The `eventContextExtractor` for `instrumentation-aws-lambda`: picks the invocation span's parent from
 * `traceparent` alone, with the same parser and header lookup the logs' trace id uses (`tracer.ts`), so
 * span and log identity cannot disagree for a caller that also sends `X-Amzn-Trace-Id`. Built through
 * the API global like `active-span.ts`, never `@opentelemetry/api` itself. Must never throw and never
 * return `undefined`: the layer passes the result to `trace.getSpan` outside its own safe wrapper.
 */
import { API_GLOBAL_KEY, SPAN_KEY } from './active-span.js'
import { normalizedHeaders } from './inbound-headers.js'
import { TRACEPARENT_HEADER } from './interfaces.js'
import type { TraceParent } from './interfaces.js'
import { parseTraceparent } from './trace-bridge.js'

/** `@opentelemetry/api`'s `Context`, structurally. */
export interface OtelContext {
  getValue: (key: symbol) => unknown
  setValue: (key: symbol, value: unknown) => OtelContext
  deleteValue: (key: symbol) => OtelContext
}

interface OtelContextManager {
  active: () => OtelContext | undefined
}

/** `getSpan` on it finds no span, so the layer opens a root span — the pre-adoption behaviour. */
export const EMPTY_OTEL_CONTEXT: OtelContext = Object.freeze({
  getValue: () => {
    return undefined
  },
  setValue: () => {
    return EMPTY_OTEL_CONTEXT
  },
  deleteValue: () => {
    return EMPTY_OTEL_CONTEXT
  },
})

const HEX_RADIX = 16

const getContextManager = (): OtelContextManager | undefined => {
  const api = (globalThis as Record<symbol, { context?: OtelContextManager } | undefined>)[API_GLOBAL_KEY]

  return api?.context
}

/** What `trace.setSpanContext` stores: a non-recording span that only carries the remote parent's ids. */
const createRemoteParentSpan = (parent: TraceParent) => {
  const spanContext = {
    traceId: parent.traceId,
    spanId: parent.spanId,
    traceFlags: Number.parseInt(parent.flags, HEX_RADIX),
    isRemote: true,
  }

  const span = {
    spanContext: () => {
      return spanContext
    },
    setAttribute: () => {
      return span
    },
    setAttributes: () => {
      return span
    },
    addEvent: () => {
      return span
    },
    addLink: () => {
      return span
    },
    addLinks: () => {
      return span
    },
    setStatus: () => {
      return span
    },
    updateName: () => {
      return span
    },
    end: () => {},
    isRecording: () => {
      return false
    },
    recordException: () => {},
  }

  return span
}

export const extractInboundW3cContext = (event: unknown): OtelContext => {
  let active: OtelContext | undefined

  try {
    active = getContextManager()?.active()
  } catch {
    return EMPTY_OTEL_CONTEXT
  }

  if (!active) {
    return EMPTY_OTEL_CONTEXT
  }

  try {
    const parent = parseTraceparent(normalizedHeaders(event)[TRACEPARENT_HEADER])

    if (!parent) {
      return active
    }

    return active.setValue(SPAN_KEY, createRemoteParentSpan(parent)) ?? active
  } catch {
    return active
  }
}
