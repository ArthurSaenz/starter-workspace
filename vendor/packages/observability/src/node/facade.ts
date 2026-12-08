import process from 'node:process'

import { ObservabilityBuffer } from './buffer.js'
import type { SpanSink } from './buffer.js'
import { INTERNAL_METRIC, METRIC_KIND, METRIC_UNIT } from './interfaces.js'
import type { LogLevel, ObservabilityConfig, ObservabilityInstruments } from './interfaces.js'
import { handOverRecords } from './local-transport.js'
import type { HandoverOptions, HandoverResult } from './local-transport.js'
import { BASE_CONTEXT_ALLOW_LIST, BufferedLogger } from './logger.js'
import { Metrics } from './metrics.js'
import { registerOtelSink } from './otel-bootstrap.js'
import { isOtelLayerExpected, resolveRecordResource } from './otel-env.js'
import { takeSpanDrops } from './span-budget.js'
import { W3CTracer } from './tracer.js'

/** Env var carrying the configured log level. Absent or unrecognized ⇒ `DEFAULT_LOG_LEVEL`. */
export const LOG_LEVEL_ENV = 'OBS_LOG_LEVEL'
/** Inert default — nobody chose DEBUG-everywhere, so an unset env var must not silently turn it on in prod. `logger.ts` clamps ERROR/FATAL regardless of what this resolves to. */
export const DEFAULT_LOG_LEVEL: LogLevel = 'INFO'

const VALID_LOG_LEVELS: readonly LogLevel[] = ['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL']

/** Latched so a typo'd env var warns once per container, not once per invocation. */
let unrecognizedLevelReported = false

/** Falls back to `DEFAULT_LOG_LEVEL` on anything unset or unrecognized — a typo'd env var must not silently go quiet (or silently go verbose) in prod. */
const resolveLogLevel = (): LogLevel => {
  const raw = process.env[LOG_LEVEL_ENV]

  if (!raw) {
    return DEFAULT_LOG_LEVEL
  }

  const candidate = raw.trim().toUpperCase() as LogLevel

  if (VALID_LOG_LEVELS.includes(candidate)) {
    return candidate
  }

  if (!unrecognizedLevelReported) {
    unrecognizedLevelReported = true
    console.warn(
      `[observability] Unrecognized ${LOG_LEVEL_ENV}=${JSON.stringify(raw)} — falling back to ${DEFAULT_LOG_LEVEL}.`,
    )
  }

  return DEFAULT_LOG_LEVEL
}

const lossMetricOf = (result: HandoverResult): string => {
  if (result.timedOut) {
    return INTERNAL_METRIC.HandoverTimeout
  }

  return result.unreachable ? INTERNAL_METRIC.HandoverUnreachable : INTERNAL_METRIC.HandoverRejected
}

/** Thin facade over the three instruments; they share ONE buffer and therefore ONE handover to the extension. */
export class Observability implements ObservabilityInstruments {
  readonly logger: BufferedLogger
  readonly metrics: Metrics
  readonly tracer: W3CTracer
  /** Sink the OTel span processor binds to; it drains into the same buffer as logs and metrics. */
  readonly spanSink: SpanSink
  readonly #buffer: ObservabilityBuffer
  /** At most one mid-invocation slice in flight; every other handover waits on it so POSTs stay in emit order. */
  #midRunHandover: Promise<void> | undefined
  #midRunScheduled = false

  constructor(config: ObservabilityConfig) {
    // Read per call, not latched: without the layer there is no extension to hand over to, so every
    // record built would be discarded at the flush — skip building them and keep only the CloudWatch line.
    const buffer = new ObservabilityBuffer({
      isEnabled: () => {
        return isOtelLayerExpected()
      },
      onHighWater: () => {
        this.#scheduleMidRunHandover()
      },
    })

    this.#buffer = buffer
    // Parsed once per container, from the SAME env the layer builds its span resource from — so a
    // log's `serviceVersion`/`serviceNamespace` and its span's cannot disagree. Absent ⇒ omitted, not ''.
    const resourceOptions = resolveRecordResource()

    this.tracer = new W3CTracer()
    // `getTraceId` lets logs share the invocation traceId with metrics/spans.
    // The allow-list is the package's own keys plus the project's; the deny-list stays the logger's default.
    this.logger = new BufferedLogger(
      {
        serviceName: config.serviceName,
        logLevel: resolveLogLevel(),
        redactionAllowList: [...BASE_CONTEXT_ALLOW_LIST, ...config.contextAllowList],
        ...resourceOptions,
      },
      buffer,
      undefined,
      () => {
        return this.tracer.getRootTraceId()
      },
    )
    this.metrics = new Metrics(
      { serviceName: config.serviceName, namespace: config.namespace, ...resourceOptions },
      buffer,
      () => {
        return this.tracer.getRootTraceId()
      },
    )
    this.spanSink = { buffer, service: config.serviceName }

    // the bootstrap runs as a NODE_OPTIONS `--import` before this constructor, so it can't be given
    // the buffer directly — it installs a processor that resolves the sink from this registry lazily
    const preSinkDropped = registerOtelSink(this.spanSink)

    if (preSinkDropped > 0) {
      this.metrics.pushInternalCounter(INTERNAL_METRIC.OtelPreSinkDropped, preSinkDropped)
    }
  }

