// Canonical record shapes for logs, metrics, traces and events, backend and frontend.
// `traceId` is always the W3C 32-hex trace-id, NOT the X-Ray `1-{8}-{24}` format.
//
// The vocabulary both tiers share is DECLARED ONCE in `../shared/records.ts` and re-exported below,
// so this file and `../web/interfaces.ts` cannot drift. Everything declared here is backend-only:
// the at-rest record shapes and the SDK instrument contracts. Re-export, never re-declare.
//
// Tooling reads this file as text for `LogErrorDetails` (`scripts/aiops-checks/check-error-scrub.mjs`);
// it must stay parseable without a TypeScript compiler.
import type {
  CollectorPayload,
  FrontendContext,
  FrontendEvent,
  FrontendVitalEvent,
  IObservabilityWeb,
  InteractionType,
  LogLevel,
  MetricDimensions,
  MetricKind,
  MetricTemporality,
  MetricUnit,
  ObservabilityWebConfig,
  SchemaVersion,
  SignalOrigin,
  SignalType,
  SpanAttributes,
  SpanLink,
  SpanStatus,
  WebVitalName,
} from '../shared/records.js'
// This is the ONE import here besides `../shared/records.js`, and it is type-only:
// `IObservabilityLogger` EXTENDS `ObservabilityLoggerContract` so the nine-member contract has a single
// declaration in this package. Without it this file re-declared all nine and could drift silently.
import type { ObservabilityLoggerContract } from './logger-contract.js'

export {
  INTERNAL_METRIC,
  METRIC_KIND,
  METRIC_TEMPORALITY,
  METRIC_UNIT,
  SCHEMA_VERSION,
  SIGNAL,
  TRACEPARENT_HEADER,
  WEB_VITAL_METRIC,
} from '../shared/records.js'

export type {
  CollectorPayload,
  FrontendContext,
  FrontendEvent,
  FrontendVitalEvent,
  InteractionType,
  IObservabilityWeb,
  LogLevel,
  MetricDimensions,
  MetricKind,
  MetricTemporality,
  MetricUnit,
  ObservabilityWebConfig,
  SchemaVersion,
  SignalOrigin,
  SignalType,
  SpanAttributes,
  SpanLink,
  SpanStatus,
  WebVitalName,
}

export interface RecordEnvelope {
  _v: SchemaVersion
  /**
   * Which signal this record is, stated by the producer. REQUIRED, and narrowed to one literal by each
   * record type below, so the compiler names every emit site that forgets it. Firehose's
   * partition-key query routes on this instead of duck-typing four shapes. The field stays in the body:
   * the Parquet conversion drops it, its schema having no such column.
   */
  signal: SignalType
  /** The emitting service; a data column at rest (not an S3 path segment). */
  service: string
  /**
   * OTel resource `service.namespace` — the deployable `service` belongs to (`client-api`). Backend
   * `service` is one handler, so without this a handler rename or a name reused by a second app is
   * indistinguishable at rest. Web: the app itself. OMITTED when the producer has none.
   */
  serviceNamespace?: string
  origin: SignalOrigin
  /** Cross-signal AND cross-tier join key. Absent only with no active trace context. */
  traceId?: string
  /** Dedup key — delivery is at-least-once, so consumers dedup on this. UUID v4. */
  eventId: string
  /** Server-stamped ingest time. The only trusted time axis; `ts`/`timestamp` are client clocks. */
  ingestTs: string
  /** Set when `boundRecordSize` had to shrink the record to fit the per-record limit. */
  _truncated?: boolean
  /**
   * The probability this record survived at, so a reader can recover true volume as `SUM(1/sampleRate)`.
   * ABSENT MEANS 1 — it is stamped only where the sampler actually ran and kept the record, which is
   * why an unsampled deployment stays byte-identical to before (`buffer.ts` drain fast path) and why
   * metrics never carry it: they bypass sampling entirely, so their probability is always 1.
   * Scalar by ADR-000's rule; the reciprocal is computed in the Athena view, never stored, so changing
   * the rate never rewrites history.
   */
  sampleRate?: number
}

/** A parsed W3C `traceparent`: `00-{traceId}-{spanId}-{flags}`. */
export interface TraceParent {
  version: string
  traceId: string
  spanId: string
  /** 2 hex — trace-flags. Bit 0 = `sampled`. */
  flags: string
}

/** OTel's fixed severity scale — do not renumber these to be contiguous. */
export const SEVERITY_NUMBER = {
  DEBUG: 5,
  INFO: 9,
  WARN: 13,
  ERROR: 17,
  FATAL: 21,
} as const satisfies Record<LogLevel, number>

export type SeverityNumber = (typeof SEVERITY_NUMBER)[keyof typeof SEVERITY_NUMBER]

