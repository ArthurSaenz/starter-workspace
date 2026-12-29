import { describe, expect, it } from 'vitest'

import { checkRequestOrigin, checkTokenFromCookie } from '../request-origin.js'

const ADMIN = 'https://admin.example.com'

const check = (
  headers: Record<string, string>,
  extra: { allowLocalhost?: boolean; trustedOrigins?: string[] } = {},
) => {
  return checkRequestOrigin({ headers, trustedOrigins: [ADMIN], ...extra })
}

describe('checkRequestOrigin', () => {
  it('allows a request with neither Origin nor Sec-Fetch-Site', () => {
    expect(check({})).toBe('ok')
  })

  it('allows a trusted origin, whatever the case, spaces and trailing slashes', () => {
    expect(check({ Origin: ' https://ADMIN.example.com// ' })).toBe('ok')
    expect(check({ origin: ADMIN, 'sec-fetch-site': ' Same-Origin ' })).toBe('ok')
    expect(check({ Origin: ADMIN }, { trustedOrigins: ['https://other.example.com', `${ADMIN}/`] })).toBe('ok')
  })

  it('allows Sec-Fetch-Site none', () => {
    expect(check({ 'Sec-Fetch-Site': 'none' })).toBe('ok')
  })

  it.each(['same-site', 'cross-site', 'SAME-SITE', ''])(
    'refuses Sec-Fetch-Site "%s", trusted Origin or not',
    (site) => {
      expect(check({ 'Sec-Fetch-Site': site, Origin: ADMIN })).toBe('cross_site')
    },
  )

  it.each(['https://www.example.com', 'https://evil.example', 'null', '', `${ADMIN}.evil.example`])(
    'refuses Origin "%s"',
    (origin) => {
      expect(check({ Origin: origin })).toBe('bad_origin')
    },
  )

  it.each([
    ['an empty list', []],
    ['an unset env var', ['']],
  ])('fails closed on %s', (_name, trustedOrigins) => {
    expect(check({ Origin: ADMIN }, { trustedOrigins })).toBe('bad_origin')
    expect(check({ Origin: '' }, { trustedOrigins })).toBe('bad_origin')
  })

  it.each(['https://release.admin.localhost', 'http://localhost:3000'])('accepts %s only for local dev', (origin) => {
    expect(check({ Origin: origin })).toBe('bad_origin')
    expect(check({ Origin: origin }, { allowLocalhost: true })).toBe('ok')
  })

  it.each(['https://localhost.evil.example', 'https://evil-localhost', 'ftp://localhost', 'localhost', 'null'])(
    'refuses %s even for local dev',
    (origin) => {
      expect(check({ Origin: origin }, { allowLocalhost: true })).toBe('bad_origin')
    },
  )
})

describe('checkTokenFromCookie', () => {
  it('is true only for a non-empty session cookie', () => {
    expect(checkTokenFromCookie({ Cookie: 'a=1; session=t' }, 'session')).toBe(true)
    expect(checkTokenFromCookie({ Cookie: 'a=1; session=' }, 'session')).toBe(false)
    expect(checkTokenFromCookie({ Cookie: 'a=1' }, 'session')).toBe(false)
    expect(checkTokenFromCookie(undefined, 'session')).toBe(false)
  })
})
