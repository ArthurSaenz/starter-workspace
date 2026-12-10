// Ships UNWIRED: no file in `src/` imports this yet, and `index.ts` does not export it. The logger wires
// it in the producer release, when a log line's `payload` reaches the lake's `payload` column.
//
// Cost is bounded by the BUDGET, not by the input: the walk denies, scrubs and serialises in one pass and
// stops when the budget or the node cap runs out, so a 5 MB response body costs what 32 KB costs.
import { Buffer } from 'node:buffer'

import {
  MAX_SCRUB_TEXT_LENGTH,
  TRUNCATION_MARGIN,
  scrubNumericLeaf,
  scrubText,
  stripUrlQuery,
} from '../shared/redact.js'

export type PayloadBodyKind = 'json' | 'form' | 'xml' | 'text' | 'binary'

/** One named producer part (a request, a response), as plain data. */
export interface PayloadEntry {
  method?: string
  url?: string
  status?: number | null
  headers?: Record<string, unknown>
  body?: unknown
  kind: PayloadBodyKind
}

export interface PayloadWalkStats {
  /** Nodes the walk visited, per entry name. */
  visitedNodes: Map<string, number>
}

export interface RedactPayloadOptions {
  /** Exact, case-insensitive person/payment key names. Defaults to `PAYLOAD_PERSON_DENY_LIST`. */
  personDenyList?: readonly string[]
  stats?: PayloadWalkStats
}

/** Escaped bytes one entry may occupy inside the record. */
export const PAYLOAD_ENTRY_BUDGET_BYTES = 32 * 1024
/** Escaped bytes all entries of one call may occupy. */
export const PAYLOAD_TOTAL_BUDGET_BYTES = 256 * 1024
export const PAYLOAD_MAX_VISITED_NODES = 5000
/** A `json` string body above this is not parsed: parsing costs input size, not budget. */
export const PAYLOAD_MAX_PARSE_BYTES = 1024 * 1024
const MAX_DEPTH = 16

const DENIED = '[denied]'
const UNSERIALIZABLE = '[unserializable]'
const CYCLE = '[cycle]'
const TRUNCATED = '[truncated]'
const STRING_TRUNCATED_SUFFIX = '…[truncated]'
const OVER_TOTAL_BUDGET = '[dropped: payload budget]'

/**
 * Exact names, matched case-insensitively. A copy of the logger's `DEFAULT_CONTEXT_DENY_LIST` minus the
 * request carriers (`event`, `body`, `headers`: here they ARE the payload) plus card fields. A copy, not
 * an import: the logger will import this file, and importing the logger back would close a cycle. The
 * drift is pinned by a test.
 */
export const PAYLOAD_PERSON_DENY_LIST: readonly string[] = [
  'cookie',
  'cookies',
  'authorization',
  'password',
  'token',
  'apiKey',
  'firstName',
  'lastName',
  'fullName',
  'first_name',
  'last_name',
  'userName',
  'passengerName',
  'customerName',
  'clientDetails',
  'passengers',
  'dateOfBirth',
  'birthDate',
  'dob',
  'passport',
  'passports',
  'passportNumber',
  'passportIssued',
  'passportExpired',
  'personalIdNumber',
  'idNumber',
  'address',
  'fullAddress',
  'cityAddress',
  'cardNumber',
  'expiry',
]

// Substring match on the normalised key: credential keys come in endless spellings (`x-api-token`,
// `creditCardToken`, `strPassword`), and a miss puts a live secret in the lake.
const CREDENTIAL_KEY_FRAGMENTS = [
  'secret',
  'token',
  'password',
  'passwd',
  'apikey',
  'signature',
  'credential',
  'cvv',
  'cvc',
  'authorization',
  'cookie',
] as const

// Pagination and accounting keys that the substring rule would otherwise blank.
const CREDENTIAL_KEY_EXCEPTIONS = new Set(['tokencount', 'pagetoken', 'nexttoken', 'tokentype'])
const KEY_SEPARATORS = /[_-]/g

const ENTRY_PARTS = ['method', 'url', 'status', 'headers', 'body'] as const

interface Fragment {
  /** JSON text of the value inside the entry. */
  text: string
  /** Escaped bytes `text` occupies once the entry is embedded in the record. */
  cost: number
  complete: boolean
}

interface WalkState {
  visited: number
  readonly ancestors: WeakSet<object>
  readonly personDeny: ReadonlySet<string>
}

interface CharCost {
  cost: number
  width: number
}

