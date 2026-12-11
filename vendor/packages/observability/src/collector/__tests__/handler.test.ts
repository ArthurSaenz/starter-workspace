import type { Context, LambdaFunctionURLEvent } from 'aws-lambda'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import process from 'node:process'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createHandlerKit, installOtelTracerHook } from '../../node/index.js'
import type { CollectorPayload, CollectorResult, FrontendEvent } from '../../node/index.js'
import { initObservability } from '../../web/index.js'
import { createCollectorHandler } from '../handler.js'
import type { CollectorHandlerOptions } from '../handler.js'
import { collectorStartData } from '../request-start-data.js'

const uid = (seed: string): string => {
  const hex = createHash('md5').update(seed).digest('hex')

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

interface SentRecord {
  signal?: string
  service?: string
  origin?: string
  spanId?: string
  status?: string
  name?: string
  value?: number[]
  eventId?: string
  // at rest the map keys are lowercase (`toAtRestRecord`)
  context?: { iphash?: string; uafamily?: string }
  [key: string]: unknown
}

interface Handover {
  records: SentRecord[]
}

// The real extension is a loopback HTTP receiver, so the test stands one up and reads what the
// collector actually puts on the wire instead of mocking the transport out from under it.
const EXTENSION_LISTEN_ENV = 'OBS_EXTENSION_LISTEN'
const EXEC_WRAPPER_ENV = 'AWS_LAMBDA_EXEC_WRAPPER'

let server: http.Server
let handovers: Handover[] = []
let replyStatus = 200

let reply: (sent: number) => { accepted: number; rejected: number } = (sent) => {
  return { accepted: sent, rejected: 0 }
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []

    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    req.on('end', () => {
      const records = JSON.parse(Buffer.concat(chunks).toString('utf8') || '[]') as SentRecord[]

      handovers.push({ records })
      res.writeHead(replyStatus, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(reply(records.length)))
    })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })

  process.env[EXTENSION_LISTEN_ENV] = `127.0.0.1:${(server.address() as AddressInfo).port}`
  // handOverRecords short-circuits where the wrapper says no layer is attached; this server stands in for one.
  process.env[EXEC_WRAPPER_ENV] = '/opt/otel-handler'
})

afterAll(async () => {
  delete process.env[EXTENSION_LISTEN_ENV]
  delete process.env[EXEC_WRAPPER_ENV]
  await new Promise((resolve) => {
    server.close(resolve)
  })
})

const SERVICE = 'web-app'
const SECOND_SERVICE = 'admin-app'
const IP_HASH_SALT = 'test-salt-value'
const IP_HASH_LENGTH = 16
const ORIGIN_SECRET_HEADER = 'x-origin-verify'
const ORIGIN_SECRET = 'current-origin-secret'
const PREVIOUS_ORIGIN_SECRET = 'previous-origin-secret'
const VIEWER_PORT = 46_532
const MAX_BODY_KB = 256
const OVERSIZED_BODY_KB = 300

const RAW_IP = '203.0.113.7'
// Behind CloudFront `requestContext.http.sourceIp` is the edge; it must never feed `ipHash`.
const EDGE_IP = '198.51.100.99'

const RAW_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

const kit = createHandlerKit({
  namespace: 'acme',
  mapError: () => {
    return { status: 500, body: {} }
  },
  errorResponse: (status, body) => {
    return { statusCode: status, body: JSON.stringify(body) }
  },
})

const ctx = kit.context(import.meta.url)

const buildHandler = (overrides: Partial<CollectorHandlerOptions> = {}) => {
  return kit.raw(
    ctx,
    createCollectorHandler({
      allowedServices: [SERVICE, SECOND_SERVICE],
      allowedDimensionKeys: ['region'],
      ipHashSalt: IP_HASH_SALT,
      originSecrets: [ORIGIN_SECRET, PREVIOUS_ORIGIN_SECRET],
      originSecretHeader: ORIGIN_SECRET_HEADER,
      metrics: ctx.obs.metrics,
      logError: (error) => {
        kit.logLambdaError(ctx, error)
      },
      ...overrides,
    }),
    collectorStartData,
  )
}

const awsLambdaHandler = buildHandler()

