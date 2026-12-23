import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CollectorPayload, CollectorRecord, CollectorResult, FrontendEvent, LogRecord } from '../../node/index.js'
import { recordByteLength } from '../../node/record-size.js'
import { initObservability } from '../../web/index.js'
import { createCollector } from '../collect.js'
import type { CollectorOptions, CollectorRequest, CollectorResponse, DeliveryResult } from '../collect.js'

const uid = (seed: string): string => {
  const hex = createHash('md5').update(seed).digest('hex')

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

const SERVICE = 'web-app'
const SECOND_SERVICE = 'admin-app'
const IP_HASH_SALT = 'test-salt-value'
const IP_HASH_LENGTH = 16
const VIEWER_PORT = 46_532
const UNLIMITED_BYTES = Number.MAX_SAFE_INTEGER
const MAX_CONTEXT_FIELD = 256

const RAW_IP = '203.0.113.7'

const RAW_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

let delivered: CollectorRecord[] = []
let deliverResult: ((records: readonly CollectorRecord[]) => DeliveryResult) | undefined

const deliver = vi.fn(async (records: readonly CollectorRecord[]): Promise<DeliveryResult> => {
  delivered.push(...records)

  return deliverResult ? deliverResult(records) : { delivered: records.length, failed: 0 }
})

const buildCollector = (overrides: Partial<CollectorOptions> = {}) => {
  return createCollector({
    allowedServices: [SERVICE, SECOND_SERVICE],
    allowedDimensionKeys: ['region'],
    ipHashSalt: async () => {
      return IP_HASH_SALT
    },
    deliver,
    maxDeliveredBytesPerRequest: UNLIMITED_BYTES,
    ...overrides,
  })
}

const collect = buildCollector()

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

const buildRequest = (
  payload: CollectorPayload | string,
  headers: Record<string, string | undefined> = {},
  method = 'POST',
): CollectorRequest => {
  return {
    method,
    headers: {
      'user-agent': RAW_UA,
      'cloudfront-viewer-address': `${RAW_IP}:${VIEWER_PORT}`,
      ...headers,
    },
    body: Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8'),
    bodyTooLarge: false,
  }
}

const parseResult = (response: CollectorResponse): CollectorResult => {
  return JSON.parse(response.body ?? '') as CollectorResult
}

const deliveredLogs = (): LogRecord[] => {
  return delivered.filter((record): record is LogRecord => {
    return record.signal === 'logs'
  })
}

const hashIp = (ip: string): string => {
  return createHash('sha256').update(IP_HASH_SALT).update(ip).digest('hex').slice(0, IP_HASH_LENGTH)
}

beforeEach(() => {
  delivered = []
  deliverResult = undefined
  deliver.mockClear()
})

describe('createCollector — responses', () => {
  it('returns 202 with a CORS-valid header set and no Access-Control-Allow-Credentials', async () => {
    const response = await collect(buildRequest(buildPayload([logEvent])))

    expect(response.statusCode).toBe(202)
    expect(parseResult(response)).toEqual({ accepted: 1, rejected: 0 })
    expect(response.headers['Access-Control-Allow-Origin']).toBe('*')
    expect(response.headers['Content-Type']).toBe('application/json')
    expect(response.headers['Access-Control-Allow-Credentials']).toBeUndefined()
  })

  // an error message can carry an IAM role or stream ARN; it must never reach the public response
  it('returns a fixed 500 body with the CORS header and no internal detail when delivery throws', async () => {
    const throwing = buildCollector({
      deliver: async () => {
        throw new Error('User: arn:aws:sts::123456789012:assumed-role/x is not authorized')
      },
    })

    const response = await throwing(buildRequest(buildPayload([logEvent])))

    expect(response.statusCode).toBe(500)
    expect(parseResult(response)).toEqual({ accepted: 0, rejected: 0 })
    expect(response.headers['Access-Control-Allow-Origin']).toBe('*')
    expect(response.headers['Access-Control-Allow-Credentials']).toBeUndefined()
    expect(response.body).not.toMatch(/arn:aws|not authorized|assumed-role|stack/i)
    expect(response.line.error?.message).toContain('not authorized')
  })

  it('accepts a request that carries no optional header at all', async () => {
    const response = await collect({ ...buildRequest(buildPayload([logEvent])), headers: {} })

    expect(response.statusCode).toBe(202)
  })

  // Assert exactly 400, never `>= 400` — a 5xx satisfies that too.
  it('returns exactly 400 with no internal detail when the body is not JSON', async () => {
    const response = await collect(buildRequest('{not json'))

    expect(response.statusCode).toBe(400)
    expect(parseResult(response)).toEqual({ accepted: 0, rejected: 0 })
    expect(response.body).not.toMatch(/JSON|position|Unexpected|stack/i)
    expect(deliver).not.toHaveBeenCalled()
  })

  it('returns 400 for a request without a body', async () => {
    const response = await collect({ ...buildRequest(buildPayload([])), body: undefined })

    expect(response.statusCode).toBe(400)
  })

  // `sendBeacon` cannot read a body, so only a 4xx on a refused envelope surfaces anywhere.
  it('returns exactly 400 when the envelope names a service that is not allow-listed', async () => {
    const forged = { ...buildPayload([logEvent]), service: 'checkAvailability.js' } as CollectorPayload

    const response = await collect(buildRequest(forged))

    expect(response.statusCode).toBe(400)
    expect(parseResult(response)).toEqual({ accepted: 0, rejected: 1 })
    expect(response.line.service).toBeUndefined()
    expect(deliver).not.toHaveBeenCalled()
  })

  it('keeps 202 for an allow-listed service whose batch is empty, without calling deliver', async () => {
    const response = await collect(buildRequest(buildPayload([])))

    expect(response.statusCode).toBe(202)
    expect(deliver).not.toHaveBeenCalled()
  })

  it('stays 202 and counts every event rejected when they all share one non-UUID eventId', async () => {
    const events = Array.from({ length: 3 }, () => {
      return { ...logEvent, eventId: 'attacker-chosen-key' }
    })

    const response = await collect(buildRequest(buildPayload(events)))

    expect(response.statusCode).toBe(202)
    expect(parseResult(response)).toEqual({ accepted: 0, rejected: 3 })
  })

  it('accepts the second allow-listed frontend', async () => {
    const second = { ...buildPayload([logEvent]), service: SECOND_SERVICE } as CollectorPayload

    const response = await collect(buildRequest(second))

    expect(response.statusCode).toBe(202)
    expect(parseResult(response).accepted).toBe(1)
  })

  it('parses a text/plain body as the JSON envelope', async () => {
    const response = await collect(
      buildRequest(buildPayload([logEvent]), { 'content-type': 'text/plain;charset=UTF-8' }),
    )

    expect(response.statusCode).toBe(202)
    expect(parseResult(response)).toEqual({ accepted: 1, rejected: 0 })
  })

  it('answers 413 for a too-large body before parsing it, delivering nothing', async () => {
    const parse = vi.spyOn(JSON, 'parse')

    try {
      const response = await collect({ ...buildRequest(buildPayload([logEvent])), bodyTooLarge: true })

      expect(response.statusCode).toBe(413)
      expect(parseResult(response)).toEqual({ accepted: 0, rejected: 0 })
      // the only parse is the test's own, of the response body
      expect(parse).toHaveBeenCalledTimes(1)
      expect(deliver).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }
  })
})

describe('createCollector — methods', () => {
  it('answers OPTIONS with 204 and the CORS headers, without a body or credentials', async () => {
    const response = await collect(buildRequest(buildPayload([logEvent]), {}, 'OPTIONS'))

    expect(response.statusCode).toBe(204)
    expect(response.body).toBeUndefined()
    expect(response.headers['Access-Control-Allow-Origin']).toBe('*')
    expect(response.headers['Access-Control-Allow-Credentials']).toBeUndefined()
    expect(deliver).not.toHaveBeenCalled()
  })

  it('returns 405 for GET and delivers nothing', async () => {
    const response = await collect(buildRequest(buildPayload([logEvent]), {}, 'GET'))

    expect(response.statusCode).toBe(405)
    expect(deliver).not.toHaveBeenCalled()
  })
})

describe('createCollector — delivery accounting', () => {
  it('reports a partial delivery failure as rejected, still 202', async () => {
    deliverResult = (records) => {
      return { delivered: records.length - 2, failed: 2 }
    }

    const response = await collect(buildRequest(buildPayload(uniqueLogEvents(5))))

    expect(response.statusCode).toBe(202)
    expect(parseResult(response)).toEqual({ accepted: 3, rejected: 2 })
    expect(response.line).toMatchObject({ accepted: 3, rejected: 0, budgetCut: 0, deliveryFailed: 2 })
  })

  it('reports every record rejected, still 202, when delivery fails completely', async () => {
    deliverResult = (records) => {
      return { delivered: 0, failed: records.length }
    }

    const response = await collect(buildRequest(buildPayload(uniqueLogEvents(3))))

    expect(response.statusCode).toBe(202)
    expect(parseResult(response)).toEqual({ accepted: 0, rejected: 3 })
    expect(response.line.deliveryFailed).toBe(3)
  })

  it('adds delivery failures to the validation-reject accounting', async () => {
    deliverResult = (records) => {
      return { delivered: 0, failed: records.length }
    }

    const invalidSignal = { ...logEvent, eventId: uid('evt-bad'), signal: 'bogus' } as unknown as FrontendEvent

    const response = await collect(
      buildRequest(buildPayload([logEvent, invalidSignal, { ...logEvent, eventId: uid('evt-2') }])),
    )

    expect(parseResult(response)).toEqual({ accepted: 0, rejected: 3 })
    expect(response.line).toMatchObject({ rejected: 1, deliveryFailed: 2 })
  })

  it('caps the events of one payload at maxEventsPerPayload', async () => {
    const capped = buildCollector({ maxEventsPerPayload: 4 })

    const response = await capped(buildRequest(buildPayload(uniqueLogEvents(6))))

    expect(parseResult(response)).toEqual({ accepted: 4, rejected: 2 })
    expect(delivered).toHaveLength(4)
  })
})

describe('createCollector — the byte budget protects the shared stream', () => {
  // The worst expansion: every envelope context field at its 256-character bound, copied into each of
  // as many minimal events as the default cap admits.
  const longValue = 'a'.repeat(MAX_CONTEXT_FIELD)

  const worstPayload: CollectorPayload = {
    _v: '1',
    service: SERVICE,
    origin: 'web',
    context: {
      release: longValue,
      commitHash: longValue,
      sessionId: longValue,
      url: `https://example.com/${'a'.repeat(MAX_CONTEXT_FIELD - 'https://example.com/'.length)}`,
    },
    events: Array.from({ length: 5000 }, (_value, index): FrontendEvent => {
      return {
        signal: 'logs',
        ts: '2026-01-01T00:00:00.000Z',
        eventId: uid(`min-${index}`),
        payload: { level: 'INFO' },
      }
    }),
  }

  const inputBytes = Buffer.byteLength(JSON.stringify(worstPayload))

  const deliveredBytes = (): number => {
    return delivered.reduce((sum, record) => {
      return sum + recordByteLength(record)
    }, 0)
  }

  it('expands the worst payload several times over without a budget', async () => {
    const response = await collect(buildRequest(worstPayload))

    expect(parseResult(response)).toEqual({ accepted: 5000, rejected: 0 })

    const ratio = deliveredBytes() / inputBytes

    // Measured 2026-12-13: ~11.8 output bytes per input byte (631 KB in, 7.46 MB out). Pinned loosely:
    // the point is that the output is a multiple of the input, which is why the budget exists.
    expect(ratio).toBeGreaterThan(8)
  })

  it('delivers no more than maxDeliveredBytesPerRequest and counts the cut records as rejected', async () => {
    const budget = 512 * 1024
    const budgeted = buildCollector({ maxDeliveredBytesPerRequest: budget })

    const response = await budgeted(buildRequest(worstPayload))
    const result = parseResult(response)

    expect(deliveredBytes()).toBeLessThanOrEqual(budget)
    expect(delivered.length).toBeGreaterThan(0)
    expect(result.accepted).toBe(delivered.length)
    expect(result.accepted + result.rejected).toBe(5000)
    expect(response.line).toMatchObject({ budgetCut: 5000 - delivered.length, deliveryFailed: 0, rejected: 0 })
  })
})

describe('createCollector — viewer IP and user agent come from the browser, not the edge', () => {
  const ipHashOf = async (request: CollectorRequest, overrides: Partial<CollectorOptions> = {}) => {
    const response = await buildCollector(overrides)(request)

    expect(response.statusCode).toBe(202)

    return deliveredLogs()[0]?.context?.['ipHash']
  }

  it('derives ipHash from cloudfront-viewer-address and never stores the raw IP', async () => {
    expect(await ipHashOf(buildRequest(buildPayload([logEvent])))).toBe(hashIp(RAW_IP))
    expect(JSON.stringify(delivered)).not.toContain(RAW_IP)
  })

  // Lambda appends the connecting client (the edge) to X-Forwarded-For; it is never a fallback.
  it('ignores x-forwarded-for when the viewer address header is absent', async () => {
    const request = buildRequest(buildPayload([logEvent]), {
      'cloudfront-viewer-address': undefined,
      'x-forwarded-for': `${RAW_IP}, 198.51.100.99`,
    })

    expect(await ipHashOf(request)).toBeUndefined()
  })

  it.each([
    ['IPv4', RAW_IP],
    ['compressed IPv6', '2001:db8::7'],
    // eslint-disable-next-line sonarjs/no-hardcoded-ip -- the RFC 3849 documentation prefix, spelled out
    ['full IPv6', '2001:0db8:0000:0000:0000:0000:0000:0007'],
  ])('hashes a %s viewer address without its port', async (_label, ip) => {
    const ipHash = await ipHashOf(
      buildRequest(buildPayload([logEvent]), { 'cloudfront-viewer-address': `${ip}:${VIEWER_PORT}` }),
    )

    expect(ipHash).toBe(hashIp(ip))
  })

  it('omits ipHash when the salt is unavailable', async () => {
    const ipHash = await ipHashOf(buildRequest(buildPayload([logEvent])), {
      ipHashSalt: async () => {
        return undefined
      },
    })

    expect(ipHash).toBeUndefined()
  })

  it('coarsens the user-agent header to its family', async () => {
    await collect(buildRequest(buildPayload([logEvent])))

    expect(deliveredLogs()[0]?.context?.['uaFamily']).toBe('Chrome/macOS')
  })
})

describe('createCollector — the request line', () => {
  it('carries the request facts, the normalized Sec-Fetch values and the allow-listed service', async () => {
    let clock = 1000

    const timed = buildCollector({
      now: () => {
        clock += 7

        return clock
      },
    })

    const request = buildRequest(buildPayload([logEvent]), {
      'x-amzn-requestid': 'req-1',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-site': 'invented',
    })

    const response = await timed(request)

    expect(response.line).toEqual({
      requestId: 'req-1',
      status: 202,
      accepted: 1,
      rejected: 0,
      budgetCut: 0,
      deliveryFailed: 0,
      bytes: request.body?.length,
      durationMs: 7,
      secFetchMode: 'no-cors',
      secFetchSite: 'other',
      service: SERVICE,
      sessionId: 'session-1',
    })
  })

  it('falls back to the CloudFront request id and marks missing Sec-Fetch headers absent', async () => {
    const response = await collect(buildRequest(buildPayload([logEvent]), { 'x-amz-cf-id': 'cf-1' }))

    expect(response.line).toMatchObject({ requestId: 'cf-1', secFetchMode: 'absent', secFetchSite: 'absent' })
  })

  it('writes the normalized Sec-Fetch values into the delivered records', async () => {
    await collect(buildRequest(buildPayload([logEvent]), { 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin' }))

    expect(deliveredLogs()[0]?.context).toMatchObject({ secFetchMode: 'cors', secFetchSite: 'same-origin' })
  })
})

// End to end through the REAL web SDK: what it beacons must be accepted as a whole.
describe('createCollector — accepts what the web SDK sends', () => {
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

    const body = (await beacons[0]?.text()) ?? ''
    const response = await collect(buildRequest(body, { 'content-type': beacons[0]?.type ?? '' }))

    expect(response.statusCode).toBe(202)
    expect(parseResult(response)).toEqual({ accepted: 3, rejected: 0 })

    expect(
      delivered.filter((record) => {
        return record.signal === 'interactions'
      }),
    ).toHaveLength(2)
  })
})
