import { beforeEach, vi } from 'vitest'

import { getClientInternals } from '../../../lib/auth-context.js'
import { createAuthClient } from '../services/main.js'
import type { AuthClient, AuthClientOptions } from '../types.js'

export const URLS = {
  requestMagicLink: '/api/v1/auth/magic-link',
  verifyMagicLink: '/api/v1/auth/magic-link/verify',
  me: '/api/v1/auth/me',
  refresh: '/api/v1/auth/refresh',
  logout: '/api/v1/auth/logout',
}

type RouteName = keyof typeof URLS

// A refresh of the test before would otherwise count as a recent one.
beforeEach(() => {
  localStorage.clear()
})

export interface TestUser {
  id: string
  email: string
}

export const USER: TestUser = { id: '1', email: 'a@b.com' }

export const OTHER_USER: TestUser = { id: '2', email: 'y@b.com' }

const jsonHeaders = { 'content-type': 'application/json' }

export const okResponse = (body: unknown) => {
  return new Response(JSON.stringify(body), { status: 200, headers: jsonHeaders })
}

export const errorResponse = (status: number, body: unknown = {}) => {
  return new Response(JSON.stringify(body), { status, headers: jsonHeaders })
}

export const unauthorized = () => {
  return errorResponse(401, { type: 'UNAUTHENTICATED', message: 'Missing access token' })
}

type Handler = () => Response | Promise<Response>

/** The auth API behind `fetch`: a signed-in user whose refresh cookie is dead, unless overridden. */
export const createApi = (overrides: Partial<Record<RouteName, Handler>> = {}) => {
  const handlers: Record<RouteName, Handler> = {
    requestMagicLink: () => {
      return okResponse({ message: 'ok' })
    },
    verifyMagicLink: () => {
      return okResponse({ ok: true, redirectTo: '/chat' })
    },
    me: () => {
      return okResponse(USER)
    },
    refresh: unauthorized,
    logout: () => {
      return new Response(null, { status: 204 })
    },
    ...overrides,
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const path = String(input).split('?')[0]

    const route = (Object.keys(URLS) as RouteName[]).find((name) => {
      return URLS[name] === path
    })

    if (!route) throw new Error(`unexpected request: ${String(input)}`)

    return handlers[route]()
  })

  const countOf = (route: RouteName) => {
    return fetchMock.mock.calls.filter((call) => {
      return String(call[0]).split('?')[0] === URLS[route]
    }).length
  }

  /** The routes called, in order. */
  const routes = () => {
    return fetchMock.mock.calls.map((call) => {
      return (Object.keys(URLS) as RouteName[]).find((name) => {
        return URLS[name] === String(call[0]).split('?')[0]
      })
    })
  }

  const bodyOf = (route: RouteName): unknown => {
    const call = fetchMock.mock.calls.find((candidate) => {
      return candidate[0] === URLS[route]
    })

    return JSON.parse(String(call?.[1]?.body))
  }

  return { fetch: fetchMock as typeof fetch, fetchMock, countOf, routes, bodyOf }
}

export const createTestClient = (
  overrides: Parameters<typeof createApi>[0] = {},
  options: AuthClientOptions<TestUser> = {},
) => {
  const api = createApi(overrides)

  return { api, auth: createAuthClient<TestUser>({ fetch: api.fetch, ...options }) }
}

/** What `useSession` would return now, read without React and without starting a load. */
export const sessionOf = (auth: AuthClient<TestUser>) => {
  const { user, status, error } = getClientInternals(auth)!.store.getSession()

  return { user, status, code: error?.code ?? null }
}

/** A handler that answers when the test says so. */
export const deferred = () => {
  const { promise, resolve, reject } = Promise.withResolvers<Response>()

  return {
    handler: () => {
      return promise
    },
    resolve,
    reject,
  }
}

/**
 * Turns Web Locks off until the returned function is called. Their callbacks arrive in real time,
 * which fake timers cannot move.
 */
export const disableLocks = () => {
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })

  return () => {
    Reflect.deleteProperty(navigator, 'locks')
  }
}

/** Drains every microtask. */
export const flush = async () => {
  await new Promise((resolve) => {
    setTimeout(resolve)
  })
}
