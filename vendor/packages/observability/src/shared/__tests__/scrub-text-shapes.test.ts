import { describe, expect, it } from 'vitest'

import { scrubText } from '../redact.js'

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'

const SPAN_ID = '00f067aa0ba902b7'

describe('scrubText shapes', () => {
  it('scrubText strips URL query strings AND fragments', () => {
    expect(scrubText('see https://x.io/p?token=abc#frag=1 end')).toBe('see https://x.io/p end')
  })

  it('scrubText redacts email addresses', () => {
    expect(scrubText('contact jane.doe@example.com now')).toBe('contact [email] now')
  })

  it('scrubText redacts international and local phone numbers', () => {
    expect(scrubText('call +972-54-1234567 now')).toBe('call [phone] now')
    expect(scrubText('call 054-123-4567 now')).toBe('call [phone] now')
    expect(scrubText('call +1 (415) 555-2671 now')).toBe('call [phone] now')
  })

  // `+0` is not a country code in E.164, so a signed decimal must survive the intl phone rule. This
  // over-redaction was MEASURED against the shipped module: `+0.0000001` came back as `[phone]`.
  it('scrubText leaves signed decimals alone — `+0` is not an E.164 country code', () => {
    expect(scrubText('+0.0000001')).toBe('+0.0000001')
    expect(scrubText('delta was +0.0000001 over budget')).toBe('delta was +0.0000001 over budget')
    // negative control: a real `+<1-9>` number in the same shape MUST still be masked
    expect(scrubText('call +9720000001 now')).toBe('call [phone] now')
  })

  // the separator-requiring PHONE_LOCAL rule structurally cannot match an unseparated national number
  it('scrubText redacts UNSEPARATED local phone numbers (the live-verified leak)', () => {
    expect(scrubText('probe failure for user tel 0501234567')).toBe('probe failure for user tel [phone]')
    expect(scrubText('call 031234567 now')).toBe('call [phone] now')
    expect(scrubText('call 0722222222 now')).toBe('call [phone] now')
    expect(scrubText('call 0501234567.')).toBe('call [phone].')
  })

  // the old URL rule only fired when a `?`/`#` was present; a bare identifier URL survived scrubbing
  it('scrubText masks identifier path segments in URLs with NO query string (web parity)', () => {
    expect(scrubText('fail at https://example.com/order/PNR12345')).toBe('fail at https://example.com/order/:id')
    expect(scrubText('fail at https://example.com/order/PNR12345?t=1')).toBe('fail at https://example.com/order/:id')
    expect(scrubText('see https://example.com/ ok')).toBe('see https://example.com/ ok')
  })

  it('scrubText leaves epoch-ms ids and 32-hex traceIds untouched by phone rules', () => {
    expect(scrubText('ts 1753305600000 done')).toBe('ts 1753305600000 done')
    expect(scrubText(`trace ${TRACE_ID}`)).toBe(`trace ${TRACE_ID}`)
  })

  // the compact rule is bounded to a leading 0 + 8-9 digits; epoch-ms and PANs start non-zero
  it('pHONE_LOCAL_COMPACT does not swallow epochs, PANs, spanIds or short ids', () => {
    expect(scrubText('ts 1700000000000 done')).toBe('ts 1700000000000 done')
    expect(scrubText('order 12345 done')).toBe('order 12345 done')
    expect(scrubText('span 00f067aa0ba902b7')).toBe('span 00f067aa0ba902b7')
    expect(scrubText('id 012345678901 done')).toBe('id 012345678901 done')
  })

  it('scrubText redacts card-like digit runs (13-19 digits)', () => {
    expect(scrubText('card 4111111111111111 ok')).toBe('card [redacted] ok')
    expect(scrubText('order 12345')).toBe('order 12345')
  })

  it('scrubText redacts space- and dash-separated card numbers (Luhn-valid)', () => {
    expect(scrubText('paid with 4111 1111 1111 1111 today')).toBe('paid with [redacted] today')
    expect(scrubText('paid with 4111-1111-1111-1111 today')).toBe('paid with [redacted] today')
  })

  it('scrubText leaves non-Luhn numeric ids and epoch-ms timestamps untouched', () => {
    expect(scrubText('ts 1700000000000 done')).toBe('ts 1700000000000 done')
    expect(scrubText('id 1111111111111111 done')).toBe('id 1111111111111111 done')
  })

  it('scrubText redacts JWTs but keeps surrounding text', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'

    expect(scrubText(`token ${jwt} end`)).toBe('token [redacted] end')
  })

  it('scrubText scrubs Bearer/Basic tokens while KEEPING the scheme word', () => {
    expect(scrubText('Authorization: Bearer abc123.def_456-ghi')).toBe('Authorization: Bearer [redacted]')
    expect(scrubText('hdr Basic dXNlcjpwYXNz next')).toBe('hdr Basic [redacted] next')
  })

  it('scrubText scrubs serialized authorization key/value pairs (case-insensitive)', () => {
    expect(scrubText('{"authorization":"secret-abc123"}')).toBe('{"authorization":"[redacted]"}')
    expect(scrubText('{"Authorization":"secret-abc123"}')).toBe('{"Authorization":"[redacted]"}')
    expect(scrubText('authorization=xyz789&next=1')).toBe('authorization=[redacted]&next=1')
  })

  it('scrubText does NOT touch traceIds, spanIds, UUIDs, or file paths (debuggability)', () => {
    expect(scrubText(`trace ${TRACE_ID}`)).toBe(`trace ${TRACE_ID}`)
    expect(scrubText(`span ${SPAN_ID}`)).toBe(`span ${SPAN_ID}`)

    expect(scrubText('id 550e8400-e29b-41d4-a716-446655440000 done')).toBe(
      'id 550e8400-e29b-41d4-a716-446655440000 done',
    )

    expect(scrubText('at handler /var/task/src/index.js:42:13')).toBe('at handler /var/task/src/index.js:42:13')
  })
})
