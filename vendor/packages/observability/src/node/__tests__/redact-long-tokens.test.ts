import { describe, expect, it } from 'vitest'

import { scrubText } from '../redact.js'

// Regression guard for a MEASURED leak. A 4096-char cap on the four auth rules did not truncate an
// over-long credential — it made the pattern MISS, because each rule needs a terminator the cap put
// out of reach. An OIDC access token carrying group claims (Entra, Cognito) clears 4 KB routinely, so
// a handler logging a serialised authorization header wrote the whole token to the lake for 180 days.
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
