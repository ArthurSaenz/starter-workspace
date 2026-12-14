// Browser adapter over the ONE copy of the PII rules in `../shared/redact`. Every regex, the Luhn gate
// and the URL-path scrubber live there; what remains here is the browser-only object walk, which is
// deliberately shallower and simpler than the backend's, because this ships in the page bundle. The key
// deny rules are the backend's own, from `../shared/deny-keys`.
import { DENIED, hasDeniedKey } from '../shared/deny-keys.js'
import { REDACTED, scrubText } from '../shared/redact.js'

export { scrubText, stripUrlQuery } from '../shared/redact.js'

// Caps recursion so a hostile/deeply-nested context can neither stack-overflow nor spend unbounded time.
// The context object itself is depth 0, so its values sit at depth 1.
const MAX_SCRUB_DEPTH = 7

/** deep-scrubs a value: strings through the text scrubber, objects/arrays recurse; a denied key at any depth becomes `[denied]`; cycles broken and depth capped */
const deepScrubValue = (
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  personDeny: ReadonlySet<string>,
): unknown => {
  if (typeof value === 'string') return scrubText(value)
  if (typeof value !== 'object' || value === null) return value
  if (depth >= MAX_SCRUB_DEPTH) return REDACTED
  if (seen.has(value)) return REDACTED

  seen.add(value)
  const scrubbed = Array.isArray(value)
    ? value.map((item) => {
        return deepScrubValue(item, depth + 1, seen, personDeny)
      })
    : Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, item]) => {
          return [key, hasDeniedKey(key, personDeny) ? DENIED : deepScrubValue(item, depth + 1, seen, personDeny)]
        }),
      )

  seen.delete(value)

  return scrubbed
}

/**
 * Same model as the backend logger: a key from `personDeny` (built by `toDenyKeySet`) or a credential key
 * becomes `[denied]` at any depth; every other value is deep-scrubbed.
 */
export const redactContext = (
  context: Record<string, unknown> | undefined,
  personDeny: ReadonlySet<string>,
): Record<string, unknown> | undefined => {
  if (!context) return undefined

  return deepScrubValue(context, 0, new WeakSet<object>(), personDeny) as Record<string, unknown>
}
