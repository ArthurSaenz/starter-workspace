/** How long a caller waits for a refresh or a sign-out before it hears `TIMEOUT`. */
export const CALLER_LIMIT_MS = 10_000

/**
 * How long one request may keep the others waiting. Below the 30 s in which auth-be still accepts a
 * just-rotated refresh token, so a refresh that follows a stuck one at once is not read as theft.
 */
export const TURN_LIMIT_MS = 25_000

/** A rotation this fresh serves every tab: they share the cookies. */
export const RECENT_REFRESH_MS = 5_000

/** `promise` must not reject. */
export const withTimeout = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> => {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(fallback)
    }, ms)

    void promise.then((value) => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}
