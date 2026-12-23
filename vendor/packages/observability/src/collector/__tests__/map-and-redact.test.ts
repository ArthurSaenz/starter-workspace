import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { CollectorPayload, FrontendEvent, InteractionRecord, LogRecord, MetricRecord } from '../../node/index.js'
import { toAtRestRecord } from '../../node/index.js'
import { mapAndRedact } from '../map-and-redact.js'
import type { MapAndRedactResult, RedactionInput } from '../map-and-redact.js'
import { SEC_FETCH_ABSENT } from '../sec-fetch.js'

// The collector now shape-validates `eventId` as a UUID (F-24), so a human-readable literal like
// 'evt-log-1' would be rejected outright. `uid` deterministically maps a readable label onto a
// UUID-shaped id — same seed, same id, so fixtures stay stable and distinct across tests.
const uid = (seed: string): string => {
  const hex = createHash('md5').update(seed).digest('hex')

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

const uniqueLogEvents = (count: number): FrontendEvent[] => {
  return Array.from({ length: count }, (_value, index) => {
    return { ...logEvent, eventId: uid(`evt-log-${index}`) }
  })
}

const RAW_IP = '203.0.113.7'
const IP_HASH_SALT = 'test-salt-value'

const ALLOWED_SERVICES = ['web-app', 'admin-app']
const ALLOWED_DIMENSION_KEYS = ['region']

// The salt is an option now, not an env var; the cases keep their set-up by assigning this instead.
let ipHashSalt: string | undefined

// The request's Sec-Fetch facts default to "no header", which is what every pre-existing case sent.
type RedactionArgument = Omit<RedactionInput, 'secFetchMode' | 'secFetchSite'> &
  Partial<Pick<RedactionInput, 'secFetchMode' | 'secFetchSite'>>

const collect = (payload: CollectorPayload, redaction: RedactionArgument): MapAndRedactResult => {
  return mapAndRedact(
    payload,
    { secFetchMode: SEC_FETCH_ABSENT, secFetchSite: SEC_FETCH_ABSENT, ...redaction },
    {
      allowedServices: ALLOWED_SERVICES,
      allowedDimensionKeys: ALLOWED_DIMENSION_KEYS,
      ipHashSalt,
    },
  )
}

const RAW_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

const buildPayload = (events: FrontendEvent[]): CollectorPayload => {
  return {
    _v: '1',
    service: 'web-app',
    origin: 'web',
    context: {
      release: '1.2.3',
      commitHash: 'abc123',
      sessionId: 'session-1',
      url: 'https://example.com/flights?token=secret&pii=42',
    },
    events,
  }
}

const logEvent: FrontendEvent = {
  signal: 'logs',
  ts: '2026-01-01T00:00:00.000Z',
  traceId: 'a'.repeat(32),
  eventId: uid('evt-log-1'),
  payload: { level: 'ERROR', message: 'boom', context: { feature: 'checkout' } },
}

const metricEvent: FrontendEvent = {
  signal: 'metrics',
  ts: '2026-01-01T00:00:01.000Z',
  eventId: uid('evt-metric-1'),
  payload: { name: 'LCP', value: 1234, unit: 'ms' },
}

describe('mapAndRedact — envelope viewId folds into logs/metrics (the PRIMARY correlation join)', () => {
  beforeEach(() => {
    ipHashSalt = IP_HASH_SALT
  })

  afterEach(() => {
    ipHashSalt = undefined
  })

  // the logs table has no top-level viewId column; a failed fold makes "last N actions before this ERROR" silently return nothing
  it('folds the envelope viewId into a log record context', () => {
    const withView: FrontendEvent = { ...logEvent, viewId: 'view-primary' }

    const { records } = collect(buildPayload([withView]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const context = (records[0] as LogRecord).context ?? {}

    expect(context['viewId']).toBe('view-primary')
  })

  it('folds the envelope viewId into a metric record metadata', () => {
    const withView: FrontendEvent = { ...metricEvent, viewId: 'view-primary' }

    const { records } = collect(buildPayload([withView]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const metadata = (records[0] as MetricRecord).metadata ?? {}

    expect(metadata['viewId']).toBe('view-primary')
  })

  // viewId is PER-EVENT: an SPA nav re-mints it mid-batch, so two logs in one payload can carry two views
  it('folds a DISTINCT viewId per event within one batch (SPA nav mid-batch)', () => {
    const first: FrontendEvent = { ...logEvent, eventId: uid('log-a'), viewId: 'view-a' }
    const second: FrontendEvent = { ...logEvent, eventId: uid('log-b'), viewId: 'view-b' }

    const { records } = collect(buildPayload([first, second]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(((records[0] as LogRecord).context ?? {})['viewId']).toBe('view-a')
    expect(((records[1] as LogRecord).context ?? {})['viewId']).toBe('view-b')
  })

  it('omits viewId from context when the envelope carries none (a backend-shaped FE log)', () => {
    const { records } = collect(buildPayload([logEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const context = (records[0] as LogRecord).context ?? {}

    expect(context['viewId']).toBeUndefined()
  })
})

describe('mapAndRedact', () => {
  beforeEach(() => {
    ipHashSalt = IP_HASH_SALT
  })

  afterEach(() => {
    ipHashSalt = undefined
  })

  // the client-side cap is unenforceable on a PUBLIC endpoint; this covers the server-side abuse ceiling
  it('sheds events past the server ceiling and COUNTS them as rejected, never silently', () => {
    // distinct eventIds: repeating one event would now also trip the F-24 in-envelope dedup and
    // confound the shed-cap count this test is isolating.
    const overSized = uniqueLogEvents(5_050)

    const { records, rejected } = collect(buildPayload(overSized), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(5_000)
    expect(rejected).toBe(50)
    expect(records.length + rejected).toBe(overSized.length)
  })

  it('leaves a legitimate multi-chunk payload untouched — the ceiling is abuse-only, not functional', () => {
    const multiChunk = uniqueLogEvents(600)

    const { records, rejected } = collect(buildPayload(multiChunk), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(600)
    expect(rejected).toBe(0)
  })

  it('counts EVERY event of an over-sized payload as rejected when the envelope is invalid', () => {
    const overSized = Array.from<FrontendEvent>({ length: 5_050 }).fill(logEvent)

    const { records, rejected } = collect(
      { ...buildPayload(overSized), service: 'bad/service' },
      {
        sourceIp: RAW_IP,
        userAgent: RAW_UA,
      },
    )

    expect(records).toHaveLength(0)
    expect(rejected).toBe(5_050)
  })

  it('drops/hashes the caller IP — never stores it raw', () => {
    const { records } = collect(buildPayload([logEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const context = (records[0] as LogRecord).context ?? {}

    expect(context['ipHash']).toBeTruthy()
    expect(context['ipHash']).not.toBe(RAW_IP)
    expect(JSON.stringify(records)).not.toContain(RAW_IP)
  })

  it('omits ipHash entirely (fail closed) when the salt option is absent', () => {
    ipHashSalt = undefined

    const { records } = collect(buildPayload([logEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const context = (records[0] as LogRecord).context ?? {}

    expect(context['ipHash']).toBeUndefined()
    expect(JSON.stringify(records)).not.toContain(RAW_IP)
  })

  it('salts the IP hash — same IP hashes differently under a different salt', () => {
    const first = collect(buildPayload([logEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    ipHashSalt = 'a-different-salt'
    const second = collect(buildPayload([logEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const firstHash = ((first.records[0] as LogRecord).context ?? {})['ipHash']
    const secondHash = ((second.records[0] as LogRecord).context ?? {})['ipHash']

    expect(firstHash).toBeTruthy()
    expect(secondHash).toBeTruthy()
    expect(firstHash).not.toBe(secondHash)
  })

  it('coarsens the User-Agent to a family, never the literal string', () => {
    const { records } = collect(buildPayload([logEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const context = (records[0] as LogRecord).context ?? {}

    expect(context['uaFamily']).toBe('Chrome/macOS')
    expect(JSON.stringify(records)).not.toContain(RAW_UA)
  })

  it.each([
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/128.0.6613.98 Mobile/15E148 Safari/604.1',
      'Chrome/iOS',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/129.0 Mobile/15E148 Safari/605.1.15',
      'Firefox/iOS',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 Edg/128.0.0.0',
      'Edge/Windows',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 OPR/113.0.0.0',
      'Opera/Windows',
    ],
    [
      'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36',
      'Samsung/Android',
    ],
    ['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'Bot/Other'],
    ['curl/8.4.0', 'Other/Other'],
  ])('buckets %s as %s', (userAgent, family) => {
    const { records } = collect(buildPayload([logEvent]), { sourceIp: RAW_IP, userAgent })

    expect(((records[0] as LogRecord).context ?? {})['uaFamily']).toBe(family)
  })

  it('strips the query string from context.url', () => {
    const { records } = collect(buildPayload([logEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const context = (records[0] as LogRecord).context ?? {}

    expect(context['url']).toBe('https://example.com/flights')
  })

  it.each([
    [
      'scrubs identifier path segments from context.url (server does not trust the client)',
      'https://example.com/order/PNR12345/passengers?token=secret',
      'https://example.com/order/:id/passengers',
    ],
    [
      'scrubs the GDS record-locator segment after a known PII path prefix (/booking/A1B2C3)',
      'https://example.com/booking/A1B2C3',
      'https://example.com/booking/:id',
    ],
    [
      'keeps the host of a scheme-less URL instead of scrubbing it as a path segment',
      'web3.example.com/order/x',
      'web3.example.com/order/:id',
    ],
  ])('%s', (_label, url, expected) => {
    const payload = buildPayload([logEvent])

    payload.context = { ...payload.context, url }

    const { records } = collect(payload, { sourceIp: RAW_IP, userAgent: RAW_UA })

    const context = (records[0] as LogRecord).context ?? {}

    expect(context['url']).toBe(expected)
  })

  it('stamps a server ingestTs on every mapped record', () => {
    const { records } = collect(buildPayload([logEvent, metricEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(2)
    for (const record of records) {
      expect(record.ingestTs).toBeTruthy()

      expect(() => {
        return new Date(record.ingestTs).toISOString()
      }).not.toThrow()

      expect(record.ingestTs).not.toBe(logEvent.ts)
    }
  })

  it('normalizes a scalar metric value to number[]', () => {
    const { records } = collect(buildPayload([metricEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const metric = records[0] as MetricRecord

    expect(metric.value).toEqual([1234])
  })

  it('accounts partial success — invalid events rejected, valid ones mapped', () => {
    const invalidSignal = { ...logEvent, eventId: uid('evt-bad-signal'), signal: 'bogus' } as unknown as FrontendEvent
    const missingId = { ...metricEvent, eventId: undefined } as unknown as FrontendEvent

    const { records, rejected } = collect(buildPayload([logEvent, invalidSignal, metricEvent, missingId]), {
      sourceIp: RAW_IP,
      userAgent: RAW_UA,
    })

    expect(records).toHaveLength(2)
    expect(rejected).toBe(2)
  })

  it('returns zero records for an empty batch', () => {
    const { records, rejected } = collect(buildPayload([]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(0)
  })

  it('rejects every event in an all-invalid batch', () => {
    const bad = { ...logEvent, signal: 'nope' } as unknown as FrontendEvent

    const { records, rejected } = collect(buildPayload([bad, bad]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(2)
  })

  it('rejects all events when the envelope is malformed', () => {
    const malformed = { ...buildPayload([logEvent, metricEvent]), origin: 'backend' } as unknown as CollectorPayload

    const { records, rejected } = collect(malformed, { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(2)
  })

  // `Boolean(_v)` accepted any truthy schema version, so a future or garbage `_v` was mapped as if it
  // were the one schema the transform and the lake DDL understand.
  it.each([
    ['a future schema version', '2'],
    ['a non-string', {}],
  ])('rejects the whole envelope when `_v` is %s', (_label, _v) => {
    const mismatched = { ...buildPayload([logEvent, metricEvent]), _v } as unknown as CollectorPayload

    const { records, rejected, envelopeRejected } = collect(mismatched, { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(2)
    expect(envelopeRejected).toBe(true)
  })

  // service lands in the S3 path via the transform's partitionKeys; unconstrained it corrupts the layout
  it.each([
    ['path separator', 'x/year=2020/month=01'],
    ['parent traversal', '../../etc'],
    ['whitespace', 'client ui'],
    ['newline', 'client\nui'],
    ['empty', ''],
  ])('rejects the whole envelope when service contains a %s', (_label, service) => {
    const poisoned = { ...buildPayload([logEvent, metricEvent]), service } as unknown as CollectorPayload

    const { records, rejected } = collect(poisoned, { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(2)
  })

  it('accepts an allow-listed service value', () => {
    const payload = { ...buildPayload([logEvent]), service: 'web-app' } as CollectorPayload

    const { records, rejected } = collect(payload, { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(rejected).toBe(0)
    expect(records[0]).toMatchObject({ service: 'web-app' })
  })

  // the forgery guard: public + unauthenticated + service-as-partition-key could poison the AIOps baseline
  it('rEJECTS a payload claiming a backend service name', () => {
    const forged = { ...buildPayload([logEvent]), service: 'checkAvailability.js' } as CollectorPayload

    const { records, rejected } = collect(forged, { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(1)
  })

  // the allow-list is closed, not a denylist; a retired frontend with real historical partitions is NOT re-admitted
  it('rEJECTS a charset-valid service that is not on the allow-list', () => {
    const stale = { ...buildPayload([logEvent]), service: 'retired-app' } as CollectorPayload

    const { records, rejected } = collect(stale, { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(1)
  })

  // the SDK's plain log() path does NOT scrub message; the server must not trust client redaction
  it('scrubs an email from an INFO log message server-side', () => {
    const infoEvent: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:00.000Z',
      eventId: uid('evt-info-1'),
      payload: { level: 'INFO', message: 'please contact alice@example.com about the booking' },
    }

    const { records } = collect(buildPayload([infoEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const message = (records[0] as LogRecord).message

    expect(message).not.toContain('alice@example.com')
    expect(message).toContain('[email]')
  })

  it('scrubs a phone number from an INFO log message server-side', () => {
    const infoEvent: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:00.000Z',
      eventId: uid('evt-info-phone-1'),
      payload: { level: 'INFO', message: 'please call +972-54-1234567 about the booking' },
    }

    const { records } = collect(buildPayload([infoEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const message = (records[0] as LogRecord).message

    expect(message).not.toContain('54-1234567')
    expect(message).toContain('[phone]')
  })

  it('scrubs a JWT embedded in error.stack server-side', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'

    const errorEvent: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:00.000Z',
      eventId: uid('evt-err-1'),
      payload: {
        level: 'ERROR',
        message: 'request failed',
        error: { name: 'AuthError', message: 'token rejected', stack: `at fetch (Authorization ${jwt})` },
      },
    }

    const { records } = collect(buildPayload([errorEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const error = (records[0] as LogRecord).error

    expect(error?.stack).not.toContain(jwt)
    expect(error?.stack).toContain('[redacted]')
  })

  // a nested leaf must land as a STRING (toFlatStringMap), but the deep-PII-scrub runs first
  it('deep-scrubs PII from a nested object under a context key, then flattens it to a string leaf', () => {
    const nestedEvent: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:00.000Z',
      eventId: uid('evt-nested-1'),
      payload: {
        level: 'ERROR',
        message: 'boom',
        context: { customer: { profile: { contact: 'bob@example.com' }, tier: 'gold' } },
      },
    }

    const { records } = collect(buildPayload([nestedEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const context = (records[0] as LogRecord).context ?? {}
    const rawCustomer = context['customer']

    expect(typeof rawCustomer).toBe('string')
    expect(rawCustomer).not.toContain('bob@example.com')
    const customer = JSON.parse(rawCustomer as string) as { profile: { contact: string }; tier: string }

    expect(customer.profile.contact).toBe('[email]')
    expect(customer.tier).toBe('gold')
  })

  it('deep-scrubs PII from a nested object under a metric metadata key, then flattens it to a string leaf', () => {
    const metricWithMeta: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-metric-meta-1'),
      payload: { name: 'LCP', value: 1234, unit: 'ms', metadata: { user: { contact: 'carol@example.com' } } },
    }

    const { records } = collect(buildPayload([metricWithMeta]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const metadata = (records[0] as MetricRecord).metadata ?? {}
    const rawUser = metadata['user']

    expect(typeof rawUser).toBe('string')
    expect(rawUser).not.toContain('carol@example.com')
    const user = JSON.parse(rawUser as string) as { contact: string }

    expect(user.contact).toBe('[email]')
  })

  // A raw POST skips the browser SDK, so the collector applies the backend deny rules itself.
  it('denies the backend default keys and credential keys in a client context, at any depth', () => {
    const deniedEvent: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:02.000Z',
      eventId: uid('evt-denied-1'),
      payload: {
        level: 'ERROR',
        message: 'boom',
        context: { passengers: [{ name: 'Dana' }], authToken: 'abc', order: { firstName: 'Dana', productId: 7 } },
      },
    }

    const { records } = collect(buildPayload([deniedEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const context = (records[0] as LogRecord).context ?? {}

    expect(context['passengers']).toBe('[denied]')
    expect(context['authToken']).toBe('[denied]')
    expect(JSON.parse(context['order'] as string)).toEqual({ firstName: '[denied]', productId: 7 })
  })

  // the collector narrows kind to the closed METRIC_KIND set; an uncovered arm reads as "no anomaly" forever
  it('carries a valid instrument kind from the beacon onto the stored metric', () => {
    const gauge: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-kind-ok-1'),
      payload: { name: 'LCP', value: 1234, unit: 'ms', kind: 'histogram' },
    }

    const { records } = collect(buildPayload([gauge]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect((records[0] as MetricRecord).kind).toBe('histogram')
  })

  it('drops an unrecognised kind rather than storing it', () => {
    const bogus: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-kind-bad-1'),
      payload: { name: 'LCP', value: 1234, unit: 'ms', kind: 'summary' },
    }

    const { records } = collect(buildPayload([bogus]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect((records[0] as MetricRecord).kind).toBeUndefined()
  })

  // dimensions is the only client map passed verbatim into an INDEXED column; the collector allow-lists KEYS only
  it('keeps an allow-listed low-cardinality dimension key (region) in the indexed dimensions map', () => {
    const withDim: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-dim-allow-1'),
      payload: { name: 'LCP', value: 1234, unit: 'ms', dimensions: { region: 'eu-west-1' } },
    }

    const { records } = collect(buildPayload([withDim]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const record = records[0] as MetricRecord

    expect(record.dimensions).toEqual({ region: 'eu-west-1' })
    expect((record.metadata ?? {})['region']).toBeUndefined()
  })

  it('routes a non-allow-listed id-shaped dimension key (orderId) into metadata, never dimensions', () => {
    const withDim: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-dim-overflow-1'),
      payload: {
        name: 'LCP',
        value: 1234,
        unit: 'ms',
        dimensions: { region: 'eu-west-1', orderId: 'o-123' },
      },
    }

    const { records } = collect(buildPayload([withDim]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const record = records[0] as MetricRecord

    expect(record.dimensions).toEqual({ region: 'eu-west-1' })
    expect((record.dimensions ?? {})['orderId']).toBeUndefined()
    expect((record.metadata ?? {})['orderId']).toBe('o-123')
  })

  it('scrubs PII from a dimension value before it reaches the lake', () => {
    const withDim: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-dim-pii-1'),
      payload: { name: 'LCP', value: 1234, unit: 'ms', dimensions: { contact: 'carol@example.com' } },
    }

    const { records } = collect(buildPayload([withDim]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const record = records[0] as MetricRecord

    expect((record.metadata ?? {})['contact']).toBe('[email]')
    expect(record.dimensions).toBeUndefined()
  })

  it('denies person and credential keys in dimensions, allow-listed or overflow', () => {
    const withDim: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-dim-denied-1'),
      payload: { name: 'LCP', value: 1234, unit: 'ms', dimensions: { email: 'carol@example.com', authToken: 'abc' } },
    }

    const { records } = collect(buildPayload([withDim]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const metadata = (records[0] as MetricRecord).metadata ?? {}

    expect(metadata['email']).toBe('[denied]')
    expect(metadata['authToken']).toBe('[denied]')
  })

  it('scrubs PII from an ALLOW-listed dimension value while keeping it in dimensions', () => {
    const withDim: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-dim-region-pii-1'),
      payload: { name: 'LCP', value: 1234, unit: 'ms', dimensions: { region: 'carol@example.com' } },
    }

    const { records } = collect(buildPayload([withDim]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const record = records[0] as MetricRecord

    expect(record.dimensions).toEqual({ region: '[email]' })
  })

  it('never lets a routed dimension key override the server-authoritative context (metadata)', () => {
    const hostile: FrontendEvent = {
      ...metricEvent,
      viewId: 'view-real',
      payload: {
        name: 'LCP',
        value: 1234,
        unit: 'ms',
        dimensions: { sessionId: 'evil-session', viewId: 'evil-view' },
      },
    }

    const { records } = collect(buildPayload([hostile]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const metadata = (records[0] as MetricRecord).metadata ?? {}

    expect(metadata['sessionId']).toBe('session-1')
    expect(metadata['viewId']).toBe('view-real')
  })

  it('keeps a bounded head of a message past the 1 MB per-record limit rather than dropping it', () => {
    const oversized: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:00.000Z',
      eventId: uid('evt-big-1'),
      payload: { level: 'ERROR', message: 'x'.repeat(1_100_000) },
    }

    const { records, rejected } = collect(buildPayload([oversized]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(rejected).toBe(0)
    expect(records).toHaveLength(1)

    // scrubText caps free text before the per-record ladder runs, so the head of the message survives
    const { message } = records[0] as LogRecord

    expect(message.startsWith('x'.repeat(1000))).toBe(true)
    expect(message.endsWith('[truncated]')).toBe(true)
    expect(message.length).toBeLessThan(100_000)
    expect(Buffer.byteLength(`${JSON.stringify(records[0])}\n`)).toBeLessThanOrEqual(1024 * 1024)
  })

  it('bounds and scrubs a metric name — it is a GROUP BY axis a public caller must not control', () => {
    const hostile: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-metric-name-1'),
      payload: { name: `john@example.com ${'A'.repeat(500)}`, value: 1, unit: '1', kind: 'counter' },
    }

    const { records, rejected } = collect(buildPayload([hostile]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(rejected).toBe(0)

    const { name } = records[0] as MetricRecord

    expect(name).not.toContain('john@example.com')
    expect(name.length).toBeLessThanOrEqual(64)
  })

  it('scrubs every free-text field of a client error, including cause and name', () => {
    const leaky: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-err-cause-1'),
      payload: {
        level: 'ERROR',
        message: 'boom',
        error: { name: 'john@example.com', message: 'a@b.com', cause: 'reached at jane@x.com', stack: 'at k@y.com' },
      },
    }

    const { records } = collect(buildPayload([leaky]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const { error } = records[0] as LogRecord

    expect(error?.cause).not.toContain('jane@x.com')
    expect(error?.name).not.toContain('john@example.com')
    expect(error?.message).not.toContain('a@b.com')
    expect(error?.stack).not.toContain('k@y.com')
  })

  it('scrubs PII out of client-supplied map KEYS, not only values', () => {
    const leakyKeys: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-map-key-1'),
      payload: { level: 'INFO', message: 'hi', context: { 'john@example.com': 'v' } },
    }

    const { records } = collect(buildPayload([leakyKeys]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const { context } = records[0] as LogRecord

    expect(Object.keys(context ?? {}).join(' ')).not.toContain('john@example.com')
  })

  it('rejects a metric whose name is structurally malformed rather than writing an empty series', () => {
    const malformed: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-metric-badname-1'),
      payload: { name: 42, value: 1, unit: '1', kind: 'counter' },
    }

    const { records, rejected } = collect(buildPayload([malformed]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(1)
  })

  it('does not ship unknown keys a caller invented on the error object', () => {
    const smuggled: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-err-extra-1'),
      payload: {
        level: 'ERROR',
        message: 'boom',
        error: { name: 'E', message: 'm', note: 'john@example.com', internalToken: 'sk_live_abc123' },
      },
    }

    const { records } = collect(buildPayload([smuggled]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const serialized = JSON.stringify((records[0] as LogRecord).error)

    expect(serialized).not.toContain('john@example.com')
    expect(serialized).not.toContain('sk_live_abc123')
    expect(serialized).not.toContain('internalToken')
  })

  it('scrubs and bounds metric dimension OVERFLOW keys, not just the allow-listed ones', () => {
    const leakyDims: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-dim-overflow-1'),
      payload: {
        name: 'someMetric',
        value: 1,
        unit: '1',
        kind: 'counter',
        dimensions: { 'john@example.com': 'x', region: 'eu-west-1' },
      },
    }

    const { records } = collect(buildPayload([leakyDims]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const record = records[0] as MetricRecord
    const allKeys = [...Object.keys(record.metadata ?? {}), ...Object.keys(record.dimensions ?? {})].join(' ')

    expect(allKeys).not.toContain('john@example.com')
    expect(Object.keys(record.dimensions ?? {})).toContain('region')
  })

  it('keeps an entry whose key is __proto__ instead of silently setting a prototype', () => {
    const protoKey: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-proto-1'),
      // built via JSON.parse: in a literal, __proto__: is the prototype setter and the fixture would test nothing
      payload: {
        level: 'INFO',
        message: 'hi',
        context: JSON.parse('{"__proto__":"kept","ordinary":"also-kept"}') as Record<string, unknown>,
      },
    }

    const { records } = collect(buildPayload([protoKey]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const { context } = records[0] as LogRecord

    expect(Object.values(context ?? {})).toContain('also-kept')
    expect(Object.values(context ?? {})).toContain('kept')
  })

  it('does not lose an entry when a caller supplies a literal <base>~<n> key', () => {
    const adversarial: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-map-suffix-1'),
      payload: {
        level: 'INFO',
        message: 'hi',
        context: { 'a@b.com': 'first', '[email]~1': 'literal-from-client', 'c@d.com': 'second' },
      },
    }

    const { records } = collect(buildPayload([adversarial]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const { context } = records[0] as LogRecord
    const values = Object.values(context ?? {})

    expect(values).toContain('first')
    expect(values).toContain('literal-from-client')
    expect(values).toContain('second')
  })

  it('does not lose an entry when two PII keys scrub to the same placeholder', () => {
    const colliding: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-map-collide-1'),
      payload: {
        level: 'INFO',
        message: 'hi',
        context: { 'john@example.com': 'first', 'jane@other.com': 'second' },
      },
    }

    const { records } = collect(buildPayload([colliding]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const { context } = records[0] as LogRecord
    const values = Object.values(context ?? {})

    expect(values).toContain('first')
    expect(values).toContain('second')
  })

  it('maps a logs fixture exactly as before (snapshot regression)', () => {
    const { records } = collect(buildPayload([logEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const { ingestTs, ...rest } = records[0] as LogRecord

    expect(ingestTs).toBeTruthy()

    expect(rest).toEqual({
      _v: '1',
      // Passed through from the validated envelope, so the transform routes on it instead of
      // re-inferring the signal from the record's shape.
      signal: 'logs',
      service: 'web-app',
      serviceNamespace: 'web-app',
      origin: 'web',
      traceId: 'a'.repeat(32),
      eventId: uid('evt-log-1'),
      ts: '2026-01-01T00:00:00.000Z',
      level: 'ERROR',
      severityNumber: 17,
      message: 'boom',
      // OTel `service.version` for a web record: the envelope's commitHash, falling back to release.
      serviceVersion: 'abc123',
      context: {
        feature: 'checkout',
        release: '1.2.3',
        commitHash: 'abc123',
        sessionId: 'session-1',
        url: 'https://example.com/flights',
        ipHash: expect.any(String),
        uaFamily: 'Chrome/macOS',
        secFetchMode: 'absent',
        secFetchSite: 'absent',
      },
    })
  })

  it('maps a metrics fixture exactly as before (snapshot regression)', () => {
    const { records } = collect(buildPayload([metricEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const { ingestTs, ...rest } = records[0] as MetricRecord

    expect(ingestTs).toBeTruthy()

    expect(rest).toEqual({
      _v: '1',
      signal: 'metrics',
      service: 'web-app',
      serviceNamespace: 'web-app',
      origin: 'web',
      eventId: uid('evt-metric-1'),
      timestamp: '2026-01-01T00:00:01.000Z',
      name: 'LCP',
      value: [1234],
      unit: 'ms',
      // Server-stamped, not client-supplied (F-07): `v_metrics_1m` may only SUM delta points.
      temporality: 'delta',
      serviceVersion: 'abc123',
      metadata: {
        release: '1.2.3',
        commitHash: 'abc123',
        sessionId: 'session-1',
        url: 'https://example.com/flights',
        ipHash: expect.any(String),
        uaFamily: 'Chrome/macOS',
        secFetchMode: 'absent',
        secFetchSite: 'absent',
      },
    })
  })

  // metadata/context go through the same toFlatStringMap pass as events, so a nested leaf never reaches Athena unflattened
  it('flattens a non-string/nested metric metadata leaf to string leaves', () => {
    const metricWithLeaves: FrontendEvent = {
      signal: 'metrics',
      ts: '2026-01-01T00:00:01.000Z',
      eventId: uid('evt-metric-flatten-1'),
      payload: {
        name: 'LCP',
        value: 1234,
        unit: 'ms',
        metadata: { count: 3, nested: { a: 1 } },
      },
    }

    const { records } = collect(buildPayload([metricWithLeaves]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const metadata = (records[0] as MetricRecord).metadata ?? {}

    expect(metadata['count']).toBe('3')
    expect(typeof metadata['nested']).toBe('string')
    expect(JSON.parse(metadata['nested'] as string)).toEqual({ a: 1 })
  })

  it('flattens a non-string/nested log context leaf to string leaves', () => {
    const logWithLeaves: FrontendEvent = {
      signal: 'logs',
      ts: '2026-01-01T00:00:00.000Z',
      eventId: uid('evt-log-flatten-1'),
      payload: {
        level: 'ERROR',
        message: 'boom',
        context: { count: 3, nested: { a: 1 } },
      },
    }

    const { records } = collect(buildPayload([logWithLeaves]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const context = (records[0] as LogRecord).context ?? {}

    expect(context['count']).toBe('3')
    expect(typeof context['nested']).toBe('string')
    expect(JSON.parse(context['nested'] as string)).toEqual({ a: 1 })
  })
})

// F-05, F-07: the two additive columns that reach the lake through the COLLECTOR. The web SDK
// has always put the active action span on the event envelope (`web/index.ts`), and this branch dropped
// it for logs — so a frontend error could be joined to a page-view but never to the span it happened
// inside. `temporality` is server-stamped for the same reason `severityNumber` is.
// C-D1: runtime-proven leak. With PII in every client-controlled string, raw text survived at
// logs.{traceId,ts,level,method,requestId,context.{release,commitHash,sessionId,viewId}},
// events.{ts,sessionId,actionId,spanId}, metrics.{timestamp,metadata.{release,commitHash,sessionId}}.
// Shape-checked fields REJECT the record; free-text scalars are scrubbed and capped.
describe('mapAndRedact — the 17 fields that bypassed the scrubber (C-D1)', () => {
  const PII = 'john.doe@example.com 050-123-4567'
  const redaction = { sourceIp: RAW_IP, userAgent: RAW_UA }

  const piiPayload = (events: FrontendEvent[]): CollectorPayload => {
    return {
      ...buildPayload(events),
      context: { release: PII, commitHash: PII, sessionId: PII, url: 'https://example.com/flights' },
    }
  }

  const assertNoPii = (records: unknown[]): void => {
    const serialized = JSON.stringify(records)

    expect(serialized).not.toContain('john.doe@example.com')
    expect(serialized).not.toContain('050-123-4567')
  }

  it('scrubs every free-text scalar on the logs branch and drops the record on a bad shape', () => {
    const shaped: FrontendEvent = {
      ...logEvent,
      viewId: PII,
      payload: { level: 'ERROR', message: 'boom', method: PII, requestId: PII },
    }

    const { records, rejected } = collect(piiPayload([shaped]), redaction)
    const record = records[0] as LogRecord

    expect(rejected).toBe(0)
    assertNoPii(records)
    expect(record.method).toBe('[email] [phone]')
    expect(record.requestId).toBe('[email] [phone]')

    expect(record.context).toMatchObject({
      release: '[email] [phone]',
      commitHash: '[email] [phone]',
      sessionId: '[email] [phone]',
      viewId: '[email] [phone]',
    })

    // The join key, the time axis and the closed `level` set are validated by SHAPE: PII cannot be
    // scrubbed into a valid value, so the record goes, not the envelope.
    for (const bad of [
      { ...logEvent, eventId: uid('bad-trace'), traceId: PII },
      { ...logEvent, eventId: uid('bad-ts'), ts: PII },
      { ...logEvent, eventId: uid('bad-level'), payload: { level: PII, message: 'boom' } },
      { ...logEvent, eventId: uid('bad-span'), spanId: PII },
    ]) {
      const result = collect(piiPayload([bad as FrontendEvent]), redaction)

      assertNoPii(result.records)
      expect(result.envelopeRejected).toBe(false)
    }

    expect(collect(piiPayload([{ ...logEvent, traceId: PII }]), redaction).rejected).toBe(1)
    expect(collect(piiPayload([{ ...logEvent, ts: PII }]), redaction).rejected).toBe(1)
    expect(collect(piiPayload([{ ...logEvent, payload: { level: PII, message: 'boom' } }]), redaction).rejected).toBe(1)
    // A malformed OPTIONAL span id is omitted like the logs branch always did — the record survives.
    expect(collect(piiPayload([{ ...logEvent, spanId: PII }]), redaction).records[0]).not.toHaveProperty('spanId')
  })

  it('rejects a metric whose `timestamp` is not a date and scrubs its context scalars', () => {
    const { records, rejected } = collect(piiPayload([{ ...metricEvent, viewId: PII }]), redaction)

    expect(rejected).toBe(0)
    assertNoPii(records)

    expect((records[0] as MetricRecord).metadata).toMatchObject({
      sessionId: '[email] [phone]',
      viewId: '[email] [phone]',
    })

    expect(collect(piiPayload([{ ...metricEvent, ts: PII }]), redaction).rejected).toBe(1)
  })

  it('scrubs `actionId`/`sessionId`/`viewId` on the events branch and shape-checks its `spanId`', () => {
    const userEvent: FrontendEvent = {
      signal: 'interactions',
      ts: '2026-01-01T00:00:02.000Z',
      eventId: uid('evt-user-1'),
      viewId: PII,
      spanId: PII,
      seq: 1,
      payload: { name: 'click', interactionType: 'click', actionId: PII },
    }

    const { records, rejected } = collect(piiPayload([userEvent]), redaction)
    const record = records[0] as InteractionRecord

    expect(rejected).toBe(0)
    assertNoPii(records)
    expect(record.viewId).toBe('[email] [phone]')
    expect(record.sessionId).toBe('[email] [phone]')
    expect(record.actionId).toBe('[email] [phone]')
    expect(record).not.toHaveProperty('spanId')

    expect(collect(piiPayload([{ ...userEvent, ts: PII }]), redaction).rejected).toBe(1)
  })

  it('caps every scalar at 256 chars AFTER scrubbing, so a placeholder is never cut in half', () => {
    const long = `${'x'.repeat(300)} ${PII}`

    const shaped: FrontendEvent = {
      ...logEvent,
      viewId: long,
      payload: { level: 'INFO', message: 'm', method: long, requestId: long },
    }

    const { records } = collect(
      { ...piiPayload([shaped]), context: { release: long, commitHash: long, sessionId: long } },
      redaction,
    )

    const record = records[0] as LogRecord

    for (const value of [record.method, record.requestId, record.context?.['release'], record.context?.['viewId']]) {
      expect(value).toHaveLength(256)
      expect(value).not.toContain('john.doe')
    }
  })

  it('still accepts well-formed ids, timestamps and levels (positive control)', () => {
    const shaped: FrontendEvent = {
      ...logEvent,
      spanId: 'b'.repeat(16),
      viewId: 'view-1',
      payload: { level: 'WARN', message: 'm', method: 'GET', requestId: 'req-1' },
    }

    const { records, rejected } = collect(buildPayload([shaped]), redaction)
    const record = records[0] as LogRecord

    expect(rejected).toBe(0)

    expect(record).toMatchObject({
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      level: 'WARN',
      severityNumber: 13,
      method: 'GET',
      requestId: 'req-1',
    })
  })
})

describe('mapAndRedact — spanId on logs and temporality on metrics', () => {
  beforeEach(() => {
    ipHashSalt = IP_HASH_SALT
  })

  afterEach(() => {
    ipHashSalt = undefined
  })

  it('carries the envelope spanId onto a log record (F-05)', () => {
    const withSpan: FrontendEvent = { ...logEvent, spanId: 'b7ad6b7169203331' }

    const { records } = collect(buildPayload([withSpan]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect((records[0] as LogRecord).spanId).toBe('b7ad6b7169203331')
  })

  // Asserting `in`, not `toBeUndefined()`: the latter passes for an explicit `undefined`, which would
  // reach the lake as a `"spanId":null` leaf on every backend-shaped frontend log.
  it('oMITS the key when the envelope carries no spanId, rather than writing undefined', () => {
    const { records } = collect(buildPayload([logEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect('spanId' in (records[0] as object)).toBe(false)
  })

  // The collector is public: an arbitrary string here becomes a lake column that readers join on.
  it('rejects a spanId that is not 16 hex, keeping the rest of the log', () => {
    const bogus: FrontendEvent = { ...logEvent, spanId: 'not-a-span-id' }

    const { records } = collect(buildPayload([bogus]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect('spanId' in (records[0] as object)).toBe(false)
    expect((records[0] as LogRecord).message).toBe('boom')
  })

  it('stamps temporality delta on a metric record (F-07)', () => {
    const { records } = collect(buildPayload([metricEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect((records[0] as MetricRecord).temporality).toBe('delta')
  })

  // Server-authoritative: a client that could declare 'cumulative' could silently drop its own metrics
  // out of `v_metrics_1m`'s SUM, which is the one aggregate the detector reads.
  it('ignores a client-supplied temporality and stamps delta anyway', () => {
    const spoofed: FrontendEvent = {
      ...metricEvent,
      payload: { ...metricEvent.payload, temporality: 'cumulative' },
    }

    const { records } = collect(buildPayload([spoofed]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect((records[0] as MetricRecord).temporality).toBe('delta')
  })
})

// F-24: the collector is public and unauthenticated, and `eventId` is the key four Athena dedup views
// partition on (`render-dedup-views.mjs`). A `typeof === 'string'` check let a client pick any dedup key,
// including one shared across every event in the batch, silently collapsing an entire partition to one
// row. Shape-validating as a UUID accepts everything the SDKs mint and rejects a client-chosen key.
describe('mapAndRedact — eventId shape validation and in-envelope dedup (F-24)', () => {
  beforeEach(() => {
    ipHashSalt = IP_HASH_SALT
  })

  afterEach(() => {
    ipHashSalt = undefined
  })

  it('rejects every event in a batch whose events all share one non-UUID eventId', () => {
    const shared = 'attacker-chosen-key'

    const events = Array.from({ length: 5 }, () => {
      return { ...logEvent, eventId: shared }
    })

    const { records, rejected } = collect(buildPayload(events), { sourceIp: RAW_IP, userAgent: RAW_UA })

    // accepted = records.length (the collector's own CollectorResult formula); 0 accepted, all 5 rejected
    expect(records).toHaveLength(0)
    expect(rejected).toBe(5)
  })

  it('accepts a UUID minted by crypto.randomUUID()', () => {
    const withRealUuid: FrontendEvent = { ...logEvent, eventId: randomUUID() }

    const { records, rejected } = collect(buildPayload([withRealUuid]), {
      sourceIp: RAW_IP,
      userAgent: RAW_UA,
    })

    expect(records).toHaveLength(1)
    expect(rejected).toBe(0)
  })

  it('accepts an uppercase UUID (the SDK never lowercases before sending)', () => {
    const upper: FrontendEvent = { ...logEvent, eventId: randomUUID().toUpperCase() }

    const { records, rejected } = collect(buildPayload([upper]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(1)
    expect(rejected).toBe(0)
  })

  // The dedup views partition on the raw string, so an uppercase id at rest would be a second dedup key.
  it('stores the eventId lowercased', () => {
    const id = randomUUID()
    const upper: FrontendEvent = { ...logEvent, eventId: id.toUpperCase() }

    const { records } = collect(buildPayload([upper]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect((records[0] as LogRecord).eventId).toBe(id)
  })

  it('treats two eventIds differing only in case as one dedup key', () => {
    const id = randomUUID()
    const lower: FrontendEvent = { ...logEvent, eventId: id }
    const upper: FrontendEvent = { ...metricEvent, eventId: id.toUpperCase() }

    const { records, rejected } = collect(buildPayload([lower, upper]), {
      sourceIp: RAW_IP,
      userAgent: RAW_UA,
    })

    expect(records).toHaveLength(1)
    expect(rejected).toBe(1)
  })

  // same silent-collapse vector as an invalid shape — two valid UUIDs colliding within one envelope
  it('keeps the first of two events sharing one valid UUID eventId and rejects the rest', () => {
    const sharedId = randomUUID()
    const first: FrontendEvent = { ...logEvent, eventId: sharedId }
    const second: FrontendEvent = { ...metricEvent, eventId: sharedId }

    const { records, rejected } = collect(buildPayload([first, second]), {
      sourceIp: RAW_IP,
      userAgent: RAW_UA,
    })

    expect(records).toHaveLength(1)
    expect(rejected).toBe(1)
    // the SURVIVING record is the FIRST one seen, not an arbitrary pick
    expect((records[0] as LogRecord).message).toBe(logEvent.payload['message'])
  })
})

// OTel-conformance columns (PLAN-otel-conformance §5 Phase 1): the trace branch is a CLOSED list, so
// every new column is an explicit allow — and only these four.
describe('mapAndRedact — service.version on web logs/metrics', () => {
  const redaction = { sourceIp: RAW_IP, userAgent: RAW_UA }

  it('stamps serviceVersion on a web log and metric from the envelope commitHash', () => {
    const { records } = collect(buildPayload([logEvent, metricEvent]), redaction)

    expect((records[0] as LogRecord).serviceVersion).toBe('abc123')
    expect((records[1] as MetricRecord).serviceVersion).toBe('abc123')
  })

  it('falls back to the envelope release when commitHash is absent', () => {
    const payload: CollectorPayload = {
      ...buildPayload([logEvent, metricEvent]),
      context: { release: '1.2.3', sessionId: 'session-1', url: 'https://example.com/flights' },
    }

    const { records } = collect(payload, redaction)

    expect((records[0] as LogRecord).serviceVersion).toBe('1.2.3')
    expect((records[1] as MetricRecord).serviceVersion).toBe('1.2.3')
  })

  // `in`, not `toBeUndefined()`: an explicit `undefined` would reach the lake as a `null` leaf per row.
  it('oMITS serviceVersion when the envelope carries neither commitHash nor release', () => {
    const payload = {
      ...buildPayload([logEvent, metricEvent]),
      context: { sessionId: 'session-1', url: 'https://example.com/flights' },
    } as unknown as CollectorPayload

    const { records } = collect(payload, redaction)

    expect('serviceVersion' in (records[0] as object)).toBe(false)
    expect('serviceVersion' in (records[1] as object)).toBe(false)
  })
})

// shaped exactly as enqueue emits it: viewId, spanId and seq ride on the ENVELOPE, not payload
const eventsEvent: FrontendEvent = {
  signal: 'interactions',
  ts: '2026-01-01T00:00:02.000Z',
  traceId: 'b'.repeat(32),
  eventId: uid('evt-ev-1'),
  viewId: 'view-1',
  spanId: 'c'.repeat(16),
  seq: 5,
  payload: {
    interactionType: 'click',
    name: 'checkout-submit',
    actionId: 'act-1',
    route: 'https://example.com/flights?token=secret',
    attributes: { foo: 'bar' },
    metadata: { orderId: 'o-123' },
  },
}

describe('mapAndRedact — events (user-action / RUM) branch', () => {
  beforeEach(() => {
    ipHashSalt = IP_HASH_SALT
  })

  afterEach(() => {
    ipHashSalt = undefined
  })

  it('stamps serviceVersion from the envelope commitHash, as on web logs/metrics', () => {
    const { records } = collect(buildPayload([eventsEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect((records[0] as InteractionRecord).serviceVersion).toBe('abc123')
  })

  it('oMITS serviceVersion on an event when the envelope carries neither commitHash nor release', () => {
    const payload = {
      ...buildPayload([eventsEvent]),
      context: { sessionId: 'session-1', url: 'https://example.com/flights' },
    } as unknown as CollectorPayload

    const { records } = collect(payload, { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(1)
    expect('serviceVersion' in (records[0] as object)).toBe(false)
  })

  // A body-supplied `serviceVersion` must not override the envelope's: `base` and the fold are server-stamped.
  it('ignores a body-supplied serviceVersion', () => {
    const spoofed: FrontendEvent = { ...eventsEvent, payload: { ...eventsEvent.payload, serviceVersion: 'forged' } }

    const { records } = collect(buildPayload([spoofed]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect((records[0] as InteractionRecord).serviceVersion).toBe('abc123')
  })

  // `toFlatStringMap` folds case-colliding keys LAST-wins: the server-stamped context is spread after
  // the client map, so a re-cased client key (`sessionid`) can neither shadow nor duplicate it at rest.
  it('keeps the server-stamped context key over a client key differing only in case', () => {
    const forged: FrontendEvent = {
      ...logEvent,
      eventId: uid('evt-ctx-case-1'),
      payload: { ...logEvent.payload, context: { sessionid: 'forged-session', SESSIONID: 'forged-2' } },
    }

    const { records } = collect(buildPayload([forged]), { sourceIp: RAW_IP, userAgent: RAW_UA })
    const context = (records[0] as LogRecord).context as Record<string, string>

    const sessionKeys = Object.keys(context).filter((key) => {
      return key.toLowerCase() === 'sessionid'
    })

    expect(sessionKeys).toEqual(['sessionId'])
    expect(context['sessionId']).toBe('session-1')
  })

  it('stamps sessionId from the trusted envelope, never a competing event-body sessionId', () => {
    const spoofed: FrontendEvent = {
      ...eventsEvent,
      payload: { ...eventsEvent.payload, sessionId: 'attacker-session' },
    }

    const { records } = collect(buildPayload([spoofed]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect((records[0] as InteractionRecord).sessionId).toBe('session-1')
    expect(JSON.stringify(records)).not.toContain('attacker-session')
  })

  it('reads spanId and seq from the event envelope, not from the payload body', () => {
    const record = collect(buildPayload([eventsEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })
      .records[0] as InteractionRecord

    expect(record.seq).toBe(5)
    expect(record.spanId).toBe('c'.repeat(16))
  })

  it('ignores a body-supplied spanId/seq — the envelope is the only source', () => {
    const spoofed: FrontendEvent = {
      ...eventsEvent,
      payload: { ...eventsEvent.payload, seq: 999, spanId: 'd'.repeat(16) },
    }

    const record = collect(buildPayload([spoofed]), { sourceIp: RAW_IP, userAgent: RAW_UA })
      .records[0] as InteractionRecord

    expect(record.seq).toBe(5)
    expect(record.spanId).toBe('c'.repeat(16))
  })

  it('rejects an event with no seq rather than emitting an unorderable funnel row', () => {
    const noSeq: FrontendEvent = {
      signal: 'interactions',
      ts: eventsEvent.ts,
      eventId: uid('evt-ev-noseq'),
      viewId: 'view-1',
      payload: eventsEvent.payload,
    }

    const { records, rejected } = collect(buildPayload([noSeq]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(1)
  })

  // `seq` lands in an Athena `int` column with no `ignore.malformed.json` on the SerDe: one
  // non-int32 row fails every query on its partition-hour, so the edge holds the Hive bound.
  it.each([
    ['a fraction', 1.5],
    ['negative', -1],
    ['above int32', 2 ** 31],
  ])('rejects an event whose seq is %s rather than poisoning the lake partition', (_label, seq) => {
    const bad = { ...eventsEvent, eventId: uid(`evt-ev-seq-${seq}`), seq } as FrontendEvent

    const { records, rejected } = collect(buildPayload([bad]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(1)
  })

  it.each([
    ['zero', 0],
    ['int32 max', 2_147_483_647],
  ])('accepts a seq at the %s bound', (_label, seq) => {
    const edge = { ...eventsEvent, eventId: uid(`evt-ev-seq-${seq}`), seq } as FrontendEvent

    const { records, rejected } = collect(buildPayload([edge]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(rejected).toBe(0)
    expect((records[0] as InteractionRecord).seq).toBe(seq)
  })

  it('rejects an unknown interactionType at the edge instead of letting the transform quarantine it', () => {
    const bogus: FrontendEvent = {
      ...eventsEvent,
      eventId: uid('evt-ev-bogus'),
      payload: { ...eventsEvent.payload, interactionType: 'swipe' },
    }

    const missing: FrontendEvent = {
      ...eventsEvent,
      eventId: uid('evt-ev-missing'),
      payload: { name: 'checkout-submit' },
    }

    const { records, rejected } = collect(buildPayload([bogus, missing]), {
      sourceIp: RAW_IP,
      userAgent: RAW_UA,
    })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(2)
  })

  it('accepts every documented interactionType', () => {
    const types = ['view', 'click', 'nav', 'form', 'custom', 'resource']

    const events = types.map((interactionType, index) => {
      return {
        ...eventsEvent,
        eventId: uid(`evt-ev-${interactionType}`),
        seq: index,
        payload: { ...eventsEvent.payload, interactionType },
      } as FrontendEvent
    })

    const { records, rejected } = collect(buildPayload(events), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(rejected).toBe(0)
    expect(records).toHaveLength(types.length)
  })

  it('reads viewId per-event so one batch can span two views (SPA nav mid-batch)', () => {
    const first: FrontendEvent = { ...eventsEvent, eventId: uid('evt-ev-a'), viewId: 'view-a' }
    const second: FrontendEvent = { ...eventsEvent, eventId: uid('evt-ev-b'), viewId: 'view-b' }

    const { records, rejected } = collect(buildPayload([first, second]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(rejected).toBe(0)
    expect(records).toHaveLength(2)
    expect((records[0] as InteractionRecord).viewId).toBe('view-a')
    expect((records[1] as InteractionRecord).viewId).toBe('view-b')
  })

  // a missing viewId is REJECTED — never emitted as an empty-string key that would corrupt the page-view join
  it('rejects an event with no viewId rather than emitting an empty-string page key', () => {
    const noView: FrontendEvent = {
      signal: 'interactions',
      ts: eventsEvent.ts,
      eventId: uid('evt-ev-noview'),
      payload: eventsEvent.payload,
    }

    const { records, rejected } = collect(buildPayload([noView]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(1)
    expect(JSON.stringify(records)).not.toContain('"viewId":""')
  })

  it('coerces name charset and length instead of dropping the event', () => {
    const slash: FrontendEvent = {
      ...eventsEvent,
      eventId: uid('evt-ev-slash'),
      payload: { ...eventsEvent.payload, name: 'checkout/submit' },
    }

    const long: FrontendEvent = {
      ...eventsEvent,
      eventId: uid('evt-ev-long'),
      payload: { ...eventsEvent.payload, name: 'x'.repeat(70) },
    }

    const { records, rejected } = collect(buildPayload([slash, long]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(rejected).toBe(0)
    expect(records).toHaveLength(2)
    expect((records[0] as InteractionRecord).name).toBe('checkout_submit')
    expect((records[1] as InteractionRecord).name.length).toBeLessThanOrEqual(64)
  })

  // coercion used to run BEFORE the scrub: replacing chars with `_` destroys the anchors the regexes match on
  it('scrubs PII in an event name BEFORE charset coercion can disarm the scrubber', () => {
    const build = (name: string, eventId: string): FrontendEvent => {
      return {
        ...eventsEvent,
        eventId,
        payload: { ...eventsEvent.payload, name },
      }
    }

    const { records, rejected } = collect(
      buildPayload([
        build('john.doe@example.com', uid('evt-pii-email')),
        build('+972-54-1234567', uid('evt-pii-phone')),
        build('4111 1111 1111 1111', uid('evt-pii-pan')),
      ]),
      { sourceIp: RAW_IP, userAgent: RAW_UA },
    )

    expect(rejected).toBe(0)

    const names = records.map((record) => {
      return (record as InteractionRecord).name
    })

    expect(names[0]).not.toContain('john.doe')
    expect(names[0]).not.toContain('example.com')
    expect(names[1]).not.toContain('972')
    expect(names[1]).not.toContain('1234567')
    expect(names[2]).not.toContain('4111')
    for (const name of names) {
      expect(name).toMatch(/^[\w.:-]{1,64}$/)
    }
  })

  it('rejects an event with no name (structurally malformed)', () => {
    const noName: FrontendEvent = { ...eventsEvent, payload: { ...eventsEvent.payload, name: undefined } }

    const { records, rejected } = collect(buildPayload([noName]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(1)
  })

  it('coerces attributes to a flat string map — a nested object and a number become string leaves', () => {
    const nested: FrontendEvent = {
      ...eventsEvent,
      payload: { ...eventsEvent.payload, attributes: { nested: { a: 1 }, count: 42 } },
    }

    const { records } = collect(buildPayload([nested]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const attrs = (records[0] as InteractionRecord).attributes ?? {}

    expect(typeof attrs['nested']).toBe('string')
    expect(typeof attrs['count']).toBe('string')
    expect(attrs['count']).toBe('42')
  })

  it('ignores a spoofed origin/service/ingestTs inside the event payload (base wins)', () => {
    const spoofed: FrontendEvent = {
      ...eventsEvent,
      payload: { ...eventsEvent.payload, origin: 'backend', service: 'evil', ingestTs: 'fake-ts' },
    }

    const { records } = collect(buildPayload([spoofed]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const record = records[0] as InteractionRecord

    expect(record.origin).toBe('web')
    expect(record.service).toBe('web-app')
    expect(record.ingestTs).not.toBe('fake-ts')
    expect(JSON.stringify(records)).not.toContain('evil')
  })

  it('carries interactionType, actionId, spanId and seq onto the record', () => {
    const { records } = collect(buildPayload([eventsEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    const record = records[0] as InteractionRecord

    expect(record.interactionType).toBe('click')
    expect(record.actionId).toBe('act-1')
    expect(record.spanId).toBe('c'.repeat(16))
    expect(record.seq).toBe(5)
  })

  it('strips the query string from a route via the shared URL scrubber', () => {
    const { records } = collect(buildPayload([eventsEvent]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect((records[0] as InteractionRecord).route).toBe('https://example.com/flights')
  })
})

describe('mapAndRedact — the validated envelope `signal` reaches the canonical record', () => {
  it.each([
    ['logs', logEvent],
    ['metrics', metricEvent],
    ['interactions', eventsEvent],
  ])('stamps signal "%s" on the record it builds', (signal, event) => {
    const { records, rejected } = collect(buildPayload([event]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(rejected).toBe(0)
    expect(records).toHaveLength(1)
    expect((records[0] as unknown as { signal?: unknown }).signal).toBe(signal)
  })

  // The envelope is the ONLY source: `base` is spread last in the events branch precisely so a
  // caller cannot overwrite a server-stamped field, and `signal` must not become the exception.
  // The browser SDK emits no spans and this endpoint is public: a `traces` event would be a forgery into
  // the 365-day traces table, so it is rejected like any unknown signal.
  it('rejects a `traces` event: counted as rejected, nothing written', () => {
    const forged = {
      signal: 'traces',
      ts: '2026-01-01T00:00:03.000Z',
      eventId: uid('evt-trace-forged-1'),
      payload: { name: 'checkout', spanId: 'c'.repeat(16) },
    } as unknown as FrontendEvent

    const { records, rejected } = collect(buildPayload([forged]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records).toHaveLength(0)
    expect(rejected).toBe(1)
  })

  it('never reads the signal from the event body', () => {
    const spoofed: FrontendEvent = { ...logEvent, payload: { ...logEvent.payload, signal: 'traces' } }
    const { records } = collect(buildPayload([spoofed]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect((records[0] as unknown as { signal?: unknown }).signal).toBe('logs')
  })
})

// D2: `sampleRate` is not a label, it is a MULTIPLIER — every reader computes `1 / sampleRate`. On a
// public unauthenticated endpoint a well-formed 0.001 passes every shape check and weighs one forged
// event as a thousand, so the range guard alone is not a guard.
describe('mapAndRedact — client sampleRate is floored, not merely range-checked', () => {
  beforeEach(() => {
    ipHashSalt = IP_HASH_SALT
  })

  const withRate = (rate: unknown): FrontendEvent => {
    return { ...logEvent, eventId: uid(`evt-rate-${String(rate)}`), sampleRate: rate } as FrontendEvent
  }

  it('keeps a plausible rate a real deployment configures', () => {
    const { records } = collect(buildPayload([withRate(0.2)]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    expect(records[0]?.sampleRate).toBeCloseTo(0.2)
  })

  it.each([0.001, 0.0000001])('drops the amplifying rate %p rather than weighting it', (rate) => {
    const { records } = collect(buildPayload([withRate(rate)]), { sourceIp: RAW_IP, userAgent: RAW_UA })

    // Absent reads as 1 downstream, so a rejected claim under-counts by one — never inflates by 1/rate.
    expect(records[0]?.sampleRate).toBeUndefined()
  })

  it.each([0, -0.5, 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0.2', null])(
    'drops the out-of-contract value %p',
    (rate) => {
      const { records } = collect(buildPayload([withRate(rate)]), { sourceIp: RAW_IP, userAgent: RAW_UA })

      expect(records[0]?.sampleRate).toBeUndefined()
    },
  )
})

describe('mapAndRedact — metric unit is a closed set', () => {
  it.each(['Milliseconds', 'furlongs', 42, undefined])(
    'files an unrecognised unit (%s) under "1" without dropping the reading',
    (unit) => {
      const event: FrontendEvent = {
        signal: 'metrics',
        ts: '2026-01-01T00:00:01.000Z',
        eventId: uid('evt-unit'),
        payload: { name: 'LCP', value: 1, unit },
      }

      const { records, rejected } = collect(buildPayload([event]), { sourceIp: RAW_IP, userAgent: RAW_UA })

      expect(rejected).toBe(0)
      expect((records[0] as MetricRecord).unit).toBe('1')
    },
  )
})

describe('mapAndRedact — Sec-Fetch-Mode and Sec-Fetch-Site are server keys in every record map', () => {
  const SEC_FETCH = { secFetchMode: 'no-cors', secFetchSite: 'cross-site' } as const

  const mapsOf = (records: MapAndRedactResult['records']): Array<Record<string, string>> => {
    return records.map((record) => {
      if (record.signal === 'logs') {
        return (record as LogRecord).context as Record<string, string>
      }

      return (record as MetricRecord | InteractionRecord).metadata as Record<string, string>
    })
  }

  it('writes both keys into logs.context, metrics.metadata and interactions.metadata', () => {
    const { records } = collect(buildPayload([logEvent, metricEvent, eventsEvent]), {
      sourceIp: RAW_IP,
      userAgent: RAW_UA,
      ...SEC_FETCH,
    })

    expect(
      records.map((record) => {
        return record.signal
      }),
    ).toEqual(['logs', 'metrics', 'interactions'])

    for (const map of mapsOf(records)) {
      expect(map).toMatchObject(SEC_FETCH)
    }
  })

  it('adds interactions.metadata even when the client sent none', () => {
    const bare: FrontendEvent = { ...eventsEvent, payload: { ...eventsEvent.payload, metadata: undefined } }

    const { records } = collect(buildPayload([bare]), { sourceIp: RAW_IP, userAgent: RAW_UA, ...SEC_FETCH })

    expect((records[0] as InteractionRecord).metadata).toEqual(SEC_FETCH)
  })

  it('keeps the server value over a forged client key of the same name', () => {
    const forgedLog: FrontendEvent = {
      ...logEvent,
      payload: { ...logEvent.payload, context: { secFetchMode: 'forged', secFetchSite: 'forged' } },
    }

    const forgedMetric: FrontendEvent = {
      ...metricEvent,
      payload: { ...metricEvent.payload, metadata: { secFetchMode: 'forged' } },
    }

    const forgedInteraction: FrontendEvent = {
      ...eventsEvent,
      payload: { ...eventsEvent.payload, metadata: { secFetchMode: 'forged', secFetchSite: 'forged' } },
    }

    const { records } = collect(buildPayload([forgedLog, forgedMetric, forgedInteraction]), {
      sourceIp: RAW_IP,
      userAgent: RAW_UA,
      ...SEC_FETCH,
    })

    expect(records).toHaveLength(3)

    for (const map of mapsOf(records)) {
      expect(map).toMatchObject(SEC_FETCH)
    }

    expect(JSON.stringify(records)).not.toContain('forged')
  })

  // `toFlatStringMap` skips an `undefined` leaf before its shadowing check, and the at-rest map keys are
  // lower-cased: without a real `absent` value a re-cased client key would survive as `secfetchmode`.
  it('stores absent at rest when the headers are missing, whatever case the client key uses', () => {
    const forgedLog: FrontendEvent = {
      ...logEvent,
      payload: { ...logEvent.payload, context: { SecFetchMode: 'no-cors', SECFETCHSITE: 'same-origin' } },
    }

    const forgedMetric: FrontendEvent = {
      ...metricEvent,
      payload: { ...metricEvent.payload, metadata: { SecFetchMode: 'no-cors', SECFETCHSITE: 'same-origin' } },
    }

    const forgedInteraction: FrontendEvent = {
      ...eventsEvent,
      payload: { ...eventsEvent.payload, metadata: { SecFetchMode: 'no-cors', SECFETCHSITE: 'same-origin' } },
    }

    const { records } = collect(buildPayload([forgedLog, forgedMetric, forgedInteraction]), {
      sourceIp: RAW_IP,
      userAgent: RAW_UA,
    })

    const atRest = records.map((record) => {
      return toAtRestRecord(record)
    })

    expect(atRest).toHaveLength(3)

    for (const map of mapsOf(atRest)) {
      expect(map['secfetchmode']).toBe('absent')
      expect(map['secfetchsite']).toBe('absent')
    }
  })

  it('caps the events of one payload at the maxEventsPerPayload option and counts the rest rejected', () => {
    const { records, rejected } = mapAndRedact(
      buildPayload(uniqueLogEvents(12)),
      { sourceIp: RAW_IP, userAgent: RAW_UA, ...SEC_FETCH },
      {
        allowedServices: ALLOWED_SERVICES,
        allowedDimensionKeys: ALLOWED_DIMENSION_KEYS,
        ipHashSalt,
        maxEventsPerPayload: 10,
      },
    )

    expect(records).toHaveLength(10)
    expect(rejected).toBe(2)
  })
})

describe('mapAndRedact — envelope platform and appVersion', () => {
  const withContext = (extra: Record<string, unknown>): CollectorPayload => {
    const payload = buildPayload([logEvent, metricEvent, eventsEvent])

    return { ...payload, context: { ...payload.context, ...extra } as CollectorPayload['context'] }
  }

  const mapsOf = (records: MapAndRedactResult['records']): Array<Record<string, string>> => {
    return records.map((record) => {
      if (record.signal === 'logs') return (record as LogRecord).context as Record<string, string>

      return (record as MetricRecord | InteractionRecord).metadata as Record<string, string>
    })
  }

  it('writes a valid platform and appVersion into logs.context, metrics.metadata and interactions.metadata', () => {
    const { records, rejected } = collect(withContext({ platform: 'ios', appVersion: '7.0.4' }), {
      sourceIp: RAW_IP,
      userAgent: RAW_UA,
    })

    expect(rejected).toBe(0)
    expect(records).toHaveLength(3)
    for (const map of mapsOf(records)) expect(map).toMatchObject({ platform: 'ios', appVersion: '7.0.4' })
  })

  it("drops platform 'windows' but keeps the record", () => {
    const { records, rejected } = collect(withContext({ platform: 'windows', appVersion: '7.0.4' }), {
      sourceIp: RAW_IP,
      userAgent: RAW_UA,
    })

    expect(rejected).toBe(0)
    expect(records).toHaveLength(3)
    for (const map of mapsOf(records)) {
      expect(map).not.toHaveProperty('platform')
      expect(map['appVersion']).toBe('7.0.4')
    }
  })

  it.each(['beta', '1.2.3-rc1', '1.2.3.4.5', '', '12345.1'])(
    'drops non-numeric appVersion %j but keeps the record',
    (appVersion) => {
      const { records, rejected } = collect(withContext({ platform: 'android', appVersion }), {
        sourceIp: RAW_IP,
        userAgent: RAW_UA,
      })

      expect(rejected).toBe(0)
      expect(records).toHaveLength(3)
      for (const map of mapsOf(records)) {
        expect(map).not.toHaveProperty('appVersion')
        expect(map['platform']).toBe('android')
      }
    },
  )

  it('does not let a client-map key stand in for a rejected envelope value', () => {
    const forgedLog: FrontendEvent = {
      ...logEvent,
      payload: { ...logEvent.payload, context: { platform: 'windows', appVersion: 'forged' } },
    }

    const payload = buildPayload([forgedLog])

    const { records } = collect(
      { ...payload, context: { ...payload.context, platform: 'linux' } as unknown as CollectorPayload['context'] },
      { sourceIp: RAW_IP, userAgent: RAW_UA },
    )

    const context = (records[0] as LogRecord).context ?? {}

    expect(context).not.toHaveProperty('platform')
    expect(context).not.toHaveProperty('appVersion')
  })
})
