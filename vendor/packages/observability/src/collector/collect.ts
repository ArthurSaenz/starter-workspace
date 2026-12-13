import type { Buffer } from 'node:buffer'

import type { CollectorPayload, CollectorRecord, CollectorResult, LogErrorDetails } from '../node/index.js'
import { recordByteLength } from '../node/record-size.js'
import { normalizeError, toText } from '../node/safe-error.js'
import { mapAndRedact } from './map-and-redact.js'
import type { MapAndRedactOptions } from './map-and-redact.js'
import { boundScalar, redactErrorDetails } from './redaction.js'
import { normalizeSecFetchMode, normalizeSecFetchSite } from './sec-fetch.js'
import type { SecFetchMode, SecFetchSite } from './sec-fetch.js'
import { getViewerIp } from './viewer-ip.js'

/** Transport-neutral request: the adapter has read the whole body (or stopped storing it past the cap). */
export interface CollectorRequest {
  method: string
  /** Lower-case names; repeated headers joined with `, `. */
  headers: Readonly<Record<string, string | undefined>>
  body: Buffer | undefined
  bodyTooLarge: boolean
}

/**
 * The facts of one request, for the request line (`request-line.ts`). `rejected`, `budgetCut` and
 * `deliveryFailed` are disjoint; the response's `rejected` is their sum.
 */
export interface CollectorRequestLine {
  requestId?: string | undefined
  status: number
  accepted: number
  rejected: number
  budgetCut: number
  deliveryFailed: number
  bytes: number
  durationMs: number
  secFetchMode: SecFetchMode
  secFetchSite: SecFetchSite
  /** Only when allow-listed: a refused envelope's `service` is caller free text. */
  service?: string
  sessionId?: string | undefined
  error?: LogErrorDetails
}

export interface CollectorResponse {
  statusCode: number
  headers: Readonly<Record<string, string>>
  body?: string
  line: CollectorRequestLine
}

/** Counted in sub-records (canonical records), not Firehose API records. */
export interface DeliveryResult {
  delivered: number
  failed: number
}

/** Must not throw: a failure is a `failed` count. */
export type DeliverRecords = (records: readonly CollectorRecord[]) => Promise<DeliveryResult>

/** Project-owned values, no defaults (except the event cap): the package reads no env. */
export interface CollectorOptions extends Omit<MapAndRedactOptions, 'ipHashSalt'> {
  /** Resolves `undefined` when the salt is unavailable: `ipHash` is then omitted (fail closed). */
  ipHashSalt: () => Promise<string | undefined>
  deliver: DeliverRecords
  /**
   * Byte budget (`recordByteLength`) of the records one request may deliver. The envelope context is
   * copied into every record, so a 256 KB body can expand to several MB on the shared stream.
   */
  maxDeliveredBytesPerRequest: number
  now?: () => number
}

export type Collect = (request: CollectorRequest) => Promise<CollectorResponse>

const HTTP_STATUS = {
  Accepted: 202,
  NoContent: 204,
  BadRequest: 400,
  MethodNotAllowed: 405,
  PayloadTooLarge: 413,
  InternalError: 500,
} as const

// Whichever the front sets: the Lambda request id, or CloudFront's id of the viewer request.
const REQUEST_ID_HEADERS = ['x-amzn-requestid', 'x-amz-cf-id'] as const

const EMPTY_RESULT: CollectorResult = { accepted: 0, rejected: 0 }

// `*` without `Access-Control-Allow-Credentials`: the SDK's `text/plain` beacon goes out in `no-cors`
// mode, and its fetch fallback is `credentials: 'omit'`, so `*` is all either needs.
const RESPONSE_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json',
} as const

const getRequestId = (headers: CollectorRequest['headers']): string | undefined => {
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers[name]

    if (value) {
      return value
    }
  }

  return undefined
}

