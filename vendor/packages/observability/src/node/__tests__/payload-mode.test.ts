import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_PAYLOAD_MODE_TIMEOUT_MS, createCachedModeResolver, parsePayloadMode } from '../payload-mode.js'

const TTL_MS = 60_000
const PAST_TTL_MS = TTL_MS + 1

/** A read whose settlement the test controls. */
const deferred = <T>() => {
  let resolve: (value: T) => void = () => {}
  let reject: (reason: unknown) => void = () => {}

  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })

  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('parsePayloadMode', () => {
  it.each(['off', 'error', 'all'] as const)('keeps %s', (mode) => {
    expect(parsePayloadMode(mode)).toBe(mode)
  })

  it.each([undefined, null, '', 'ALL', ' all', 'on', 1, true, {}, ['all']])('maps %j to off', (raw) => {
    expect(parsePayloadMode(raw)).toBe('off')
  })
})

describe('createCachedModeResolver — cold start', () => {
  it('awaits the first read and returns its parsed value', async () => {
    const read = vi.fn(async () => {
      return 'all'
    })

    const resolver = createCachedModeResolver(read, { ttlMs: TTL_MS })

    await expect(resolver.resolve()).resolves.toBe('all')
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('accepts a synchronous read', async () => {
    const resolver = createCachedModeResolver(
      () => {
        return 'error'
      },
      { ttlMs: TTL_MS },
    )

    await expect(resolver.resolve()).resolves.toBe('error')
  })

  it('shares one read between concurrent first calls', async () => {
    const pending = deferred<string>()

    const read = vi.fn(() => {
      return pending.promise
    })

    const resolver = createCachedModeResolver(read, { ttlMs: TTL_MS })
    const calls = [resolver.resolve(), resolver.resolve(), resolver.resolve()]

    pending.resolve('all')

    await expect(Promise.all(calls)).resolves.toEqual(['all', 'all', 'all'])
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('returns off on a rejected read and counts the failure', async () => {
    const resolver = createCachedModeResolver(
      async () => {
        throw new Error('store down')
      },
      { ttlMs: TTL_MS },
    )

    await expect(resolver.resolve()).resolves.toBe('off')
    expect(resolver.getRefreshFailureCount()).toBe(1)
  })

  it('returns off on a read that throws synchronously', async () => {
    const resolver = createCachedModeResolver(
      () => {
        throw new Error('bad client')
      },
      { ttlMs: TTL_MS },
    )

    await expect(resolver.resolve()).resolves.toBe('off')
  })

  it('returns off when the read is slower than the default timeout', async () => {
    const pending = deferred<string>()

    const resolver = createCachedModeResolver(
      () => {
        return pending.promise
      },
      { ttlMs: TTL_MS },
    )

    const result = resolver.resolve()

    await vi.advanceTimersByTimeAsync(DEFAULT_PAYLOAD_MODE_TIMEOUT_MS)

    await expect(result).resolves.toBe('off')
    expect(resolver.getRefreshFailureCount()).toBe(1)

    // A late answer is discarded, never cached.
    pending.resolve('all')
    await vi.advanceTimersByTimeAsync(0)

    await expect(resolver.resolve()).resolves.toBe('off')
  })

  it('honours a custom timeout', async () => {
    const customTimeoutMs = 50

    const resolver = createCachedModeResolver(
      () => {
        return deferred<string>().promise
      },
      { ttlMs: TTL_MS, timeoutMs: customTimeoutMs },
    )

    const result = resolver.resolve()

    await vi.advanceTimersByTimeAsync(customTimeoutMs)

    await expect(result).resolves.toBe('off')
  })

  it('does not read again within ttl after a cold failure', async () => {
    const read = vi.fn(async () => {
      throw new Error('store down')
    })

    const resolver = createCachedModeResolver(read, { ttlMs: TTL_MS })

    await resolver.resolve()
    await resolver.resolve()

    expect(read).toHaveBeenCalledTimes(1)
  })
})

describe('createCachedModeResolver — warm', () => {
  it('serves the cache inside ttl without reading', async () => {
    const read = vi.fn(async () => {
      return 'all'
    })

    const resolver = createCachedModeResolver(read, { ttlMs: TTL_MS })

    await resolver.resolve()
    vi.advanceTimersByTime(TTL_MS - 1)

    await expect(resolver.resolve()).resolves.toBe('all')
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('after ttl returns the stale value at once and starts exactly one background refresh', async () => {
    const refreshed = deferred<string>()

    const read = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('all')
      .mockImplementation(() => {
        return refreshed.promise
      })

    const resolver = createCachedModeResolver(read, { ttlMs: TTL_MS })

    await resolver.resolve()
    vi.advanceTimersByTime(PAST_TTL_MS)

    // Resolves while the refresh is still pending: a warm invocation never awaits the read.
    await expect(resolver.resolve()).resolves.toBe('all')
    await expect(resolver.resolve()).resolves.toBe('all')
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledTimes(2)

    refreshed.resolve('error')
    await vi.advanceTimersByTimeAsync(0)

    await expect(resolver.resolve()).resolves.toBe('error')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('keeps the last good value when a refresh fails, and counts the failure', async () => {
    const read = vi.fn<() => Promise<string>>().mockResolvedValueOnce('all').mockRejectedValue(new Error('store down'))

    const resolver = createCachedModeResolver(read, { ttlMs: TTL_MS })

    await resolver.resolve()
    vi.advanceTimersByTime(PAST_TTL_MS)

    await expect(resolver.resolve()).resolves.toBe('all')
    await vi.advanceTimersByTimeAsync(0)

    expect(resolver.getRefreshFailureCount()).toBe(1)
    await expect(resolver.resolve()).resolves.toBe('all')
  })

  it('keeps the last good value when a refresh times out', async () => {
    const read = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('error')
      .mockImplementation(() => {
        return deferred<string>().promise
      })

    const resolver = createCachedModeResolver(read, { ttlMs: TTL_MS })

    await resolver.resolve()
    vi.advanceTimersByTime(PAST_TTL_MS)

    await expect(resolver.resolve()).resolves.toBe('error')
    await vi.advanceTimersByTimeAsync(DEFAULT_PAYLOAD_MODE_TIMEOUT_MS)

    expect(resolver.getRefreshFailureCount()).toBe(1)
    await expect(resolver.resolve()).resolves.toBe('error')
  })

  it('never surfaces a background refresh rejection as an unhandled rejection', async () => {
    const unhandled = vi.fn()

    process.on('unhandledRejection', unhandled)

    try {
      const read = vi
        .fn<() => Promise<string>>()
        .mockResolvedValueOnce('all')
        .mockRejectedValue(new Error('store down'))

      const resolver = createCachedModeResolver(read, { ttlMs: TTL_MS })

      await resolver.resolve()
      vi.advanceTimersByTime(PAST_TTL_MS)
      await resolver.resolve()
      await vi.advanceTimersByTimeAsync(0)
      // `unhandledRejection` fires on a macrotask after the microtask queue drains; fake timers stub setImmediate.
      vi.useRealTimers()

      await new Promise((resolve) => {
        setImmediate(resolve)
      })

      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })
})
