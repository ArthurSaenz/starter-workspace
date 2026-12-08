import { describe, expect, it } from 'vitest'

import { REDACTED, scrubText } from '../redact.js'

// C-D5: measured through `dist/node/redact.js` with 32 adversarial inputs — 10 leaked. These are
// the ten, plus the shapes that must keep surviving next to them.

// Built from parts: a literal payment-provider key shape trips the host's secret scanning on push.
const PROVIDER_SHAPED_KEY = ['sk', 'live', '4eC39HqLyjWDarjtT1zdp7dc'].join('_')

describe('secrets family (there was none: every one of these passed verbatim)', () => {
  it.each([
    [`x-api-key: ${PROVIDER_SHAPED_KEY}`, PROVIDER_SHAPED_KEY],
    ['X-Api-Key=abc123def', 'abc123def'],
    ['{"apiKey":"abc123def"}', 'abc123def'],
    ['api_key=abc123def&next=1', 'abc123def'],
    ['password=hunter2', 'hunter2'],
    ['{"password": "hunter2"}', 'hunter2'],
    ['passwd: hunter2; user: x', 'hunter2'],
    ['Authorization: Token 9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b', '9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b'],
    ['aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCyEXAMPLEKEY', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCyEXAMPLEKEY'],
    ['AWS_SECRET_ACCESS_KEY: wJalrXUtnFEMI/K7MDENG/bPxRfiCyEXAMPLEKEY', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCyEXAMPLEKEY'],
    ['{"client_secret":"s3cr3t-value"}', 's3cr3t-value'],
    ['secret wJalrXUtnFEMI/K7MDENG/bPxRfiCyEXAMPLEKEY', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCyEXAMPLEKEY'],
  ])('redacts the credential in %j', (input, secret) => {
    const out = scrubText(input)

    expect(out).not.toContain(secret)
    expect(out).toContain(REDACTED)
  })

  it('keeps the key and the scheme word, so the record still says WHICH credential was present', () => {
    expect(scrubText('x-api-key: abc123')).toBe(`x-api-key: ${REDACTED}`)
    expect(scrubText('password=hunter2&next=1')).toBe(`password=${REDACTED}&next=1`)
    expect(scrubText('Authorization: Token abc123')).toBe(`Authorization: Token ${REDACTED}`)
    expect(scrubText('{"password":"hunter2"}')).toBe(`{"password":"${REDACTED}"}`)
  })

  it('covers the camelCase spellings a JSON body uses', () => {
    expect(scrubText('{"clientSecret":"abc123","secretKey":"def456"}')).toBe(
      `{"clientSecret":"${REDACTED}","secretKey":"${REDACTED}"}`,
    )
  })

  it('leaves a working directory alone (`pwd` is not a credential label)', () => {
    expect(scrubText('pwd: /var/task')).toBe('pwd: /var/task')
  })

  it('leaves an already-scrubbed Bearer header alone (AUTH_HEADER re-matches to itself)', () => {
    expect(scrubText('Authorization: Bearer abc.def.ghi')).toBe(`Authorization: Bearer ${REDACTED}`)
  })

  it('does not treat the bare word `secret` as a credential label', () => {
    expect(scrubText('secret not found in Secrets Manager')).toBe('secret not found in Secrets Manager')
    expect(scrubText('secret rotated 2026-01-15')).toBe('secret rotated 2026-01-15')
  })
})

// Second sweep, 2026-09-14: every row below passed `scrubText` UNCHANGED.
describe('token, cookie and SigV4 key/values (there was no rule: every one of these passed verbatim)', () => {
  it.each([
    ['token=abc123', `token=${REDACTED}`],
    ['access_token=abc', `access_token=${REDACTED}`],
    ['refreshToken: xyz', `refreshToken: ${REDACTED}`],
    ['{"token":"abcdef"}', `{"token":"${REDACTED}"}`],
    ['{"id_token": "abcdef", "x": 1}', `{"id_token": "${REDACTED}", "x": 1}`],
    ['x-auth-token: abc', `x-auth-token: ${REDACTED}`],
    ['cookie: session=abc', `cookie: ${REDACTED}`],
    ['set-cookie: sid=1', `set-cookie: ${REDACTED}`],
    ['Set-Cookie: sid=1; Path=/; HttpOnly', `Set-Cookie: ${REDACTED}`],
    ['{"cookie":"a=b; c=d","host":"x"}', `{"cookie":"${REDACTED}","host":"x"}`],
    ['x-amz-security-token=abc', `x-amz-security-token=${REDACTED}`],
    ['X-Amz-Signature=abc', `X-Amz-Signature=${REDACTED}`],
    ['x-amz-signature: abc', `x-amz-signature: ${REDACTED}`],
  ])('%j → %j', (input, expected) => {
    expect(scrubText(input)).toBe(expected)
  })

  it('a token whose value is a JWT is one placeholder, not two', () => {
    expect(scrubText('access_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123')).toBe(`access_token=${REDACTED}`)
  })

  it('the key must END at `token`: a count is not a credential', () => {
    expect(scrubText('tokenCount=3')).toBe('tokenCount=3')
    expect(scrubText('{"tokens":3}')).toBe('{"tokens":3}')
  })

  it('a cookie header value keeps every pair out, not just the first', () => {
    expect(scrubText('cookie: a=b; session=SECRET; c=d')).not.toContain('SECRET')
  })
})

describe('the `00` international trunk tolerates separators like `+` does', () => {
  it.each(['0097250 123 4567', '00972-50-123-4567', '00972 (50) 1234567', '00972501234567'])('masks %j', (phone) => {
    expect(scrubText(`call ${phone} now`)).toBe('call [phone] now')
  })

  it('the country code must follow `00` directly, as it must follow `+`: a clock or a span id is not a phone', () => {
    expect(scrubText('at 00:30 today')).toBe('at 00:30 today')
    expect(scrubText('at 00 30 today')).toBe('at 00 30 today')
    expect(scrubText('span 00f067aa0ba902b7')).toBe('span 00f067aa0ba902b7')
  })
})

describe('the shapes that were already covered keep their exact output next to the new rules', () => {
  it.each([
    ['0501234567', '[phone]'],
    ['+972 (50) 1234567', '[phone]'],
    ['4111111111111111', REDACTED],
    ['a.b@c.co.il', '[email]'],
    ['password=abc', `password=${REDACTED}`],
    ['x-api-key: k1', `x-api-key: ${REDACTED}`],
    ['Bearer abc.def.ghi', `Bearer ${REDACTED}`],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123', REDACTED],
    // no `\b` on the JWT rule: this leaked with one
    ['xeyJhbGciOi.eyJzdWIi.SflK', `x${REDACTED}`],
  ])('%j → %j', (input, expected) => {
    expect(scrubText(input)).toBe(expected)
  })

  it('leaves a run headed by `eyJ` alone when it is not three segments', () => {
    expect(scrubText('key eyJabc done')).toBe('key eyJabc done')
    expect(scrubText('key eyJabc.def done')).toBe('key eyJabc.def done')
  })

  it('redacts the whole `[\\w.-]` run, so a fourth segment never survives as a tail', () => {
    expect(scrubText('t eyJa.b.c.d e')).toBe(`t ${REDACTED} e`)
  })
})

describe('phone spellings that leaked', () => {
  it.each(['050/123/4567', '050–123–4567', '050—123—4567', '05 0123 4567', '972501234567'])('masks %j', (phone) => {
    expect(scrubText(`call ${phone} now`)).toBe('call [phone] now')
  })

  it('still masks the previously covered spellings', () => {
    for (const phone of [
      '050-123-4567',
      '050 123 4567',
      '(050) 123-4567',
      '050.123.4567',
      '0501234567',
      '+972501234567',
    ]) {
      const out = scrubText(`call ${phone} now`)

      expect(out).toContain('[phone]')
      expect(out).not.toContain('4567')
    }
  })
})

describe('labelled Israeli id (9 digits)', () => {
  it.each([
    'id number 123456789',
    'ID Number: 123456789',
    'national id=123456789',
    'tz 123456789',
    'ת.ז 123456789',
    'ת"ז: 123456789',
    'תז 123456789',
  ])('redacts %j', (input) => {
    expect(scrubText(input)).not.toContain('123456789')
    expect(scrubText(input)).toContain(REDACTED)
  })

  it('needs the label: a bare 9-digit run is an order number', () => {
    expect(scrubText('order 123456789 done')).toBe('order 123456789 done')
  })

  it('a bare `id` label is an order id, not a person', () => {
    expect(scrubText('order id: 123456789')).toBe('order id: 123456789')
  })

  it('does not reach a 12-digit run after the label (MUST_SURVIVE control) nor an `_id` key', () => {
    expect(scrubText('id number 012345678901 done')).toBe('id number 012345678901 done')
    expect(scrubText('{"_id":"12345678"}')).toBe('{"_id":"12345678"}')
  })
})

describe('the shapes next to the new rules keep surviving', () => {
  it.each([
    'ts 1700000000000 done',
    'order 12345 done',
    'trace 811def464472a290989c181160649689',
    'span 00f067aa0ba902b7',
    'due 2026-01-15 today',
    'plain text with nothing sensitive',
    'at Object.<anonymous> (/app/node_modules/some-lib/dist/index.js:44:11)',
    'at Ye (https://www.example.com/assets/entry.a1b2c3d4.js:12:3456)',
    'eventId 0f8fad5b-d9cb-469f-a165-70867728950e',
    'shipped on 01/02/2026 at 10:30',
    '+0.0000001',
  ])('%j survives', (input) => {
    expect(scrubText(input)).toBe(input)
  })
})

describe('linear time on hostile inputs aimed at the new rules', () => {
  const MEGABYTE = 1024 * 1024
  // A backtracking rule takes SECONDS to minutes on 1 MB; the whole file runs in ~0.3 s alone, but
  // under a full turbo `qa` (148 parallel tasks) one case measured 417 ms — the budget guards the
  // regex class, not the box.
  const BUDGET_MS = 2000

  it.each([
    ['api key with no terminator', `x-api-key: ${'a'.repeat(MEGABYTE)}`],
    ['password label repeated', 'password= '.repeat(MEGABYTE / 10)],
    ['secret label then near-miss base64', `secret ${'A'.repeat(39)} `.repeat(MEGABYTE / 47)],
    ['authorization header with a long scheme word', `Authorization: ${'a'.repeat(MEGABYTE)}`],
    ['id label then 8-digit near-misses', 'id 12345678 '.repeat(MEGABYTE / 12)],
    ['972 prefix then a digit wall', `972${'9'.repeat(MEGABYTE)}`],
    ['grouped phone near-misses', '05 0123 456 '.repeat(MEGABYTE / 12)],
  ])('%s: 1 MB scrubs inside the budget', (_label, input) => {
    const started = performance.now()

    scrubText(input)

    expect(performance.now() - started).toBeLessThan(BUDGET_MS)
  })
})
