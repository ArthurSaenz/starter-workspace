// The ONE copy of the PII rules. Both tiers import from here; nothing imports back.
//
// This file must stay IMPORT-FREE (no `node:` modules, no DOM, no workspace packages): it is bundled
// into the browser build as well as the Node SDK.
//
// Every rule here is provably linear: the input is attacker-controlled text from a public endpoint,
// so a backtracking rule would be a remote DoS. Linear means no NESTED quantifier and no ambiguity
// between adjacent ones — it does NOT mean "bounded". Capping a length to buy linearity you already
// have converts a redaction into a leak; see the note above the auth rules. The JWT rule is a hand
// scanner rather than a regex because its three `[\w-]+` segments share a class with the `eyJ`
// anchor: as a regex, `eyJ` repeated 83k times MEASURED 11 s (control: 26 ms).
// `redact-linear-time.test.ts` storms every rule family and fails the build if one regresses.
//
// History that the rules encode, and that must not be "cleaned up":
//  - the email rule ATE STACK FRAMES until the dot-TLD requirement and the `/`/`\` exclusions were added;
//  - `SOURCE_FILE_SEGMENT` exists because every captured error frame collapsed to `:id` without it;
//  - `PHONE_LOCAL_COMPACT` was added after unseparated national numbers were VERIFIED leaking raw;
//  - `AUTH_KV`'s terminator class carries `;` and `'` because the match ran past the secret without them.

/** A value matched a PII pattern. */
export const REDACTED = '[redacted]'
const EMAIL_PLACEHOLDER = '[email]'

/** Longest free text kept per field; generous for a stack trace, far below Firehose's 1000 KiB record. */
export const MAX_SCRUB_TEXT_LENGTH = 32 * 1024
const TEXT_TRUNCATED_MARKER = '…[truncated]'

/** Longer than any single PII token (an RFC 5321 address tops out at 254). */
export const TRUNCATION_MARGIN = 256
const PHONE_PLACEHOLDER = '[phone]'
/** Identifier-shaped URL path segments collapse to this, so PII never persists in a route or span attribute. */
const ID_PLACEHOLDER = ':id'

// A hex run this long (session ids, hashes, Mongo ObjectIds are 24) is an identifier, not a route.
const HEX_SEGMENT_MIN_LENGTH = 12
// A letter+digit mix this long is an identifier; static segments (`flights`, `checkout`) lack the mix.
const MIXED_ALNUM_MIN_LENGTH = 8
// 13-19 digits covers every major PAN length.
const CARD_MIN_DIGITS = 13
const CARD_MAX_DIGITS = 19

const DECIMAL_RADIX = 10
const LUHN_DIGIT_DOUBLE = 2
const LUHN_NINES_COMPLEMENT = 9
const ASCII_ZERO = 48
const ASCII_NINE = 57

const NON_DIGIT = /\D/g

/** Luhn gate: lets numeric ids (epoch-ms, order numbers) survive while still catching real PANs. */
const passesLuhn = (digits: string): boolean => {
  let sum = 0
  let shouldDouble = false

  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const code = digits.charCodeAt(index)

    if (code < ASCII_ZERO || code > ASCII_NINE) {
      return false
    }

    let digit = code - ASCII_ZERO

    if (shouldDouble) {
      digit *= LUHN_DIGIT_DOUBLE

      if (digit > LUHN_NINES_COMPLEMENT) {
        digit -= LUHN_NINES_COMPLEMENT
      }
    }

    sum += digit
    shouldDouble = !shouldDouble
  }

  return sum % DECIMAL_RADIX === 0
}

// --- URL path scrubbing -------------------------------------------------------------------------

const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_SEGMENT = new RegExp(`^[0-9a-f]{${HEX_SEGMENT_MIN_LENGTH},}$`, 'i')
const DIGITS_ONLY_SEGMENT = /^\d+$/
const HAS_LETTER = /[a-z]/i
const HAS_DIGIT = /\d/
// Splits scheme+authority off so host/port are never mistaken for a path segment to scrub.
const ORIGIN_AND_PATH = /^(https?:\/\/[^/]+)(\/.*)?$/i
// Segments after these prefixes are PII by POSITION (a 6-char GDS locator sits below the shape thresholds).
const PII_PATH_PREFIXES = new Set(['order', 'orders', 'booking', 'bookings', 'pnr', 'reservation'])
// Exempts `entry.a1b2c3d4.js:12:3456`, which matches the mixed-alnum rule exactly. Runs after the
// id-shape rules and after `PII_PATH_PREFIXES`; the extension set is closed on purpose.
const SOURCE_FILE_SEGMENT = /\.(?:[mc]?[jt]sx?|css|map|html?|vue|svelte)(?::\d+){0,2}$/i

