/** First-party span processor for the `opentelemetry-lambda` layer: rents its auto-instrumentation but not its OTLP delivery, landing spans on our own buffer. No `@opentelemetry/*` dependency: span types stay structural so a layer SDK bump cannot break the build, and the active span is read through the API's global registry (`active-span.ts`). */
import type { ObservabilityBuffer, SpanSink } from './buffer.js'
import type { SpanAttributes, SpanEvent, SpanKind, SpanLink, SpanStatus, TraceRecord } from './interfaces.js'
import { SIGNAL, SPAN_KIND } from './interfaces.js'
import { SERVICE_NAMESPACE_ATTRIBUTE, SERVICE_VERSION_ATTRIBUTE } from './otel-env.js'
import { scrubText, stripUrlQuery } from './redact.js'

/** `[seconds, nanoseconds]` — OTel's wire clock. */
type OtelHrTime = readonly [number, number]

/** OTel `InstrumentationScope` — which instrumentation minted the span. */
interface OtelInstrumentationScope {
  name: string
  version?: string
}

/** OTel `Link` as the SDK exposes it: the target ids sit under `context`, not flat on the link. */
interface OtelSpanLink {
  context: { traceId: string; spanId: string }
  attributes?: Record<string, unknown>
}

/** Subset of OTel's `ReadableSpan` this mapper reads, typed structurally (see file header). Covers SDK-version drift: `parentSpanContext` is current, bare `parentSpanId` older, both absent on a root span; likewise `instrumentationScope` is current and `instrumentationLibrary` older. */
export interface OtelReadableSpan {
  name: string
  kind?: number
  spanContext: () => { traceId: string; spanId: string }
  /** `isRemote` is the SDK's own flag for a parent extracted from an inbound `traceparent` — so the SERVER span's parent is the browser's span, not a local one. The older bare `parentSpanId` shape carries no such flag. */
  parentSpanContext?: { spanId?: string; isRemote?: boolean }
  parentSpanId?: string
  instrumentationScope?: OtelInstrumentationScope
  instrumentationLibrary?: OtelInstrumentationScope
  links?: ReadonlyArray<OtelSpanLink>
  startTime: OtelHrTime
  endTime: OtelHrTime
  status?: { code?: number; message?: string }
  attributes?: Record<string, unknown>
  events?: ReadonlyArray<{ name: string; time?: OtelHrTime; attributes?: Record<string, unknown> }>
  /** OTel resource; only `service.version` (from OTEL_RESOURCE_ATTRIBUTES) is carried to the lake. */
  resource?: { attributes?: Record<string, unknown> }
}

/** The duck-typed processor the layer pushes spans through. */
export interface OtelSpanProcessor {
  onStart: (span: OtelReadableSpan) => void
  onEnd: (span: OtelReadableSpan) => void
  forceFlush: () => Promise<void>
  shutdown: () => Promise<void>
}

const NANOS_PER_MS = 1e6
const MS_PER_SECOND = 1000

/** OTel `SpanKind` is an ordinal on the wire; ours is a string. Index = OTel's own numbering. */
const KIND_BY_ORDINAL: readonly SpanKind[] = [
  SPAN_KIND.Internal,
  SPAN_KIND.Server,
  SPAN_KIND.Client,
  SPAN_KIND.Producer,
  SPAN_KIND.Consumer,
]

/** OTel `StatusCode`: 0 UNSET, 1 OK, 2 ERROR. */
const STATUS_BY_ORDINAL: readonly SpanStatus[] = ['UNSET', 'OK', 'ERROR']

/** URL-valued keys — carry PII in the query string (verified live: `url.full` carried a token verbatim). `http.url` is the deprecated spelling, kept for older records. */
const URL_VALUED_ATTRS = new Set(['url.full', 'url.query', 'http.url', 'http.target'])

