// The record vocabulary and wire contract shared by the backend (`../node`) and web (`../web`) tiers.
//
// This file is the SINGLE declaration site for every name both tiers need. Each tier file re-exports
// from here rather than re-declaring, so the two cannot drift. That structural guarantee is why no
// drift gate compares tier copies: a duplicate declaration in a tier file is a compile error, not a
// gate finding, so it cannot reach a green build.
//
// Contract: NO imports, ever. Tooling reads the `as const` maps below as text. Types and
// `as const` maps only — no runtime dependencies, no `node:` builtins, no DOM globals.
//
// `traceId` is always the W3C 32-hex trace-id, NOT the X-Ray `1-{8}-{24}` format.

export const SCHEMA_VERSION = '1' as const
export type SchemaVersion = typeof SCHEMA_VERSION

export const TRACEPARENT_HEADER = 'traceparent'

export type SignalOrigin = 'backend' | 'web' | 'mobile'

/**
 * The four signals. A const map rather than a bare union so producers stamp a NAMED value instead of
 * a string literal: `signal` is on every canonical record (`RecordEnvelope` in `../node/interfaces.ts`)
 * and the transform routes on it. It is the FIRST S3 partition key, so the transform DELETES the field
 * from the record before writing — a data column named `signal` alongside the partition column of the
 * same name is illegal in Hive/Glue.
 */
export const SIGNAL = {
  Logs: 'logs',
  Metrics: 'metrics',
  Traces: 'traces',
  Interactions: 'interactions',
} as const

export type SignalType = (typeof SIGNAL)[keyof typeof SIGNAL]

/** Aligned to the AWS X-Ray / Powertools severity ladder. */
export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'FATAL'

/** Durations are `Milliseconds` and duration fields use the `*DurationMs` suffix — no third way. */
export const METRIC_UNIT = {
  Count: '1',
  Seconds: 's',
  Milliseconds: 'ms',
  Bytes: 'By',
  Kilobytes: 'kBy',
  Megabytes: 'MBy',
  Gigabytes: 'GBy',
  Bits: 'bit',
  Kilobits: 'kbit',
  Percent: '%',
  BytesPerSecond: 'By/s',
  CountPerSecond: '1/s',
  None: '1',
} as const

export type MetricUnit = (typeof METRIC_UNIT)[keyof typeof METRIC_UNIT]

/**
 * OTel instrument kind — the aggregation contract for `value`. Counter/UpDownCounter are additive;
 * SUM is meaningless for Gauge and Histogram (summed web-vitals gauges tracked traffic, not latency).
 */
export const METRIC_KIND = {
  Counter: 'counter',
  UpDownCounter: 'updowncounter',
  Gauge: 'gauge',
  Histogram: 'histogram',
} as const

export type MetricKind = (typeof METRIC_KIND)[keyof typeof METRIC_KIND]

/**
 * OTel `aggregation_temporality` — which window a data point covers. DELTA is "since the last export",
 * CUMULATIVE "since the process started". Every first-party emitter produces DELTA: each invocation
 * mints its own record and nothing carries a running total across invocations. Stored explicitly
 * anyway because `v_metrics_1m` SUMs `counter` rows, which is correct ONLY for delta — summing
 * cumulative points sums running totals and reads as a magnitude that never existed.
 */
export const METRIC_TEMPORALITY = {
  Delta: 'delta',
  Cumulative: 'cumulative',
} as const

export type MetricTemporality = (typeof METRIC_TEMPORALITY)[keyof typeof METRIC_TEMPORALITY]

/**
 * Metric names follow the OTel convention: lowercase, dot-separated namespace segments, `_` inside a
 * segment (`observability.buffer.dropped`). A name is the metric's identity in every view, alarm and
 * dashboard, so a rename is a NEW metric with an empty history — choose it once.
 */
export const INTERNAL_METRIC = {
  BufferDropped: 'observability.buffer.dropped',
  SampledOut: 'observability.sampled_out',
  HandoverUnreachable: 'observability.handover.unreachable',
  /** The receiver accepted the connection but did not ack within a budget of free event-loop time. */
  HandoverTimeout: 'observability.handover.timeout',
  /** Not loss: the body reached the receiver's socket, only its ack missed the deadline. */
  HandoverUnacked: 'observability.handover.unacked',
  HandoverRejected: 'observability.handover.rejected',
  /** Spans the OTel layer closed before the facade registered its sink (e.g. top-level I/O at module load). */
  OtelPreSinkDropped: 'observability.otel.presink_dropped',
  /** Leaf spans the per-invocation span budget dropped; dims `{ reason, span }`. */
  OtelSpanDropped: 'observability.otel.span_dropped',
  /** Summed duration (ms) of those dropped spans; dims `{ reason, span }`. */
  OtelSpanDroppedDuration: 'observability.otel.span_dropped_duration',
  /** Gauge: the longest dropped span (ms) since the last handover; dims `{ reason, span }`. */
  OtelSpanDroppedMaxDuration: 'observability.otel.span_dropped_max_duration',
  /** Not loss: one per invocation that arrived with a trace carrier the layer would adopt; dims `{ carrier }`. */
  InboundTraceCarrier: 'observability.inbound.trace_carrier',
} as const

/** Indexed tags — LOW cardinality only. High-cardinality ids belong in `metadata`, never here. */
export interface MetricDimensions {
  region?: string
  [key: string]: string | undefined
}

export type SpanStatus = 'OK' | 'ERROR' | 'UNSET'

