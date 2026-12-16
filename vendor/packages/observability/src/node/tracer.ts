import { randomBytes } from 'node:crypto'

import { getActiveSpanContext } from './active-span.js'
import type { IObservabilityTracer, TraceParent } from './interfaces.js'

/** 32 lowercase hex chars = 16 random bytes — a W3C trace-id minted as the last-resort fallback. */
const TRACE_ID_BYTES = 16
const SPAN_ID_BYTES = 8

/**
 * Resolves the ONE trace-id an invocation's logs, metrics and spans share: inbound `traceparent`,
 * else the layer's active span's trace, else a minted W3C id. Owns no X-Ray segment — the handlers that
 * annotate X-Ray build their own X-Ray `Tracer` and the SDK never needed a second.
 */
export class W3CTracer implements IObservabilityTracer {
  #inboundParent: TraceParent | undefined
  /** Last-resort minted W3C trace-id, cached ONCE per instance so an invocation's signals share it (US-003). */
  #mintedTraceId: string | undefined

  /** Internal — called from the per-invocation seeder with the parsed inbound `traceparent` (or undefined). */
  adoptInboundTrace(parent: TraceParent | undefined): void {
    this.#inboundParent = parent
  }

  /** Clears the last-resort minted trace-id; must run per invocation before the first `getRootTraceId()`, or a warm container would collapse every non-propagated invocation onto one shared id. */
  resetMintedTraceId(): void {
    this.#mintedTraceId = undefined
  }

  getRootTraceId(): string {
    if (this.#inboundParent) {
      return this.#inboundParent.traceId
    }

    // the layer's active span — W3C-native and shared with the spans themselves, so the log/metric/span
    // join is exact by construction; undefined here is normal (no layer attached), and falls through
    const activeTraceId = getActiveSpanContext()?.traceId

    if (activeTraceId) {
      return activeTraceId
    }

    // last resort: mint a W3C id once and cache it, so this invocation's logs/metrics/spans share one id
    this.#mintedTraceId ??= randomBytes(TRACE_ID_BYTES).toString('hex')

    return this.#mintedTraceId
  }

  getTraceparent(): string {
    const traceId = this.getRootTraceId()
    const active = getActiveSpanContext()
    // a span of another trace (a full X-Ray parent the logs did not adopt) would name a parent the receiver cannot find
    const spanId = active?.traceId === traceId ? active.spanId : randomBytes(SPAN_ID_BYTES).toString('hex')

    return `00-${traceId}-${spanId}-01`
  }
}
