import { RECENT_REFRESH_MS } from './timing.js'

/** When any tab last got new cookies. With storage blocked, each tab simply refreshes in its turn. */
export const createRefreshClock = (key: string) => {
  const safely = <T>(read: () => T, fallback: T): T => {
    try {
      return read()
    } catch {
      return fallback
    }
  }

  return {
    hasRecentRefresh: (): boolean => {
      const age = safely(() => {
        return Date.now() - Number(localStorage.getItem(key))
      }, Infinity)

      // A stamp from the future is a changed clock, not a fresh cookie.
      return age >= 0 && age < RECENT_REFRESH_MS
    },
    mark: (): void => {
      safely(() => {
        localStorage.setItem(key, String(Date.now()))
      }, undefined)
    },
    clear: (): void => {
      safely(() => {
        localStorage.removeItem(key)
      }, undefined)
    },
  }
}