const looksLikeIdentifier = (segment: string): boolean => {
  if (segment.includes('@')) return true
  if (UUID_SEGMENT.test(segment)) return true
  if (HEX_SEGMENT.test(segment)) return true
  if (DIGITS_ONLY_SEGMENT.test(segment)) return true
  if (SOURCE_FILE_SEGMENT.test(segment)) return false

  return segment.length >= MIXED_ALNUM_MIN_LENGTH && HAS_LETTER.test(segment) && HAS_DIGIT.test(segment)
}

/**
 * Split a URL into origin + pathname. A scheme-less URL would lose its host to segment scrubbing,
 * so the bare `host.tld` head is found with string checks — a domain regex would backtrack.
 */
const splitOriginAndPath = (url: string): { origin: string; pathname: string } => {
  const schemeMatch = url.match(ORIGIN_AND_PATH)

  if (schemeMatch) return { origin: schemeMatch[1] ?? '', pathname: schemeMatch[2] ?? '' }

  if (!url.startsWith('/')) {
    const slashIndex = url.indexOf('/')
    const head = slashIndex === -1 ? url : url.slice(0, slashIndex)

    if (head.includes('.') && !head.includes('@')) {
      return { origin: head, pathname: slashIndex === -1 ? '' : url.slice(slashIndex) }
    }
  }

  return { origin: '', pathname: url }
}

/** Replace identifier-shaped path segments with `:id`, plus whatever follows a known PII-bearing prefix. */
const scrubUrlPath = (url: string): string => {
  const { origin, pathname } = splitOriginAndPath(url)

  const segments = pathname.split('/')

  const scrubbedPath = segments
    .map((segment, index) => {
      if (!segment) return segment

      const previous = segments[index - 1]

      if (previous && PII_PATH_PREFIXES.has(previous.toLowerCase())) return ID_PLACEHOLDER

      return looksLikeIdentifier(segment) ? ID_PLACEHOLDER : segment
    })
    .join('/')

  return `${origin}${scrubbedPath}`
}

/** Strip query + fragment, then mask identifier-shaped path segments — PII hides in the path (`/order/PNR12345`). */
export const stripUrlQuery = (url: string): string => {
  const base = url.split(/[?#]/)[0] ?? url

  return scrubUrlPath(base)
}

// --- Free-text rules ----------------------------------------------------------------------------

/** Any http(s) URL up to the next whitespace or `)`, so a trailing stack-frame paren is preserved. */
const URL_ANYWHERE = /https?:\/\/[^\s)]+/gi
// Dot-TLD required and `/`/`\` excluded from BOTH classes: without that this ate stack traces,
// collapsing scoped-package frames to `[email]`.
const EMAIL = /[^\s@/\\]{1,64}@[^\s@/\\]{1,255}\.[A-Z]{2,24}/gi

// Phones are CONSERVATIVE: a match needs a leading `+` or a national-trunk `0`, so a bare digit run
// (order number, epoch, traceId fragment) is never masked. Every quantifier is bounded ⇒ linear.
// `[1-9]` not `\d` after the `+`: E.164 country codes run 1-9, so `+0…` is not a phone number in any
// country. Without that class `+0.0000001` — a signed decimal, which shows up in metric context —
// was masked as `[phone]`, destroying a value the lake exists to show. MEASURED, not theorised.
const PHONE_INTL = /\+[1-9](?:[\s().-]*\d){6,14}\b/g
// `)` is inside the separator class so `(050) 123-4567` is reached; `/` and the en/em dashes
// (`050/123/4567`, `050–123–4567`) were MEASURED leaking raw before they joined it.
const PHONE_LOCAL = /\b0\d{1,2}[\s)./\u2013\u2014-]{1,2}\d{3}[\s./\u2013\u2014-]?\d{3,4}\b/g
// 2-4-4 grouping (`05 0123 4567`): `PHONE_LOCAL` needs a 3-digit middle group and cannot reach it.
const PHONE_LOCAL_GROUPED = /\b0\d[\s-]\d{4}[\s-]\d{4}\b/g
// `00` trunk prefix instead of `+`; neither `PHONE_INTL` nor `PHONE_LOCAL_COMPACT` can reach it. Same
// separator tolerance as `PHONE_INTL`: `0097250 123 4567` was MEASURED leaking when a compact run was required.
const PHONE_INTL_TRUNK = /\b00[1-9](?:[\s().-]*\d){8,12}\b/g
// Israeli country code with NEITHER `+` nor `00` (`972501234567`) — a 12-digit run that every other
// phone rule ignores and the card rule never reaches (13+ digits).
const PHONE_IL_BARE = /\b972\d{8,9}\b/g
// Unseparated form — VERIFIED leaking raw, so a separator is NOT safe to require. Bounded to 9-10
// digits so epoch-ms, PANs and trace/span-id runs survive.
const PHONE_LOCAL_COMPACT = /\b0\d{8,9}\b/g

