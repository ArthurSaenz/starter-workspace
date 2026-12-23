import {
  METRIC_TEMPORALITY,
  SCHEMA_VERSION,
  SEVERITY_NUMBER,
  boundRecordSize,
  matchesServiceSegment,
  scrubText,
  stripUrlQuery,
  toFlatStringMap,
} from '../node/index.js'
import type {
  CollectorPayload,
  CollectorRecord,
  InteractionRecord,
  LogErrorDetails,
  MetricRecord,
} from '../node/index.js'
import {
  boundScalar,
  coarsenUserAgent,
  coerceEventName,
  hashIp,
  normalizeMetricValue,
  partitionDimensions,
  redactClientMap,
  redactErrorDetails,
} from './redaction.js'
import type { SecFetchMode, SecFetchSite } from './sec-fetch.js'
import {
  VALID_ORIGINS,
  hasValidEvent,
  hasValidInteractionType,
  matchesLakeInt,
  matchesLogLevel,
  matchesMetricKind,
  matchesSpanId,
  matchesTimestamp,
  matchesTraceId,
  toMetricUnit,
} from './validation.js'

/** Smallest client-claimed sampling probability the lake will weight. See the fold that reads it. */
const MIN_CLIENT_SAMPLE_RATE = 0.02

// Server-side abuse ceiling — the SDK's client-side cap binds nothing on a public endpoint; shed
// events are COUNTED into `rejected`, never dropped.
const DEFAULT_MAX_EVENTS_PER_PAYLOAD = 5_000

const VALID_PLATFORMS: ReadonlySet<unknown> = new Set(['web', 'ios', 'android'])
// A store version (`1.93.0`, `7.0.4.12`): anything else on a public endpoint is a free-text GROUP BY axis.
const APP_VERSION_SHAPE = /^\d{1,4}(?:\.\d{1,6}){0,3}$/

export interface RedactionInput {
  sourceIp: string | undefined
  userAgent: string | undefined
  /** Normalized (`sec-fetch.ts`): always a value, so the server key shadows a client key of any case. */
  secFetchMode: SecFetchMode
  secFetchSite: SecFetchSite
}

/** Project-owned values: the package holds no defaults, so a missing one is a type error, not a silent fallback. */
export interface MapAndRedactOptions {
  /** Frontend `service` names the endpoint accepts; anything else refuses the envelope. */
  allowedServices: readonly string[]
  /** LOW-cardinality metric dimension keys kept in the indexed `dimensions` map. */
  allowedDimensionKeys: readonly string[]
  /** `undefined` or empty omits `ipHash` (fail closed). */
  ipHashSalt: string | undefined
  /** Default 5000. The envelope context is copied into every record, so this bounds the output too. */
  maxEventsPerPayload?: number
}

export interface MapAndRedactResult {
  records: CollectorRecord[]
  rejected: number
  /**
   * The ENVELOPE was refused (unknown service, bad origin, missing `_v`) — as opposed to a valid batch
   * whose events were shed or failed delivery. Only this distinction justifies a 4xx: it is the caller's
   * request that is wrong, and it will be wrong on every retry until the caller changes.
   */
  envelopeRejected: boolean
}