  /**
   * Hands everything buffered — logs, metrics and spans — to the extension. Resolves once the records are
   * BUFFERED by the extension, never once delivered, and never rejects on a delivery problem: telemetry
   * loss is reported as an internal counter that rides the next flush.
   */
  async flush(options?: HandoverOptions): Promise<void> {
    // a loop, not an `if`: a slice that settles past the mark schedules the next one before this resumes
    while (this.#midRunHandover) {
      await this.#midRunHandover
    }

    await this.#handOver(options)
  }

  /**
   * Deferred to a microtask, never run inside the push that crossed the mark: the push's caller (e.g.
   * `Metrics.addMetric`) still holds the stored record and would append to it after it was encoded.
   * Re-checked when it runs, since a flush in the same tick may already have taken everything.
   */
  #scheduleMidRunHandover(): void {
    if (this.#midRunScheduled || this.#midRunHandover) {
      return
    }

    this.#midRunScheduled = true

    queueMicrotask(() => {
      this.#midRunScheduled = false

      if (this.#midRunHandover || !this.#buffer.isPastHighWater) {
        return
      }

      this.#midRunHandover = this.#handOver({ midRun: true })
        .catch(() => {
          // a lost slice is counted like any handover loss; it must never surface in the caller
        })
        .finally(() => {
          this.#midRunHandover = undefined

          // records kept arriving while the slice was on the wire
          if (this.#buffer.isPastHighWater) {
            this.#scheduleMidRunHandover()
          }
        })
    })
  }

  async #handOver(options?: HandoverOptions & { midRun?: boolean }): Promise<void> {
    // A mid-run slice drains every metric record it encodes, so the window must close with it — a value
    // appended to an already-encoded record would be lost.
    this.metrics.closeDeltaWindow()

    // Nothing was buffered and nothing could receive it; a HandoverUnreachable counter here is noise.
    if (!this.#buffer.enabled) {
      return
    }

    // Loss from BEFORE this handover, pushed BEFORE the drain so it rides THIS batch. Pushed after,
    // it sat in the buffer until the container got another event and died with it on recycle.
    // (Metrics are never sampled, so the drain below cannot shed them.)
    const loss = this.#buffer.takeLossCounts()

    if (loss.dropped > 0) {
      this.metrics.pushInternalCounter(INTERNAL_METRIC.BufferDropped, loss.dropped)
    }

    if (loss.sampledOut > 0) {
      this.metrics.pushInternalCounter(INTERNAL_METRIC.SampledOut, loss.sampledOut)
    }

    for (const drop of takeSpanDrops()) {
      const dimensions = { reason: drop.reason, span: drop.span }

      this.metrics.pushInternalCounter(INTERNAL_METRIC.OtelSpanDropped, drop.count, dimensions)
      this.metrics.pushInternalCounter(INTERNAL_METRIC.OtelSpanDroppedDuration, drop.durationSumMs, dimensions, {
        unit: METRIC_UNIT.Milliseconds,
      })
      this.metrics.pushInternalCounter(INTERNAL_METRIC.OtelSpanDroppedMaxDuration, drop.maxDurationMs, dimensions, {
        unit: METRIC_UNIT.Milliseconds,
        kind: METRIC_KIND.Gauge,
      })
    }

    // `rescue` forces the drain: a hard timeout (handler.ts) throws nothing, so the buffer's
    // sticky-error path never sees it, yet it's the one failure mode whose logs matter most.
    const records = this.#buffer.drain({ force: options?.rescue === true, midRun: options?.midRun === true })
    const result = await handOverRecords(records, { midRun: options?.midRun === true })

    // `rejected` is the exact loss: `records.length` on an unreachable multi-body handover also counted
    // the bodies the extension had already acked. The fallback keeps an uncounted unreachable from going silent.
    let lost = result.rejected

    if (lost === 0 && result.unreachable) {
      lost = records.length
    }

    if (lost > 0) {
      this.metrics.pushInternalCounter(lossMetricOf(result), lost)
    }

    if (result.unacked) {
      this.metrics.pushInternalCounter(INTERNAL_METRIC.HandoverUnacked, result.unacked)
    }
  }
}
