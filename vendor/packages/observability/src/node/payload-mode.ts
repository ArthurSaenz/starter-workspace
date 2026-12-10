export type PayloadMode = 'off' | 'error' | 'all'

const PAYLOAD_MODES: readonly PayloadMode[] = ['off', 'error', 'all']

const OFF: PayloadMode = 'off'

/** A cold read waits at most this long: the invocation it delays is a customer request. */
export const DEFAULT_PAYLOAD_MODE_TIMEOUT_MS = 200

/** Fail-closed: any value that is not exactly a known mode means `off`. */
export const parsePayloadMode = (raw: unknown): PayloadMode => {
  return (
    PAYLOAD_MODES.find((mode) => {
      return mode === raw
    }) ?? OFF
  )
}

export interface CachedModeResolverOptions {
  ttlMs: number
  timeoutMs?: number
}

export interface CachedModeResolver {
  /** Never rejects. */
  resolve: () => Promise<PayloadMode>
  getRefreshFailureCount: () => number
}

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined

  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`payload mode read exceeded ${timeoutMs} ms`))
    }, timeoutMs)
  })

  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Stale-while-revalidate over `read`: only a cold container waits on it, and at most once per `ttlMs`.
 * A failed read keeps the last good mode, so an outage of the store cannot switch payload capture off
 * or on mid-flight; `off` is returned only while no read has ever succeeded.
 */
export const createCachedModeResolver = (
  read: () => Promise<unknown> | unknown,
  options: CachedModeResolverOptions,
): CachedModeResolver => {
  const { ttlMs, timeoutMs = DEFAULT_PAYLOAD_MODE_TIMEOUT_MS } = options
  let lastGood: PayloadMode | undefined
  let attemptedAt: number | undefined
  let inflight: Promise<void> | undefined
  let refreshFailures = 0

  // Never rejects, so a background refresh cannot become an unhandled rejection. A late result after
  // the timeout is discarded: the next attempt after `ttlMs` reads again.
  const refresh = (): Promise<void> => {
    inflight ??= (async () => {
      try {
        const raw = await withTimeout(
          Promise.resolve().then(() => {
            return read()
          }),
          timeoutMs,
        )

        lastGood = parsePayloadMode(raw)
      } catch {
        refreshFailures += 1
      } finally {
        attemptedAt = Date.now()
        inflight = undefined
      }
    })()

    return inflight
  }

  const resolve = async (): Promise<PayloadMode> => {
    try {
      const isFresh = attemptedAt !== undefined && Date.now() - attemptedAt < ttlMs

      if (isFresh) {
        return lastGood ?? OFF
      }

      if (lastGood !== undefined) {
        void refresh()

        return lastGood
      }

      await refresh()

      return lastGood ?? OFF
    } catch {
      return OFF
    }
  }

  return {
    resolve,
    getRefreshFailureCount: () => {
      return refreshFailures
    },
  }
}