/** Pure, testable core: validate, redact server-side, stamp `ingestTs`, map to canonical records. */
export const mapAndRedact = (
  payload: CollectorPayload,
  redaction: RedactionInput,
  options: MapAndRedactOptions,
  // eslint-disable-next-line sonarjs/cognitive-complexity -- moved unchanged; one pass per signal keeps every reject counted in one place
): MapAndRedactResult => {
  const allEvents = Array.isArray(payload?.events) ? payload.events : []
  // Shed BEFORE any mapping work so an oversized payload costs O(ceiling) rather than O(payload).
  const events = allEvents.slice(0, options.maxEventsPerPayload ?? DEFAULT_MAX_EVENTS_PER_PAYLOAD)
  const shed = allEvents.length - events.length

  // Both, not either: `matchesServiceSegment` is the at-rest charset guard, the allow-list is the identity check.
  const envelopeValid =
    Boolean(payload) &&
    payload._v === SCHEMA_VERSION &&
    matchesServiceSegment(payload.service) &&
    options.allowedServices.includes(payload.service) &&
    VALID_ORIGINS.has(payload.origin)

  if (!envelopeValid) {
    return { records: [], rejected: allEvents.length, envelopeRejected: true }
  }

  const ingestTs = new Date().toISOString()
  const sessionId = boundScalar(payload.context?.sessionId)
  const release = boundScalar(payload.context?.release)
  const commitHash = boundScalar(payload.context?.commitHash)
  const rawPlatform = payload.context?.platform
  const boundedAppVersion = boundScalar(payload.context?.appVersion)

  // `undefined`, not omitted, when invalid: the spread then also overwrites a same-named client key.
  const clientPlatformFold = {
    platform: VALID_PLATFORMS.has(rawPlatform) ? rawPlatform : undefined,
    appVersion:
      boundedAppVersion !== undefined && APP_VERSION_SHAPE.test(boundedAppVersion) ? boundedAppVersion : undefined,
  }

  const redactedContext: Record<string, unknown> = {
    release,
    commitHash,
    sessionId,
    url: stripUrlQuery(payload.context?.url),
    ipHash: hashIp(redaction.sourceIp, options.ipHashSalt),
    uaFamily: coarsenUserAgent(redaction.userAgent),
    secFetchMode: redaction.secFetchMode,
    secFetchSite: redaction.secFetchSite,
    ...clientPlatformFold,
  }

  // `interactions.metadata` never got `redactedContext`, so the request facts and the platform fold are folded in alone.
  const secFetchFold = { secFetchMode: redaction.secFetchMode, secFetchSite: redaction.secFetchSite }

  // OTel resource `service.version` for web-origin logs/metrics/events: the backend facade reads it from
  // `OTEL_RESOURCE_ATTRIBUTES`, the browser has no such env, so the deploy axis is the envelope's
  // commit hash (the finer of the two) with `release` as the fallback. OMITTED, never `undefined`,
  // when the envelope carries neither — a `null` leaf on every row is not "unknown", it is a value.
  const serviceVersion = commitHash ?? release
  const serviceVersionFold = serviceVersion === undefined ? {} : { serviceVersion }

  const records: CollectorRecord[] = []
  let rejected = shed
  // Same silent-collapse vector as an invalid shape: two events sharing one id in this envelope would
  // dedup down to one row in Athena. Scoped to this call — one envelope, one partition-key check.
  const seenEventIds = new Set<string>()

  // Enforce the per-record size limit as records are built so no giant record 5xxs the batch.
  const appendRecord = (record: CollectorRecord): void => {
    const bounded = boundRecordSize(record)

    if (!bounded) {
      rejected += 1

      return
    }

    records.push(bounded)
  }

  for (const event of events) {
    if (!hasValidEvent(event)) {
      rejected += 1
      continue
    }

    // Lowercased because EVENT_ID_SHAPE is case-insensitive but the dedup views partition on the raw
    // string: a redelivered `ABC…` beside `abc…` would survive dedup as two rows.
    const eventId = event.eventId.toLowerCase()

    if (seenEventIds.has(eventId)) {
      rejected += 1
      continue
    }

    seenEventIds.add(eventId)

    // Present-but-malformed only: the join key is optional, a forged one is not.
    if (event.traceId !== undefined && !matchesTraceId(event.traceId)) {
      rejected += 1
      continue
    }

    // Both `ts` spellings are the record's own time axis; unparsed, the column held free text.
    if (!matchesTimestamp(event.ts)) {
      rejected += 1
      continue
    }

    // RANGE-BOUNDED AND FLOORED, not trusted. This endpoint is public and unauthenticated, and
    // `sampleRate` becomes a MULTIPLIER downstream: every reader computes `1 / sampleRate`. Bounding the
    // range alone is not enough — 0 makes the reciprocal infinite, but a well-formed 0.001 is worse in
    // practice, because it passes every shape check and silently weighs one forged event as a thousand.
    // The floor is the lowest rate any deployment actually configures (prod web is 0.2), with an order of
    // magnitude of headroom. Anything below it, or outside (0,1), is dropped rather than clamped: absent
    // reads as 1, so a rejected claim under-counts by at most one record instead of inflating by 1/rate.
    const rawSampleRate = event.sampleRate

    const sampleRateFold =
      typeof rawSampleRate === 'number' &&
      Number.isFinite(rawSampleRate) &&
      rawSampleRate >= MIN_CLIENT_SAMPLE_RATE &&
      rawSampleRate < 1
        ? { sampleRate: rawSampleRate }
        : {}

    const base = {
      _v: payload._v,
      service: payload.service,
      // A web app is its own deployable, so it is its own namespace — the backend's is the app a handler-level `service` belongs to.
      serviceNamespace: payload.service,
      origin: payload.origin,
      eventId,
      ingestTs,
      ...(event.traceId ? { traceId: event.traceId } : {}),
      ...sampleRateFold,
    }

    // Per-event: an SPA nav re-mints the view mid-batch, so `redactedContext` cannot carry it.
    const viewId = boundScalar(event.viewId)
    const viewIdFold = viewId === undefined ? {} : { viewId }

    if (event.signal === 'logs') {
      const method = boundScalar(event.payload['method'])
      const requestId = boundScalar(event.payload['requestId'])
      const error = event.payload['error']
      const level = event.payload['level']

      // VALIDATED, not cast: `severityNumber` is derived from it and every severity filter keys on it.
      if (!matchesLogLevel(level)) {
        rejected += 1
        continue
      }

      appendRecord({
        ...base,
        // PASSED THROUGH, not re-derived: `hasValidEvent` already checked this against `VALID_SIGNALS`,
        // and it is what the transform routes on instead of duck-typing `level` + `message`.
        signal: event.signal,
        ts: event.ts,
        level,
        // Derived server-side from `level`: a client could otherwise hide its errors from severity filters.
        severityNumber: SEVERITY_NUMBER[level],
        message: scrubText(String(event.payload['message'] ?? '')),
        context: toFlatStringMap({ ...redactClientMap(event.payload['context']), ...redactedContext, ...viewIdFold }),
        // F-05: the SDK has always put the active action span on the envelope and this branch dropped
        // it, so a frontend error could be joined to a page-view but never to the span it happened
        // inside. Validated by SHAPE and never scrubbed, for the reason the trace branch below states:
        // `scrubText`'s Luhn-gated card rule matches an all-digit 16-hex span id and would rewrite it.
        ...(matchesSpanId(event.spanId) ? { spanId: event.spanId } : {}),
        ...(method === undefined ? {} : { method }),
        ...(requestId === undefined ? {} : { requestId }),
        ...(error ? { error: redactErrorDetails(error as LogErrorDetails) } : {}),
        ...serviceVersionFold,
      })

      continue
    }

    if (event.signal === 'metrics') {
      // `overflow` is spread BEFORE the server-authoritative context so that still wins on a collision.
      const { dimensions, overflow } = partitionDimensions(event.payload['dimensions'], options.allowedDimensionKeys)

      // `undefined` means structurally malformed; coercing to `''` writes an unactionable empty group.
      const metricName = coerceEventName(event.payload['name'])

      if (metricName === undefined) {
        rejected += 1
        continue
      }

      appendRecord({
        ...base,
        signal: event.signal,
        timestamp: event.ts,
        // A `GROUP BY` axis: a caller must control neither its content nor its cardinality.
        name: metricName,
        value: normalizeMetricValue(event.payload['value']),
        unit: toMetricUnit(event.payload['unit']),
        // VALIDATED, not cast: an unrecognised kind yields a silent NULL that reads as "no anomaly".
        ...(matchesMetricKind(event.payload['kind']) ? { kind: event.payload['kind'] } : {}),
        // Server-stamped, never read from the payload — same reasoning as `severityNumber` above. A
        // web client emits one point per measurement and carries no running total, so every browser
        // metric is delta by construction; letting a caller declare 'cumulative' would only give it a
        // way to silently remove its own metrics from `v_metrics_1m`'s SUM.
        temporality: METRIC_TEMPORALITY.Delta,
        metadata: toFlatStringMap({
          ...redactClientMap(event.payload['metadata']),
          ...overflow,
          ...redactedContext,
          ...viewIdFold,
        }),
        ...(Object.keys(dimensions).length > 0
          ? { dimensions: dimensions as NonNullable<MetricRecord['dimensions']> }
          : {}),
        ...serviceVersionFold,
      })

      continue
    }

    if (event.signal === 'interactions') {
      const body = event.payload
      const coercedName = coerceEventName(body['name'])
      // Three sources: `viewId`/`spanId`/`seq` ride the event ENVELOPE (one beacon can carry two views'
      // events), `sessionId` is server-stamped from `payload.context`, the rest is the event body.
      const spanId = event.spanId
      const seq = event.seq
      const interactionType = body['interactionType']

      // `name` is coerced, never dropped, but a record missing its page/ordering key or discriminator
      // is rejected here, where it is COUNTED.
      const malformed =
        coercedName === undefined ||
        viewId === undefined ||
        !matchesLakeInt(seq) ||
        !hasValidInteractionType(interactionType)

      if (malformed) {
        rejected += 1
        continue
      }

      const actionId = boundScalar(body['actionId'])
      const route = body['route']
      const attributes = body['attributes']
      const metadata = body['metadata']

      appendRecord({
        signal: event.signal,
        ts: event.ts,
        interactionType,
        name: coercedName,
        viewId,
        // Server-stamped from the trusted envelope — a body-supplied `sessionId` cannot win.
        sessionId: sessionId as string,
        seq,
        ...(actionId === undefined ? {} : { actionId }),
        // Same SHAPE check as the logs branch — `typeof` alone let free text into the span join key.
        ...(matchesSpanId(spanId) ? { spanId } : {}),
        ...(typeof route === 'string' ? { route: stripUrlQuery(route) } : {}),
        ...(attributes ? { attributes: toFlatStringMap(redactClientMap(attributes)) } : {}),
        metadata: toFlatStringMap({ ...redactClientMap(metadata), ...secFetchFold, ...clientPlatformFold }),
        ...serviceVersionFold,
        // Spread `base` LAST so a caller cannot override the server-stamped envelope.
        ...base,
      } as InteractionRecord)

      continue
    }

    // Unreachable for a valid event (`traces` is not an accepted signal); counted so a new SIGNAL value
    // added without a branch here is rejected loudly rather than written with the wrong shape.
    rejected += 1
  }

  return { records, rejected, envelopeRejected: false }
}
