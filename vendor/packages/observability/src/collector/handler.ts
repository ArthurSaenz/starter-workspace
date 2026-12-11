import type { APIGatewayProxyStructuredResultV2, LambdaFunctionURLEvent } from 'aws-lambda'
import { Buffer } from 'node:buffer'

import { normalizedHeaders } from '../node/inbound-headers.js'
import { INTERNAL_METRIC, handOverRecords } from '../node/index.js'
import type { CollectorPayload, CollectorResult } from '../node/index.js'
import type { Metrics } from '../node/metrics.js'
import { mapAndRedact } from './map-and-redact.js'
import type { MapAndRedactOptions } from './map-and-redact.js'
import { isOriginSecretValid } from './origin-secret.js'
import { getViewerIp } from './viewer-ip.js'

/** Project-owned values, no defaults: a missing one is a type error, not a silent fallback. */
export interface CollectorHandlerOptions extends MapAndRedactOptions {
  /** Current secret and, during a rotation, the previous one. Empty = every request is refused. */
  originSecrets: readonly string[]
  /** The header CloudFront adds to every origin request (any casing). */
  originSecretHeader: string
  metrics: Pick<Metrics, 'pushInternalCounter'>
  /** Usually `kit.logLambdaError` bound to the controller's context. */
  logError: (error: unknown) => void
}

export type CollectorHandler = (event: LambdaFunctionURLEvent) => Promise<APIGatewayProxyStructuredResultV2>

/** Hard byte ceiling on the request body, enforced BEFORE `JSON.parse`. */
const MAX_BODY_BYTES = 256 * 1024

const HTTP_STATUS = {
  Accepted: 202,
  NoContent: 204,
  BadRequest: 400,
  Forbidden: 403,
  MethodNotAllowed: 405,
  PayloadTooLarge: 413,
  InternalError: 500,
} as const

const EMPTY_RESULT: CollectorResult = { accepted: 0, rejected: 0 }

// `*` without `Access-Control-Allow-Credentials`: the SDK's `text/plain` beacon goes out in `no-cors`
// mode, and its fetch fallback is `credentials: 'omit'`, so `*` is all either needs.
const RESPONSE_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json',
}

const respond = (statusCode: number, result: CollectorResult): APIGatewayProxyStructuredResultV2 => {
  return { statusCode, headers: RESPONSE_HEADERS, body: JSON.stringify(result) }
}

/**
 * The public browser-telemetry endpoint, for a Lambda Function URL behind CloudFront. Wrap it in
 * `kit.raw(ctx, handler, collectorStartData)`: the kit hands over the invocation's span and the
 * counters this handler pushes.
 */
export const createCollectorHandler = (options: CollectorHandlerOptions): CollectorHandler => {
  const { originSecrets, metrics, logError } = options
  const originSecretHeader = options.originSecretHeader.toLowerCase()

  return async (event) => {
    try {
      const headers = normalizedHeaders(event)

      // FIRST, before any parsing: the secret is what makes `cloudfront-viewer-address` and `user-agent`
      // trustworthy. Without it a direct call to the raw Function URL could forge the `ipHash` input.
      if (!isOriginSecretValid(headers[originSecretHeader], originSecrets)) {
        metrics.pushInternalCounter(INTERNAL_METRIC.CollectorOriginRejected, 1)

        return respond(HTTP_STATUS.Forbidden, EMPTY_RESULT)
      }

      const method = event.requestContext?.http?.method

      if (method === 'OPTIONS') {
        return { statusCode: HTTP_STATUS.NoContent, headers: RESPONSE_HEADERS }
      }

      if (method !== 'POST') {
        return respond(HTTP_STATUS.MethodNotAllowed, EMPTY_RESULT)
      }

      // SIZE GATE, BEFORE THE PARSE: the event shed runs after `JSON.parse` has materialised the whole
      // body. 413 (and the 400 below) keep a client error out of the 500 path.
      const bodyBytes = event.body ? Buffer.byteLength(event.body, 'utf8') : 0

      if (bodyBytes > MAX_BODY_BYTES) {
        return respond(HTTP_STATUS.PayloadTooLarge, EMPTY_RESULT)
      }

      // The SDK posts `text/plain` (CORS-safelisted, no preflight), so the body is parsed whatever the
      // content-type says; a Function URL hands a body it considers binary over base64-encoded.
      const rawBody =
        event.isBase64Encoded && event.body ? Buffer.from(event.body, 'base64').toString('utf8') : (event.body ?? '{}')

      let payload: CollectorPayload

      try {
        payload = JSON.parse(rawBody) as CollectorPayload
      } catch {
        return respond(HTTP_STATUS.BadRequest, EMPTY_RESULT)
      }

      const userAgent = headers['user-agent']

      const { records, rejected, envelopeRejected } = mapAndRedact(
        payload,
        { sourceIp: getViewerIp(headers), userAgent: typeof userAgent === 'string' ? userAgent : undefined },
        options,
      )

      // the kit hands over the invocation's span and the self-metrics below after this returns;
      // this one is awaited only to learn what was refused.
      const handover = await handOverRecords(records)
      // `rejected` is exact on every path; an unacked body reached the extension's socket and is not a failure
      const deliveryFailed = Math.min(handover.rejected, records.length)

      if (rejected > 0) {
        metrics.pushInternalCounter(INTERNAL_METRIC.CollectorRejected, rejected)
      }

      if (deliveryFailed > 0) {
        metrics.pushInternalCounter(INTERNAL_METRIC.CollectorDeliveryFailed, deliveryFailed)
      }

      // 400 for a refused ENVELOPE: a 202 with `{accepted: 0}` reads as success, and sendBeacon cannot
      // read a body, so a whole app's RUM can stay fictional. Only the fetch fallback's `response.ok`
      // surfaces it. Shed events and delivery failures stay 202: those are ours, not the caller's, and a
      // retry could succeed.
      return respond(envelopeRejected ? HTTP_STATUS.BadRequest : HTTP_STATUS.Accepted, {
        accepted: records.length - deliveryFailed,
        rejected: rejected + deliveryFailed,
      })
    } catch (error) {
      logError(error)

      // NEVER echo the error: its message can carry an IAM role or stream ARN.
      return respond(HTTP_STATUS.InternalError, EMPTY_RESULT)
    }
  }
}
