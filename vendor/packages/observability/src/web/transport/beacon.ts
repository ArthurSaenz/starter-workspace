/** `sendBeacon` primary, keepalive-`fetch` fallback; `sendBeacon` survives unload but drops >64KB payloads and yields no response. */
import type { CollectorPayload } from '../../shared/records.js'

// sendBeacon can't carry custom headers, so trace context rides inside the payload, not a traceparent header
export const MAX_BEACON_BYTES = 60_000

// CORS-safelisted, so the cross-origin POST (a second app, the Capacitor WebView) goes out with no preflight.
// `text/plain` keeps sendBeacon in `no-cors` mode, so the response's CORS headers are never checked; a
// non-safelisted type switches it to credentialed `cors` mode, which the collector's `*` cannot satisfy —
// the browser would block it while sendBeacon still returns true. The fetch fallback is `credentials: 'omit'`.
const BODY_CONTENT_TYPE = 'text/plain;charset=UTF-8'

const utf8Encoder = typeof TextEncoder === 'undefined' ? undefined : new TextEncoder()

/** The beacon/keepalive limits are in UTF-8 bytes; `string.length` undercounts Hebrew text by half. */
export const getUtf8ByteLength = (text: string): number => {
  return utf8Encoder ? utf8Encoder.encode(text).length : text.length
}

export const sendBeacon = async (endpoint: string, payload: CollectorPayload): Promise<void> => {
  const body = JSON.stringify(payload)

  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.sendBeacon === 'function' &&
    getUtf8ByteLength(body) < MAX_BEACON_BYTES
  ) {
    if (navigator.sendBeacon(endpoint, new Blob([body], { type: BODY_CONTENT_TYPE }))) return
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    body,
    headers: { 'content-type': BODY_CONTENT_TYPE },
    credentials: 'omit',
    keepalive: true,
  })

  if (!response.ok) throw new Error('collector rejected batch')
}
