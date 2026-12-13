import { Buffer } from 'node:buffer'
import process from 'node:process'
import { describe, expect, it, vi } from 'vitest'

import type { CollectorPayload } from '../../node/index.js'
import { createCollector } from '../collect.js'
import type { CollectorRequestLine } from '../collect.js'
import { createRequestLineWriter, toRequestLines } from '../request-line.js'

const NAMESPACE = 'Acme/Collector'
const STAGE = 'dev'
const TIMESTAMP = 1_765_000_000_000
const RAW_IP = '203.0.113.7'

const RAW_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

const OPTIONS = {
  emfNamespace: NAMESPACE,
  stage: STAGE,
  now: () => {
    return TIMESTAMP
  },
}

const baseLine: CollectorRequestLine = {
  requestId: 'req-1',
  status: 202,
  accepted: 7,
  rejected: 1,
  budgetCut: 2,
  deliveryFailed: 3,
  bytes: 512,
  durationMs: 12,
  secFetchMode: 'no-cors',
  secFetchSite: 'same-origin',
  service: 'web-app',
  sessionId: 'session-1',
}

const payload: CollectorPayload = {
  _v: '1',
  service: 'web-app',
  origin: 'web',
  context: { release: '1.0.0', sessionId: 'session-1', url: 'https://example.com/' },
  events: [
    {
      signal: 'logs',
      ts: '2026-01-01T00:00:00.000Z',
      eventId: '11111111-1111-4111-8111-111111111111',
      payload: { level: 'INFO', message: 'hello' },
    },
  ],
}

describe('toRequestLines', () => {
  it('writes the request facts and an EMF block with the six metrics under the Stage dimension', () => {
    expect(toRequestLines(baseLine, OPTIONS)).toEqual([
      {
        level: 'INFO',
        message: 'collector request',
        ...baseLine,
        _aws: {
          Timestamp: TIMESTAMP,
          CloudWatchMetrics: [
            {
              Namespace: NAMESPACE,
              Dimensions: [['Stage']],
              Metrics: [
                { Name: 'Accepted', Unit: 'Count' },
                { Name: 'Rejected', Unit: 'Count' },
                { Name: 'BudgetCut', Unit: 'Count' },
                { Name: 'DeliveryFailed', Unit: 'Count' },
                { Name: 'PayloadTooLarge', Unit: 'Count' },
                { Name: 'BadRequest', Unit: 'Count' },
              ],
            },
          ],
        },
        Stage: STAGE,
        Accepted: 7,
        Rejected: 1,
        BudgetCut: 2,
        DeliveryFailed: 3,
        PayloadTooLarge: 0,
        BadRequest: 0,
      },
    ])
  })

  it.each([
    [413, { PayloadTooLarge: 1, BadRequest: 0 }],
    [400, { PayloadTooLarge: 0, BadRequest: 1 }],
  ])('counts a %s response in its own metric', (status, expected) => {
    expect(toRequestLines({ ...baseLine, status }, OPTIONS)[0]).toMatchObject(expected)
  })

  it('adds a separate ERROR line for a caught error, keeping it out of the request line', () => {
    const error = { name: 'Error', message: 'boom' }
    const [requestLine, errorLine] = toRequestLines({ ...baseLine, status: 500, error }, OPTIONS)

    expect(requestLine).not.toHaveProperty('error')
    expect(errorLine).toEqual({ level: 'ERROR', message: 'collector request failed', requestId: 'req-1', error })
  })
})

describe('createRequestLineWriter', () => {
  it('writes one newline-terminated JSON object per line', () => {
    const written: string[] = []

    const write = createRequestLineWriter({
      ...OPTIONS,
      write: (text) => {
        written.push(text)
      },
    })

    write({ ...baseLine, status: 500, error: { name: 'Error', message: 'boom' } })

    expect(written).toHaveLength(2)

    for (const text of written) {
      expect(text.endsWith('\n')).toBe(true)
      expect(JSON.parse(text)).toBeTypeOf('object')
    }
  })

  it('writes to stdout by default', () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => {
      return true
    })

    try {
      createRequestLineWriter(OPTIONS)(baseLine)

      expect(stdout).toHaveBeenCalledTimes(1)
      expect(String(stdout.mock.calls[0]?.[0])).toContain('"_aws"')
    } finally {
      stdout.mockRestore()
    }
  })

  // End to end from the real collector: the request carried an IP and a user agent; the line must not.
  it('carries no IP and no user agent, and only closed-set Sec-Fetch values', async () => {
    const collect = createCollector({
      allowedServices: ['web-app'],
      allowedDimensionKeys: [],
      ipHashSalt: async () => {
        return 'salt'
      },
      deliver: async (records) => {
        return { delivered: records.length, failed: 0 }
      },
      maxDeliveredBytesPerRequest: 1024 * 1024,
    })

    const response = await collect({
      method: 'POST',
      headers: {
        'cloudfront-viewer-address': `${RAW_IP}:443`,
        'x-forwarded-for': RAW_IP,
        'user-agent': RAW_UA,
        'sec-fetch-mode': '<script>free text</script>',
        'sec-fetch-site': 'cross-site',
      },
      body: Buffer.from(JSON.stringify(payload)),
      bodyTooLarge: false,
    })

    const text = toRequestLines(response.line, OPTIONS)
      .map((entry) => {
        return JSON.stringify(entry)
      })
      .join('\n')

    expect(text).not.toContain(RAW_IP)
    expect(text).not.toContain('Mozilla')
    expect(text).not.toContain('Chrome')
    expect(text).not.toContain('script')
    expect(response.line).toMatchObject({ secFetchMode: 'other', secFetchSite: 'cross-site', accepted: 1 })
  })
})