/** Dropped outright, not scrubbed: `db.statement`/`db.query.text` carry raw query values, and `scrubText` doesn't catch an opaque identifier — measured, not assumed. `url.path` is masked instead, see `PATH_VALUED_ATTRS`. */
const DROPPED_ATTRS = new Set(['db.statement', 'db.query.text', 'db.query.parameter'])

/** `db.query.parameter` is a namespace, not a key — OTel emits one attribute per parameter, so an exact-match `Set.has` alone never catches a real one. */
const DROPPED_ATTR_PREFIXES = ['db.query.parameter.']

const shouldDropAttr = (key: string): boolean => {
  return (
    DROPPED_ATTRS.has(key) ||
    DROPPED_ATTR_PREFIXES.some((prefix) => {
      return key.startsWith(prefix)
    })
  )
}

/** Path-shaped values: keep them, but run the identifier-masking scrubber over them. */
const PATH_VALUED_ATTRS = new Set(['url.path', 'http.route'])

export const hrTimeToMs = (t: OtelHrTime): number => {
  return t[0] * MS_PER_SECOND + t[1] / NANOS_PER_MS
}

const hrTimeToIso = (t: OtelHrTime): string => {
  return new Date(hrTimeToMs(t)).toISOString()
}

/** Coerces one OTel attribute value into what `SpanAttributes` allows — arrays are joined rather than dropped so the Athena SerDe (which NULLs a non-scalar leaf) doesn't lose them. */
const coerceAttrValue = (value: unknown): string | number | boolean | undefined => {
  if (value === null || value === undefined) {
    return undefined
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }

  if (Array.isArray(value)) {
    return value
      .filter((v) => {
        return v !== null && v !== undefined
      })
      .join(',')
  }

  return String(value)
}

/** Redacts + coerces the attribute bag. URL-valued keys go through `stripUrlQuery` (drops query, masks path segments); everything else through `scrubText` alone, which would otherwise miss an identifier in a URL path. */
export const redactSpanAttributes = (raw?: Record<string, unknown>): SpanAttributes | undefined => {
  if (!raw) {
    return undefined
  }

  const out: SpanAttributes = {}
  let count = 0

  for (const [key, rawValue] of Object.entries(raw)) {
    if (shouldDropAttr(key)) {
      continue
    }

    const coerced = coerceAttrValue(rawValue)

    if (coerced === undefined) {
      continue
    }

    if (typeof coerced === 'string') {
      out[key] =
        URL_VALUED_ATTRS.has(key) || PATH_VALUED_ATTRS.has(key) ? (stripUrlQuery(coerced) ?? '') : scrubText(coerced)
    } else {
      out[key] = coerced
    }

    count += 1
  }

  return count > 0 ? out : undefined
}

const mapEvents = (events?: OtelReadableSpan['events']): SpanEvent[] | undefined => {
  if (!events || events.length === 0) {
    return undefined
  }

  return events.map((e) => {
    const attributes = redactSpanAttributes(e.attributes)

    const event: SpanEvent = {
      name: e.name,
      timestamp: e.time ? hrTimeToIso(e.time) : new Date(0).toISOString(),
    }

    // Assigned conditionally — `exactOptionalPropertyTypes` makes an explicit `undefined` a type error.
    if (attributes) {
      event.attributes = attributes
    }

    return event
  })
}

/** Links are the one span field no adapter can rebuild later (`SpanLink` doc), so they are mapped even though no first-party producer sets them yet. */
const mapLinks = (links?: OtelReadableSpan['links']): SpanLink[] | undefined => {
  if (!links || links.length === 0) {
    return undefined
  }

  return links.map((l) => {
    const attributes = redactSpanAttributes(l.attributes)
    const link: SpanLink = { traceId: l.context.traceId, spanId: l.context.spanId }

    if (attributes) {
      link.attributes = attributes
    }

    return link
  })
}

const resolveParentSpanId = (span: OtelReadableSpan): string | undefined => {
  return span.parentSpanContext?.spanId ?? span.parentSpanId
}