export interface SpanAttributes {
  /** Current OTel semantic conventions — what the `opentelemetry-lambda` layer actually emits. */
  'http.request.method'?: string
  'http.response.status_code'?: number
  'url.full'?: string
  'url.scheme'?: string
  'url.path'?: string
  'url.query'?: string
  'server.address'?: string
  'server.port'?: number
  /** Deprecated spellings, retained: records already at rest use them. Both generations are redacted. */
  'http.method'?: string
  'http.status_code'?: number
  'http.url'?: string
  'db.system'?: string
  'db.operation'?: string
  'db.collection'?: string
  [key: string]: string | number | boolean | undefined
}

/**
 * OTel span `Link` — a causal edge to a span in ANOTHER trace (a queue consumer pointing at the
 * producer's span). The one span field no adapter can reconstruct later: once dropped at capture it is
 * gone, so it is stored from day one even though no first-party producer emits links yet.
 */
export interface SpanLink {
  traceId: string
  spanId: string
  attributes?: SpanAttributes
}

// ---------------------------------------------------------------------------------------------
// Frontend wire contract. Declared here rather than in `../web` because the collector
// (`src/collector/`) validates these shapes from the backend side: they are a two-tier contract, not
// web-tier detail.
// ---------------------------------------------------------------------------------------------

export type WebVitalName = 'CLS' | 'INP' | 'LCP' | 'FCP' | 'TTFB'

/** The metric each vital is stored under — see `INTERNAL_METRIC` for the naming convention. */
export const WEB_VITAL_METRIC = {
  CLS: 'web_vital.cls',
  INP: 'web_vital.inp',
  LCP: 'web_vital.lcp',
  FCP: 'web_vital.fcp',
  TTFB: 'web_vital.ttfb',
} as const satisfies Record<WebVitalName, string>

export type WebVitalMetricName = (typeof WEB_VITAL_METRIC)[WebVitalName]

export interface FrontendContext {
  release: string
  commitHash?: string
  sessionId: string
  /** Query string STRIPPED of PII/tokens before emit. */
  url?: string
  /** `origin` says web vs mobile shell; this splits the mobile shell by OS. Detected when omitted. */
  platform?: 'web' | 'ios' | 'android'
  /** Native binary version. One binary runs many web `release`s via Module Federation, so the two differ. */
  appVersion?: string
}

/** correlation model: sessionId > viewId (page-view key, load-bearing join) > actionId≙spanId (best-effort backend-span parentage); traceId is cross-tier, seq orders under at-least-once delivery */
export type InteractionType = 'view' | 'click' | 'nav' | 'form' | 'custom' | 'resource'

export interface TrackInteractionOptions {
  attributes?: Record<string, string>
  metadata?: Record<string, string>
}

export interface FrontendEvent {
  signal: SignalType
  /** Client-emit time (ISO-8601). Server overwrites the join key with `ingestTs`. */
  ts: string
  traceId?: string
  eventId: string
  /** Page-view key, stamped at emit time; rides per-event since an SPA nav can re-mint it mid-batch. */
  viewId?: string
  spanId?: string
  seq?: number
  /**
   * The probability the emitting call was gated on. ABSENT MEANS 1, so an unsampled tab is byte-identical
   * to before and `captureError` — which bypasses the gate — never carries one. Rides the ENVELOPE, not
   * `payload`: a beacon can batch records stamped under different rates.
   */
  sampleRate?: number
  payload: Record<string, unknown>
}

export interface FrontendVitalEvent extends FrontendEvent {
  signal: 'metrics'
  payload: {
    name: WebVitalMetricName
    value: number
    unit: MetricUnit
    /** always `'histogram'`: a web vital is one sample per page-view (CWV reported at p75), so summing per minute gives volume, not latency */
    kind: MetricKind
  }
}

/** The wire payload a browser/mobile client POSTs (or `sendBeacon`s) to the collector. */
export interface CollectorPayload {
  _v: SchemaVersion
  service: string
  origin: Extract<SignalOrigin, 'web' | 'mobile'>
  context: FrontendContext
  events: FrontendEvent[]
}

// ---------------------------------------------------------------------------------------------
// Web SDK surface. Shared because the backend tier has always re-exported these names; the two
// copies had silently diverged (the backend copy's `metric()` predated the required `kind`
// argument, which is exactly the drift a single declaration makes impossible).
// ---------------------------------------------------------------------------------------------

export interface ObservabilityWebConfig {
  endpoint: string
  service: string
  /** The SDK mints `sessionId` itself, so call sites never supply it. */
  context: Omit<FrontendContext, 'sessionId'>
  sampleRate?: number
  /**
   * Person/payment key names, matched exactly (ignoring case, `_`, `-`) at ANY depth; a denied key leaves the
   * tab as `[denied]`. Defaults to `DEFAULT_CONTEXT_DENY_LIST`, the backend logger's list; `[]` turns the
   * names off, never the credential class. Use SPECIFIC compound names — `name`/`id` blank everything.
   */
  redactionDenyList?: readonly string[]
  /** `false` returns the inert SDK: no listeners, no beacons. Off wherever the collector has no lake behind it. */
  enabled?: boolean
}

export interface IObservabilityWeb {
  log: (level: LogLevel, message: string, context?: Record<string, unknown>) => void
  /** `kind` is required and positional: it's part of the instrument's identity, and leaving it optional let gauges get summed like counters */
  metric: (name: string, unit: MetricUnit, kind: MetricKind, value: number, dimensions?: MetricDimensions) => void
  captureError: (error: unknown, context?: Record<string, unknown>) => void
  trackInteraction: (interactionType: InteractionType, name: string, options?: TrackInteractionOptions) => void
  /** Re-mints the page-view and trace ids; the app's router calls it on every client-side navigation. */
  startView: () => void
  getTraceId: () => string
  getTraceparent: () => string
  flush: () => void
  /** For context known only after init (e.g. the async native `App.getInfo()`); applies from the next flush. */
  setContext: (partial: Pick<FrontendContext, 'appVersion'>) => void
}