const QUOTE = 0x22
const BACKSLASH = 0x5c
const FIRST_PRINTABLE = 0x20
const ONE_BYTE_LIMIT = 0x80
const TWO_BYTE_LIMIT = 0x800
const HIGH_SURROGATE_START = 0xd800
const HIGH_SURROGATE_END = 0xdbff
const LOW_SURROGATE_START = 0xdc00
const LOW_SURROGATE_END = 0xdfff
const BACKSPACE = 0x08
const TAB = 0x09
const LINE_FEED = 0x0a
const FORM_FEED = 0x0c
const CARRIAGE_RETURN = 0x0d
const SHORT_ESCAPES = new Set([BACKSPACE, TAB, LINE_FEED, FORM_FEED, CARRIAGE_RETURN])
const TWO_BYTES = 2
const THREE_BYTES = 3
const FOUR_BYTES = 4
/** `\uXXXX` */
const UNICODE_ESCAPE_BYTES = 6
/** `{`, `}`, `[`, `]`, `,`: one ASCII byte each. */
const PUNCTUATION_BYTES = 1

const isHighSurrogate = (code: number): boolean => {
  return code >= HIGH_SURROGATE_START && code <= HIGH_SURROGATE_END
}

const isLowSurrogate = (code: number): boolean => {
  return code >= LOW_SURROGATE_START && code <= LOW_SURROGATE_END
}

/** Bytes the char at `index` of the entry text occupies once JSON-escaped into the record (UTF-8). */
const measureChar = (text: string, index: number): CharCost => {
  const code = text.charCodeAt(index)

  if (code === QUOTE || code === BACKSLASH) return { cost: TWO_BYTES, width: 1 }
  if (code < FIRST_PRINTABLE) return { cost: SHORT_ESCAPES.has(code) ? TWO_BYTES : UNICODE_ESCAPE_BYTES, width: 1 }
  if (code < ONE_BYTE_LIMIT) return { cost: 1, width: 1 }
  if (code < TWO_BYTE_LIMIT) return { cost: TWO_BYTES, width: 1 }
  if (isHighSurrogate(code) && isLowSurrogate(text.charCodeAt(index + 1))) return { cost: FOUR_BYTES, width: 2 }
  // A lone surrogate is written as `\uXXXX` by `JSON.stringify`.
  if (isHighSurrogate(code) || isLowSurrogate(code)) return { cost: UNICODE_ESCAPE_BYTES, width: 1 }

  return { cost: THREE_BYTES, width: 1 }
}

/**
 * Bytes a char of a LEAF string occupies in the record: the leaf is escaped twice (into the entry, then
 * the entry into the record). Each escape the first pass adds is a `\`, which the second pass doubles.
 */
const measureLeafChar = (text: string, index: number): CharCost => {
  const char = measureChar(text, index)
  const code = text.charCodeAt(index)

  if (code === QUOTE || code === BACKSLASH) return { cost: char.cost + TWO_BYTES, width: 1 }
  if (char.width === 1 && (code < FIRST_PRINTABLE || char.cost === UNICODE_ESCAPE_BYTES)) {
    return { cost: char.cost + 1, width: 1 }
  }

  return char
}

const escapedCost = (text: string): number => {
  let cost = 0
  let index = 0

  while (index < text.length) {
    const char = measureChar(text, index)

    cost += char.cost
    index += char.width
  }

  return cost
}

