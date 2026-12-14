import { describe, expect, it } from 'vitest'

import { DEFAULT_CONTEXT_DENY_LIST, toDenyKeySet } from '../../shared/deny-keys.js'
import { redactContext, scrubText, stripUrlQuery } from '../redact.js'

describe('redactContext', () => {
  const personDeny = toDenyKeySet(DEFAULT_CONTEXT_DENY_LIST)

  it('returns undefined when no context is given', () => {
    expect(redactContext(undefined, personDeny)).toBeUndefined()
  })

  it('keeps keys that are not denied', () => {
    expect(redactContext({ dealType: 'RoundTrip', count: 3, ok: true }, personDeny)).toEqual({
      dealType: 'RoundTrip',
      count: 3,
      ok: true,
    })
  })

  it('denies a person key by exact name, ignoring case and separators', () => {
    expect(redactContext({ first_name: 'Dana', LastName: 'Levi', dealType: 'x' }, personDeny)).toEqual({
      first_name: '[denied]',
      LastName: '[denied]',
      dealType: 'x',
    })
  })

  it('denies a credential key by fragment even with an empty person list', () => {
    expect(redactContext({ xApiToken: 'abc', userPassword: 'p', tokenCount: 3 }, toDenyKeySet([]))).toEqual({
      xApiToken: '[denied]',
      userPassword: '[denied]',
      tokenCount: 3,
    })
  })

  it('denies a key at any depth, inside objects and arrays', () => {
    expect(redactContext({ data: { order: [{ passport: 'A1', productId: 7 }] } }, personDeny)).toEqual({
      data: { order: [{ passport: '[denied]', productId: 7 }] },
    })
  })

  it('deep-scrubs PII in the values that survive', () => {
    expect(redactContext({ note: 'contact a@b.com', people: [{ mail: 'c@d.io' }] }, personDeny)).toEqual({
      note: 'contact [email]',
      people: [{ mail: '[email]' }],
    })
  })

  it('does not loop forever on a cyclic value', () => {
    interface Cyclic {
      note: string
      self?: unknown
    }
    const cyclic: Cyclic = { note: 'a@b.com' }

    cyclic.self = cyclic

    expect(redactContext({ node: cyclic }, personDeny)).toEqual({
      node: { note: '[email]', self: '[redacted]' },
    })
  })
})

describe('stripUrlQuery', () => {
  it('removes the query string', () => {
    expect(stripUrlQuery('https://example.com/deal?token=secret&email=a@b.c')).toBe('https://example.com/deal')
  })

  it('removes the hash fragment (e.g. OAuth implicit-flow #access_token)', () => {
    expect(stripUrlQuery('https://example.com/callback#access_token=ey.secret')).toBe('https://example.com/callback')
  })

  it('removes both a query string and a hash fragment', () => {
    expect(stripUrlQuery('https://example.com/deal?a=1#access_token=ey')).toBe('https://example.com/deal')
  })

  it('returns the url unchanged when there is no query string', () => {
    expect(stripUrlQuery('https://example.com/deal')).toBe('https://example.com/deal')
  })

  it('keeps genuinely static route segments intact', () => {
    expect(stripUrlQuery('https://example.com/flights/checkout')).toBe('https://example.com/flights/checkout')
  })

  it('does not mistake the host for an identifier segment', () => {
    expect(stripUrlQuery('https://api.example.com/pay')).toBe('https://api.example.com/pay')
  })

  it('scrubs a digit-only path segment (order number)', () => {
    expect(stripUrlQuery('https://example.com/order/1234567')).toBe('https://example.com/order/:id')
  })

  it('scrubs a mixed alphanumeric identifier path segment (PNR)', () => {
    expect(stripUrlQuery('https://example.com/order/PNR12345')).toBe('https://example.com/order/:id')
  })

  it('scrubs a UUID path segment', () => {
    expect(stripUrlQuery('https://example.com/users/2b1e4c9a-1a2b-4c3d-8e9f-0a1b2c3d4e5f/profile')).toBe(
      'https://example.com/users/:id/profile',
    )
  })

  it('scrubs a long hex path segment (session id / ObjectId)', () => {
    expect(stripUrlQuery('https://example.com/s/507f1f77bcf86cd799439011')).toBe('https://example.com/s/:id')
  })

  it('scrubs an email-bearing path segment', () => {
    expect(stripUrlQuery('https://example.com/users/john@example.com/settings')).toBe(
      'https://example.com/users/:id/settings',
    )
  })

  it('scrubs identifier segments in a relative path (no scheme/host)', () => {
    expect(stripUrlQuery('/order/PNR12345/details')).toBe('/order/:id/details')
  })

  it('scrubs both a query string and an identifier path segment', () => {
    expect(stripUrlQuery('https://example.com/order/PNR12345?token=secret')).toBe('https://example.com/order/:id')
  })

  it('scrubs a 6-char GDS record locator following a booking prefix', () => {
    expect(stripUrlQuery('https://example.com/booking/A1B2C3')).toBe('https://example.com/booking/:id')
  })

  it('leaves a non-id segment after a non-PII prefix intact', () => {
    expect(stripUrlQuery('https://example.com/flights/tel-aviv')).toBe('https://example.com/flights/tel-aviv')
  })

  it('scrubs only the id segment after a PII prefix, keeping later static segments', () => {
    expect(stripUrlQuery('https://example.com/orders/12345/items')).toBe('https://example.com/orders/:id/items')
  })

  it('preserves a scheme-less host instead of scrubbing it as a path segment', () => {
    expect(stripUrlQuery('web3.example.com/flights/checkout')).toBe('web3.example.com/flights/checkout')
  })

  it('preserves a scheme-less host while still scrubbing its path id', () => {
    expect(stripUrlQuery('web3.example.com/order/A1B2C3')).toBe('web3.example.com/order/:id')
  })
})

