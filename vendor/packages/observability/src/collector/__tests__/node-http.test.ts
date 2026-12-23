import { Buffer } from 'node:buffer'
import http from 'node:http'
import type { Server } from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CollectorPayload, CollectorRecord } from '../../node/index.js'
import { createCollector } from '../collect.js'
import type { CollectorRequest, CollectorRequestLine } from '../collect.js'
import { createCollectorListener, createCollectorServer } from '../node-http.js'
import type { CollectorServerOptions } from '../node-http.js'

const PATH = '/api/v1/observability/collect'
const KIB = 1024
const MAX_BODY = 256 * KIB
const MIB = 1024 * KIB
const SHORT_TIMEOUT_MS = 300
const SHORT_CHECK_INTERVAL_MS = 100
// Scheduling slack on a loaded CI machine, on top of the limit + one check interval.
const TIMING_SLACK_MS = 400

interface Harness {
  server: Server
  port: number
  seen: CollectorRequest[]
  lines: CollectorRequestLine[]
  delivered: CollectorRecord[]
}

let server: Server | undefined

afterEach(async () => {
  const running = server

  server = undefined

  if (running) {
    running.closeAllConnections()

    await new Promise((resolve) => {
      running.close(resolve)
    })
  }
})

const startServer = async (overrides: Partial<CollectorServerOptions> = {}): Promise<Harness> => {
  const seen: CollectorRequest[] = []
  const lines: CollectorRequestLine[] = []
  const delivered: CollectorRecord[] = []

  const collect = createCollector({
    allowedServices: ['web-app'],
    allowedDimensionKeys: [],
    ipHashSalt: async () => {
      return undefined
    },
    deliver: async (records) => {
      delivered.push(...records)

      return { delivered: records.length, failed: 0 }
    },
    maxDeliveredBytesPerRequest: MIB,
  })

  const listener = createCollectorListener({
    collect: async (request) => {
      seen.push(request)

      return collect(request)
    },
    path: PATH,
    writeLine: (line) => {
      lines.push(line)
    },
  })

  server = createCollectorServer({ listener, ...overrides })

  await new Promise<void>((resolve) => {
    server?.listen(0, '127.0.0.1', resolve)
  })

  return { server, port: (server.address() as AddressInfo).port, seen, lines, delivered }
}

interface Reply {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

const request = async (
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: Buffer | string[] },
): Promise<Reply> => {
  return new Promise((resolve, reject) => {
    const outgoing = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'POST',
        path: options.path ?? PATH,
        headers: options.headers,
      },
      (incoming) => {
        const chunks: Buffer[] = []

        incoming.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })

        incoming.on('end', () => {
          resolve({
            status: incoming.statusCode ?? 0,
            headers: incoming.headers,
            body: Buffer.concat(chunks).toString(),
          })
        })
      },
    )

    outgoing.on('error', reject)

    if (Array.isArray(options.body)) {
      // no Content-Length: Node sends these as chunks
      for (const piece of options.body) {
        outgoing.write(piece)
      }
    } else if (options.body) {
      outgoing.write(options.body)
    }

    outgoing.end()
  })
}

interface RawExchange {
  socket: net.Socket
  received: () => string
  closed: Promise<number>
}