const QUOTES_COST = escapedCost('""')
const STRING_TRUNCATED_SUFFIX_COST = escapedCost(STRING_TRUNCATED_SUFFIX)
// Keeps the window inside `scrubText`'s own cap, so `scrubText` never cuts and the cut below is the only one.
const MAX_SCRUB_WINDOW = MAX_SCRUB_TEXT_LENGTH - TRUNCATION_MARGIN
const URL_WINDOW = PAYLOAD_ENTRY_BUDGET_BYTES + TRUNCATION_MARGIN
const QUERY_OR_FRAGMENT = /[?#]/

const toLowerSet = (keys: readonly string[]): ReadonlySet<string> => {
  return new Set(
    keys.map((key) => {
      return key.toLowerCase()
    }),
  )
}

const DEFAULT_PERSON_DENY_SET = toLowerSet(PAYLOAD_PERSON_DENY_LIST)

const isDeniedKey = (key: string, personDeny: ReadonlySet<string>): boolean => {
  const lower = key.toLowerCase()

  if (personDeny.has(lower)) return true

  const normalised = lower.replace(KEY_SEPARATORS, '')

  if (CREDENTIAL_KEY_EXCEPTIONS.has(normalised)) return false

  return CREDENTIAL_KEY_FRAGMENTS.some((fragment) => {
    return normalised.includes(fragment)
  })
}

/** JSON drops these in objects and writes `null` in arrays; the walk does the same. */
const isOmittable = (value: unknown): boolean => {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol'
}

const emitLiteral = (text: string, budget: number): Fragment | undefined => {
  const cost = escapedCost(text)

  return cost <= budget ? { text, cost, complete: true } : undefined
}

/** A constant of this file: never scrubbed, never cut. */
const emitMarker = (marker: string, budget: number): Fragment | undefined => {
  return emitLiteral(JSON.stringify(marker), budget)
}

/**
 * The `scrubText` window rule: scrub a window of the budget plus `TRUNCATION_MARGIN`, then cut. When the
 * window itself cut the input, the margin is dropped: a token split at the window edge sits inside it,
 * and anything straddling the final cut was whole inside the window when it was scrubbed.
 */
const emitString = (value: string, budget: number): Fragment | undefined => {
  if (budget < QUOTES_COST) return undefined

  const window = value.slice(0, Math.min(budget, MAX_SCRUB_WINDOW) + TRUNCATION_MARGIN)
  const wasCut = window.length < value.length
  const scrubbed = scrubText(window)

  if (!wasCut) {
    const whole = emitLiteral(JSON.stringify(scrubbed), budget)

    if (whole) return whole
  }

  const keepLimit = wasCut ? scrubbed.length - TRUNCATION_MARGIN : scrubbed.length
  let available = budget - QUOTES_COST - STRING_TRUNCATED_SUFFIX_COST

  if (available < 0) return undefined

  let end = 0

  while (end < keepLimit) {
    const char = measureLeafChar(scrubbed, end)

    if (char.cost > available || end + char.width > keepLimit) break

    available -= char.cost
    end += char.width
  }

  const text = JSON.stringify(`${scrubbed.slice(0, end)}${STRING_TRUNCATED_SUFFIX}`)

  return { text, cost: escapedCost(text), complete: false }
}

const emitNumber = (value: number, budget: number): Fragment | undefined => {
  const scrubbed = scrubNumericLeaf(value)

  // `JSON.stringify` writes NaN and ±Infinity as `null`.
  return typeof scrubbed === 'string' ? emitMarker(scrubbed, budget) : emitLiteral(JSON.stringify(scrubbed), budget)
}

const separatorAfter = (kept: number): string => {
  return kept === 0 ? '' : ','
}

const arrayTruncationMarker = (kept: number, total: number): string => {
  return `[truncated: kept ${kept} of ${total}]`
}

const objectTruncationMember = (kept: number, total: number): string => {
  const summary = `kept ${kept} of ${total} keys`

  return `${JSON.stringify(TRUNCATED)}:${JSON.stringify(summary)}`
}

const emitElement = (
  value: readonly unknown[],
  index: number,
  depth: number,
  budget: number,
  state: WalkState,
): Fragment | undefined => {
  try {
    const element = index in value ? value[index] : null

    return emitValue(isOmittable(element) ? null : element, depth + 1, budget, state)
  } catch {
    return emitMarker(UNSERIALIZABLE, budget)
  }
}

/** Whole elements, then one marker element. A first element that did not fit whole is kept cut. */
const emitArray = (
  value: readonly unknown[],
  depth: number,
  budget: number,
  state: WalkState,
): Fragment | undefined => {
  const { length } = value

  const markerReserve =
    length === 0 ? 0 : PUNCTUATION_BYTES + escapedCost(JSON.stringify(arrayTruncationMarker(length, length)))

  if (budget < PUNCTUATION_BYTES * 2 + markerReserve) return undefined

  let text = '['
  let cost = PUNCTUATION_BYTES
  let kept = 0
  let childCut = false

  for (let index = 0; index < length; index += 1) {
    const separator = separatorAfter(kept)
    const childBudget = budget - cost - separator.length - PUNCTUATION_BYTES - markerReserve
    const child = emitElement(value, index, depth, childBudget, state)

    if (!child || (!child.complete && kept > 0)) break

    text += `${separator}${child.text}`
    cost += separator.length + child.cost
    kept += 1

    if (!child.complete) {
      childCut = true
      break
    }
  }

  if (kept < length) {
    const marker = `${separatorAfter(kept)}${JSON.stringify(arrayTruncationMarker(kept, length))}`

    text += marker
    cost += escapedCost(marker)
  }

  return { text: `${text}]`, cost: cost + PUNCTUATION_BYTES, complete: kept === length && !childCut }
}

/** Denied by key name before the value is read. `null` = the member is omitted, as `JSON.stringify` omits it. */
const emitMember = (
  value: object,
  key: string,
  depth: number,
  budget: number,
  state: WalkState,
): Fragment | undefined | null => {
  if (isDeniedKey(key, state.personDeny)) return emitMarker(DENIED, budget)
  if (state.visited >= PAYLOAD_MAX_VISITED_NODES) return undefined

  try {
    const member: unknown = (value as Record<string, unknown>)[key]

    if (isOmittable(member)) {
      // Counted, or an object of a million `undefined` members would cost its size, not the budget.
      state.visited += 1

      return null
    }

    return emitValue(member, depth + 1, budget, state)
  } catch {
    return emitMarker(UNSERIALIZABLE, budget)
  }
}

/** Members in key order up to a key boundary, then one `"[truncated]"` member. */
const emitObject = (value: object, depth: number, budget: number, state: WalkState): Fragment | undefined => {
  // `Object.keys`, not `Object.entries`: no getter runs for a member the budget never reaches.
  const keys = Object.keys(value)

  const markerReserve =
    keys.length === 0 ? 0 : PUNCTUATION_BYTES + escapedCost(objectTruncationMember(keys.length, keys.length))

  if (budget < PUNCTUATION_BYTES * 2 + markerReserve) return undefined

  let text = '{'
  let cost = PUNCTUATION_BYTES
  let kept = 0
  let processed = 0
  let childCut = false

  for (const key of keys) {
    const prefix = `${separatorAfter(kept)}${JSON.stringify(scrubText(key))}:`
    const prefixCost = escapedCost(prefix)
    const childBudget = budget - cost - prefixCost - PUNCTUATION_BYTES - markerReserve

    const child = emitMember(value, key, depth, childBudget, state)

    if (child === null) {
      processed += 1
      continue
    }

    if (!child || (!child.complete && kept > 0)) break

    text += `${prefix}${child.text}`
    cost += prefixCost + child.cost
    kept += 1
    processed += 1

    if (!child.complete) {
      childCut = true
      break
    }
  }

  if (processed < keys.length) {
    const marker = `${separatorAfter(kept)}${objectTruncationMember(processed, keys.length)}`

    text += marker
    cost += escapedCost(marker)
  }

  return { text: `${text}}`, cost: cost + PUNCTUATION_BYTES, complete: processed === keys.length && !childCut }
}

const emitContainer = (value: object, depth: number, budget: number, state: WalkState): Fragment | undefined => {
  // Whole branch guarded: `instanceof`, `Array.isArray` and `Object.keys` all run Proxy traps.
  try {
    if (depth >= MAX_DEPTH) return emitMarker(TRUNCATED, budget)
    if (state.ancestors.has(value)) return emitMarker(CYCLE, budget)
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      return emitMarker(`[binary ${value.byteLength} bytes]`, budget)
    }
    if (value instanceof Date) return emitString(value.toISOString(), budget)

    // An ANCESTOR set, popped on exit: a shared non-cyclic reference still expands under each parent.
    state.ancestors.add(value)

    try {
      return Array.isArray(value) ? emitArray(value, depth, budget, state) : emitObject(value, depth, budget, state)
    } finally {
      state.ancestors.delete(value)
    }
  } catch {
    return emitMarker(UNSERIALIZABLE, budget)
  }
}