describe('scrubText', () => {
  it('strips query/fragment from urls embedded in a message', () => {
    expect(scrubText('failed GET https://api.example.com/pay?token=secret while checking out')).toBe(
      'failed GET https://api.example.com/pay while checking out',
    )
  })

  it('strips params (and trailing line:col) from a stack-trace url, preserving the closing paren', () => {
    expect(scrubText('at f (https://example.com/assets/app.js?v=9#t=1:10:5)')).toBe(
      'at f (https://example.com/assets/app.js)',
    )
  })

  it('leaves non-url text and clean urls untouched', () => {
    expect(scrubText('plain message, see https://example.com/help')).toBe('plain message, see https://example.com/help')
  })

  it('redacts a bare email address in free text', () => {
    expect(scrubText('Payment failed for john@example.com while checking out')).toBe(
      'Payment failed for [email] while checking out',
    )
  })

  it('redacts a card-like digit run in free text', () => {
    expect(scrubText('Payment failed for john@example.com card 4111111111111111')).toBe(
      'Payment failed for [email] card [redacted]',
    )
  })

  it('scrubs PII from a URL path even when it carries no query or fragment', () => {
    expect(scrubText('failed GET https://api.example.com/users/john@example.com now')).toBe(
      'failed GET https://api.example.com/users/:id now',
    )
  })

  it('leaves a short digit run (not card-like) untouched', () => {
    expect(scrubText('retry attempt 42 failed')).toBe('retry attempt 42 failed')
  })

  it('redacts a JWT while leaving surrounding text', () => {
    expect(scrubText('auth failed for token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abc-DEF_123 now')).toBe(
      'auth failed for token [redacted] now',
    )
  })

  it('redacts a Bearer token but keeps the scheme word', () => {
    expect(scrubText('sent header Bearer abc123DEF456ghi789 upstream')).toBe('sent header Bearer [redacted] upstream')
  })

  it('redacts a Basic credential but keeps the scheme word', () => {
    expect(scrubText('used Basic dXNlcjpwYXNzd29yZA== here')).toBe('used Basic [redacted] here')
  })

  it('redacts a JSON authorization value, preserving the key', () => {
    expect(scrubText('config {"authorization":"secrettokenvalue"} loaded')).toBe(
      'config {"authorization":"[redacted]"} loaded',
    )
  })

  it('redacts an authorization query/form value, preserving the key and other params', () => {
    expect(scrubText('request /api?authorization=abc123secret&page=2 failed')).toBe(
      'request /api?authorization=[redacted]&page=2 failed',
    )
  })

  it('does NOT redact a 32-hex traceId or 16-hex spanId (debuggability preserved)', () => {
    expect(scrubText('trace 4bf92f3577b34da6a3ce929d0e0e4736 span 00f067aa0ba902b7 failed')).toBe(
      'trace 4bf92f3577b34da6a3ce929d0e0e4736 span 00f067aa0ba902b7 failed',
    )
  })

  it('redacts a space-separated PAN', () => {
    expect(scrubText('paid with 4111 1111 1111 1111 today')).toBe('paid with [redacted] today')
  })

  it('redacts a dash-separated PAN', () => {
    expect(scrubText('paid with 4111-1111-1111-1111 today')).toBe('paid with [redacted] today')
  })

  it('does NOT redact a 13-digit epoch-ms timestamp (fails Luhn)', () => {
    expect(scrubText('event at 1700000000000 dropped')).toBe('event at 1700000000000 dropped')
  })

  it('does NOT redact a 16-digit non-Luhn numeric id', () => {
    expect(scrubText('record 1234567890123456 missing')).toBe('record 1234567890123456 missing')
  })

  it('masks an international phone number in free text', () => {
    expect(scrubText('SMS to +972-54-1234567 failed')).toBe('SMS to [phone] failed')
  })

  it('masks an international phone number written with spaces and parens', () => {
    expect(scrubText('called +1 (415) 555-2671 twice')).toBe('called [phone] twice')
  })

  it('masks a local phone number with separators', () => {
    expect(scrubText('call 054-123-4567 now')).toBe('call [phone] now')
  })

  it('masks a local phone number with a single separator', () => {
    expect(scrubText('reach 054-1234567 today')).toBe('reach [phone] today')
  })

  // one shared rule, no backend copy to drift from; shared/__tests__/redact-shapes.test.ts pins the shapes
  it('masks an UNSEPARATED local phone number (the live-verified leak)', () => {
    expect(scrubText('tel 0501234567 please')).toBe('tel [phone] please')
    expect(scrubText('call 031234567 now')).toBe('call [phone] now')
    expect(scrubText('call 0501234567.')).toBe('call [phone].')
  })

  // bare digit runs have no `+` or leading-0 separator; the compact rule requires leading 0 + 8-9 digits
  it('does NOT mask a plain numeric order id', () => {
    expect(scrubText('order 1234567 shipped')).toBe('order 1234567 shipped')
    expect(scrubText('ts 1700000000000 done')).toBe('ts 1700000000000 done')
    expect(scrubText('id 012345678901 done')).toBe('id 012345678901 done')
  })

  it('does NOT mask an ISO date', () => {
    expect(scrubText('due 2024-01-15 today')).toBe('due 2024-01-15 today')
  })
})

