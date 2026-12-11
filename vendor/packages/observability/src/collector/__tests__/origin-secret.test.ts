import { describe, expect, it } from 'vitest'

import { isOriginSecretValid } from '../origin-secret.js'

const CURRENT = 'current-origin-secret'
const PREVIOUS = 'previous-origin-secret'

describe('isOriginSecretValid', () => {
  it('accepts the current secret', () => {
    expect(isOriginSecretValid(CURRENT, [CURRENT, PREVIOUS])).toBe(true)
  })

  it('accepts the previous secret during a rotation', () => {
    expect(isOriginSecretValid(PREVIOUS, [CURRENT, PREVIOUS])).toBe(true)
  })

  it.each([
    ['a wrong secret of the same length', 'x'.repeat(CURRENT.length)],
    ['a secret of a different length', `${CURRENT}x`],
    ['a prefix of the secret', CURRENT.slice(0, -1)],
    ['a different casing', CURRENT.toUpperCase()],
    ['an empty string', ''],
    ['undefined', undefined],
    ['a non-string', [CURRENT]],
  ])('rejects %s', (_label, received) => {
    expect(isOriginSecretValid(received, [CURRENT, PREVIOUS])).toBe(false)
  })

  it('rejects everything when no secret is configured', () => {
    expect(isOriginSecretValid(CURRENT, [])).toBe(false)
  })

  // an unset env var often arrives as '' — it must not turn an empty header into a match
  it('never matches an empty configured secret', () => {
    expect(isOriginSecretValid('', [''])).toBe(false)
    expect(isOriginSecretValid(CURRENT, ['', CURRENT])).toBe(true)
  })
})