/** `undefined` = nothing fits in `budget`, or the node cap is spent; the parent stops there. */
const emitValue = (value: unknown, depth: number, budget: number, state: WalkState): Fragment | undefined => {
  if (state.visited >= PAYLOAD_MAX_VISITED_NODES) return undefined

  state.visited += 1

  if (typeof value === 'string') return emitString(value, budget)
  if (typeof value === 'number') return emitNumber(value, budget)
  // Left as a BigInt, `JSON.stringify` throws.
  if (typeof value === 'bigint') return emitString(value.toString(), budget)
  if (value !== null && typeof value === 'object') return emitContainer(value, depth, budget, state)

  return emitLiteral(JSON.stringify(value) ?? 'null', budget)
}

const bodyByteLength = (body: unknown): number | undefined => {
  if (typeof body === 'string') return Buffer.byteLength(body)
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength

  return undefined
}

const nonJsonMarker = (bytes: number | undefined): string => {
  return bytes === undefined ? '[non-json body]' : `[non-json body ${bytes} bytes]`
}

/** Only structured bodies are walked; every other body becomes a size marker and its text is never read. */
const emitBody = (body: unknown, kind: unknown, budget: number, state: WalkState): Fragment | undefined => {
  if (kind !== 'json' && kind !== 'form') return emitMarker(nonJsonMarker(bodyByteLength(body)), budget)

  const bytes = bodyByteLength(body)

  if (bytes !== undefined && (kind === 'form' || typeof body !== 'string')) {
    return emitMarker(nonJsonMarker(bytes), budget)
  }

  if (typeof body !== 'string') return emitValue(body, 0, budget, state)

  if (bytes !== undefined && bytes > PAYLOAD_MAX_PARSE_BYTES) {
    return emitMarker(`[json body ${bytes} bytes, not parsed]`, budget)
  }

  let parsed: unknown

  try {
    parsed = JSON.parse(body)
  } catch {
    return emitMarker(nonJsonMarker(bytes), budget)
  }

  return emitValue(parsed, 0, budget, state)
}

