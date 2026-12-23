import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FrontendContext, FrontendEvent, ObservabilityWebConfig } from '../../../shared/records.js'
import { OBSERVABILITY_DEFAULTS } from '../../config.js'

const sendBeacon = vi.fn((..._args: unknown[]): Promise<void> => {
  return Promise.resolve()
})

vi.mock('../beacon.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../beacon.js')>()

  return {
    ...actual,
    sendBeacon: (...args: unknown[]) => {
      return sendBeacon(...args)
    },
  }
})

const context: FrontendContext = { release: '1.0.0', sessionId: 'session-1' }

const makeConfig = (overrides?: Partial<ObservabilityWebConfig>): ObservabilityWebConfig => {
  return {
    endpoint: 'https://collector.example.com/collect',
    service: 'client-ui',
    context,
    ...overrides,
  }
}

const makeEvent = (n: number): FrontendEvent => {
  return {
    signal: 'logs',
    ts: '2026-07-04T00:00:00.000Z',
    eventId: `event-${n}`,
    payload: { level: 'INFO', message: `m${n}` },
  }
}

const BATCH_SIZE = OBSERVABILITY_DEFAULTS.batchSize
const BEACON_LIMIT_BYTES = 60_000
const ITEM_CAP_BYTES = 32_000

const makeLargeEvent = (n: number, bytes: number): FrontendEvent => {
  return { ...makeEvent(n), payload: { level: 'INFO', message: 'x'.repeat(bytes) } }
}

const sentPayloads = (): { events: FrontendEvent[]; context: FrontendContext }[] => {
  return sendBeacon.mock.calls.map((call) => {
    return call[1] as { events: FrontendEvent[]; context: FrontendContext }
  })
}

