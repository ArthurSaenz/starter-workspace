// Backend adapter over the ONE copy of the PII rules in `../shared/redact.js`. Every regex, the Luhn
// gate and the URL-path scrubber live there; what remains here is the backend-only object walk —
// hostile-payload hardening (sparse arrays, throwing getters, `__proto__`) and the deny-list, none of
// which the browser tier has or wants.
import { scrubNumericLeaf, scrubText, stripUrlQuery as stripUrlQueryStrict } from '../shared/redact.js'

export { scrubText } from '../shared/redact.js'

/** "This KEY is on the deny-list" — distinct from `[redacted]`, which means the VALUE matched a pattern. */
const DENIED = '[denied]'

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
  // Whole body guarded: prototype reads, `String()` and iterators all run user code.
  try {
    if (value instanceof Map || value instanceof Set) {
      return JSON.stringify([...value])
    }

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

/**
 * Recursively scrub every string reachable in a value. `seen` is an ANCESTOR-PATH set popped on exit,
 * not a visited set — that is what lets a shared non-cyclic reference expand under several siblings.
 */
const deepScrub = (
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
  denySet?: ReadonlySet<string>,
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
  const scrubChild = (child: unknown): unknown => {
    return deepScrub(child, seen, depth + 1, denySet)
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

  // `Object.entries` is EMPTY for `Date`/`ObjectId`/`Map`/`Set`/`RegExp`/`Error`, which then serialise to `{}`.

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
        return denySet?.has(key.toLowerCase()) ? [key, DENIED] : [key, scrubChild(nested)]
      }),
    )
  } finally {
    seen.delete(value)
  }
}

/**
 * `allowList` is fail-CLOSED, top-level only; `denyList` is fail-OPEN, matched by key name at ANY depth
 * and replacing the value with `[denied]`. `scrubText` runs on every surviving value in all modes.
 */
export const redactContext = (
  context: Record<string, unknown>,
  allowList?: readonly string[],
  denyList?: readonly string[],
): Record<string, unknown> => {
  // Null-prototype accumulator: on a plain `{}`, `result['__proto__'] = value` sets the PROTOTYPE and
  // the entry vanishes silently. Reachable, because `JSON.parse` does create a real own `__proto__`.
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>

  const denySet = denyList
    ? new Set(
        denyList.map((key) => {
          return key.toLowerCase()
        }),
      )
    : undefined

  for (const [key, value] of safeEntries(context) ?? []) {
    if (allowList && !allowList.includes(key)) {
      continue
    }

    if (denySet?.has(key.toLowerCase())) {
      result[key] = DENIED
      continue
    }

    // Bounds the blast radius of any surviving surprise to this key rather than the whole record.
    try {
      result[key] = deepScrub(value, new WeakSet(), 0, denySet)
    } catch {
      result[key] = UNSERIALIZABLE
    }
  }

  return result
}
