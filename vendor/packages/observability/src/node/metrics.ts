import { ObservabilityBuffer } from './buffer.js'
import type { StampedMetric } from './buffer.js'
import { METRIC_KIND, METRIC_TEMPORALITY, METRIC_UNIT, SIGNAL } from './interfaces.js'
import type {
  IObservabilityMetrics,
  MetricDimensions,
  MetricKind,
  MetricOptions,
  MetricRecord,
  MetricTemporality,
  MetricUnit,
  MetricsOptions,
} from './interfaces.js'

/** Overrides for an internal metric that is not a plain count (e.g. a dropped-span duration or its max). */
export interface InternalMetricOptions {
  unit?: MetricUnit
  kind?: MetricKind
  temporality?: MetricTemporality
}

/** `kind` is part of the key: a counter and gauge sharing a name/unit are different instruments and must not merge. */
const pendingKey = (name: string, unit: MetricUnit, kind: MetricKind, options?: MetricOptions): string => {
  return `${name}|${unit}|${kind}|${JSON.stringify(options?.dimensions ?? {})}`
}

/** Cap on a gauge/histogram `MetricRecord.value` array; past it, further values are dropped (counted, not appended). Counters sum in place and never grow. */
const MAX_METRIC_VALUES = 1000

const MS_PER_MINUTE = 60_000

/** Cap on distinct aggregation keys in `#pending` — the buffer's own cap does not bound this map, so a high-cardinality dimension (e.g. `userId`) could otherwise grow it unbounded and OOM the Lambda. */
export const MAX_PENDING_KEYS = 5000

/** The `,` an appended value adds to its serialized `value` array. */
const VALUE_SEPARATOR_BYTES = 1

/** Additive kinds: their per-window values are only ever SUMmed downstream, so one running sum loses nothing. */
const hasAdditiveKind = (kind: MetricKind): boolean => {
  return kind === METRIC_KIND.Counter || kind === METRIC_KIND.UpDownCounter
}

/** A counter is monotonic (OTel): a negative increment is a caller bug, and summing it would hide real volume. */
const hasValidValue = (kind: MetricKind, value: number): boolean => {
  return Number.isFinite(value) && !(kind === METRIC_KIND.Counter && value < 0)
}

const minuteOf = (iso: string): number => {
  return Math.floor(Date.parse(iso) / MS_PER_MINUTE)
}

/** Implements `IObservabilityMetrics` natively (no Powertools Metrics, no EMF to stdout). `MetricRecord.value` is always `number[]`. */
export class Metrics implements IObservabilityMetrics {
  readonly #buffer: ObservabilityBuffer
  readonly #service: string
  readonly #namespace: string
  readonly #pending = new Map<string, StampedMetric>()
  readonly #getTraceId: (() => string) | undefined
  /** Absent ⇒ the field is omitted from every record, never written as `''`. */
  readonly #serviceVersion: string | undefined
  readonly #serviceNamespace: string | undefined

  /** `getTraceId` lets metrics share the invocation `traceId` with logs/spans; the standalone (facade-less) path omits it. */
  constructor(options: MetricsOptions, buffer?: ObservabilityBuffer, getTraceId?: () => string) {
    this.#service = options.serviceName
    this.#namespace = options.namespace
    this.#serviceVersion = options.serviceVersion
    this.#serviceNamespace = options.serviceNamespace
    this.#buffer = buffer ?? new ObservabilityBuffer()
    this.#getTraceId = getTraceId
  }

  get buffer(): ObservabilityBuffer {
    return this.#buffer
  }

  addMetric(name: string, unit: MetricUnit, kind: MetricKind, value: number, options?: MetricOptions): void {
    if (!this.#buffer.enabled) {
      return
    }

    // NaN/Infinity serialize to `null` in the `array<double>` column.
    if (!hasValidValue(kind, value)) {
      this.#buffer.incrementDropped(1)

      return
    }

    // Keying and sizing serialize caller data; a BigInt or a cycle there must cost the metric, never the handler.
    try {
      this.#addMetric(name, unit, kind, value, options)
    } catch {
      this.#buffer.incrementDropped(1)
    }
  }

  #addMetric(name: string, unit: MetricUnit, kind: MetricKind, value: number, options?: MetricOptions): void {
    const key = pendingKey(name, unit, kind, options)
    const existing = this.#pending.get(key)

    if (existing) {
      const openedMinute = minuteOf(existing.ingestTs)

      // `v_metrics_1m` buckets a record by its `ingestTs` minute, so a window must not outlive that
      // minute or a long job's later samples land in its first minute. Closed AT the boundary, so the
      // bucket's `endTimestamp` never points past the minute it describes.
      if (Math.floor(Date.now() / MS_PER_MINUTE) !== openedMinute) {
        existing.endTimestamp = new Date((openedMinute + 1) * MS_PER_MINUTE).toISOString()
        this.#pending.delete(key)
      } else {
        this.#append(existing, kind, value)

        return
      }
    }

