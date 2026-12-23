import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ObservabilityBuffer, SAMPLE_RATE_ENV } from '../buffer.js'
import {
  applyHttpResponseStatus,
  createLazyOtelSpanProcessor,
  installOtelTracerHook,
  registerOtelSink,
} from '../otel-bootstrap.js'
import type { OtelLambdaInstrumentationConfig, OtelTracerConfig } from '../otel-bootstrap.js'
import { createOtelSpanProcessor, redactSpanAttributes, toTraceRecord } from '../otel-exporter.js'
import type { OtelReadableSpan } from '../otel-exporter.js'
import { clearOtelSink } from './otel-context.js'

/** The browser's span id as it arrives in `traceparent` — the layer's SERVER span gets it as a REMOTE parent. */
const REMOTE_PARENT_SPAN_ID = 'b7ad6b7169203331'

// vi.hoisted: vi.mock's factory is lifted above imports, so a plain const would still be in its TDZ
const { handOverMock } = vi.hoisted(() => {
  return {
    handOverMock: vi.fn(async (_records: unknown, _options?: unknown) => {
      return { accepted: 0, rejected: 0, unreachable: false }
    }),
  }
})

/** Stand-in for a drained span record — only its identity matters to these assertions. */
const drainedRecord = { spanId: 'a'.repeat(16) } as never

vi.mock('../local-transport.js', () => {
  return { handOverRecords: handOverMock }
})

// not invented: the shape actually captured from layer-nodejs/0.23.0; pins both the semconv keys and the PII leak
const capturedClientSpan = (): OtelReadableSpan => {
  return {
    name: 'GET',
    kind: 2,
    spanContext: () => {
      return { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }
    },
    parentSpanContext: { spanId: 'c'.repeat(16) },
    startTime: [1_700_000_000, 0],
    endTime: [1_700_000_000, 250_000_000],
    status: { code: 1 },
    attributes: {
      'http.request.method': 'GET',
      'http.response.status_code': 200,
      'url.full': 'http://127.0.0.1:61312/checkout?token=SECRET123',
      'server.address': '127.0.0.1',
      'network.peer.port': 61312,
    },
    events: [],
  }
}

/** A span with no `status` key at all — `exactOptionalPropertyTypes` forbids `status: undefined`. */
const withoutStatus = (): OtelReadableSpan => {
  const span = capturedClientSpan()

  delete span.status

  return span
}

const sink = { service: 'checkAvailability.js' }

beforeEach(() => {
  handOverMock.mockClear()
})

