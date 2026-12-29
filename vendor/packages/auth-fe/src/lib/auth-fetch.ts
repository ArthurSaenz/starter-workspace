import type { SessionActions } from './session-store.js'

interface AuthFetchDeps {
  doFetch: typeof fetch
  baseUrl: string
  /** The client's own cookie-writing routes: a 401 there is an answer, not an expired cookie. */
  authUrls: string[]
  session: Pick<SessionActions<unknown>, 'getGeneration' | 'refreshSession' | 'expireSession'>
}

const pathOf = (url: string): string => {
  return new URL(url, window.location.href).pathname
}

/** `fetch` for the host's own API: a 401 gets one refresh and one repeat. */
export const createAuthFetch = (deps: AuthFetchDeps): typeof fetch => {
  const { doFetch, baseUrl, authUrls, session } = deps

  const hasSessionCookie = (input: RequestInfo | URL): boolean => {
    /* v8 ignore next -- the server render, which the browser tests cannot reach */
    if (typeof window === 'undefined') return false

    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href)
    const apiOrigin = new URL(baseUrl || '/', window.location.href).origin

    return url.origin === apiOrigin && !authUrls.map(pathOf).includes(url.pathname)
  }

  return async (input, init) => {
    if (!hasSessionCookie(input)) return doFetch(input, init)

    const generation = session.getGeneration()

    // The repeat must never run as somebody else, nor end a session that is not the one it began in.
    const hasSameSession = () => {
      return generation === session.getGeneration()
    }

    // A `Request` body is a one-shot stream: keep a copy before the first send spends it.
    const repeatInput = input instanceof Request ? input.clone() : input
    const canRepeat = !(init?.body instanceof ReadableStream)
    const response = await doFetch(input, init)

    if (response.status !== 401 || !canRepeat || !hasSameSession()) return response

    const outcome = await session.refreshSession()

    if (outcome !== 'refreshed' || !hasSameSession()) return response

    const repeated = await doFetch(repeatInput, init)

    if (repeated.status === 401 && hasSameSession()) session.expireSession()

    return repeated
  }
}