    const record: Omit<MetricRecord, '_v' | 'eventId' | 'ingestTs'> = {
      signal: SIGNAL.Metrics,
      service: this.#service,
      origin: 'backend',
      timestamp: new Date().toISOString(),
      namespace: this.#namespace,
      name,
      value: [value],
      unit,
      kind,
      // Every emitter is delta: one record per invocation, no running total carried across them.
      temporality: METRIC_TEMPORALITY.Delta,
    }

    const traceId = this.#getTraceId?.()

    if (traceId) {
      record.traceId = traceId
    }
    if (options?.dimensions) {
      record.dimensions = options.dimensions
    }
    if (options?.metadata) {
      record.metadata = options.metadata
    }
    if (this.#serviceVersion) {
      record.serviceVersion = this.#serviceVersion
    }
    if (this.#serviceNamespace) {
      record.serviceNamespace = this.#serviceNamespace
    }

    const pushed = this.#buffer.push(record)

    // Refused (already counted): it must not become the key's aggregate, or every later value for
    // the key is appended to a record that is never drained. The next value retries the push.
    if (!pushed) {
      return
    }

    const stored = pushed as StampedMetric

    // `boundRecordSize` empties `value` to fit; the record stays pending so `#append` sees it sealed.
    if (stored.value.length === 0) {
      this.#buffer.incrementDropped(1)
    }

    // Past the distinct-key cap the record is stored but not aggregated into: the next add mints
    // another (fidelity cost only, nothing lost). Such a record never gets `endTimestamp` (only
    // `#pending` is stamped) and falls to `ingestTs` at export — no plumbing for a path that only
    // opens under a cardinality bug.
    if (this.#pending.size >= MAX_PENDING_KEYS) {
      return
    }

    this.#pending.set(key, stored)
  }

  #append(existing: StampedMetric, kind: MetricKind, value: number): void {
    const values = existing.value

    // Sealed by truncation: appending would regrow a record that was just shrunk to fit.
    if (existing._truncated) {
      this.#buffer.incrementDropped(1)

      return
    }

    if (hasAdditiveKind(kind)) {
      const [previous = 0] = values
      const sum = previous + value

      if (!Number.isFinite(sum)) {
        this.#buffer.incrementDropped(1)

        return
      }

      const growth = JSON.stringify(sum).length - JSON.stringify(previous).length

      if (growth > 0 && !this.#buffer.admitGrowth(growth)) {
        return
      }

      values[0] = sum

      return
    }

    if (values.length >= MAX_METRIC_VALUES) {
      // cap reached — drop the value (counted) rather than growing an unbounded array
      this.#buffer.incrementDropped(1)

      return
    }

    // the record was budgeted once at push; each appended value grows it after that
    if (!this.#buffer.admitGrowth(JSON.stringify(value).length + VALUE_SEPARATOR_BYTES)) {
      return
    }

    values.push(value)
  }

  /**
   * The one place the SDK's own loss counters are minted. They bypass `addMetric` (they must not
   * aggregate into a caller's pending key), so without a single builder each one is an independent
   * chance to omit `kind` or `temporality` — `kind` was already omitted once this way. Public for the
   * collector's own counters. Pushed `reserved`: they report a full buffer, so the caps must not drop them.
   */
  pushInternalCounter(
    name: string,
    count: number,
    dimensions?: MetricDimensions,
    options?: InternalMetricOptions,
  ): void {
    if (!this.#buffer.enabled) {
      return
    }

    const timestamp = new Date().toISOString()

    const record: Omit<MetricRecord, '_v' | 'eventId' | 'ingestTs'> = {
      signal: SIGNAL.Metrics,
      service: this.#service,
      origin: 'backend',
      timestamp,
      namespace: this.#namespace,
      name,
      // array, matching MetricRecord's number[] contract — these records bypass addMetric's normalization
      value: [count],
      unit: options?.unit ?? METRIC_UNIT.Count,
      kind: options?.kind ?? METRIC_KIND.Counter,
      temporality: options?.temporality ?? METRIC_TEMPORALITY.Delta,
      // never enters `#pending`, so the window it describes is the instant it was minted
      endTimestamp: timestamp,
    }

    if (dimensions) {
      record.dimensions = dimensions
    }
    if (this.#serviceVersion) {
      record.serviceVersion = this.#serviceVersion
    }
    if (this.#serviceNamespace) {
      record.serviceNamespace = this.#serviceNamespace
    }

    this.#buffer.push(record, { reserved: true })
  }

  startTimer(name: string, options?: MetricOptions): () => void {
    const start = Date.now()

    return () => {
      // histogram, not counter: a duration series matters for its distribution (p50/p95), not its sum
      this.addMetric(name, METRIC_UNIT.Milliseconds, METRIC_KIND.Histogram, Date.now() - start, options)
    }
  }

  /**
   * Closes the delta window: stamps `endTimestamp` on every pending record and forgets them, so the next
   * `addMetric` opens a fresh window. `#pending` holds the buffered record REFERENCES, so the stamp
   * reaches the drained batch only if it runs before the drain.
   */
  closeDeltaWindow(): void {
    const endTimestamp = new Date().toISOString()

    for (const record of this.#pending.values()) {
      record.endTimestamp = endTimestamp
    }

    this.#pending.clear()
  }
}
