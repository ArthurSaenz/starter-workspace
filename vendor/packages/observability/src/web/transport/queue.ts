/** Batch buffer → beacon. Eager flush at the batch size, interval flush, and last-chance flushes on page-lifecycle events. Fire-and-forget: a failed send is dropped, like the backend tier — telemetry loss is always preferable to a replay store. */
import type { CollectorPayload, FrontendContext, FrontendEvent, ObservabilityWebConfig } from '../../shared/records.js'
import { OBSERVABILITY_DEFAULTS } from '../config.js'
import { MAX_BEACON_BYTES, getUtf8ByteLength, sendBeacon } from './beacon.js'

const noop = (): void => {}

const SCHEMA_VERSION: CollectorPayload['_v'] = '1'

// the `,` joining two events inside the `events` array
const EVENT_SEPARATOR_BYTES = 1

export interface Queue {
  /** `url` is the page the event was emitted on; events of different pages ship in separate envelopes. */
  push: (event: FrontendEvent, url?: string) => void
  flush: () => void
  /** Tear down every listener + interval this queue registered (HMR / remount safe). */
  destroy: () => void
}

interface BufferedEvent {
  event: FrontendEvent
  bytes: number
  url: string | undefined
}

export const createQueue = (
  config: ObservabilityWebConfig,
  context: FrontendContext,
  origin: 'web' | 'mobile',
): Queue => {
  let buffer: BufferedEvent[] = []
  let bufferBytes = 0

  // Reads `context` at call time and `getEventBudget` runs per chunk, so a later `setContext` mutation
  // reaches the next envelope and shrinks its event budget without any queue-side bookkeeping.
  const buildPayload = (events: FrontendEvent[], url: string | undefined): CollectorPayload => {
    const pageContext = url === undefined ? context : { ...context, url }

    return { _v: SCHEMA_VERSION, service: config.service, origin, context: pageContext, events }
  }

  const getEventBudget = (url: string | undefined): number => {
    return MAX_BEACON_BYTES - getUtf8ByteLength(JSON.stringify(buildPayload([], url)))
  }

  const send = (events: FrontendEvent[], url: string | undefined): void => {
    if (events.length === 0) return
    sendBeacon(config.endpoint, buildPayload(events, url)).catch(noop)
  }

  // Splits on page change and on byte size, so every envelope stays under the beacon limit: an over-limit
  // body falls back to a keepalive fetch that the browser's 64KB in-flight cap rejects, losing the batch.
  const flush = (): void => {
    if (buffer.length === 0) return
    const pending = buffer

    buffer = []
    bufferBytes = 0

    let chunk: FrontendEvent[] = []
    let chunkUrl = pending[0]?.url
    let budget = getEventBudget(chunkUrl)
    let used = 0

    for (const { event, bytes, url } of pending) {
      if (url !== chunkUrl || used + bytes >= budget) {
        send(chunk, chunkUrl)
        chunk = []
        used = 0
        chunkUrl = url
        budget = getEventBudget(chunkUrl)
      }

      // An event that cannot fit an envelope on its own is dropped: no send could deliver it.
      if (bytes >= budget) continue

      chunk.push(event)
      used += bytes + EVENT_SEPARATOR_BYTES
    }

    send(chunk, chunkUrl)
  }

  const push = (event: FrontendEvent, url?: string): void => {
    const bytes = getUtf8ByteLength(JSON.stringify(event))

    buffer.push({ event, bytes, url })
    bufferBytes += bytes
    if (buffer.length >= OBSERVABILITY_DEFAULTS.batchSize || bufferBytes >= MAX_BEACON_BYTES) flush()
  }

  const handleVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') flush()
  }

  const intervalId = setInterval(flush, OBSERVABILITY_DEFAULTS.flushIntervalMs)

  window.addEventListener('visibilitychange', handleVisibilityChange)
  window.addEventListener('pagehide', flush)

  const destroy = (): void => {
    clearInterval(intervalId)
    window.removeEventListener('visibilitychange', handleVisibilityChange)
    window.removeEventListener('pagehide', flush)
  }

  return { push, flush, destroy }
}
