import type { HeaderBag } from './headers.js'
import { readHeader } from './headers.js'

const HOST_PREFIX = '__Host-'

// The browser enforces what the prefixes promise. `__Host-`: https, this host only, `Path=/`, so a sibling
// subdomain cannot plant one. The refresh cookie keeps its narrow path, which allows only `__Secure-` (https).
export const ACCESS_COOKIE_NAME = '__Host-access_token'
export const REFRESH_COOKIE_NAME = '__Secure-refresh_token'

export interface CookieOptions {
  accessName?: string
  refreshName?: string
  accessPath?: string
  /**
   * Must cover the refresh and logout routes or the browser never sends the refresh cookie there.
   * Behind an `/api/v1` mount a bare `/auth` would not match `/api/v1/auth/refresh`, so refresh
   * would fail silently.
   */
  refreshPath?: string
}

export type ResolvedCookieOptions = Required<CookieOptions>

const BEARER_PREFIX = 'Bearer '

const assertHostPrefix = (name: string, path: string): void => {
  // The browser drops such a cookie without a word, and nobody could sign in.
  if (name.toLowerCase().startsWith(HOST_PREFIX.toLowerCase()) && path !== '/') {
    throw new Error(
      `auth: cookie ${name} needs the path "/", not "${path}"; name it without ${HOST_PREFIX} or drop the path`,
    )
  }
}

export const resolveCookieOptions = (options: CookieOptions = {}): ResolvedCookieOptions => {
  const cookies = {
    accessName: options.accessName ?? ACCESS_COOKIE_NAME,
    refreshName: options.refreshName ?? REFRESH_COOKIE_NAME,
    accessPath: options.accessPath ?? '/',
    refreshPath: options.refreshPath ?? '/api/v1/auth',
  }

  assertHostPrefix(cookies.accessName, cookies.accessPath)
  assertHostPrefix(cookies.refreshName, cookies.refreshPath)

  return cookies
}

const buildCookie = (name: string, value: string, path: string, maxAgeSec: number): string => {
  return `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=${path}; Max-Age=${maxAgeSec}`
}

export const buildAccessCookie = (cookies: ResolvedCookieOptions, token: string, maxAgeSec: number): string => {
  return buildCookie(cookies.accessName, token, cookies.accessPath, maxAgeSec)
}

export const buildRefreshCookie = (cookies: ResolvedCookieOptions, token: string, maxAgeSec: number): string => {
  return buildCookie(cookies.refreshName, token, cookies.refreshPath, maxAgeSec)
}

export const buildClearCookies = (cookies: ResolvedCookieOptions): string[] => {
  return [
    buildCookie(cookies.accessName, '', cookies.accessPath, 0),
    buildCookie(cookies.refreshName, '', cookies.refreshPath, 0),
  ]
}

export const parseCookieHeader = (header: string | undefined): Record<string, string> => {
  const result: Record<string, string> = {}

  if (!header) return result

  for (const part of header.split(';')) {
    const eq = part.indexOf('=')

    if (eq === -1) continue

    // Not `trim`: it also drops Unicode spaces, and then `\u2000__Host-x`, which any sibling subdomain may set,
    // would pass for `__Host-x`.
    const name = part.slice(0, eq).replace(/^[\t ]+/, '')

    if (!name) continue

    // Our tokens never contain `%`; a malformed escape from a hand-built cookie is no cookie, not a 500.
    try {
      result[name] = decodeURIComponent(part.slice(eq + 1).trim())
    } catch {
      continue
    }
  }

  return result
}

/** Cookie first (the browser path); a bearer header serves server-side callers and tests. */
export const extractAccessToken = (headers: HeaderBag, cookieName = ACCESS_COOKIE_NAME): string | null => {
  const fromCookie = parseCookieHeader(readHeader(headers, 'cookie'))[cookieName]

  if (fromCookie) return fromCookie

  const authorization = readHeader(headers, 'authorization')

  if (authorization?.startsWith(BEARER_PREFIX)) {
    return authorization.slice(BEARER_PREFIX.length).trim() || null
  }

  return null
}

export const extractRefreshToken = (headers: HeaderBag, cookieName = REFRESH_COOKIE_NAME): string | null => {
  return parseCookieHeader(readHeader(headers, 'cookie'))[cookieName] || null
}