describe('toTraceRecord — OTel ReadableSpan -> canonical TraceRecord', () => {
  it('maps the identity, timing and kind of a captured client span', () => {
    const record = toTraceRecord(capturedClientSpan(), sink)

    expect(record.spanId).toBe('b'.repeat(16))
    expect(record.parentSpanId).toBe('c'.repeat(16))
    expect(record.name).toBe('GET')
    expect(record.kind).toBe('CLIENT')
    expect(record.status).toBe('OK')
    expect(record.durationMs).toBe(250)
    expect(record.origin).toBe('backend')
  })

  it('takes service from the SINK and traceId from the span itself', () => {
    const span = capturedClientSpan()
    const record = toTraceRecord(span, sink)

    expect(record.traceId).toBe(span.spanContext().traceId)
    expect(record.service).toBe('checkAvailability.js')
  })

  it('promotes the resource service.version to the top-level serviceVersion, not into attributes', () => {
    const record = toTraceRecord(
      { ...capturedClientSpan(), resource: { attributes: { 'service.version': 'abc123def', 'service.name': 'x' } } },
      sink,
    )

    expect(record.serviceVersion).toBe('abc123def')
    expect(record.attributes?.['service.version']).toBeUndefined()
    expect(record.attributes?.['service.name']).toBeUndefined()
  })

  it('adds no serviceVersion when the resource has none', () => {
    const record = toTraceRecord({ ...capturedClientSpan(), resource: { attributes: {} } }, sink)

    expect('serviceVersion' in record).toBe(false)
  })

  it('omits serviceVersion for an empty-string resource value — never written as an empty column', () => {
    const record = toTraceRecord({ ...capturedClientSpan(), resource: { attributes: { 'service.version': '' } } }, sink)

    expect('serviceVersion' in record).toBe(false)
  })

  it('maps instrumentationScope (current SDK) onto scopeName/scopeVersion', () => {
    const record = toTraceRecord(
      {
        ...capturedClientSpan(),
        instrumentationScope: { name: '@opentelemetry/instrumentation-http', version: '0.57.1' },
      },
      sink,
    )

    expect(record.scopeName).toBe('@opentelemetry/instrumentation-http')
    expect(record.scopeVersion).toBe('0.57.1')
  })

  it('falls back to instrumentationLibrary (older SDK spelling) so a layer bump cannot NULL the column', () => {
    const record = toTraceRecord(
      { ...capturedClientSpan(), instrumentationLibrary: { name: '@opentelemetry/instrumentation-mongodb' } },
      sink,
    )

    expect(record.scopeName).toBe('@opentelemetry/instrumentation-mongodb')
    expect('scopeVersion' in record).toBe(false)
  })

  it('omits scope fields entirely when neither spelling is present', () => {
    const record = toTraceRecord(capturedClientSpan(), sink)

    expect('scopeName' in record).toBe(false)
    expect('scopeVersion' in record).toBe(false)
  })

  it('maps links from the nested context shape and redacts their attributes', () => {
    const record = toTraceRecord(
      {
        ...capturedClientSpan(),
        links: [
          {
            context: { traceId: 'f'.repeat(32), spanId: '1'.repeat(16) },
            attributes: { 'messaging.message.id': 'm-1', 'url.full': 'https://x.test/cb?token=LINKSECRET' },
          },
          { context: { traceId: 'e'.repeat(32), spanId: '2'.repeat(16) } },
        ],
      },
      sink,
    )

    expect(record.links).toHaveLength(2)
    expect(record.links?.[0]).toMatchObject({ traceId: 'f'.repeat(32), spanId: '1'.repeat(16) })
    expect(record.links?.[0]?.attributes?.['messaging.message.id']).toBe('m-1')
    expect(JSON.stringify(record.links)).not.toContain('LINKSECRET')
    // no attributes ⇒ the key is absent, mirroring `SpanEvent`
    expect(record.links?.[1]).toStrictEqual({ traceId: 'e'.repeat(32), spanId: '2'.repeat(16) })
  })

  it('omits links when the span has none — absent, never []', () => {
    expect('links' in toTraceRecord(capturedClientSpan(), sink)).toBe(false)
    expect('links' in toTraceRecord({ ...capturedClientSpan(), links: [] }, sink)).toBe(false)
  })

  it('maps every OTel SpanKind ordinal to the canonical string', () => {
    const kinds = [0, 1, 2, 3, 4].map((k) => {
      return toTraceRecord({ ...capturedClientSpan(), kind: k }, sink).kind
    })

    expect(kinds).toStrictEqual(['INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER'])
  })

  it('maps OTel status ordinals, defaulting an absent status to UNSET', () => {
    const statuses = [
      toTraceRecord({ ...capturedClientSpan(), status: { code: 0 } }, sink).status,
      toTraceRecord({ ...capturedClientSpan(), status: { code: 2 } }, sink).status,
      toTraceRecord(withoutStatus(), sink).status,
    ]

    expect(statuses).toStrictEqual(['UNSET', 'ERROR', 'UNSET'])
  })

  // F-06: `status.message` was declared on OtelReadableSpan and then never read, so every span's
  // error description was dropped on the floor. Positive control: deleting the `record.statusMessage`
  // assignment in `toTraceRecord` makes the first case below fail (`undefined` !== 'boom').
  it('maps status.message onto statusMessage (F-06)', () => {
    const record = toTraceRecord({ ...capturedClientSpan(), status: { code: 2, message: 'boom' } }, sink)

    expect(record.status).toBe('ERROR')
    expect(record.statusMessage).toBe('boom')
  })

  it('scrubs PII out of statusMessage like any other free text', () => {
    const record = toTraceRecord(
      { ...capturedClientSpan(), status: { code: 2, message: 'failed for lead@example.com' } },
      sink,
    )

    expect(record.statusMessage).not.toContain('lead@example.com')
  })

  it('omits statusMessage entirely when the producer set none — never undefined, never an empty string', () => {
    const absent = toTraceRecord({ ...capturedClientSpan(), status: { code: 2 } }, sink)
    const empty = toTraceRecord({ ...capturedClientSpan(), status: { code: 2, message: '' } }, sink)

    expect('statusMessage' in absent).toBe(false)
    expect('statusMessage' in empty).toBe(false)
    expect('statusMessage' in toTraceRecord(withoutStatus(), sink)).toBe(false)
  })

  it('omits parentSpanId on a root span rather than emitting undefined', () => {
    const root = { ...capturedClientSpan() }

    delete root.parentSpanContext

    expect('parentSpanId' in toTraceRecord(root, sink)).toBe(false)
  })

  it('reads the legacy bare parentSpanId when parentSpanContext is absent', () => {
    const legacy = { ...capturedClientSpan(), parentSpanId: 'e'.repeat(16) }

    delete legacy.parentSpanContext

    expect(toTraceRecord(legacy, sink).parentSpanId).toBe('e'.repeat(16))
  })

  it('keeps parentSpanId for a REMOTE parent — it is the cross-tier link to the browser span, root or not', () => {
    const remoteParent = {
      ...capturedClientSpan(),
      parentSpanContext: { spanId: REMOTE_PARENT_SPAN_ID, isRemote: true },
    }

    expect(toTraceRecord(remoteParent, sink).parentSpanId).toBe(REMOTE_PARENT_SPAN_ID)
  })

  it('does NOT stamp _v / eventId / ingestTs — the buffer owns those', () => {
    const record = toTraceRecord(capturedClientSpan(), sink) as Record<string, unknown>

    expect('_v' in record).toBe(false)
    expect('eventId' in record).toBe(false)
    expect('ingestTs' in record).toBe(false)
  })
})