/**
 * Maps one finished span onto the buffer's input shape. `_v`/`eventId`/`ingestTs` are stamped only by
 * `ObservabilityBuffer.push`, never here. The span's OWN trace id, always: the layer already adopts an
 * inbound `traceparent` at span start, and the inbound id read at END belongs to whatever invocation is
 * current then — a span closing after the next one adopted its header was stamped into the wrong trace.
 */
export const toTraceRecord = (
  span: OtelReadableSpan,
  sink: Pick<SpanSink, 'service'>,
): Omit<TraceRecord, '_v' | 'eventId' | 'ingestTs'> => {
  const startMs = hrTimeToMs(span.startTime)
  const endMs = hrTimeToMs(span.endTime)
  const kind = span.kind === undefined ? undefined : KIND_BY_ORDINAL[span.kind]
  const status = STATUS_BY_ORDINAL[span.status?.code ?? 0] ?? 'UNSET'

  const record: Omit<TraceRecord, '_v' | 'eventId' | 'ingestTs'> = {
    // First S3 partition key, and what the transform routes on — stated here, never re-derived downstream.
    signal: SIGNAL.Traces,
    // Sourced from the sink so auto-instrumented spans attribute like hand-emitted ones.
    service: sink.service,
    origin: 'backend',
    traceId: span.spanContext().traceId,
    spanId: span.spanContext().spanId,
    name: span.name,
    startTime: new Date(startMs).toISOString(),
    endTime: new Date(endMs).toISOString(),
    durationMs: Math.max(0, endMs - startMs),
    status,
  }

  const parentSpanId = resolveParentSpanId(span)

  if (parentSpanId) {
    record.parentSpanId = parentSpanId
  }

  // `status.code` alone says a span failed but never why — the description OTel puts here is the only
  // human-readable account of the failure, and it was declared on `OtelReadableSpan` and then dropped.
  // Scrubbed like any other free text: an instrumentation library can put a raw URL or id in it.
  // Omitted when empty rather than written as `''`, which reads at rest as "failed with no reason".
  if (typeof span.status?.message === 'string' && span.status.message.length > 0) {
    record.statusMessage = scrubText(span.status.message)
  }

  if (kind) {
    record.kind = kind
  }

  // `instrumentationScope` on the current SDK, `instrumentationLibrary` on older ones — read both so a
  // layer bump cannot silently NULL the column.
  const scope = span.instrumentationScope ?? span.instrumentationLibrary

  if (scope?.name) {
    record.scopeName = scope.name

    if (scope.version) {
      record.scopeVersion = scope.version
    }
  }

  const serviceVersion = span.resource?.attributes?.[SERVICE_VERSION_ATTRIBUTE]

  if (typeof serviceVersion === 'string' && serviceVersion.length > 0) {
    record.serviceVersion = serviceVersion
  }

  const serviceNamespace = span.resource?.attributes?.[SERVICE_NAMESPACE_ATTRIBUTE]

  if (typeof serviceNamespace === 'string' && serviceNamespace.length > 0) {
    record.serviceNamespace = serviceNamespace
  }

  const attributes = redactSpanAttributes(span.attributes)

  if (attributes) {
    record.attributes = attributes
  }

  const events = mapEvents(span.events)

  if (events) {
    record.events = events
  }

  const links = mapLinks(span.links)

  if (links) {
    record.links = links
  }

  return record
}

/** `onEnd` must never throw — it runs inside the SDK's span lifecycle, so an exception here would become a REQUEST fault. `forceFlush`/`shutdown` are no-ops; delivery is the buffer's own flush. */
export const createOtelSpanProcessor = (
  sink: Pick<SpanSink, 'service'> & { buffer: Pick<ObservabilityBuffer, 'push'> },
): OtelSpanProcessor => {
  return {
    onStart: () => {},
    onEnd: (span: OtelReadableSpan) => {
      try {
        sink.buffer.push(toTraceRecord(span, sink))
      } catch {
        // Deliberately swallowed — losing a span beats failing a request.
      }
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  }
}