/** A raw socket, for what `http.request` will not do: stall, half-send, or lie about the length. */
const openRaw = async (port: number): Promise<RawExchange> => {
  const socket = net.connect(port, '127.0.0.1')
  const chunks: Buffer[] = []
  const startedAt = Date.now()

  socket.on('data', (chunk: Buffer) => {
    chunks.push(chunk)
  })

  // the server resets the socket on purpose in some cases
  socket.on('error', () => {})

  const closed = new Promise<number>((resolve) => {
    socket.on('close', () => {
      resolve(Date.now() - startedAt)
    })
  })

  await new Promise<void>((resolve) => {
    socket.on('connect', resolve)
  })

  return {
    socket,
    received: () => {
      return Buffer.concat(chunks).toString('latin1')
    },
    closed,
  }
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

describe('createCollectorListener — body limits', () => {
  it('hands a body of exactly 256 KiB to collect', async () => {
    const harness = await startServer()

    const reply = await request(harness.port, { body: Buffer.alloc(MAX_BODY, ' ') })

    expect(harness.seen[0]?.bodyTooLarge).toBe(false)
    expect(harness.seen[0]?.body?.length).toBe(MAX_BODY)
    // whitespace is not JSON: 400 proves the body reached the parser
    expect(reply.status).toBe(400)
  })

  it('answers 256 KiB + 1 with 413 after reading the whole body, keeping the connection', async () => {
    const harness = await startServer()

    const reply = await request(harness.port, { body: Buffer.alloc(MAX_BODY + 1, ' ') })

    expect(reply.status).toBe(413)
    expect(reply.headers.connection).not.toBe('close')
    expect(harness.seen[0]?.bodyTooLarge).toBe(true)
    expect(harness.seen[0]?.body).toBeUndefined()
  })

  it('answers a body past 1 MiB with 413 and Connection: close, then destroys the socket', async () => {
    const harness = await startServer()
    const raw = await openRaw(harness.port)
    const declared = 4 * MIB

    raw.socket.write(`POST ${PATH} HTTP/1.1\r\nHost: x\r\nContent-Length: ${declared}\r\n\r\n`)
    // Past the discard cap, far less than declared: only a server that stops reading answers now.
    // By one byte only: bytes left unread at destroy() turn the close into a reset, which can drop the 413.
    raw.socket.write(Buffer.alloc(MIB + 1, ' '))

    await raw.closed

    expect(raw.received()).toMatch(/^HTTP\/1\.1 413 /)
    expect(raw.received().toLowerCase()).toContain('connection: close')
    expect(harness.seen[0]?.bodyTooLarge).toBe(true)
    expect(harness.lines[0]?.status).toBe(413)
  })

  it('does not answer before the body has ended', async () => {
    const harness = await startServer()
    const raw = await openRaw(harness.port)
    const body = JSON.stringify(payload)
    const half = Math.floor(body.length / 2)

    raw.socket.write(`POST ${PATH} HTTP/1.1\r\nHost: x\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`)
    raw.socket.write(body.slice(0, half))

    await new Promise((resolve) => {
      setTimeout(resolve, 100)
    })

    expect(raw.received()).toBe('')
    expect(harness.seen).toHaveLength(0)

    raw.socket.write(body.slice(half))

    await vi.waitFor(() => {
      expect(raw.received()).toMatch(/^HTTP\/1\.1 202 /)
    })

    raw.socket.destroy()
  })

  it('reads a chunked body', async () => {
    const harness = await startServer()
    const body = JSON.stringify(payload)

    const reply = await request(harness.port, { body: [body.slice(0, 10), body.slice(10, 40), body.slice(40)] })

    expect(reply.status).toBe(202)
    expect(JSON.parse(reply.body)).toEqual({ accepted: 1, rejected: 0 })
    expect(harness.seen[0]?.body?.toString()).toBe(body)
    expect(harness.delivered).toHaveLength(1)
  })
})

describe('createCollectorListener — routing and headers', () => {
  it('answers OPTIONS with 204 and the CORS header', async () => {
    const harness = await startServer()

    const reply = await request(harness.port, { method: 'OPTIONS' })

    expect(reply.status).toBe(204)
    expect(reply.headers['access-control-allow-origin']).toBe('*')
  })

  it('answers an unknown path with 404 without calling collect', async () => {
    const harness = await startServer()

    const reply = await request(harness.port, { path: '/other', body: Buffer.from('{}') })

    expect(reply.status).toBe(404)
    expect(harness.seen).toHaveLength(0)
    expect(harness.lines).toHaveLength(0)
  })

  it('matches the path without its query string', async () => {
    const harness = await startServer()

    const reply = await request(harness.port, { path: `${PATH}?v=1`, body: Buffer.from(JSON.stringify(payload)) })

    expect(reply.status).toBe(202)
  })

  it('hands collect lower-case header names and joins repeated values', async () => {
    const harness = await startServer()
    const raw = await openRaw(harness.port)
    const body = JSON.stringify(payload)

    raw.socket.write(
      [
        `POST ${PATH} HTTP/1.1`,
        'Host: x',
        'Sec-Fetch-Mode: no-cors',
        'X-Repeated: a',
        'X-Repeated: b',
        `Content-Length: ${Buffer.byteLength(body)}`,
        '',
        body,
      ].join('\r\n'),
    )

    await vi.waitFor(() => {
      expect(harness.seen).toHaveLength(1)
    })

    raw.socket.destroy()

    expect(harness.seen[0]?.headers['sec-fetch-mode']).toBe('no-cors')
    expect(harness.seen[0]?.headers['Sec-Fetch-Mode']).toBeUndefined()
    expect(harness.seen[0]?.headers['x-repeated']).toBe('a, b')
    expect(harness.lines[0]?.secFetchMode).toBe('no-cors')
  })
})

describe('createCollectorServer — timeouts', () => {
  it('sets the production defaults', async () => {
    const harness = await startServer()

    expect(harness.server.keepAliveTimeout).toBe(72_000)
    expect(harness.server.requestTimeout).toBe(9000)
    expect(harness.server.headersTimeout).toBe(9000)
  })

  it('cuts a client that never finishes its body within requestTimeout + one check interval', async () => {
    const harness = await startServer({
      requestTimeout: SHORT_TIMEOUT_MS,
      headersTimeout: SHORT_TIMEOUT_MS,
      connectionsCheckingInterval: SHORT_CHECK_INTERVAL_MS,
    })

    const raw = await openRaw(harness.port)

    raw.socket.write(`POST ${PATH} HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{`)

    const elapsed = await raw.closed

    expect(raw.received()).toMatch(/^HTTP\/1\.1 408 /)
    expect(elapsed).toBeLessThanOrEqual(SHORT_TIMEOUT_MS + SHORT_CHECK_INTERVAL_MS + TIMING_SLACK_MS)
    expect(harness.seen).toHaveLength(0)
  })

  it('cuts a client that never finishes its headers within headersTimeout + one check interval', async () => {
    const harness = await startServer({
      requestTimeout: SHORT_TIMEOUT_MS * 2,
      headersTimeout: SHORT_TIMEOUT_MS,
      connectionsCheckingInterval: SHORT_CHECK_INTERVAL_MS,
    })

    const raw = await openRaw(harness.port)

    raw.socket.write(`POST ${PATH} HTTP/1.1\r\nHost: x\r\n`)

    const elapsed = await raw.closed

    expect(raw.received()).toMatch(/^HTTP\/1\.1 408 /)
    expect(elapsed).toBeLessThanOrEqual(SHORT_TIMEOUT_MS + SHORT_CHECK_INTERVAL_MS + TIMING_SLACK_MS)
  })
})
