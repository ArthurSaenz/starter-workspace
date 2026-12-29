import { isIPv4, isIPv6 } from 'node:net'

import type { AuthContext, RateLimiter } from './ports.js'

export interface RateLimitConfig {
  perEmail: number
  perIp: number
  perIpVerify: number
  perIpRefresh: number
  windowSec: number
  /** Key namespace in the limiter's store; two apps sharing one store and one prefix share budgets. */
  keyPrefix: string
}

const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  perEmail: 5,
  perIp: 20,
  perIpVerify: 30,
  perIpRefresh: 60,
  windowSec: 3600,
  keyPrefix: 'magic',
}

/** Per key, so an explicit `undefined` override keeps the default instead of disabling the limit. */
export const resolveRateLimits = (overrides: Partial<RateLimitConfig> = {}): RateLimitConfig => {
  return {
    perEmail: overrides.perEmail ?? DEFAULT_RATE_LIMITS.perEmail,
    perIp: overrides.perIp ?? DEFAULT_RATE_LIMITS.perIp,
    perIpVerify: overrides.perIpVerify ?? DEFAULT_RATE_LIMITS.perIpVerify,
    perIpRefresh: overrides.perIpRefresh ?? DEFAULT_RATE_LIMITS.perIpRefresh,
    windowSec: overrides.windowSec ?? DEFAULT_RATE_LIMITS.windowSec,
    keyPrefix: overrides.keyPrefix ?? DEFAULT_RATE_LIMITS.keyPrefix,
  }
}

/**
 * Checked at construction like the TTLs: a NaN or 0 budget would refuse every request, as if rate-limited.
 * `null` passes, as `resolveRateLimits` reads it as "use the default".
 */
export const assertRateLimits = (overrides: Partial<RateLimitConfig> = {}): void => {
  const { keyPrefix, ...budgets } = overrides

  for (const [name, value] of Object.entries(budgets)) {
    if (value != null && !(Number.isInteger(value) && value > 0)) {
      throw new Error(`auth: rateLimits.${name} must be a positive integer`)
    }
  }

  if (keyPrefix != null && !(typeof keyPrefix === 'string' && keyPrefix)) {
    throw new Error('auth: rateLimits.keyPrefix must be a non-empty string')
  }
}

/** The eight groups of an IPv6 address, whatever way it was written. */
const ipv6Groups = (address: string): string[] => {
  // The URL parser knows every spelling and answers the shortest one.
  const [head, tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []

  return [...left, ...'0'.repeat(8 - left.length - right.length), ...right]
}

const toIPv4 = (groups: string[]): string => {
  return groups
    .flatMap((group) => {
      const value = Number.parseInt(group, 16)

      return [value >> 8, value & 255]
    })
    .join('.')
}

/**
 * What the per-IP limits count. One customer gets a whole IPv6 `/64`, so counting single addresses would
 * give a caller endless budgets. A missing IP shares one bucket rather than skipping the limit.
 */
export const ipBucket = (ipAddress: string | undefined): string => {
  if (!ipAddress) return 'unknown'

  // Brackets, a port after them and a zone id are spelling, not address.
  const bare = /^\[([^\]]+)\](?::\d+)?$/.exec(ipAddress)?.[1] ?? ipAddress
  const address = bare.split('%', 1).join('')

  if (isIPv4(address) || !isIPv6(address)) return ipAddress

  const groups = ipv6Groups(address)
  const isMappedIPv4 = groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff'

  return isMappedIPv4 ? toIPv4(groups.slice(6)) : `${groups.slice(0, 4).join(':')}::/64`
}

/** Counts one hit against `key`; `false` once it is over `limit` for the window. */
export type RateGate<TCtx extends AuthContext> = (key: string, limit: number, ctx?: TCtx) => Promise<boolean>

export const createRateGate = <TCtx extends AuthContext>(
  rateLimiter: RateLimiter<TCtx>,
  limits: RateLimitConfig,
): RateGate<TCtx> => {
  return async (key, limit, ctx) => {
    const gate = await rateLimiter.incrementAndCheck(`${limits.keyPrefix}:${key}`, limit, limits.windowSec, ctx)

    return gate.allowed
  }
}
