// Browser adapter over the ONE copy of the PII rules in `../shared/redact`. Every regex, the Luhn gate
// and the URL-path scrubber live there; what remains here is the browser-only object walk, which is
// deliberately shallower and simpler than the backend's — this ships in the page bundle, and the
// context it walks has already passed a fail-closed allow-list.
import { REDACTED, scrubText } from '../shared/redact.js'

export { scrubText, stripUrlQuery } from '../shared/redact.js'

// Caps recursion so a hostile/deeply-nested context can neither stack-overflow nor spend unbounded time.
const MAX_SCRUB_DEPTH = 6

/** deep-scrubs a surviving value: strings through the text scrubber, objects/arrays recurse; cycles broken and depth capped */
const deepScrubValue = (value: unknown, depth: number, seen: WeakSet<object>): unknown => {
  if (typeof value === 'string') return scrubText(value)
  if (typeof value !== 'object' || value === null) return value
  if (depth >= MAX_SCRUB_DEPTH) return REDACTED
  if (seen.has(value)) return REDACTED

  seen.add(value)
  const scrubbed = Array.isArray(value)
    ? value.map((item) => {
        return deepScrubValue(item, depth + 1, seen)
      })
    : Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, item]) => {
          return [key, deepScrubValue(item, depth + 1, seen)]
        }),
      )

  seen.delete(value)

  return scrubbed
}

/** keeps only allow-listed keys, then deep-scrubs every surviving value */
export const redactContext = (
  context?: Record<string, unknown>,
  allowList?: string[],
): Record<string, unknown> | undefined => {
  if (!context) return undefined
  if (!allowList?.length) return {} // fail closed: no allow-list ⇒ nothing survives

  const seen = new WeakSet<object>()

  return Object.fromEntries(
    Object.entries(context)
      .filter(([key]) => {
        return allowList.includes(key)
      })
      .map(([key, value]) => {
        return [key, deepScrubValue(value, 0, seen)]
      }),
  )
}