/** Keeps records in order until the next one would pass the budget; the rest is cut. */
const cutToByteBudget = (records: CollectorRecord[], budget: number): CollectorRecord[] => {
  let bytes = 0

  for (const [index, record] of records.entries()) {
    bytes += recordByteLength(record)

    if (bytes > budget) {
      return records.slice(0, index)
    }
  }

  return records
}

/**
 * The public browser-telemetry endpoint, independent of the transport (`node-http.ts` adapts it to
 * `node:http`). It answers only after delivery: a Web Function has no extension to hand records to.
 */
export const createCollector = (options: CollectorOptions): Collect => {
  const { deliver, maxDeliveredBytesPerRequest } = options
  const now = options.now ?? Date.now

  return async (request) => {
    const startedAt = now()
    const { headers } = request

    const line: CollectorRequestLine = {
      requestId: getRequestId(headers),
      status: HTTP_STATUS.InternalError,
      accepted: 0,
      rejected: 0,
      budgetCut: 0,
      deliveryFailed: 0,
      bytes: request.body?.length ?? 0,
      durationMs: 0,
      secFetchMode: normalizeSecFetchMode(headers['sec-fetch-mode']),
      secFetchSite: normalizeSecFetchSite(headers['sec-fetch-site']),
    }

    const respond = (statusCode: number, result?: CollectorResult): CollectorResponse => {
      line.status = statusCode
      line.durationMs = now() - startedAt

      return {
        statusCode,
        headers: RESPONSE_HEADERS,
        ...(result ? { body: JSON.stringify(result) } : {}),
        line,
      }
    }

    try {
      if (request.method === 'OPTIONS') {
        return respond(HTTP_STATUS.NoContent)
      }

      if (request.method !== 'POST') {
        return respond(HTTP_STATUS.MethodNotAllowed, EMPTY_RESULT)
      }

      // Before the parse: the event shed runs only after `JSON.parse` has materialised the whole body.
      if (request.bodyTooLarge) {
        return respond(HTTP_STATUS.PayloadTooLarge, EMPTY_RESULT)
      }

      // The SDK posts `text/plain` (CORS-safelisted, no preflight), so the body is parsed whatever the
      // content-type says.
      let payload: CollectorPayload

      try {
        payload = JSON.parse(request.body?.toString('utf8') ?? '{}') as CollectorPayload
      } catch {
        return respond(HTTP_STATUS.BadRequest, EMPTY_RESULT)
      }

      const { records, rejected, envelopeRejected } = mapAndRedact(
        payload,
        {
          sourceIp: getViewerIp(headers),
          userAgent: headers['user-agent'],
          secFetchMode: line.secFetchMode,
          secFetchSite: line.secFetchSite,
        },
        { ...options, ipHashSalt: await options.ipHashSalt() },
      )

      line.rejected = rejected

      // 400 for a refused ENVELOPE: a 202 with `{accepted: 0}` reads as success, and sendBeacon cannot
      // read a body, so a whole app's RUM can stay fictional. Shed events, budget cuts and delivery
      // failures stay 202: those are ours, not the caller's.
      if (envelopeRejected) {
        return respond(HTTP_STATUS.BadRequest, { accepted: 0, rejected })
      }

      line.service = payload.service
      line.sessionId = boundScalar(payload.context?.sessionId)

      const deliverable = cutToByteBudget(records, maxDeliveredBytesPerRequest)

      line.budgetCut = records.length - deliverable.length

      const delivery = deliverable.length > 0 ? await deliver(deliverable) : { delivered: 0, failed: 0 }

      line.accepted = delivery.delivered
      line.deliveryFailed = deliverable.length - delivery.delivered

      return respond(HTTP_STATUS.Accepted, {
        accepted: line.accepted,
        rejected: line.rejected + line.budgetCut + line.deliveryFailed,
      })
    } catch (error) {
      line.error = redactErrorDetails(normalizeError(error) ?? { name: 'Error', message: toText(error) })

      // NEVER echo the error: its message can carry an IAM role or stream ARN.
      return respond(HTTP_STATUS.InternalError, EMPTY_RESULT)
    }
  }
}