export interface LogErrorDetails {
  name: string
  message: string
  cause?: string
  stack?: string
}

export interface LogRecord extends RecordEnvelope {
  signal: 'logs'
  ts: string
  /**
   * OTel logs carry TraceId AND SpanId; without this a log joins to the whole invocation, never to the
   * span it happened inside. Backend: the root span's id, published by the span processor. Web: the
   * active action span's id, already on the wire. OMITTED (never `undefined`/`''`) with no active span.
   *
   * Routing uses the producer-stamped `signal`, never the shape — so a log may carry `spanId` and any other span-like key safely.
   */
  spanId?: string
  level: LogLevel
  /** Derived from `level`; if the two disagree, `level` is authoritative and this is the bug. */
  severityNumber?: SeverityNumber
  message: string
  method?: string
  requestId?: string
  /** Present only on ERROR / FATAL. */
  error?: LogErrorDetails
  /** MUST be PII-redacted before emit. */
  context?: Record<string, unknown>
  /**
   * OTel resource `service.version` — the deploy axis, parsed once from `OTEL_RESOURCE_ATTRIBUTES`
   * (the same env the layer stamps on spans, so a log and its span cannot disagree). The only
   * resource attribute that VARIES per record; the per-stage constants are joined at export time.
   * OMITTED when the env is unset.
   */
  serviceVersion?: string
  /**
   * OTel instrumentation-scope name. RESERVED: the first-party facade never writes it (a constant on
   * every line is bytes for nothing — the OTLP mapper derives this package's name when NULL); a
   * second producer (an OTLP ingress) is what fills it.
   */
  scopeName?: string
  /**
   * Lake-only diagnostic detail, flattened to strings. The column ships one release before any producer
   * writes it (a field with no Glue column is dropped at conversion), so the logger strips an author
   * `payload` from both sinks until then.
   */
  payload?: Record<string, string>
}

/**
 * EXTENDS the logger contract rather than restating it: this file used to carry its own copy of all
 * nine members, and a duplicated contract declaration is a gated defect class in this package. The two
 * members below are narrowed, not re-declared.
 *
 * `createChild` deliberately keeps accepting the 5-value `LogLevel` (which includes `FATAL`) rather
 * than narrowing to `ChildLogLevel`. Function parameters are contravariant, so accepting MORE than the
 * base still satisfies the contract, and narrowing would break this package's own callers for no gain —
 * the implementation floors the level at ERROR either way (`floorAtError`, `logger.ts`).
 */
export interface IObservabilityLogger<TSeverity = number> extends ObservabilityLoggerContract<TSeverity> {
  createChild: (options?: { logLevel?: LogLevel }) => IObservabilityLogger<TSeverity>
  /** `LogLevel` is a subset of `LogLevelName`, so this narrows the contract's return. */
  getLevelName: () => LogLevel
}

export interface MetricOptions {
  dimensions?: MetricDimensions
  metadata?: Record<string, unknown>
}

export interface MetricRecord extends RecordEnvelope {
  signal: 'metrics'
  timestamp: string
  /** Backend only — the frontend has no namespace concept and the collector must not fabricate one. */
  namespace?: string
  name: string
  /** ALWAYS an array: `array<double>` at rest, so a scalar can error every query on the partition. Counter/updowncounter: one point, the window's sum; gauge/histogram: one point per sample. */
  value: number[]
  unit: MetricUnit
  /** Absent only on rows written before the field existed; treat absence as unknown, never `counter`. */
  kind?: MetricKind
  /**
   * REQUIRED, unlike `kind`: `kind` was retrofitted onto a table that already had rows, so absence
   * there means "unknown". This one is enforced at every emit site from the start, so a NULL at rest
   * can only be a pre-field row — which is delta by construction, since nothing has ever emitted
   * cumulative. That is what lets `v_metrics_1m` keep SUMming legacy counter rows.
   */
  temporality: MetricTemporality
  dimensions?: MetricDimensions
  /** Unindexed — the home for high-cardinality ids. */
  metadata?: Record<string, unknown>
  /** OTel resource `service.version`; see `LogRecord.serviceVersion`. OMITTED when the env is unset. */
  serviceVersion?: string
  /**
   * When the delta window CLOSED (OTel `time_unix_nano`). `timestamp` is stamped at the first sample of
   * a pending key and later samples join the same record, so it already is the window START; this is
   * the end, stamped at publish. Absent on records that never sat in the pending map (internal
   * counters stamp it equal to `timestamp`; past-cap records and web-origin metrics fall back to
   * `ingestTs` at export).
   */
  endTimestamp?: string
}