const byteLengthOf = (value: unknown): number => {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

describe('createQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    vi.stubGlobal('document', { addEventListener: vi.fn(), visibilityState: 'visible' })
    vi.stubGlobal('navigator', { onLine: true })
    sendBeacon.mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.resetModules()
  })

  it('flushes a full batch when the buffer reaches the batch size', async () => {
    const { createQueue } = await import('../queue.js')
    const queue = createQueue(makeConfig(), context, 'web')

    for (let n = 1; n < BATCH_SIZE; n += 1) queue.push(makeEvent(n))
    expect(sendBeacon).not.toHaveBeenCalled()

    queue.push(makeEvent(BATCH_SIZE))
    expect(sendBeacon).toHaveBeenCalledTimes(1)

    const [endpoint, payload] = sendBeacon.mock.calls[0] as unknown as [
      string,
      { events: FrontendEvent[]; _v: string; origin: string },
    ]

    expect(endpoint).toBe('https://collector.example.com/collect')
    expect(payload._v).toBe('1')
    expect(payload.origin).toBe('web')
    expect(payload.events).toHaveLength(BATCH_SIZE)
  })

  it('does not beacon an empty buffer and clears the buffer after a flush', async () => {
    const { createQueue } = await import('../queue.js')
    const queue = createQueue(makeConfig(), context, 'web')

    queue.flush()
    expect(sendBeacon).not.toHaveBeenCalled()

    queue.push(makeEvent(1))
    queue.flush()
    expect(sendBeacon).toHaveBeenCalledTimes(1)

    queue.flush()
    expect(sendBeacon).toHaveBeenCalledTimes(1)
  })

  // fire-and-forget like the backend tier: a failed beacon is dropped, never thrown
  it('drops a batch whose beacon fails, without rejecting', async () => {
    sendBeacon.mockRejectedValueOnce(new Error('offline'))

    const { createQueue } = await import('../queue.js')
    const queue = createQueue(makeConfig(), context, 'web')

    for (let n = 1; n <= BATCH_SIZE; n += 1) queue.push(makeEvent(n))
    // let the rejected promise settle; `runAllTimers` would spin on the flush interval
    await vi.advanceTimersByTimeAsync(0)

    expect(sendBeacon).toHaveBeenCalledTimes(1)
    // A second push still sends — the failed batch left nothing behind.
    for (let n = 1; n <= BATCH_SIZE; n += 1) queue.push(makeEvent(n))
    expect(sendBeacon).toHaveBeenCalledTimes(2)
  })

  // 20 x 32KB items used to ship as one 640KB body: sendBeacon refused it, the keepalive fetch hit
  // the 64KB in-flight cap, and the whole batch was lost
  it('splits a flush into envelopes that each stay under the beacon limit', async () => {
    const { createQueue } = await import('../queue.js')
    const queue = createQueue(makeConfig(), context, 'web')

    for (let n = 1; n <= 5; n += 1) queue.push(makeLargeEvent(n, ITEM_CAP_BYTES - 500))
    queue.flush()

    const payloads = sentPayloads()

    const shipped = payloads.flatMap((payload) => {
      return payload.events
    })

    expect(payloads.length).toBeGreaterThan(1)
    expect(shipped).toHaveLength(5)
    for (const payload of payloads) expect(byteLengthOf(payload)).toBeLessThan(BEACON_LIMIT_BYTES)
  })

  it('counts UTF-8 bytes, not UTF-16 length, against the beacon limit', async () => {
    const { createQueue } = await import('../queue.js')
    const queue = createQueue(makeConfig(), context, 'web')

    const hebrew = (n: number): FrontendEvent => {
      return { ...makeEvent(n), payload: { level: 'INFO', message: 'ש'.repeat(20_000) } }
    }

    queue.push(hebrew(1))
    queue.push(hebrew(2))
    queue.flush()

    for (const payload of sentPayloads()) expect(byteLengthOf(payload)).toBeLessThan(BEACON_LIMIT_BYTES)
    expect(sentPayloads()).toHaveLength(2)
  })

  it('drops a single event too large for any envelope without throwing, and still ships the rest', async () => {
    const { createQueue } = await import('../queue.js')
    const queue = createQueue(makeConfig(), context, 'web')

    queue.push(makeEvent(1))

    expect(() => {
      queue.push(makeLargeEvent(2, BEACON_LIMIT_BYTES + 1000))
    }).not.toThrow()

    queue.push(makeEvent(3))
    queue.flush()

    const shipped = sentPayloads().flatMap((payload) => {
      return payload.events.map((event) => {
        return event.eventId
      })
    })

    expect(shipped).toEqual(['event-1', 'event-3'])
  })

  it('ships events of different pages in separate envelopes, each carrying its own url', async () => {
    const { createQueue } = await import('../queue.js')
    const queue = createQueue(makeConfig(), { ...context, url: 'https://app.test/landing' }, 'web')

    queue.push(makeEvent(1), 'https://app.test/landing')
    queue.push(makeEvent(2), 'https://app.test/checkout')
    queue.flush()

    expect(
      sentPayloads().map((payload) => {
        return [payload.context.url, payload.events.length]
      }),
    ).toEqual([
      ['https://app.test/landing', 1],
      ['https://app.test/checkout', 1],
    ])
  })

  it('sends a context set before a flush, and keeps it on later flushes', async () => {
    const { createQueue } = await import('../queue.js')
    const liveContext: FrontendContext = { ...context }
    const queue = createQueue(makeConfig(), liveContext, 'web')

    // read at send time: the mock keeps a reference to the live context, the real beacon serialises it
    const sentAppVersions: (string | undefined)[] = []

    const recordAppVersion = (_endpoint: unknown, payload: unknown): Promise<void> => {
      sentAppVersions.push((payload as { context: FrontendContext }).context.appVersion)

      return Promise.resolve()
    }

    // `Once`, so the spy's default implementation is back for the next test
    sendBeacon
      .mockImplementationOnce(recordAppVersion)
      .mockImplementationOnce(recordAppVersion)
      .mockImplementationOnce(recordAppVersion)

    queue.push(makeEvent(1))
    queue.flush()
    Object.assign(liveContext, { appVersion: '7.0.4' })
    queue.push(makeEvent(2))
    queue.flush()
    queue.push(makeEvent(3))
    queue.flush()

    expect(sentAppVersions).toEqual([undefined, '7.0.4', '7.0.4'])
  })

  // the event budget is beacon limit minus the envelope, recomputed per chunk from the live context
  it('drops an event larger than the budget a large context leaves, and still sends a small next event', async () => {
    const { createQueue } = await import('../queue.js')
    const liveContext: FrontendContext = { ...context }
    const queue = createQueue(makeConfig(), liveContext, 'web')
    const contextBytes = 40_000

    Object.assign(liveContext, { appVersion: 'v'.repeat(contextBytes) })
    queue.push(makeLargeEvent(1, BEACON_LIMIT_BYTES - contextBytes))
    queue.push(makeEvent(2))
    queue.flush()

    const shipped = sentPayloads().flatMap((payload) => {
      return payload.events.map((event) => {
        return event.eventId
      })
    })

    expect(shipped).toEqual(['event-2'])
    for (const payload of sentPayloads()) expect(byteLengthOf(payload)).toBeLessThan(BEACON_LIMIT_BYTES)
  })

  it('destroy removes every listener and clears the flush interval', async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    const addEventListener = window.addEventListener as ReturnType<typeof vi.fn>
    const removeEventListener = window.removeEventListener as ReturnType<typeof vi.fn>
    const { createQueue } = await import('../queue.js')
    const queue = createQueue(makeConfig(), context, 'web')

    const registered = addEventListener.mock.calls.length

    expect(registered).toBeGreaterThan(0)

    queue.destroy()

    expect(removeEventListener).toHaveBeenCalledTimes(registered)
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)

    const eventNameOf = (call: unknown[]): unknown => {
      return call[0]
    }

    const added = addEventListener.mock.calls.map(eventNameOf)
    const removed = removeEventListener.mock.calls.map(eventNameOf)

    expect(removed.sort()).toEqual(added.sort())
  })
})
