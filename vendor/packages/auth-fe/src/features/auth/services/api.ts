import { fail, ok } from '../../../lib/auth-result.js'
import type { AuthApi, AuthResult } from '../../../lib/auth-types.js'
import type { AuthClientOptions, AuthPaths } from '../types.js'

export const DEFAULT_BASE_PATH = '/api/v1/auth'

const DEFAULT_PATHS: AuthPaths = {
  requestMagicLink: '/magic-link',
  verifyMagicLink: '/magic-link/verify',
  me: '/me',
  refresh: '/refresh',
  logout: '/logout',
  googleStart: '/google/start',
}

const readJson = async (response: Response): Promise<Record<string, unknown> | null> => {
  if (!response.headers?.get('content-type')?.includes('application/json')) return null

  try {
    const body: unknown = await response.json()

    return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const textOf = (value: unknown): string | undefined => {
  return typeof value === 'string' && value ? value : undefined
}

export const createAuthApi = <TUser>(options: AuthClientOptions<TUser>, doFetch: typeof fetch): AuthApi<TUser> => {
  const { basePath = DEFAULT_BASE_PATH, baseUrl = '', credentials = 'same-origin' } = options
  const paths = { ...DEFAULT_PATHS, ...options.paths }

  const urlOf = (name: keyof AuthPaths): string => {
    return `${baseUrl}${basePath}${paths[name]}`
  }

  const send = async (url: string, method: 'GET' | 'POST', init: RequestInit = {}): Promise<AuthResult<Response>> => {
    let response: Response

    try {
      response = await doFetch(url, {
        method,
        credentials,
        // Off GETs to spare the preflight; kept on POSTs so a body-less one is never CORS-simple.
        ...(method === 'GET' ? {} : { headers: { 'content-type': 'application/json' } }),
        ...init,
      })
    } catch (error) {
      return fail({ code: 'NETWORK_ERROR', message: `Auth API: no answer from ${url} (${String(error)})` })
    }

    if (response.ok) return ok(response)

    const errorBody = await readJson(response)

    return fail({
      code: textOf(errorBody?.type) ?? 'UNKNOWN',
      message: textOf(errorBody?.message) ?? `Auth API: ${response.status} from ${url}`,
      status: response.status,
    })
  }

  const invalidResponse = (response: Response, url: string) => {
    return fail({
      code: 'INVALID_RESPONSE',
      message: `Auth API: unexpected body from ${url}`,
      status: response.status,
    })
  }

  const post = async (name: keyof AuthPaths, init?: RequestInit): Promise<AuthResult<null>> => {
    const { error } = await send(urlOf(name), 'POST', init)

    return error ? fail(error) : ok(null)
  }

  return {
    requestMagicLink: ({ email, redirectTo }) => {
      return post('requestMagicLink', { body: JSON.stringify({ email, ...(redirectTo ? { redirectTo } : {}) }) })
    },
    verifyMagicLink: async (token) => {
      const url = urlOf('verifyMagicLink')
      const { data: response, error } = await send(`${url}?token=${encodeURIComponent(token.toWellFormed())}`, 'GET')

      if (error) return fail(error)

      const body = await readJson(response)

      if (body?.ok !== true) return invalidResponse(response, url)

      const redirectTo = textOf(body.redirectTo)

      return ok(redirectTo ? { redirectTo } : {})
    },
    me: async () => {
      const url = urlOf('me')
      const { data: response, error } = await send(url, 'GET')

      if (error) return fail(error)

      const body = await readJson(response)

      return body ? ok(body as TUser) : invalidResponse(response, url)
    },
    refresh: () => {
      return post('refresh')
    },
    logout: () => {
      // Outlives the page, so closing the tab right after a click still ends the session.
      return post('logout', { keepalive: true })
    },
    googleStartUrl: urlOf('googleStart'),
    authUrls: [urlOf('requestMagicLink'), urlOf('verifyMagicLink'), urlOf('refresh'), urlOf('logout')],
  }
}
