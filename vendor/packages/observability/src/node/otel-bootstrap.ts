/** Installs the first-party span processor into the `opentelemetry-lambda` layer. Must run as an `--import` (not an ordinary import) so `configureTracer` is set before the layer builds its SDK in `/opt/init.mjs`. */
import process from 'node:process'

import type { ObservabilityBuffer, SpanSink } from './buffer.js'
import { extractInboundW3cContext } from './inbound-context.js'
import type { OtelContext } from './inbound-context.js'
import { handOverRecords } from './local-transport.js'
import { isOtelLayerExpected } from './otel-env.js'
import { createOtelSpanProcessor } from './otel-exporter.js'
import type { OtelSpanProcessor } from './otel-exporter.js'
import { admitSpan } from './span-budget.js'

/** `'true'` ⇒ the invocation span's parent comes from `traceparent` only (see `inbound-context.ts`). */
export const INBOUND_W3C_ONLY_ENV = 'OBS_INBOUND_W3C_ONLY'

export interface OtelSink extends Pick<SpanSink, 'service'> {
  buffer: Pick<ObservabilityBuffer, 'push' | 'drain'>
}

/** Pinned on `globalThis` via `Symbol.for` — a duplicated module copy must resolve the same registry, since this runs as an `--import` before the handler's buffer exists, or spans silently drop. */
const SINK_GLOBAL_KEY: unique symbol = Symbol.for('observability/node/otel/sink') as never

const PRE_SINK_DROPPED_GLOBAL_KEY: unique symbol = Symbol.for('observability/node/otel/pre-sink-dropped') as never

const sinkGlobal = globalThis as typeof globalThis & {
  [SINK_GLOBAL_KEY]?: OtelSink
  [PRE_SINK_DROPPED_GLOBAL_KEY]?: number
}

/** Called by the facade once the per-container buffer exists. Returns the spans dropped before it (and resets the count) so the caller can report the loss. */
export const registerOtelSink = (sink: OtelSink): number => {
  const preSinkDropped = sinkGlobal[PRE_SINK_DROPPED_GLOBAL_KEY] ?? 0

  sinkGlobal[PRE_SINK_DROPPED_GLOBAL_KEY] = 0
  sinkGlobal[SINK_GLOBAL_KEY] = sink

  return preSinkDropped
}

export const getOtelSink = (): OtelSink | undefined => {
  return sinkGlobal[SINK_GLOBAL_KEY]
}

/** Shape the layer's `configureTracer` hook receives and returns. */
export interface OtelTracerConfig {
  spanProcessors?: unknown[]
  [key: string]: unknown
}

/** Spans arriving before the facade registers a sink are dropped — there is nowhere to buffer them without a second buffer nobody flushes. They are counted, and the facade reports the count once it registers. */
export const createLazyOtelSpanProcessor = (): OtelSpanProcessor => {
  return {
    onStart: () => {},
    onEnd: (span) => {
      const sink = getOtelSink()

      if (!sink) {
        sinkGlobal[PRE_SINK_DROPPED_GLOBAL_KEY] = (sinkGlobal[PRE_SINK_DROPPED_GLOBAL_KEY] ?? 0) + 1

        return
      }

      let keep = true

      try {
        keep = admitSpan(span)
      } catch {
        // a budget fault costs the bound, never the span
      }

      if (!keep) {
        return
      }

      createOtelSpanProcessor(sink).onEnd(span)
    },
    /**
     * Where the root span leaves the process — closes AFTER the handler returns, so it is a plain
     * handover: `final` would re-enter the release protocol the handler's own handover already used,
     * and `rescue` would start a Firehose call the environment freezes mid-flight (the extension has
     * already asked for the next event), so the thawed call times out and re-sends records Firehose
     * accepted. Buffered, it rides the extension's next flush or its SHUTDOWN drain.
     */
    forceFlush: async () => {
      try {
        const sink = getOtelSink()

        if (!sink) {
          return
        }

        // FORCED: the handler's final drain already applied (and reset) the sticky-error verdict, so
        // an unforced drain here would sample the root span by traceId alone — an ERROR invocation
        // kept every log line and could still lose the span they join on. The handler's drain is the
        // one that samples; this drain only carries what closed after it. A metric minted after the
        // handler's final publish rides here without `endTimestamp` (only `#pending` is stamped at
        // publish) — the export-time `ingestTs` fallback covers it.
        await handOverRecords(sink.buffer.drain({ force: true }))
      } catch {
        // Telemetry delivery must never break the invocation it is describing.
      }
    },
    shutdown: async () => {},
  }
}

/** Shape the layer's `configureLambdaInstrumentation` hook receives and returns. */
export interface OtelLambdaInstrumentationConfig {
  responseHook?: (span: OtelResponseSpan, info: { err?: unknown; res?: unknown }) => void
  eventContextExtractor?: (event: unknown) => OtelContext
  [key: string]: unknown
}

export interface OtelResponseSpan {
  setAttribute: (key: string, value: number) => unknown
  setStatus: (status: { code: number }) => unknown
}

const HTTP_RESPONSE_STATUS_CODE = 'http.response.status_code'
const SPAN_STATUS_ERROR = 2
const MIN_SERVER_ERROR_STATUS = 500

/**
 * `instrumentation-aws-lambda` marks the invocation span ERROR only on a throw; our handlers catch and
 * RETURN a 5xx (or `handleError`'s 570), which left a failed request UNSET. OTel HTTP server semconv:
 * 5xx is ERROR, 4xx stays UNSET — a client mistake is not a server failure.
 */
export const applyHttpResponseStatus = (span: OtelResponseSpan, info: { err?: unknown; res?: unknown }): void => {
  const statusCode = (info.res as { statusCode?: unknown } | null | undefined)?.statusCode

  if (typeof statusCode !== 'number') {
    return
  }

  span.setAttribute(HTTP_RESPONSE_STATUS_CODE, statusCode)

  if (statusCode >= MIN_SERVER_ERROR_STATUS) {
    span.setStatus({ code: SPAN_STATUS_ERROR })
  }
}

/** Sets the layer's `configureTracer` hook — a non-empty `spanProcessors` suppresses its own OTLP exporter (left empty it retries against `localhost:4318` with nothing listening, costing ~3.6s on a cold start) — and its `configureLambdaInstrumentation` hook for the response status. No-op if the layer isn't attached. */
export const installOtelTracerHook = (env: NodeJS.ProcessEnv = process.env): boolean => {
  if (!isOtelLayerExpected(env)) {
    return false
  }

  const target = globalThis as typeof globalThis & {
    configureTracer?: (config: OtelTracerConfig) => OtelTracerConfig
    configureLambdaInstrumentation?: (config: OtelLambdaInstrumentationConfig) => OtelLambdaInstrumentationConfig
  }

  target.configureTracer = (config: OtelTracerConfig): OtelTracerConfig => {
    return { ...config, spanProcessors: [createLazyOtelSpanProcessor()] }
  }

  target.configureLambdaInstrumentation = (
    config: OtelLambdaInstrumentationConfig,
  ): OtelLambdaInstrumentationConfig => {
    // strict `'true'`: a typo leaves the layer's default propagators in charge (today's behaviour)
    if (env[INBOUND_W3C_ONLY_ENV] !== 'true') {
      return { ...config, responseHook: applyHttpResponseStatus }
    }

    return { ...config, responseHook: applyHttpResponseStatus, eventContextExtractor: extractInboundW3cContext }
  }

  return true
}