// Regression guard for a MEASURED leak. A 4096-char cap on the four auth rules did not truncate an
// over-long credential — it made the pattern MISS, because each rule needs a terminator the cap put
// out of reach. An OIDC access token carrying group claims (Entra, Cognito) clears 4 KB routinely.
const OVER_4KB = 5000
const TOKEN = 'q'.repeat(OVER_4KB)

describe('auth redaction is not length-capped (the 4 KB token leak)', () => {
  it('redacts a Bearer credential longer than 4 KB, leaving no tail', () => {
    const scrubbed = scrubText(`Authorization: Bearer ${TOKEN}`)

    expect(scrubbed).toBe('Authorization: Bearer [redacted]')
    // A cap does not merely shorten the match: it left a 904-char tail in clear.
    expect(scrubbed).not.toContain('q')
  })

  it('redacts a Basic credential longer than 4 KB, leaving no tail', () => {
    const scrubbed = scrubText(`hdr Basic ${TOKEN} next`)

    expect(scrubbed).toBe('hdr Basic [redacted] next')
    expect(scrubbed).not.toContain('q')
  })

  it('redacts a JWT whose segments are each longer than 4 KB', () => {
    // Capped, this matched NOTHING: no `.` is reachable within 4096 chars of `eyJ`, so the whole JWT survived.
    const jwt = `eyJ${TOKEN}.${'w'.repeat(OVER_4KB)}.${'v'.repeat(OVER_4KB)}`
    const scrubbed = scrubText(`token ${jwt} end`)

    expect(scrubbed).toBe('token [redacted] end')
    expect(scrubbed).not.toContain('q')
    expect(scrubbed).not.toContain('w')
    expect(scrubbed).not.toContain('v')
  })

  it('redacts a serialized JSON authorization value longer than 4 KB', () => {
    // Capped, the closing `"` sat past the bound, so the pattern failed entirely and nothing was redacted.
    const scrubbed = scrubText(`{"authorization":"${TOKEN}"}`)

    expect(scrubbed).toBe('{"authorization":"[redacted]"}')
    expect(scrubbed).not.toContain('q')
  })

  it('redacts an authorization key/value pair longer than 4 KB, keeping the other params', () => {
    const scrubbed = scrubText(`authorization=${TOKEN}&next=1`)

    expect(scrubbed).toBe('authorization=[redacted]&next=1')
    expect(scrubbed).not.toContain('q')
  })
})
