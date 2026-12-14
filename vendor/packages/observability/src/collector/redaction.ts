import Bowser from 'bowser'
import { createHash } from 'node:crypto'

import { DEFAULT_CONTEXT_DENY_LIST, redactContext, scrubText } from '../node/index.js'
import type { LogErrorDetails } from '../node/index.js'
import { DENIED, hasDeniedKey, toDenyKeySet } from '../shared/deny-keys.js'

/**
 * Cap on a client-supplied scalar identity field (`release`, `sessionId`, `method`, …). Each was a
 * ~1 MB free-text channel into the lake (the only bound was `boundRecordSize`), and none met the
 * scrubber. Scrubbed BEFORE the cut so a placeholder can never be sliced in half.
 */
const MAX_SCALAR_FIELD_LENGTH = 256

export const boundScalar = (value: unknown): string | undefined => {
  return typeof value === 'string' ? scrubText(value).slice(0, MAX_SCALAR_FIELD_LENGTH) : undefined
}

const IP_HASH_LENGTH = 16
// Values are coerced INTO this bound by construction — truncated/replaced, never dropped.
const MAX_EVENT_NAME_LENGTH = 64

/** Cap on a client-supplied map KEY: an unbounded key is unbounded `map<string,string>` cardinality. */
const MAX_MAP_KEY_LENGTH = 64

// Rebuild a client map with KEYS scrubbed (`redactContext` walks values only), bounded, and
// collision-safe; the null-prototype target keeps `__proto__` an ordinary key.
const withSafeMapKeys = (source: Record<string, unknown>): Record<string, unknown> => {
  const out = Object.create(null) as Record<string, unknown>
  const emitted = new Set<string>()
  const nextSuffix = new Map<string, number>()

  for (const [key, entry] of Object.entries(source)) {
    const safeKey = scrubText(key).slice(0, MAX_MAP_KEY_LENGTH)

    // Checked against what was actually EMITTED — a caller can supply a literal `[email]~1` key. The
    // per-base cursor keeps this amortized linear; probing the output map is O(n²) and weaponizable.
    let candidate = safeKey
    let suffix = nextSuffix.get(safeKey) ?? 0

    while (emitted.has(candidate)) {
      suffix += 1
      candidate = `${safeKey}~${suffix}`
    }

    nextSuffix.set(safeKey, suffix)
    emitted.add(candidate)
    out[candidate] = entry
  }

  return out
}

const EVENT_NAME_INVALID_CHAR = /[^\w.:-]/g
const EVENT_NAME_REPLACEMENT = '_'

// Salted one-way hash of the caller IP — an unsalted `sha256(ip)` is reversible over the IPv4 space.
// Fail closed: with no salt, omit `ipHash` rather than emit a reversible value.
export const hashIp = (ip: string | undefined, salt: string | undefined): string | undefined => {
  if (!ip) {
    return undefined
  }

  if (!salt) {
    return undefined
  }

  return createHash('sha256').update(salt).update(ip).digest('hex').slice(0, IP_HASH_LENGTH)
}

/** Bowser's display names folded onto the short, fixed vocabulary `uaFamily` already carries at rest — a raw name would add a lake dimension per browser brand. */
const BROWSER_FAMILY: Record<string, string> = {
  'Microsoft Edge': 'Edge',
  Chrome: 'Chrome',
  Chromium: 'Chrome',
  Firefox: 'Firefox',
  Safari: 'Safari',
  Opera: 'Opera',
  'Samsung Internet for Android': 'Samsung',
}

const OS_FAMILY: Record<string, string> = {
  Windows: 'Windows',
  iOS: 'iOS',
  macOS: 'macOS',
  Android: 'Android',
  Linux: 'Linux',
  'Chrome OS': 'ChromeOS',
}

