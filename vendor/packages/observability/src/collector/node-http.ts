import { Buffer } from 'node:buffer'
import http from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'

import type { Collect, CollectorRequest, CollectorRequestLine } from './collect.js'

export type RequestListener = (request: IncomingMessage, response: ServerResponse) => void

export interface CollectorListenerOptions {
  collect: Collect
  /** Exact path, without the query string. */
  path: string
  /** Bigger bodies are read and dropped, then answered 413. */
  maxBodyBytes?: number
  /** Past this the socket is closed instead of drained: a client cannot hold it open with an endless body. */
  maxDiscardBytes?: number
  writeLine: (line: CollectorRequestLine) => void
}

export interface CollectorServerOptions {
  listener: RequestListener
  requestTimeout?: number
  headersTimeout?: number
  /** How often Node checks the two timeouts above; at its 30 s default they fire up to 30 s late. */
  connectionsCheckingInterval?: number
  keepAliveTimeout?: number
}

const DEFAULT_MAX_BODY_BYTES = 256 * 1024
const DEFAULT_MAX_DISCARD_BYTES = 1024 * 1024

// Under the 10 s revision timeout, so a slow client is cut by the server, not by the platform.
const DEFAULT_REQUEST_TIMEOUT_MS = 9000
const DEFAULT_HEADERS_TIMEOUT_MS = 9000
const DEFAULT_CONNECTIONS_CHECKING_INTERVAL_MS = 1000
// Fastify's default, the server the Travelist precedent runs on.
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 72_000

const HTTP_STATUS = {
  NotFound: 404,
  InternalError: 500,
} as const

const CONNECTION_CLOSE = { Connection: 'close' } as const

const toHeaders = (request: IncomingMessage): CollectorRequest['headers'] => {
  const headers: Record<string, string | undefined> = Object.create(null) as Record<string, string | undefined>

  // Node lower-cases the names already; only `set-cookie`-style repeats arrive as arrays.
  for (const [name, value] of Object.entries(request.headers)) {
    headers[name] = Array.isArray(value) ? value.join(', ') : value
  }

  return headers
}

const pathOf = (url: string | undefined): string => {
  return (url ?? '').split('?')[0] ?? ''
}

/**
 * Adapts `collect` to `node:http`. Half-duplex, as a Web Function requires: the whole body is read
 * before any byte of the response is written.
 */
export const createCollectorListener = (options: CollectorListenerOptions): RequestListener => {
  const { collect, path, writeLine } = options
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const maxDiscardBytes = options.maxDiscardBytes ?? DEFAULT_MAX_DISCARD_BYTES

  return (request, response) => {
    const chunks: Buffer[] = []
    let received = 0
    let bodyTooLarge = false
    let settled = false

    const send = (statusCode: number, headers: Readonly<Record<string, string>>, body: string | undefined) => {
      const closing = received > maxDiscardBytes

      response.writeHead(statusCode, closing ? { ...headers, ...CONNECTION_CLOSE } : headers)

      response.end(body, () => {
        if (closing) {
          request.socket.destroy()
        }
      })
    }

    const answer = async (): Promise<void> => {
      if (pathOf(request.url) !== path) {
        send(HTTP_STATUS.NotFound, {}, undefined)

        return
      }

      const result = await collect({
        method: request.method ?? '',
        headers: toHeaders(request),
        body: bodyTooLarge ? undefined : Buffer.concat(chunks, received),
        bodyTooLarge,
      })

      writeLine(result.line)
      send(result.statusCode, result.headers, result.body)
    }

    const settle = (): void => {
      if (settled) {
        return
      }

      settled = true

      answer().catch(() => {
        // `collect` never throws; this guards `writeLine` and a socket that died mid-answer.
        if (!response.headersSent) {
          response.writeHead(HTTP_STATUS.InternalError, CONNECTION_CLOSE)
        }

        response.end()
      })
    }

    const onData = (chunk: Buffer): void => {
      received += chunk.length

      // Set before the discard check: one chunk can jump straight past both limits.
      if (received > maxBodyBytes) bodyTooLarge = true

      if (received > maxDiscardBytes) {
        request.off('data', onData)
        request.pause()
        settle()

        return
      }

      if (bodyTooLarge) {
        chunks.length = 0

        return
      }

      chunks.push(chunk)
    }

    request.on('data', onData)
    request.on('end', settle)

    // An aborted upload has nobody to answer.
    request.on('error', () => {
      settled = true
      request.socket.destroy()
    })
  }
}

/** `http.createServer` with the limits a public endpoint needs. */
export const createCollectorServer = (options: CollectorServerOptions): Server => {
  const server = http.createServer(
    {
      requestTimeout: options.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT_MS,
      headersTimeout: options.headersTimeout ?? DEFAULT_HEADERS_TIMEOUT_MS,
      connectionsCheckingInterval: options.connectionsCheckingInterval ?? DEFAULT_CONNECTIONS_CHECKING_INTERVAL_MS,
    },
    options.listener,
  )

  server.keepAliveTimeout = options.keepAliveTimeout ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS

  return server
}
