import { parseCookieHeader } from './cookies.js'
import type { HeaderBag } from './headers.js'
import { readHeader } from './headers.js'

export type RequestOriginOutcome = 'ok' | 'cross_site' | 'bad_origin'

export interface OriginPolicy {
  /** Exact origins, e.g. `https://admin.example.com`. An empty list refuses every request that has an `Origin`. */
  trustedOrigins: readonly string[]
  /** Local dev only: also accepts `localhost` and `*.localhost`. */
  allowLocalhost?: boolean | undefined
}

export interface RequestOriginInput extends OriginPolicy {
  headers: HeaderBag
}

const SAME_ORIGIN_FETCH_SITES = new Set(['same-origin', 'none'])
const WEB_PROTOCOLS = new Set(['https:', 'http:'])

const matchesLocalhost = (origin: string): boolean => {
  try {
    const { protocol, hostname } = new URL(origin)

    return WEB_PROTOCOLS.has(protocol) && (hostname === 'localhost' || hostname.endsWith('.localhost'))
  } catch {
    return false
  }
}

const normalizeOrigin = (origin: string): string => {
  let normalized = origin.trim().toLowerCase()

  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1)

  return normalized
}

/**
 * The CSRF rule for a request that carries a session cookie. `SameSite=Lax` lets a sibling subdomain
 * send the cookie; these two headers tell such a request apart. A request with neither header is a
 * non-browser caller and passes.
 */
export const checkRequestOrigin = (input: RequestOriginInput): RequestOriginOutcome => {
  const fetchSite = readHeader(input.headers, 'sec-fetch-site')

  if (fetchSite !== undefined && !SAME_ORIGIN_FETCH_SITES.has(fetchSite.trim().toLowerCase())) return 'cross_site'

  const origin = readHeader(input.headers, 'origin')

  if (origin === undefined) return 'ok'

  const normalized = normalizeOrigin(origin)

  // An unset env var arrives as `''`, which must not match an empty `Origin`.
  const isTrusted = input.trustedOrigins.some((trusted) => {
    return trusted !== '' && normalizeOrigin(trusted) === normalized
  })

  if (isTrusted || (input.allowLocalhost && matchesLocalhost(normalized))) return 'ok'

  return 'bad_origin'
}

/** `extractAccessToken` reads the cookie first, so a session cookie present means the token came from it. */
export const checkTokenFromCookie = (headers: HeaderBag, accessCookieName: string): boolean => {
  return Boolean(parseCookieHeader(readHeader(headers, 'cookie'))[accessCookieName])
}