/** iPadOS 13+ sends the desktop-Safari UA, so it lands on `macOS` — indistinguishable from the UA alone. */
export const coarsenUserAgent = (userAgent?: string): string | undefined => {
  if (!userAgent) {
    return undefined
  }

  const parsed = Bowser.parse(userAgent)

  if (parsed.platform.type === 'bot') {
    return 'Bot/Other'
  }

  const browser = BROWSER_FAMILY[parsed.browser.name ?? ''] ?? 'Other'
  const os = OS_FAMILY[parsed.os.name ?? ''] ?? 'Other'

  return `${browser}/${os}`
}

export const normalizeMetricValue = (value: unknown): number[] => {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is number => {
      return typeof entry === 'number'
    })
  }
  if (typeof value === 'number') {
    return [value]
  }

  return []
}

// Coerce a client-supplied event `name` into `^[A-Za-z0-9._:-]{1,64}$`. A bad charset or over-length
// value never drops the event; `undefined` means `name` was absent or not a string.
export const coerceEventName = (name: unknown): string | undefined => {
  if (typeof name !== 'string') {
    return undefined
  }

  // SCRUB BEFORE COERCE: coercion replaces `@`, `+` and spaces with `_`, destroying the anchors the PII
  // regexes match on. Truncation stays after the scrub so a placeholder can never be cut in half.
  return scrubText(name).slice(0, MAX_EVENT_NAME_LENGTH).replace(EVENT_NAME_INVALID_CHAR, EVENT_NAME_REPLACEMENT)
}

// Never trust client-side redaction: a raw POST skips the browser SDK. The map meets the backend deny
// rules (a denied key becomes `[denied]` at any depth), its string leaves are scrubbed, its keys bounded.
export const redactClientMap = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object') {
    return {}
  }

  return withSafeMapKeys(redactContext(value as Record<string, unknown>, undefined, DEFAULT_CONTEXT_DENY_LIST))
}

const DEFAULT_PERSON_DENY_SET = toDenyKeySet(DEFAULT_CONTEXT_DENY_LIST)

/** Same deny rules as `redactClientMap`: a raw POST can put a person or credential key in a dimension too. */
const redactDimensionValue = (key: string, value: unknown): string => {
  if (hasDeniedKey(key, DEFAULT_PERSON_DENY_SET)) {
    return DENIED
  }

  return scrubText(typeof value === 'string' ? value : String(value))
}

// `allowedKeys`: the server-owned allow-list of LOW-cardinality keys allowed to stay in the INDEXED
// `dimensions` map. Everything else is ROUTED to the unindexed `metadata` map — never dropped.
export const partitionDimensions = (
  raw: unknown,
  allowedKeys: readonly string[],
): { dimensions: Record<string, string>; overflow: Record<string, string> } => {
  const dimensions: Record<string, string> = {}
  // Null-prototype: this takes the RAW client key, before `withSafeMapKeys`, so `__proto__` would vanish.
  const overflow: Record<string, string> = Object.create(null) as Record<string, string>

  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value === undefined) {
        continue
      }

      const scrubbed = redactDimensionValue(key, value)

      if (allowedKeys.includes(key)) {
        dimensions[key] = scrubbed
      } else {
        overflow[key] = scrubbed
      }
    }
  }

  // Overflow keys are client-controlled and never meet `withSafeMapKeys` on their own path.
  return { dimensions, overflow: withSafeMapKeys(overflow) as Record<string, string> }
}

// Scrub PII from EVERY free-text field. Built field-by-field, not spread: the `LogErrorDetails` cast
// is a claim, not a check, so an unknown caller key cannot ride through.
export const redactErrorDetails = (error: LogErrorDetails): LogErrorDetails => {
  return {
    name: typeof error.name === 'string' ? scrubText(error.name) : '',
    message: typeof error.message === 'string' ? scrubText(error.message) : '',
    ...(typeof error.stack === 'string' ? { stack: scrubText(error.stack) } : {}),
    ...(typeof error.cause === 'string' ? { cause: scrubText(error.cause) } : {}),
  }
}
