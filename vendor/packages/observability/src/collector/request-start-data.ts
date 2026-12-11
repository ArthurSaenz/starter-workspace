import { normalizedHeaders } from '../node/inbound-headers.js'

// A closed set, so a caller cannot write free text into the `Request start` line.
const SEC_FETCH_MODES: ReadonlySet<string> = new Set(['cors', 'no-cors', 'navigate', 'same-origin', 'websocket'])
const OTHER_SEC_FETCH_MODE = 'other'

/**
 * `startData` for `kit.raw`: the browser's `Sec-Fetch-Mode` shows whether a beacon went out as
 * `no-cors` (the mode the `Access-Control-Allow-Origin: *` response relies on). Not personal data.
 */
export const collectorStartData = (event: unknown): Record<string, unknown> => {
  const mode = normalizedHeaders(event)['sec-fetch-mode']

  if (typeof mode !== 'string') {
    return {}
  }

  return { secFetchMode: SEC_FETCH_MODES.has(mode) ? mode : OTHER_SEC_FETCH_MODE }
}