/**
 * Query and fragment go (`stripUrlQuery`). A URL longer than the window is cut first, so stripping costs
 * the budget; when no `?`/`#` fell inside the window, its last `TRUNCATION_MARGIN` chars are dropped,
 * because a path id cut at the window edge no longer has an id's shape.
 */
const boundUrl = (url: string): string => {
  if (url.length <= URL_WINDOW) return stripUrlQuery(url)

  const window = url.slice(0, URL_WINDOW)
  const stripped = stripUrlQuery(window)

  if (QUERY_OR_FRAGMENT.test(window)) return stripped

  return `${stripped.slice(0, Math.max(0, stripped.length - TRUNCATION_MARGIN))}${STRING_TRUNCATED_SUFFIX}`
}

const emitPart = (
  part: (typeof ENTRY_PARTS)[number],
  value: unknown,
  entry: PayloadEntry,
  budget: number,
  state: WalkState,
): Fragment | undefined => {
  if (part === 'body') return emitBody(value, entry.kind, budget, state)
  if (part === 'url' && typeof value === 'string') return emitString(boundUrl(value), budget)

  return emitValue(value, 0, budget, state)
}

const walkEntry = (entry: PayloadEntry, state: WalkState): Fragment => {
  let text = '{'
  let cost = PUNCTUATION_BYTES
  let separator = ''

  for (const part of ENTRY_PARTS) {
    const value: unknown = entry[part]

    if (isOmittable(value)) continue

    const prefix = `${separator}${JSON.stringify(part)}:`
    const prefixCost = escapedCost(prefix)

    const fragment = emitPart(
      part,
      value,
      entry,
      PAYLOAD_ENTRY_BUDGET_BYTES - cost - prefixCost - PUNCTUATION_BYTES,
      state,
    )

    if (!fragment) break

    text += `${prefix}${fragment.text}`
    cost += prefixCost + fragment.cost
    separator = ','
  }

  return { text: `${text}}`, cost: cost + PUNCTUATION_BYTES, complete: true }
}

/**
 * Turn named producer parts into redacted JSON strings, each at most `PAYLOAD_ENTRY_BUDGET_BYTES` once
 * escaped into the record. Never throws: an entry that fails becomes `"[unserializable]"`, and entries
 * past `PAYLOAD_TOTAL_BUDGET_BYTES` become `"[dropped: payload budget]"`.
 */
export const redactPayload = (
  entries: Readonly<Record<string, PayloadEntry>>,
  options: RedactPayloadOptions = {},
): Record<string, string> => {
  // Null prototype: an entry named `__proto__` would otherwise set the prototype and vanish.
  const result = Object.create(null) as Record<string, string>

  try {
    const personDeny = options.personDenyList ? toLowerSet(options.personDenyList) : DEFAULT_PERSON_DENY_SET
    let usedBytes = 0

    for (const name of Object.keys(entries)) {
      // A walked entry may use its whole budget, so one is walked only while a whole budget is left.
      if (PAYLOAD_TOTAL_BUDGET_BYTES - usedBytes < PAYLOAD_ENTRY_BUDGET_BYTES) {
        result[name] = JSON.stringify(OVER_TOTAL_BUDGET)
        continue
      }

      const state: WalkState = { visited: 0, ancestors: new WeakSet(), personDeny }

      try {
        const walked = walkEntry(entries[name] as PayloadEntry, state)

        result[name] = walked.text
        usedBytes += walked.cost
      } catch {
        result[name] = JSON.stringify(UNSERIALIZABLE)
      }

      options.stats?.visitedNodes.set(name, state.visited)
    }
  } catch {
    // Telemetry never throws into the caller; the entries already written stand.
  }

  return result
}