describe('redactSpanAttributes — the CONFIRMED PII leak', () => {
  it('strips the query token the layer emits verbatim in url.full', () => {
    // leak observed live (08-security-privacy-rollout.md §1.3); span attributes retained 365 days
    const attrs = redactSpanAttributes(capturedClientSpan().attributes)

    expect(JSON.stringify(attrs)).not.toContain('SECRET123')
    expect(JSON.stringify(attrs)).not.toContain('token=')
  })

  it('covers the deprecated http.url spelling too, so older records stay protected', () => {
    const attrs = redactSpanAttributes({ 'http.url': 'https://x.test/reset?token=abc123' })

    expect(JSON.stringify(attrs)).not.toContain('abc123')
  })

  it('covers url.query, which the SERVER span carries separately from url.full', () => {
    const attrs = redactSpanAttributes({ 'url.query': 'token=abc123&x=1' })

    expect(JSON.stringify(attrs)).not.toContain('abc123')
  })

  it('drops db.statement outright — scrubbing it is false protection', () => {
    // scrubText leaves an opaque id untouched (matches no email/phone/JWT/card rule); dropping is the only honest answer
    const attrs = redactSpanAttributes({
      'db.statement': '{"find":"orders","filter":{"bookingId":"7051cd10-6283-11ec-90d6-0242ac120003"}}',
      'db.operation': 'find',
      'db.collection': 'orders',
    })

    expect(JSON.stringify(attrs)).not.toContain('7051cd10')
    expect(attrs?.['db.statement']).toBeUndefined()
    // The query SHAPE is still recoverable from these, which is why dropping the text is affordable.
    expect(attrs?.['db.operation']).toBe('find')
    expect(attrs?.['db.collection']).toBe('orders')
  })

  it('drops db.query.text and db.query.parameter too (the newer semconv spellings)', () => {
    const attrs = redactSpanAttributes({
      'db.query.text': 'SELECT * FROM orders WHERE id = 12345',
      'db.query.parameter': '12345',
    })

    expect(attrs).toBeUndefined()
  })

  // semconv makes `db.query.parameter` a namespace emitting one attribute PER parameter, not a bare key
  it('drops per-parameter db.query.parameter.<key> attributes, not just the bare namespace', () => {
    const attrs = redactSpanAttributes({
      'db.query.parameter.email': 'jane.doe@example.com',
      'db.query.parameter.0': '4111111111111111',
    })

    expect(attrs).toBeUndefined()
  })

  it('does not drop unrelated keys that merely share the db. prefix', () => {
    const attrs = redactSpanAttributes({ 'db.operation': 'find', 'db.query.parameters_count': '2' })

    expect(attrs?.['db.operation']).toBe('find')
    expect(attrs?.['db.query.parameters_count']).toBe('2')
  })

  it('masks identifier segments in url.path rather than passing them through', () => {
    // `/orders/12345/items` survives scrubText untouched; stripUrlQuery masks the id segment.
    const attrs = redactSpanAttributes({ 'url.path': '/orders/12345/items' })

    expect(attrs?.['url.path']).not.toContain('12345')
  })

  it('keeps the non-sensitive semconv attributes intact', () => {
    const attrs = redactSpanAttributes(capturedClientSpan().attributes)

    expect(attrs?.['http.request.method']).toBe('GET')
    expect(attrs?.['http.response.status_code']).toBe(200)
  })

  it('joins array values instead of dropping them (Athena map<string,string> would NULL them)', () => {
    // asserted on the whole object: noPropertyAccessFromIndexSignature vs the eslint autofixer disagree on `.k` vs `['k']`
    expect(redactSpanAttributes({ k: ['a', 'b'] })).toStrictEqual({ k: 'a,b' })
  })

  it('drops null/undefined leaves rather than writing them into the map', () => {
    expect(redactSpanAttributes({ a: null, b: undefined, c: 'keep' })).toStrictEqual({ c: 'keep' })
  })

  it('returns undefined for an empty bag so the field is omitted, not empty', () => {
    expect(redactSpanAttributes({})).toBeUndefined()
    expect(redactSpanAttributes(undefined)).toBeUndefined()
  })
})

