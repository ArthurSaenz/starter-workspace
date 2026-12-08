import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CollectorPayload } from '../../../shared/records.js'
import { sendBeacon } from '../beacon.js'

const smallPayload: CollectorPayload = {
  _v: '1',
  service: 'client-ui',
  origin: 'web',
  context: { release: '1.0.0', sessionId: 'session-1' },
  events: [],
}

// A payload whose JSON serialization exceeds the 60_000-byte sendBeacon threshold.
const largePayload: CollectorPayload = {
  ...smallPayload,
  events: [{ signal: 'logs', ts: '2026-01-01T00:00:00.000Z', eventId: 'e1', payload: { message: 'x'.repeat(70_000) } }],
}

const okResponse = { ok: true } as Response
const failResponse = { ok: false } as Response

describe('sendBeacon', () => {
  const sendBeaconMock = vi.fn<(url: string, blob: Blob) => boolean>()
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    sendBeaconMock.mockReset()
    fetchMock.mockReset()
    fetchMock.mockResolvedValue(okResponse)
    vi.stubGlobal('navigator', { sendBeacon: sendBeaconMock })
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('uses navigator.sendBeacon for small payloads and does NOT fall back to fetch', async () => {
    sendBeaconMock.mockReturnValue(true)

    await sendBeacon('https://c/collect', smallPayload)

    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('falls back to a keepalive fetch when sendBeacon returns false', async () => {
    sendBeaconMock.mockReturnValue(false)

    await sendBeacon('https://c/collect', smallPayload)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]

    expect(init.method).toBe('POST')
    expect(init.keepalive).toBe(true)
  })

  it('skips sendBeacon for payloads over the 60KB limit and uses keepalive fetch', async () => {
    await sendBeacon('https://c/collect', largePayload)

    expect(sendBeaconMock).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]

    expect(init.keepalive).toBe(true)
  })

  // `application/json` is not CORS-safelisted: cross-origin it preflights, and a credentialed beacon
  // fails the collector's `Access-Control-Allow-Origin: *` while sendBeacon still reports success
  it('beacons a CORS-safelisted text/plain body', async () => {
    sendBeaconMock.mockReturnValue(true)

    await sendBeacon('https://c/collect', smallPayload)

    const [, blob] = sendBeaconMock.mock.calls[0] as [string, Blob]

    expect(blob.type).toBe('text/plain;charset=utf-8')
    expect(JSON.parse(await blob.text())).toEqual(smallPayload)
  })

  it('sends the fetch fallback as uncredentialed text/plain', async () => {
    sendBeaconMock.mockReturnValue(false)

    await sendBeacon('https://c/collect', smallPayload)

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]

    expect(init.credentials).toBe('omit')
    expect(init.headers).toEqual({ 'content-type': 'text/plain;charset=UTF-8' })
  })

  it('throws when the collector rejects the fallback request (so the queue parks it offline)', async () => {
    sendBeaconMock.mockReturnValue(false)
    fetchMock.mockResolvedValue(failResponse)

    await expect(sendBeacon('https://c/collect', smallPayload)).rejects.toThrow('collector rejected batch')
  })
})
