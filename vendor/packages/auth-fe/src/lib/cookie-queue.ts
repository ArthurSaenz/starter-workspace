import { TURN_LIMIT_MS, withTimeout } from './timing.js'

/** Calls `task`, which must not reject, when its turn comes. Resolves when the turn is over. */
export type CookieQueue = (task: () => Promise<unknown>) => Promise<void>

/**
 * Refresh, verify and sign-out all write the session cookies, so the last answer wins. One at a time,
 * across tabs, keeps a late answer of one from undoing another. Without Web Locks it holds per tab.
 */
export const createCookieQueue = (name: string): CookieQueue => {
  let tail: Promise<void> = Promise.resolve()

  const takeTurn = async (task: () => Promise<unknown>): Promise<void> => {
    await withTimeout(task(), TURN_LIMIT_MS, undefined)
  }

  const enterInTab = (task: () => Promise<unknown>): Promise<void> => {
    tail = tail.then(() => {
      return takeTurn(task)
    })

    return tail
  }

  return async (task) => {
    // Missing on an insecure origin, whatever the DOM types say.
    const locks = navigator.locks as LockManager | undefined

    if (!locks) return enterInTab(task)

    let hasStarted = false

    try {
      await locks.request(name, () => {
        hasStarted = true

        return takeTurn(task)
      })
    } catch {
      // Refused, as in a sandboxed frame. Never run a task twice: a magic link is single-use.
      if (!hasStarted) await enterInTab(task)
    }
  }
}
