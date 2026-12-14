// Backend adapter over the ONE copy of the PII rules in `../shared/redact.js`. Every regex, the Luhn
// gate and the URL-path scrubber live there; what remains here is the backend-only object walk —
// hostile-payload hardening (sparse arrays, throwing getters, `__proto__`), which the browser tier
// does not have or want. The key deny rules live in `../shared/deny-keys.js`, shared with the browser.
import { DENIED, hasDeniedKey, toDenyKeySet } from '../shared/deny-keys.js'
import { scrubNumericLeaf, scrubText, stripUrlQuery as stripUrlQueryStrict } from '../shared/redact.js'
import { toSafeError, toText } from './safe-error.js'

export { hasDeniedKey, toDenyKeySet } from '../shared/deny-keys.js'
export { scrubText } from '../shared/redact.js'

/** Backend call sites pass an optional URL (`payload.context?.url`), so absent stays absent. */
export const stripUrlQuery = (url?: string): string | undefined => {
  if (!url) {
    return undefined
  }

  return stripUrlQueryStrict(url)
}

const CYCLE = '[cycle]'
const TRUNCATED = '[truncated]'
/** A value that could not be read at all; distinctive on purpose so its rate is one lake query away. */
const UNSERIALIZABLE = '[unserializable]'
/** Caps recursion so a deeply-nested or self-referential payload from a public endpoint cannot exhaust the stack. */
const MAX_SCRUB_DEPTH = 16

/**
 * Scrub by INDEX: `Object.entries` drops sparse holes (SHIFTING later indices) and turns a non-index
 * own property into an element; `.map` throws while READING, so it cannot isolate one bad element.
 */
const scrubArray = (value: unknown[], scrubChild: (child: unknown) => unknown): unknown[] => {
  const scrubbed = new Array<unknown>(value.length)

  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) {
      continue
    }

    try {
      scrubbed[index] = scrubChild(value[index])
    } catch {
      scrubbed[index] = UNSERIALIZABLE
    }
  }

  return scrubbed
}

// `Object.entries` invokes getters and Proxy traps, any of which can throw — and that throw would
// escape `logger.error()` into the caller, failing the request the telemetry exists to observe.
const safeEntries = (value: object): [string, unknown][] | undefined => {
  try {
    return Object.entries(value)
  } catch {
    return undefined
  }
}

/** Best-effort text for an object with no enumerable own properties, so it does not reach the lake as `{}`. */
const renderOpaque = (value: object): string | undefined => {
  // Whole body guarded: prototype reads and `String()` run user code.
  try {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
    }

    const prototype = Object.getPrototypeOf(value) as object | null

    if (prototype === Object.prototype || prototype === null) {
      return undefined
    }

    return String(value)
  } catch {
    return undefined
  }
}

/** Null prototype for the same reason as `redactContext`'s accumulator: a `__proto__` key must stay an entry. */
const collectionToPlain = (value: Map<unknown, unknown> | Set<unknown>): Record<string, unknown> | unknown[] => {
  if (value instanceof Set) {
    return [...value]
  }

  const plain = Object.create(null) as Record<string, unknown>

  for (const [key, nested] of value) {
    plain[typeof key === 'string' ? key : toText(key)] = nested
  }

  return plain
}

/** Same depth as the collection itself: the conversion adds no level of its own. */
const scrubCollection = (
  value: Map<unknown, unknown> | Set<unknown>,
  seen: WeakSet<object>,
  scrubPlain: (plain: Record<string, unknown> | unknown[]) => unknown,
): unknown => {
  seen.add(value)

  try {
    return scrubPlain(collectionToPlain(value))
  } catch {
    // The iterators run user code (a subclass, a patched `entries`).
    return UNSERIALIZABLE
  } finally {
    seen.delete(value)
  }
}

/**
 * Recursively scrub every string reachable in a value. `seen` is an ANCESTOR-PATH set popped on exit,
 * not a visited set — that is what lets a shared non-cyclic reference expand under several siblings.
 */
const deepScrub = (
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
  personDeny?: ReadonlySet<string>,
): unknown => {
  if (typeof value === 'string') {
    return scrubText(value)
  }
  if (typeof value === 'number') {
    return scrubNumericLeaf(value)
  }
  // Left as a BigInt it made the handover's `JSON.stringify(records)` throw, losing the whole batch.
  if (typeof value === 'bigint') {
    return scrubText(value.toString())
  }
  if (!value || typeof value !== 'object') {
    return value
  }
  if (depth >= MAX_SCRUB_DEPTH) {
    return TRUNCATED
  }
  if (seen.has(value)) {
    return CYCLE
  }
  // The logger's error walk stops at a depth and a node cap; this catches an Error past either.
  if (value instanceof Error) {
    return toSafeError(value)
  }
  const scrubChild = (child: unknown): unknown => {
    return deepScrub(child, seen, depth + 1, personDeny)
  }

  if (Array.isArray(value)) {
    seen.add(value)

    try {
      return scrubArray(value, scrubChild)
    } catch {
      // A hostile Proxy array with a throwing `length` or `has` trap escapes `scrubArray`'s per-element guard.
      return UNSERIALIZABLE
    } finally {
      seen.delete(value)
    }
  }

  // Converted, not rendered as text: a Map's string-keyed entries must meet the key deny rules too.
  if (value instanceof Map || value instanceof Set) {
    return scrubCollection(value, seen, (plain) => {
      return deepScrub(plain, seen, depth, personDeny)
    })
  }

  // `Object.entries` is EMPTY for `Date`/`ObjectId`/`RegExp`/`Error`, which then serialise to `{}`.

  const entries = safeEntries(value)

  // Unreadable KEYS do not imply an unreadable VALUE, so try to render before giving up.
  const rendered = !entries || entries.length === 0 ? renderOpaque(value) : undefined

  if (rendered !== undefined) {
    return scrubText(rendered)
  }

  if (!entries) {
    return UNSERIALIZABLE
  }

  seen.add(value)

  try {
    return Object.fromEntries(
      entries.map(([key, nested]) => {
        // Deny by key NAME at every depth: call sites nest under a single `data` key, so top-level-only does nothing.
        return personDeny && hasDeniedKey(key, personDeny) ? [key, DENIED] : [key, scrubChild(nested)]
      }),
    )
  } finally {
    seen.delete(value)
  }
}

/**
 * `allowList` is fail-CLOSED, top-level only. A given `denyList` (even `[]`) turns on `hasDeniedKey` at ANY
 * depth: its names are the person class, the credential class always applies; a denied value becomes
 * `[denied]`. `scrubText` runs on every surviving value in all modes.
 */
export const redactContext = (
  context: Record<string, unknown>,
  allowList?: readonly string[],
  denyList?: readonly string[],
): Record<string, unknown> => {
  // Null-prototype accumulator: on a plain `{}`, `result['__proto__'] = value` sets the PROTOTYPE and
  // the entry vanishes silently. Reachable, because `JSON.parse` does create a real own `__proto__`.
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>

  const personDeny = denyList ? toDenyKeySet(denyList) : undefined

  for (const [key, value] of safeEntries(context) ?? []) {
    if (allowList && !allowList.includes(key)) {
      continue
    }

    if (personDeny && hasDeniedKey(key, personDeny)) {
      result[key] = DENIED
      continue
    }

    // Bounds the blast radius of any surviving surprise to this key rather than the whole record.
    try {
      result[key] = deepScrub(value, new WeakSet(), 0, personDeny)
    } catch {
      result[key] = UNSERIALIZABLE
    }
  }

  return result
}