const buildPayload = (events: FrontendEvent[]): CollectorPayload => {
  return {
    _v: '1',
    service: SERVICE,
    origin: 'web',
    context: { release: '1.2.3', commitHash: 'abc123', sessionId: 'session-1', url: 'https://example.com/flights' },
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

const uniqueLogEvents = (count: number): FrontendEvent[] => {
  return Array.from({ length: count }, (_value, index) => {
    return { ...logEvent, eventId: uid(`evt-log-${index}`) }
  })
}

const buildEvent = (
  payload: CollectorPayload,
  headers: Record<string, string> = {},
  method = 'POST',
): LambdaFunctionURLEvent => {
  return {
    version: '2.0',
    rawPath: '/api/v1/observability/collect',
    body: JSON.stringify(payload),
    isBase64Encoded: false,
    headers: {
      'user-agent': RAW_UA,
      [ORIGIN_SECRET_HEADER]: ORIGIN_SECRET,
      'cloudfront-viewer-address': `${RAW_IP}:${VIEWER_PORT}`,
      ...headers,
    },
    requestContext: { http: { method, sourceIp: EDGE_IP } },
  } as unknown as LambdaFunctionURLEvent
}

/** Throws inside the handler: a body getter that throws reaches the handler's outer catch. */
const buildBrokenEvent = (): LambdaFunctionURLEvent => {
  const event = buildEvent(buildPayload([logEvent]))

  Object.defineProperty(event, 'body', {
    get: () => {
      throw new Error('broken event')
    },
  })

  return event
}

const buildContext = (): Context => {
  return { awsRequestId: 'req-1' } as unknown as Context
}

const parseResult = (body: string | undefined): CollectorResult => {
  return JSON.parse(body ?? '') as CollectorResult
}

const allRecords = (): SentRecord[] => {
  return handovers.flatMap((handover) => {
    return handover.records
  })
}

const namedRecords = (name: string): SentRecord[] => {
  return allRecords().filter((record) => {
    return record.name === name
  })
}

const mappedLogs = (): SentRecord[] => {
  return allRecords().filter((record) => {
    return record.signal === 'logs' && record.service === SERVICE
  })
}

const hashIp = (ip: string): string => {
  return createHash('sha256').update(IP_HASH_SALT).update(ip).digest('hex').slice(0, IP_HASH_LENGTH)
}

const injectSpan = (): void => {
  const hook = installOtelTracerHook({ AWS_LAMBDA_EXEC_WRAPPER: '/opt/otel-handler' })

  expect(hook).toBe(true)

  const config = (
    globalThis as unknown as { configureTracer: (c: object) => { spanProcessors: { onEnd: (s: object) => void }[] } }
  ).configureTracer({})

  config.spanProcessors[0]?.onEnd({
    name: 'collect',
    kind: 1,
    spanContext: () => {
      return { traceId: 'b'.repeat(32), spanId: '0123456789abcdef' }
    },
    startTime: [1, 0],
    endTime: [1, 10_000_000],
    status: { code: 1 },
  })
}

beforeEach(() => {
  handovers = []
  replyStatus = 200
  reply = (sent) => {
    return { accepted: sent, rejected: 0 }
  }
})

describe('awsLambdaHandler — extension handover', () => {
  it('hands the mapped records over before the final handover', async () => {
    await awsLambdaHandler(buildEvent(buildPayload(uniqueLogEvents(3))), buildContext())

    // `kit.raw` adds the collector's own Request start/end lines to the handover; count only the mapped records
    expect(mappedLogs()).toHaveLength(3)
  })

  it('delivers every record of a batch larger than one pack', async () => {
    const response = await awsLambdaHandler(buildEvent(buildPayload(uniqueLogEvents(600))), buildContext())

    expect(parseResult(response.body)).toEqual({ accepted: 600, rejected: 0 })
    expect(mappedLogs()).toHaveLength(600)
  })

  it('hands over a span recorded during the invocation', async () => {
    injectSpan()

    await awsLambdaHandler(buildEvent(buildPayload([logEvent])), buildContext())

    const span = allRecords().find((record) => {
      return record.spanId === '0123456789abcdef'
    })

    expect(span?.status).toBe('OK')
    expect(span?.eventId).toBeDefined()
  })

  it.each([
    ['the handler throws', buildBrokenEvent, 500],
    [
      'the body is not JSON',
      () => {
        return { ...buildEvent(buildPayload([logEvent])), body: '{not json' }
      },
      400,
    ],
  ])('still delivers the span when %s', async (_label, build, status) => {
    injectSpan()

    const response = await awsLambdaHandler(build() as LambdaFunctionURLEvent, buildContext())

    expect(response.statusCode).toBe(status)
    expect(
      allRecords().some((record) => {
        return record.spanId === '0123456789abcdef'
      }),
    ).toBe(true)
  })
})

describe('awsLambdaHandler — responses', () => {
  it('returns a CORS-valid header set without Access-Control-Allow-Credentials on success', async () => {
    const response = await awsLambdaHandler(buildEvent(buildPayload([logEvent])), buildContext())

    expect(response.statusCode).toBe(202)
    expect(response.headers?.['Access-Control-Allow-Origin']).toBe('*')
    expect(response.headers?.['Access-Control-Allow-Credentials']).toBeUndefined()
  })

  it('omits Access-Control-Allow-Credentials on the error path too', async () => {
    const response = await awsLambdaHandler(buildBrokenEvent(), buildContext())

    expect(response.statusCode).toBe(500)
    expect(response.headers?.['Access-Control-Allow-Origin']).toBe('*')
    expect(response.headers?.['Access-Control-Allow-Credentials']).toBeUndefined()
  })

  // an error message can carry an IAM role or stream ARN; it must never reach the public response
  it('returns a fixed 500 body with no internal detail when the handler throws', async () => {
    const response = await awsLambdaHandler(buildBrokenEvent(), buildContext())

    expect(JSON.parse(response.body ?? '')).toEqual({ accepted: 0, rejected: 0 })
    expect(response.body).not.toMatch(/arn:aws|not authorized|assumed-role|INTERNAL_ERROR|stack|Cannot read/i)
  })

  // The pre-move case sent `headers: null`; the origin secret now rides in a header, so the case keeps
  // its point (no optional header is required) with the secret as the only header.
  it('accepts a request whose event carries only the origin secret header', async () => {
    const response = await awsLambdaHandler(
      { ...buildEvent(buildPayload([logEvent])), headers: { [ORIGIN_SECRET_HEADER]: ORIGIN_SECRET } },
      buildContext(),
    )

    expect(response.statusCode).toBe(202)
  })

  // an unparseable body must not fall through to the 500 path or echo the parser message.
  // Assert exactly 400, never `>= 400` — a 5xx satisfies that too.
  it('returns exactly 400 with no internal detail when the body is not JSON', async () => {
    const response = await awsLambdaHandler(
      { ...buildEvent(buildPayload([logEvent])), body: '{not json' },
      buildContext(),
    )

    expect(response.statusCode).toBe(400)
    expect(JSON.parse(response.body ?? '')).toEqual({ accepted: 0, rejected: 0 })
    expect(response.body).not.toMatch(/JSON|position|Unexpected|INTERNAL_ERROR|stack/i)
  })

  // `sendBeacon` cannot read a body, so only a 4xx on a refused envelope surfaces anywhere — a 202 with
  // `{accepted: 0}` lets a whole app's RUM stay fictional. Exactly 400: a 500 would hide a crash.
  it('returns exactly 400 when the envelope names a service that is not allow-listed', async () => {
    const forged = { ...buildPayload([logEvent]), service: 'checkAvailability.js' } as CollectorPayload

    const response = await awsLambdaHandler(buildEvent(forged), buildContext())

    expect(response.statusCode).toBe(400)
    expect(JSON.parse(response.body ?? '')).toEqual({ accepted: 0, rejected: 1 })
  })

  // a VALID envelope keeps its 202 even when nothing was stored, or every shed batch and delivery
  // hiccup would read as the caller's fault.
  it('keeps 202 for an allow-listed service whose batch is empty', async () => {
    const response = await awsLambdaHandler(buildEvent(buildPayload([])), buildContext())

    expect(response.statusCode).toBe(202)
  })

  it('stays 202 and counts every event rejected when they all share one non-UUID eventId', async () => {
    const events = Array.from({ length: 3 }, () => {
      return { ...logEvent, eventId: 'attacker-chosen-key' }
    })

    const response = await awsLambdaHandler(buildEvent(buildPayload(events)), buildContext())

    expect(response.statusCode).toBe(202)
    expect(JSON.parse(response.body ?? '')).toEqual({ accepted: 0, rejected: 3 })
  })

  it('accepts the second allow-listed frontend', async () => {
    const second = { ...buildPayload([logEvent]), service: SECOND_SERVICE } as CollectorPayload

    const response = await awsLambdaHandler(buildEvent(second), buildContext())

    expect(response.statusCode).toBe(202)
    expect(parseResult(response.body).accepted).toBeGreaterThan(0)
  })

  // the web SDK beacons `text/plain` to dodge the CORS preflight; the body is still the JSON envelope
  it('parses a text/plain body as the JSON envelope', async () => {
    const textPlain = buildEvent(buildPayload([logEvent]), { 'content-type': 'text/plain;charset=UTF-8' })

    const response = await awsLambdaHandler(textPlain, buildContext())

    expect(response.statusCode).toBe(202)
    expect(parseResult(response.body)).toEqual({ accepted: 1, rejected: 0 })
  })

  it('decodes a base64-encoded body before parsing it', async () => {
    const plain = buildEvent(buildPayload([logEvent]))

    const encoded = {
      ...plain,
      body: Buffer.from(plain.body ?? '', 'utf8').toString('base64'),
      isBase64Encoded: true,
    }

    const response = await awsLambdaHandler(encoded, buildContext())

    expect(response.statusCode).toBe(202)
    expect(parseResult(response.body)).toEqual({ accepted: 1, rejected: 0 })
  })

  it('rejects an oversized body with 413 before parsing it, handing over no records', async () => {
    const huge = { ...buildEvent(buildPayload([logEvent])), body: 'x'.repeat(OVERSIZED_BODY_KB * 1024) }

    const response = await awsLambdaHandler(huge, buildContext())

    expect(response.statusCode).toBe(413)
    expect(JSON.parse(response.body ?? '')).toEqual({ accepted: 0, rejected: 0 })
    expect(mappedLogs()).toHaveLength(0)
  })

  it('accepts a body exactly at the size cap', async () => {
    const atCap = { ...buildEvent(buildPayload([logEvent])), body: ' '.repeat(MAX_BODY_KB * 1024) }

    const response = await awsLambdaHandler(atCap, buildContext())

    // whitespace-only JSON does not parse: 400 proves the size gate let it through to the parser
    expect(response.statusCode).toBe(400)
  })
})

describe('awsLambdaHandler — delivery accounting', () => {
  it('counts records the extension refused instead of reporting them as accepted', async () => {
    reply = () => {
      return { accepted: 500, rejected: 100 }
    }

    const response = await awsLambdaHandler(buildEvent(buildPayload(uniqueLogEvents(600))), buildContext())

    expect(response.statusCode).toBe(202)
    expect(parseResult(response.body)).toEqual({ accepted: 500, rejected: 100 })
  })

  it('reports every record rejected, still 202, when the extension is refusing handovers', async () => {
    replyStatus = 413

    const response = await awsLambdaHandler(buildEvent(buildPayload(uniqueLogEvents(3))), buildContext())

    expect(response.statusCode).toBe(202)
    expect(parseResult(response.body)).toEqual({ accepted: 0, rejected: 3 })
  })

  it('adds delivery failures to the validation-reject accounting', async () => {
    reply = (sent) => {
      return { accepted: 0, rejected: sent }
    }

    const invalidSignal = { ...logEvent, eventId: uid('evt-bad'), signal: 'bogus' } as unknown as FrontendEvent

    const response = await awsLambdaHandler(
      buildEvent(buildPayload([logEvent, invalidSignal, { ...logEvent, eventId: uid('evt-2') }])),
      buildContext(),
    )

    expect(parseResult(response.body)).toEqual({ accepted: 0, rejected: 3 })
  })
})

describe('awsLambdaHandler — the collector reporting its OWN losses', () => {
  // sendBeacon can't read the response body, so without these a rejecting collector looks like no traffic
  it('rides a rejected-count metric on the batch it was already sending', async () => {
    const forged = { ...buildPayload([logEvent]), service: 'checkAvailability.js' } as CollectorPayload

    await awsLambdaHandler(buildEvent(forged), buildContext())

    const [metric] = namedRecords('observability.collector.rejected')

    expect(metric?.value).toEqual([1])
    expect(metric?.origin).toBe('backend')
    // the loss belongs to the pipeline; stamping the caller's identity would file it under the frontend.
    // The service is the file that called `kit.context(import.meta.url)` — here, this test.
    expect(metric?.service).toMatch(/^handler\.test\.(ts|js)$/)
  })

  it('reports delivery failures as their own metric', async () => {
    replyStatus = 500

    await awsLambdaHandler(buildEvent(buildPayload(uniqueLogEvents(2))), buildContext())

    expect(namedRecords('observability.collector.delivery_failed')[0]?.value).toEqual([2])
  })

  // the highest-volume endpoint: a denominator on every healthy request would be a permanent record fleet-wide
  it('emits no self-metric on a healthy invocation', async () => {
    await awsLambdaHandler(buildEvent(buildPayload([logEvent])), buildContext())

    expect(
      allRecords().filter((record) => {
        return String(record.name ?? '').startsWith('observability.collector.')
      }),
    ).toEqual([])
  })
})

// The secret makes `cloudfront-viewer-address` and `user-agent` trustworthy: without it a direct call to
// the raw Function URL could forge the `ipHash` input.
describe('awsLambdaHandler — origin secret', () => {
  // 403 with the CORS header and an empty result, no mapped record handed over, one rejection counted
  const ORIGIN_REJECTED = {
    statusCode: 403,
    allowOrigin: '*',
    result: { accepted: 0, rejected: 0 },
    mappedLogs: 0,
    rejectionCounts: [[1]],
  }

  const outcomeOf = async (event: LambdaFunctionURLEvent, handler = awsLambdaHandler) => {
    const response = await handler(event, buildContext())

    return {
      statusCode: response.statusCode,
      allowOrigin: response.headers?.['Access-Control-Allow-Origin'],
      result: parseResult(response.body),
      mappedLogs: mappedLogs().length,
      rejectionCounts: namedRecords('observability.collector.origin_rejected').map((record) => {
        return record.value
      }),
    }
  }

  it('returns 403 without the secret header', async () => {
    const event = buildEvent(buildPayload([logEvent]))

    delete event.headers[ORIGIN_SECRET_HEADER]

    expect(await outcomeOf(event)).toEqual(ORIGIN_REJECTED)
  })

  it('returns 403 for a wrong secret of the same length', async () => {
    expect(
      await outcomeOf(
        buildEvent(buildPayload([logEvent]), { [ORIGIN_SECRET_HEADER]: 'x'.repeat(ORIGIN_SECRET.length) }),
      ),
    ).toEqual(ORIGIN_REJECTED)
  })

  it('returns 403 for a secret of a different length', async () => {
    expect(
      await outcomeOf(buildEvent(buildPayload([logEvent]), { [ORIGIN_SECRET_HEADER]: `${ORIGIN_SECRET}x` })),
    ).toEqual(ORIGIN_REJECTED)
  })

  it('returns 403 for an empty secret header', async () => {
    expect(await outcomeOf(buildEvent(buildPayload([logEvent]), { [ORIGIN_SECRET_HEADER]: '' }))).toEqual(
      ORIGIN_REJECTED,
    )
  })

  it('returns 403 when no secret is configured, whatever the request carries', async () => {
    expect(await outcomeOf(buildEvent(buildPayload([logEvent])), buildHandler({ originSecrets: [] }))).toEqual(
      ORIGIN_REJECTED,
    )
  })

  it('returns 403, not a crash, when the event carries headers: null', async () => {
    expect(
      await outcomeOf({
        ...buildEvent(buildPayload([logEvent])),
        headers: null,
      } as unknown as LambdaFunctionURLEvent),
    ).toEqual(ORIGIN_REJECTED)
  })

  it('refuses before the method check: a GET without the secret is 403, not 405', async () => {
    expect(await outcomeOf(buildEvent(buildPayload([logEvent]), { [ORIGIN_SECRET_HEADER]: 'wrong' }, 'GET'))).toEqual(
      ORIGIN_REJECTED,
    )
  })

  it('accepts the previous secret during a rotation', async () => {
    const response = await awsLambdaHandler(
      buildEvent(buildPayload([logEvent]), { [ORIGIN_SECRET_HEADER]: PREVIOUS_ORIGIN_SECRET }),
      buildContext(),
    )

    expect(response.statusCode).toBe(202)
  })

  it('matches the header name in any casing', async () => {
    const response = await buildHandler({ originSecretHeader: 'X-Origin-Verify' })(
      buildEvent(buildPayload([logEvent])),
      buildContext(),
    )

    expect(response.statusCode).toBe(202)
  })
})

describe('awsLambdaHandler — methods', () => {
  it('answers OPTIONS with 204 and the CORS headers, without credentials', async () => {
    const response = await awsLambdaHandler(buildEvent(buildPayload([logEvent]), {}, 'OPTIONS'), buildContext())

    expect(response.statusCode).toBe(204)
    expect(response.body).toBeUndefined()
    expect(response.headers?.['Access-Control-Allow-Origin']).toBe('*')
    expect(response.headers?.['Access-Control-Allow-Credentials']).toBeUndefined()
    expect(mappedLogs()).toHaveLength(0)
  })

  it('returns 405 for GET and maps nothing', async () => {
    const response = await awsLambdaHandler(buildEvent(buildPayload([logEvent]), {}, 'GET'), buildContext())

    expect(response.statusCode).toBe(405)
    expect(mappedLogs()).toHaveLength(0)
  })
})

describe('awsLambdaHandler — viewer IP and user agent come from the browser, not CloudFront', () => {
  const ipHashOf = async (event: LambdaFunctionURLEvent): Promise<string | undefined> => {
    const response = await awsLambdaHandler(event, buildContext())

    expect(response.statusCode).toBe(202)

    // at rest the map keys are lowercase (`toAtRestRecord`)
    return mappedLogs()[0]?.context?.iphash
  }

  it('derives ipHash from cloudfront-viewer-address, not requestContext.http.sourceIp', async () => {
    const ipHash = await ipHashOf(buildEvent(buildPayload([logEvent])))

    expect(ipHash).toBe(hashIp(RAW_IP))
    expect(ipHash).not.toBe(hashIp(EDGE_IP))
    expect(JSON.stringify(allRecords())).not.toContain(RAW_IP)
  })

  it.each([
    ['compressed IPv6', '2001:db8::7'],
    // eslint-disable-next-line sonarjs/no-hardcoded-ip -- the RFC 3849 documentation prefix, spelled out
    ['full IPv6', '2001:0db8:0000:0000:0000:0000:0000:0007'],
  ])('hashes a %s viewer address without its port', async (_label, ip) => {
    const ipHash = await ipHashOf(
      buildEvent(buildPayload([logEvent]), { 'cloudfront-viewer-address': `${ip}:${VIEWER_PORT}` }),
    )

    expect(ipHash).toBe(hashIp(ip))
  })

  it('omits ipHash when the viewer address header is absent, even though sourceIp is set', async () => {
    const event = buildEvent(buildPayload([logEvent]))

    delete event.headers['cloudfront-viewer-address']

    expect(await ipHashOf(event)).toBeUndefined()
  })

  it('coarsens the browser user-agent header to its family', async () => {
    await awsLambdaHandler(buildEvent(buildPayload([logEvent])), buildContext())

    expect(mappedLogs()[0]?.context?.uafamily).toBe('Chrome/macOS')
  })
})

// End to end through the REAL web SDK: its events used to carry no `seq`, which the collector requires,
// so every user event was rejected while sendBeacon reported success.
describe('awsLambdaHandler — accepts what the web SDK sends', () => {
  const beacons: Blob[] = []

  beforeEach(() => {
    beacons.length = 0
    vi.stubGlobal('window', {
      addEventListener: () => {},
      removeEventListener: () => {},
      location: { href: 'https://example.com/flights?token=secret' },
    })
    vi.stubGlobal('document', { addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' })
    // web-vitals listens on the global scope (`self`), not on `window`; without it init degrades to inert
    vi.stubGlobal('addEventListener', () => {})
    vi.stubGlobal('removeEventListener', () => {})
    vi.stubGlobal('self', globalThis)
    vi.stubGlobal('navigator', {
      sendBeacon: (_url: string, blob: Blob) => {
        beacons.push(blob)

        return true
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('stores every log and user event of a beaconed SDK batch', async () => {
    const sdk = initObservability({
      endpoint: 'https://example.com/api/v1/observability/collect',
      service: SERVICE,
      context: { release: '1.2.3' },
    })

    sdk.trackInteraction('click', 'cta')
    sdk.log('INFO', 'hello')
    sdk.startView()
    sdk.trackInteraction('click', 'cta')
    sdk.flush()

    expect(beacons).toHaveLength(1)

    const beaconed = {
      ...buildEvent(buildPayload([]), { 'content-type': beacons[0]?.type ?? '' }),
      body: await beacons[0]?.text(),
    } as LambdaFunctionURLEvent

    const response = await awsLambdaHandler(beaconed, buildContext())

    expect(response.statusCode).toBe(202)
    expect(parseResult(response.body)).toEqual({ accepted: 3, rejected: 0 })
    expect(
      allRecords().filter((record) => {
        return record.signal === 'interactions'
      }),
    ).toHaveLength(2)
  })
})