describe('createOtelSpanProcessor', () => {
  it('pushes the mapped record onto the shared buffer', () => {
    const push = vi.fn()

    createOtelSpanProcessor({ ...sink, buffer: { push } }).onEnd(capturedClientSpan())

    expect(push).toHaveBeenCalledTimes(1)
    expect(push.mock.calls[0]?.[0]).toMatchObject({ name: 'GET', kind: 'CLIENT' })
  })

  it('nEVER throws out of onEnd — a telemetry fault must not become a request fault', () => {
    const push = vi.fn(() => {
      throw new Error('buffer exploded')
    })

    expect(() => {
      return createOtelSpanProcessor({ ...sink, buffer: { push } }).onEnd(capturedClientSpan())
    }).not.toThrow()
  })
})

describe('installOtelTracerHook — the layer hook', () => {
  const LAYER_ENV = { AWS_LAMBDA_EXEC_WRAPPER: '/opt/otel-handler' }

  beforeEach(() => {
    clearOtelSink()
    delete (globalThis as { configureTracer?: unknown }).configureTracer
    delete (globalThis as { configureLambdaInstrumentation?: unknown }).configureLambdaInstrumentation
  })

  it('does NOT install the hook when the layer is not attached', () => {
    expect(installOtelTracerHook({})).toBe(false)
    expect((globalThis as { configureTracer?: unknown }).configureTracer).toBeUndefined()
    expect((globalThis as { configureLambdaInstrumentation?: unknown }).configureLambdaInstrumentation).toBeUndefined()
  })

  it('sets the aws-lambda responseHook, keeping the rest of that config', () => {
    installOtelTracerHook(LAYER_ENV)

    const hook = (
      globalThis as {
        configureLambdaInstrumentation?: (c: OtelLambdaInstrumentationConfig) => OtelLambdaInstrumentationConfig
      }
    ).configureLambdaInstrumentation

    expect(hook?.({ keep: 'me' })).toMatchObject({ keep: 'me', responseHook: applyHttpResponseStatus })
  })

  it('installs a NON-EMPTY spanProcessors, which is what suppresses the layer OTLP exporter', () => {
    expect(installOtelTracerHook(LAYER_ENV)).toBe(true)

    const hook = (globalThis as { configureTracer?: (c: OtelTracerConfig) => OtelTracerConfig }).configureTracer

    // The layer only pushes its own BatchSpanProcessor(OTLPTraceExporter) when this array is empty.
    expect(hook?.({ spanProcessors: [] })?.spanProcessors).toHaveLength(1)
  })

  it('preserves the rest of the layer config it is handed', () => {
    installOtelTracerHook(LAYER_ENV)

    const hook = (globalThis as { configureTracer?: (c: OtelTracerConfig) => OtelTracerConfig }).configureTracer

    expect(hook?.({ spanProcessors: [], resource: 'keep-me' })).toMatchObject({ resource: 'keep-me' })
  })
})

describe('applyHttpResponseStatus — the invocation span status from the returned response', () => {
  const createSpan = () => {
    return { setAttribute: vi.fn(), setStatus: vi.fn() }
  }

  it.each([500, 503, 570])('marks a returned %i ERROR and records the status code', (statusCode) => {
    const span = createSpan()

    applyHttpResponseStatus(span, { res: { statusCode } })

    expect(span.setAttribute).toHaveBeenCalledWith('http.response.status_code', statusCode)
    expect(span.setStatus).toHaveBeenCalledWith({ code: 2 })
  })

  it.each([200, 202, 400, 404, 413])('records %i but leaves the status UNSET', (statusCode) => {
    const span = createSpan()

    applyHttpResponseStatus(span, { res: { statusCode } })

    expect(span.setAttribute).toHaveBeenCalledWith('http.response.status_code', statusCode)
    expect(span.setStatus).not.toHaveBeenCalled()
  })

  it.each([
    ['a throw (the instrumentation sets ERROR itself)', { err: new Error('boom') }],
    ['a non-HTTP result', { res: { ok: true } }],
    ['no result', { res: undefined }],
    ['a null result', { res: null }],
  ])('leaves the span untouched for %s', (_label, info) => {
    const span = createSpan()

    applyHttpResponseStatus(span, info)

    expect(span.setAttribute).not.toHaveBeenCalled()
    expect(span.setStatus).not.toHaveBeenCalled()
  })
})

