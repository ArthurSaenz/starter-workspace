import { METRIC_KIND, METRIC_UNIT, SEVERITY_NUMBER, SIGNAL } from '../node/index.js'
import type {
  CollectorPayload,
  FrontendEvent,
  InteractionType,
  LogLevel,
  MetricKind,
  MetricUnit,
  SignalType,
} from '../node/index.js'

export const VALID_ORIGINS = new Set<CollectorPayload['origin']>(['web', 'mobile'])

// `traces` is deliberately absent: the browser SDK emits none, and this endpoint is public, so accepting
// it would let anyone forge spans into the 365-day `traces` table.
export const VALID_SIGNALS = new Set<SignalType>([SIGNAL.Logs, SIGNAL.Metrics, SIGNAL.Interactions])

const VALID_METRIC_KINDS = new Set<string>(Object.values(METRIC_KIND))

export const matchesMetricKind = (value: unknown): value is MetricKind => {
  return typeof value === 'string' && VALID_METRIC_KINDS.has(value)
}

const VALID_METRIC_UNITS = new Set<string>(Object.values(METRIC_UNIT))

/**
 * `unit` is a `GROUP BY` axis like `name` and `kind`, so an unbounded caller value splits a series in a
 * 730-day table. An unknown value becomes `1` rather than dropping the reading.
 */
export const toMetricUnit = (value: unknown): MetricUnit => {
  return typeof value === 'string' && VALID_METRIC_UNITS.has(value) ? (value as MetricUnit) : METRIC_UNIT.None
}

const SPAN_ID_SHAPE = /^[0-9a-f]{16}$/
// C-D1: `traceId` is the cross-tier JOIN KEY. Passed through on `typeof === 'string'`, a forged value
// attached web events to any real backend trace; a record carrying a malformed one is rejected.
const TRACE_ID_SHAPE = /^[0-9a-f]{32}$/

/** Closed set the transform's severity filters key on — a cast let any string into the `level` column. */
const VALID_LOG_LEVELS = new Set<string>(Object.keys(SEVERITY_NUMBER))

export const matchesLogLevel = (value: unknown): value is LogLevel => {
  return typeof value === 'string' && VALID_LOG_LEVELS.has(value)
}

export const matchesTraceId = (value: unknown): value is string => {
  return typeof value === 'string' && TRACE_ID_SHAPE.test(value)
}

export const matchesSpanId = (value: unknown): value is string => {
  return typeof value === 'string' && SPAN_ID_SHAPE.test(value)
}

export const matchesTimestamp = (value: unknown): value is string => {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

// The frontend identity allow-list is the consumer's (`allowedServices` option): this endpoint is public
// and unauthenticated, so a client-supplied name is not an identity — keep the set small. A frontend
// left off it has every batch rejected while `sendBeacon`, which cannot read a response, reports success.

// Validated at the edge so an unknown value is counted as rejected here rather than landing in the lake.
const VALID_INTERACTION_TYPES = new Set<InteractionType>(['view', 'click', 'nav', 'form', 'custom', 'resource'])

export const hasValidInteractionType = (value: unknown): value is InteractionType => {
  return typeof value === 'string' && VALID_INTERACTION_TYPES.has(value as InteractionType)
}

// `seq` lands in an Athena `int` column (`obs_lake.interactions`). Measured 2026-09-14: the openx SerDe
// does NOT reject `1.5` — it silently coerces it to `1`, so a non-integer corrupts the per-view ordering
// the column exists for, with no error anywhere. Bound to Hive's signed 32-bit range, not JS's.
const MAX_INT32 = 2_147_483_647

export const matchesLakeInt = (value: unknown): value is number => {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_INT32
}

// F-24: the collector is public and unauthenticated, and `eventId` is the dedup key the Athena dedup views
// partition on — a `typeof === 'string'` check let a client collapse an entire partition onto one row.
// Shape-validating as a UUID accepts every id the SDKs mint (`safeRandomId()`, `randomUUID()`) and
// rejects a client-chosen dedup key without refusing the envelope.
const EVENT_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const hasValidEvent = (event: FrontendEvent | undefined): event is FrontendEvent => {
  if (!event) {
    return false
  }

  return (
    VALID_SIGNALS.has(event.signal) &&
    typeof event.eventId === 'string' &&
    EVENT_ID_SHAPE.test(event.eventId) &&
    Boolean(event.payload)
  )
}
