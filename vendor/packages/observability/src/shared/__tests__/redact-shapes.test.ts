import { describe, expect, it } from 'vitest'

import { scrubText } from '../redact.js'

/** An OIDC access token with group claims routinely clears 4 KB — the realistic shape, not an adversarial one. */
const LONG_TOKEN = 'q'.repeat(5000)
/** A SHORT run of the filler, never the whole token: a length cap leaves a TAIL in clear that `.includes(whole)` would score as a pass. */
const LONG_TOKEN_MARKER = 'q'.repeat(100)

/** [input, secret that must not survive] */
const MUST_REDACT: [string, string][] = [
  ['contact jane.doe@example.com about it', 'jane.doe@example.com'],
  ['call 054-123-4567 now', '054-123-4567'],
  ['call 0501234567 now', '0501234567'],
  ['call +972-54-1234567 now', '+972-54-1234567'],
  ['call 00972501234567 now', '00972501234567'],
  ['paid with 4111111111111111 today', '4111111111111111'],
  ['paid with 4111 1111 1111 1111 today', '4111 1111 1111 1111'],
  ['paid with 4111-1111-1111-1111 today', '4111-1111-1111-1111'],
  ['Authorization: Bearer abc.def.ghi', 'abc.def.ghi'],
  ['tok eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123'],
  ['https://example.com/checkout?token=SUPERSECRET&email=a@b.com', 'SUPERSECRET'],
  // a 4096-char cap was MEASURED to leak: JSON/JWT terminators out of reach (whole token), Bearer/Basic/authorization= prefix-only (tail)
  [`Authorization: Bearer ${LONG_TOKEN}`, LONG_TOKEN_MARKER],
  [`hdr Basic ${LONG_TOKEN} next`, LONG_TOKEN_MARKER],
  [`tok eyJ${LONG_TOKEN}.${LONG_TOKEN}.${LONG_TOKEN} end`, LONG_TOKEN_MARKER],
  [`{"authorization":"${LONG_TOKEN}"}`, LONG_TOKEN_MARKER],
  [`authorization=${LONG_TOKEN}&next=1`, LONG_TOKEN_MARKER],
  ['{"password":"hunter2"}', 'hunter2'],
]

/** Non-PII that must come back byte-identical. */
const MUST_SURVIVE = [
  'ts 1700000000000 done',
  'order 12345 done',
  'trace 811def464472a290989c181160649689',
  'span 00f067aa0ba902b7',
  'due 2026-01-15 today',
  'plain text with nothing sensitive',
  // filesystem path: never reached by the http(s)-only URL rule
  'at Object.<anonymous> (/app/node_modules/some-lib/dist/index.js:44:11)',
  // the mixed-alnum rule used to eat every frame's filename/line/column
  'at Ye (https://www.example.com/assets/entry.a1b2c3d4.js:12:3456)',
  'at http://localhost:3000/src/pages/index.page.tsx:44:11',
  // 12 digits, outside PHONE_LOCAL_COMPACT's 9-10 digit bound
  'id 012345678901 done',
  // E.164 has no country code 0; PHONE_INTL requires [1-9] after `+` since 2026-09-08
  '+0.0000001',
]

/** Measured gaps with the fix named. Asserted to STILL leak/corrupt so a fixed rule retires its row loudly. */
const KNOWN_LEAKS: [string, string, string][] = [
  ['call 4155552671 now', '4155552671', 'US phone without country code — all PHONE_* rules anchor on +/00/leading-0'],
  ['call 415-555-2671 now', '415-555-2671', 'same rule family'],
  ['ssn 078-05-1120 on file', '078-05-1120', 'no national-ID rule'],
  ['key AKIAIOSFODNN7EXAMPLE used', 'AKIAIOSFODNN7EXAMPLE', 'no secrets ruleset'],
  [
    'token ghp_16C7e42F292c6912E7710c838347Ae178B4a',
    'ghp_16C7e42F292c6912E7710c838347Ae178B4a',
    'TOKEN_KV needs a `:`/`=` after the key; prose `token …` is not a KV',
  ],
]

const KNOWN_CORRUPTIONS: [string, string][] = [
  ['{"_id":"0123456789"}', 'PHONE_LOCAL_COMPACT masks any 9-10 digit run starting with 0'],
  ['Basic auth required', 'AUTH_SCHEME matches the literal word "Basic" regardless of what follows'],
]

describe('scrubText absolute shapes', () => {
  it.each(MUST_REDACT)('redacts %j', (input, secret) => {
    expect(scrubText(input)).not.toContain(secret)
  })

  it.each(MUST_SURVIVE)('leaves %j byte-identical', (input) => {
    expect(scrubText(input)).toBe(input)
  })

  it.each(KNOWN_LEAKS)('still leaks %j (%s) — delete this row once fixed', (input, secret) => {
    expect(scrubText(input)).toContain(secret)
  })

  it.each(KNOWN_CORRUPTIONS)('still corrupts %j — delete this row once fixed', (input) => {
    expect(scrubText(input)).not.toBe(input)
  })
})