// A 9-digit run is an Israeli id only when the text NAMES it (`id number`, `national id`, `tz`,
// `ת.ז`); a bare 9-digit run is also an order number, and a bare `id` label is an order id far more
// often than a person, so this rule needs the specific label. The Hebrew branch cannot use `\b` (Hebrew
// letters are not `\w`), so the label alternation carries its own anchors. Separators are ONE class
// under ONE bounded quantifier, disjoint from the digits — linear.
const ISRAELI_ID = /(\bid number|\bnational id|\btz|ת[."']?ז)(["'\s:=#-]{1,4})\d{9}\b/gi

// The four auth rules below are deliberately UNBOUNDED, and must stay that way. A 4096-char cap was
// tried and MEASURED to leak: an OIDC access token with group claims (Entra, Cognito) routinely runs
// past 4 KB, and every one of these patterns needs a terminator the cap puts out of reach — the
// closing `"` for AUTH_JSON, the `.` separators for JWT — so an over-long value made the pattern fail
// ENTIRELY and the whole token reached the lake, where it sits for 180 days. AUTH_SCHEME and AUTH_KV
// degraded differently but no better, matching the first 4096 chars and leaving the tail in clear.
// The cap bought nothing it was added for: each rule is ONE character class under ONE quantifier with
// no nesting and no ambiguous adjacency, so all four are linear whether bounded or not.

/** Keep the scheme word so the log records that an auth header was present; scrub only the credential. */
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[\w.~+/=-]+/gi
// The JWT rule is the scanner `scrubJwts` below, not a regex: `/eyJ[\w-]+\.[\w-]+\.[\w-]+/` backtracks
// once per `eyJ` inside a run of `[\w.-]` (the anchor shares the segment class), so `eyJ` repeated
// 83k times MEASURED 11 s. It is NOT anchored on `\b`, and that must stay off: with one,
// `xeyJhbGciOi.eyJzdWIi.SflK` leaked.
const JWT_HEAD = 'eyJ'
const JWT_SEGMENT_SEPARATOR = '.'
const JWT_MIN_SEGMENTS = 3
const ASCII_UPPER_A = 65
const ASCII_UPPER_Z = 90
const ASCII_LOWER_A = 97
const ASCII_LOWER_Z = 122
const ASCII_UNDERSCORE = 95
const ASCII_HYPHEN = 45
const ASCII_DOT = 46

/** `[\w.-]` — the regex's segment class plus its separator, so the whole run is walked once. */
const matchesJwtRunCode = (code: number): boolean => {
  if (code >= ASCII_ZERO && code <= ASCII_NINE) return true
  if (code >= ASCII_UPPER_A && code <= ASCII_UPPER_Z) return true
  if (code >= ASCII_LOWER_A && code <= ASCII_LOWER_Z) return true

  return code === ASCII_UNDERSCORE || code === ASCII_HYPHEN || code === ASCII_DOT
}

const countNonEmptySegments = (run: string): number => {
  return run.split(JWT_SEGMENT_SEPARATOR).filter(Boolean).length
}

/**
 * Redact every `eyJ`-headed run of `[\w.-]` that carries 3+ non-empty dot-separated segments. Each
 * character is visited once: the scan resumes at the END of a run, because a later `eyJ` inside the
 * same run sees a suffix of the same segments and cannot match where the whole run did not.
 */
const scrubJwts = (value: string): string => {
  let out = ''
  let copiedTo = 0
  let start = value.indexOf(JWT_HEAD)

  while (start !== -1) {
    let end = start

    while (end < value.length && matchesJwtRunCode(value.charCodeAt(end))) end += 1

    const run = value.slice(start, end)

    if (countNonEmptySegments(run) >= JWT_MIN_SEGMENTS) {
      out += value.slice(copiedTo, start) + REDACTED
      copiedTo = end
    }

    start = value.indexOf(JWT_HEAD, end)
  }

  if (copiedTo === 0) return value

  return out + value.slice(copiedTo)
}

/** Serialized `"authorization":"…"` (JSON); the value is redacted, the key preserved. */
const AUTH_JSON = /("authorization"\s*:\s*)"[^"]*"/gi
// Serialized `authorization=…`. The terminator class must carry `;` and `'`, or the match runs PAST
// the secret and eats adjacent text; the `+` stops an empty value consuming the separator instead.
const AUTH_KV = /\b(authorization\s*=\s*)[^\s&;"']+/gi

// --- Secrets ---------------------------------------------------------------------------------------
// Key/value credentials: `x-api-key: …`, `api_key=…`, `"apiKey":"…"`, `password=…`, `"password":"…"`,
// `aws_secret_access_key=…`, `client_secret=…`. The key is kept (so the log records WHICH credential
// was present) and only the value goes. The shape mirrors `AUTH_KV`: every class is disjoint from its
// neighbour (key letters / quote / whitespace / `:=` / value), so nothing can be matched two ways.
// The value class is `AUTH_KV`'s: `;` and `'` terminate, or the match runs past the secret.
const API_KEY_KV = /\b((?:x-)?api[_-]?key["']?\s*[:=]\s*["']?)[^\s&;"']+/gi
// `pwd` is deliberately absent: `pwd: /var/task` is a working directory, not a credential.
const PASSWORD_KV = /\b((?:password|passwd)["']?\s*[:=]\s*["']?)[^\s&;"']+/gi

const SECRET_KV =
  /\b((?:aws_secret_access_key|aws_secret_key|client_secret|clientSecret|secret_key|secretKey|api_secret|apiSecret|secret)["']?\s*[:=]\s*["']?)[^\s&;"']+/gi

// An AWS secret access key is exactly 40 base64 chars; after the bare word `secret` with no `:`/`=`
// (`secret AKIA…` prose, a CLI echo) only that shape is scrubbed — the word alone must stay usable in
// messages ("secret not found"). The lookahead stands in for `\b`, which `+`/`/` do not provide.
const AWS_SECRET_BARE = /\b(secret\s{1,3})[A-Z0-9/+]{40}(?![A-Z0-9/+])/gi
// `Authorization: Token …` (and any scheme `AUTH_SCHEME` does not name) in HEADER form. The scheme
// word is kept like `AUTH_SCHEME` keeps `Bearer`; an already-scrubbed `Bearer [redacted]` re-matches
// to itself. Only the header form is new — `AUTH_JSON`/`AUTH_KV` already cover the other spellings.
const AUTH_HEADER = /\b(authorization\s*:\s*)((?:[a-z-]{1,20}\s+)?)[^\s&;"']+/gi
// `token=…`, `access_token=…`, `refreshToken: …`, `"id_token":"…"` — MEASURED passing verbatim. The
// prefix is a closed alternation, not `\w*token`: an open prefix shares its class with `token` and
// backtracks once per character of every word run. `[:=]` is required so `token ghp_…` prose and a
// bare `token` label stay out; `tokenCount=3` misses because the key must END at `token`.
const TOKEN_KV = /\b((?:access|refresh|id)?[_-]?token["']?\s*[:=]\s*["']?)[^\s&;"']+/gi
// SigV4 leaks OUTSIDE a URL (a serialized header map, an S3 presign echo); inside one `URL_ANYWHERE`
// already strips the query.
const AWS_SIGV4_KV = /\b(x-amz-(?:security-token|signature)["']?\s*[:=]\s*["']?)[^\s&;"']+/gi
// A cookie header carries `name=value; name=value`, so the `AUTH_KV` value class would stop at the
// first `;` and leave the rest in clear: the value runs to the end of the line or the closing quote.
const COOKIE_HEADER = /\b((?:set-)?cookie["']?\s*:\s*["']?)[^\r\n"']+/gi

/** Card-shaped run, digits optionally separated by a single space/dash; the Luhn check gates redaction. */
const CARD_LIKE = new RegExp(`\\b\\d(?:[- ]?\\d){${CARD_MIN_DIGITS - 1},${CARD_MAX_DIGITS - 1}}\\b`, 'g')

const scrubCardLike = (match: string): string => {
  const digits = match.replace(NON_DIGIT, '')

  return passesLuhn(digits) ? REDACTED : match
}

/** Catch a Luhn-valid card that arrives as a NUMBER (`{ pan: 4111111111111111 }`), which `scrubText` never sees. */
export const scrubNumericLeaf = (value: number): number | string => {
  if (!Number.isInteger(value) || value < 0) {
    return value
  }

  const digits = String(value)

  if (digits.length < CARD_MIN_DIGITS || digits.length > CARD_MAX_DIGITS) {
    return value
  }

  return passesLuhn(digits) ? REDACTED : value
}

/**
 * Scrub URL query/fragment + path ids, auth tokens, JWTs, key/value secrets, emails, phones,
 * labelled Israeli ids and Luhn-valid card runs from a string. Rule ORDER is load-bearing:
 * `PHONE_INTL_TRUNK` runs before the local phone rules because `00…` is the longest run and a
 * shorter rule must not eat its prefix; `AUTH_HEADER` runs after `AUTH_SCHEME` so the scheme word
 * survives; the secret rules run before `EMAIL` so a credential that contains `@` is one placeholder.
 */
export const scrubText = (value: string): string => {
  // Cut BEFORE the ~22 regex passes: their cost is linear in length, and an unbounded message or
  // stack (a serialized response, a huge validation error) is what pushed an invocation's handover
  // past the extension's ingress ceiling.
  if (value.length <= MAX_SCRUB_TEXT_LENGTH) {
    return scrubPatterns(value)
  }

  // Scrub a window a margin past the cap, THEN cut the scrubbed text and drop that margin: the window's
  // own edge may split an email or a spaced card number into a fragment no rule recognises, and that
  // fragment sits inside the dropped tail. Anything straddling the cap was whole inside the window.
  const scrubbed = scrubPatterns(value.slice(0, MAX_SCRUB_TEXT_LENGTH + TRUNCATION_MARGIN))

  return `${scrubbed.slice(0, Math.min(MAX_SCRUB_TEXT_LENGTH, scrubbed.length - TRUNCATION_MARGIN))}${TEXT_TRUNCATED_MARKER}`
}

/** The rule chain without the length cap — exported only so the linear-time storms can stay larger than the cap. */
export const scrubPatterns = (value: string): string => {
  return (
    scrubJwts(
      value
        .replace(URL_ANYWHERE, (url) => {
          return stripUrlQuery(url)
        })
        .replace(AUTH_SCHEME, `$1 ${REDACTED}`),
    )
      .replace(AUTH_JSON, `$1"${REDACTED}"`)
      .replace(AUTH_KV, `$1${REDACTED}`)
      .replace(AUTH_HEADER, `$1$2${REDACTED}`)
      .replace(TOKEN_KV, `$1${REDACTED}`)
      .replace(AWS_SIGV4_KV, `$1${REDACTED}`)
      .replace(COOKIE_HEADER, `$1${REDACTED}`)
      .replace(API_KEY_KV, `$1${REDACTED}`)
      .replace(PASSWORD_KV, `$1${REDACTED}`)
      .replace(SECRET_KV, `$1${REDACTED}`)
      .replace(AWS_SECRET_BARE, `$1${REDACTED}`)
      .replace(EMAIL, EMAIL_PLACEHOLDER)
      .replace(PHONE_INTL, PHONE_PLACEHOLDER)
      .replace(PHONE_INTL_TRUNK, PHONE_PLACEHOLDER)
      .replace(PHONE_IL_BARE, PHONE_PLACEHOLDER)
      .replace(PHONE_LOCAL, PHONE_PLACEHOLDER)
      .replace(PHONE_LOCAL_GROUPED, PHONE_PLACEHOLDER)
      .replace(PHONE_LOCAL_COMPACT, PHONE_PLACEHOLDER)
      // Runs AFTER the phone rules: a labelled 9-digit run that starts with `0` is a phone first.
      .replace(ISRAELI_ID, `$1$2${REDACTED}`)
      .replace(CARD_LIKE, scrubCardLike)
  )
}