export interface IObservabilityMetrics {
  /** `kind` is positional and required because it is instrument identity, not an option. */
  addMetric: (name: string, unit: MetricUnit, kind: MetricKind, value: number, options?: MetricOptions) => void
  startTimer: (name: string, options?: MetricOptions) => () => void
}

/** OTel SpanKind — without it an inbound handler span cannot be told from the outbound call it makes. */
export const SPAN_KIND = {
  Internal: 'INTERNAL',
  Server: 'SERVER',
  Client: 'CLIENT',
  Producer: 'PRODUCER',
  Consumer: 'CONSUMER',
} as const

export type SpanKind = (typeof SPAN_KIND)[keyof typeof SPAN_KIND]

export interface SpanEvent {
  name: string
  timestamp: string
  attributes?: Record<string, unknown>
}

export interface TraceRecord extends RecordEnvelope {
  signal: 'traces'
  spanId: string
  /** Absent on the root span. */
  parentSpanId?: string
  name: string
  startTime: string
  endTime: string
  durationMs: number
  status: SpanStatus
  /** OTel `Status.description` — the only human-readable account of WHY a span failed. Omitted when the producer set none, so absence means "no description", never "not an error". */
  statusMessage?: string
  /** Absent on legacy rows and on web/mobile spans; treat absence as unspecified, never INTERNAL. */
  kind?: SpanKind
  attributes?: SpanAttributes
  events?: SpanEvent[]
  /**
   * OTel instrumentation scope — WHICH instrumentation produced the span (`@opentelemetry/instrumentation-mongodb`
   * vs a hand-made one). Per-span and varying, so nothing else at rest can recover it. Absent on legacy rows.
   */
  scopeName?: string
  scopeVersion?: string
  /** OTel resource `service.version`; see `LogRecord.serviceVersion`. */
  serviceVersion?: string
  /** See `SpanLink`. Absent, never `[]`, when the producer set none. */
  links?: SpanLink[]
}

// RUM shape: sessionId (per tab, server-stamped) > viewId (per page-view) > actionId, 1:1 with spanId.
// The `viewId` page-view join is load-bearing; the click->span link is best-effort.

export interface InteractionRecord extends RecordEnvelope {
  signal: 'interactions'
  ts: string
  /** Shape detection MUST test this BEFORE the trace predicate — an action also carries `name` and `spanId`. */
  interactionType: InteractionType
  /** From `data-obs-id`, never element text. Coerced to a safe charset, never dropped. */
  name: string
  /** Read from the per-event `FrontendEvent.viewId`: one beacon can span two views after an SPA nav. */
  viewId: string
  /** Server-stamped from the envelope, never from an event body. */
  sessionId: string
  /** Monotonic per session; persisted so a same-tab reload cannot collide. */
  seq: number
  actionId?: string
  spanId?: string
  /** Scrubbed: query + fragment stripped, identifier-shaped path segments masked. */
  route?: string
  attributes?: Record<string, string>
  metadata?: Record<string, string>
  /** The envelope's commitHash ?? release, as on web logs/metrics. OMITTED when the envelope carries neither. */
  serviceVersion?: string
}

export interface IObservabilityTracer {
  /** The inbound `traceparent` trace-id, adopted verbatim, else the OTel root span's, else one minted per invocation. */
  getRootTraceId: () => string
  /** A W3C `traceparent` for an outbound message (e.g. an SQS message attribute): the invocation's trace id and the active span's id. */
  getTraceparent: () => string
}

export interface ObservabilityConfig {
  serviceName: string
  namespace: string
}

export interface ObservabilityInstruments<TSeverity = number> {
  logger: IObservabilityLogger<TSeverity>
  metrics: IObservabilityMetrics
  tracer: IObservabilityTracer
}

export interface LoggerOptions {
  serviceName: string
  logLevel?: LogLevel
  /**
   * Person/payment key names, matched exactly (ignoring case, `_`, `-`) at ANY depth; a denied key survives
   * as `[denied]`. Defaults to `DEFAULT_CONTEXT_DENY_LIST`; `[]` turns the names off, never the credential
   * class. Use SPECIFIC compound names — `name`/`id` blank everything.
   */
  redactionDenyList?: readonly string[]
  /** Stamped as `LogRecord.serviceVersion`; the facade resolves it once from `OTEL_RESOURCE_ATTRIBUTES`. */
  serviceVersion?: string
  /** Stamped as `RecordEnvelope.serviceNamespace`; resolved with `serviceVersion`. */
  serviceNamespace?: string
}

export interface MetricsOptions {
  serviceName: string
  namespace: string
  /** Stamped as `MetricRecord.serviceVersion`; see `LoggerOptions.serviceVersion`. */
  serviceVersion?: string
  /** See `LoggerOptions.serviceNamespace`. */
  serviceNamespace?: string
}

export interface CollectorResult {
  accepted: number
  rejected: number
}