describe('lazy sink resolution', () => {
  beforeEach(clearOtelSink)

  it('drops spans that arrive before the facade registers a sink', () => {
    expect(() => {
      return createLazyOtelSpanProcessor().onEnd(capturedClientSpan())
    }).not.toThrow()
  })

  it('delivers once the facade registers — the bootstrap runs before the buffer exists', () => {
    const push = vi.fn()

    registerOtelSink({
      ...sink,
      buffer: {
        push,
        drain: () => {
          return []
        },
      },
    })

    createLazyOtelSpanProcessor().onEnd(capturedClientSpan())

    expect(push).toHaveBeenCalledTimes(1)
  })
})

describe('forceFlush — how the invocation ROOT span leaves the process', () => {
  beforeEach(clearOtelSink)

  // the root span closes AFTER the finally has handed over; without this it dies with the container
  it('drains the buffer and hands the records over', async () => {
    registerOtelSink({
      ...sink,
      buffer: {
        push: vi.fn(),
        drain: () => {
          return [drainedRecord]
        },
      },
    })

    await createLazyOtelSpanProcessor().forceFlush()

    expect(handOverMock).toHaveBeenCalledTimes(1)
    expect(handOverMock.mock.calls[0]?.[0]).toStrictEqual([drainedRecord])
  })

  it('is a plain handover — it carries no options', async () => {
    registerOtelSink({
      ...sink,
      buffer: {
        push: vi.fn(),
        drain: () => {
          return [drainedRecord]
        },
      },
    })

    await createLazyOtelSpanProcessor().forceFlush()

    expect(handOverMock.mock.calls[0]).toHaveLength(1)
  })

  // A-D1: the handler's final drain applies AND RESETS the sticky-error verdict; the root span
  // arrives after it. Unforced, this drain sampled the span by traceId alone, so an ERROR invocation
  // kept every log line and lost the one record they join on.
  it('drains FORCED, so an ERROR invocation keeps its root span at a sub-1 sample rate', async () => {
    const previousRate = process.env[SAMPLE_RATE_ENV]

    process.env[SAMPLE_RATE_ENV] = '0.01'

    try {
      const buffer = new ObservabilityBuffer()
      // OTEP-235 keeps iff the low 56 bits >= the threshold; all-zero sits at the bottom and is never sampled in at 0.01.
      const traceId = '0'.repeat(32)

      buffer.push({
        signal: 'logs',
        service: 'svc',
        origin: 'backend',
        ts: '2026-01-01T00:00:00.000Z',
        level: 'ERROR',
        message: 'boom',
        traceId,
      })

      // The handler's own final drain: sticky error keeps the log, and the flag resets here.
      expect(buffer.drain()).toHaveLength(1)

      buffer.push({
        signal: 'traces',
        service: 'svc',
        origin: 'backend',
        traceId,
        spanId: 'a'.repeat(16),
        name: 'root',
        startTime: '2026-01-01T00:00:00.000Z',
        endTime: '2026-01-01T00:00:00.001Z',
        durationMs: 1,
        status: 'ERROR',
      })

      registerOtelSink({ ...sink, buffer })

      await createLazyOtelSpanProcessor().forceFlush()

      const handed = handOverMock.mock.calls[0]?.[0] as { spanId?: string }[]

      expect(handed).toHaveLength(1)
      expect(handed[0]?.spanId).toBe('a'.repeat(16))
      // Nothing was sampled out — the forced drain never consulted the sampler.
      expect(buffer.takeLossCounts()).toEqual({ dropped: 0, sampledOut: 0 })
    } finally {
      if (previousRate === undefined) {
        delete process.env[SAMPLE_RATE_ENV]
      } else {
        process.env[SAMPLE_RATE_ENV] = previousRate
      }
    }
  })

  it('is a no-op when no sink is registered', async () => {
    await expect(createLazyOtelSpanProcessor().forceFlush()).resolves.toBeUndefined()
    expect(handOverMock).not.toHaveBeenCalled()
  })

  it('never throws — it runs inside the layer flush path, where a throw breaks the invocation', async () => {
    handOverMock.mockRejectedValueOnce(new Error('extension unreachable'))

    registerOtelSink({
      ...sink,
      buffer: {
        push: vi.fn(),
        drain: () => {
          return [drainedRecord]
        },
      },
    })

    await expect(createLazyOtelSpanProcessor().forceFlush()).resolves.toBeUndefined()
  })
})
