import { describe, expect, it } from 'vitest'

import {
  buildAccessCookie,
  buildClearCookies,
  buildRefreshCookie,
  extractAccessToken,
  extractRefreshToken,
  parseCookieHeader,
  resolveCookieOptions,
} from '../cookies.js'

describe('resolveCookieOptions', () => {
  it('defaults every name and path', () => {
    expect(resolveCookieOptions()).toEqual({
      accessName: '__Host-access_token',
      refreshName: '__Secure-refresh_token',
      accessPath: '/',
      refreshPath: '/api/v1/auth',
    })
  })

  it('keeps the defaults a partial override leaves out', () => {
    expect(resolveCookieOptions({ refreshPath: '/auth' })).toMatchObject({
      refreshName: '__Secure-refresh_token',
      refreshPath: '/auth',
    })
  })

  it.each([
    ['access', { accessPath: '/api' }],
    ['refresh', { refreshName: '__Host-refresh' }],
    ['lower-case', { accessName: '__host-a', accessPath: '/api' }],
  ])('refuses a __Host- %s cookie on a narrower path, which the browser would silently drop', (_label, options) => {
    expect(() => {
      return resolveCookieOptions(options)
    }).toThrow('needs the path "/"')
  })

  it('takes a __Host- refresh cookie on the whole host', () => {
    expect(resolveCookieOptions({ refreshName: '__Host-refresh', refreshPath: '/' }).refreshPath).toBe('/')
  })
})

describe('building cookies', () => {
  const cookies = resolveCookieOptions({ accessName: 'sid', refreshName: 'rid', refreshPath: '/auth' })

  it('sets HttpOnly, Secure and SameSite=Lax with the lifetime as Max-Age', () => {
    expect(buildAccessCookie(cookies, 'a.b.c', 900)).toBe(
      'sid=a.b.c; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=900',
    )

    expect(buildRefreshCookie(cookies, 'r.e.f', 60)).toBe(
      'rid=r.e.f; HttpOnly; Secure; SameSite=Lax; Path=/auth; Max-Age=60',
    )
  })

  it('clears both on their own paths', () => {
    expect(buildClearCookies(cookies)).toEqual([
      'sid=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0',
      'rid=; HttpOnly; Secure; SameSite=Lax; Path=/auth; Max-Age=0',
    ])
  })
})

describe('parseCookieHeader', () => {
  it.each(['\u2000', '\u00A0', '\uFEFF'])('does not take a planted %j-prefixed name for the real one', (space) => {
    const cookie = `__Host-access_token=real; ${space}__Host-access_token=planted`

    expect(extractAccessToken({ cookie })).toBe('real')
  })

  it.each<[string | undefined, Record<string, string>]>([
    [undefined, {}],
    ['', {}],
    ['a=1; b=two', { a: '1', b: 'two' }],
    ['a=x=y', { a: 'x=y' }],
    ['a=%20b', { a: ' b' }],
    ['flag; a=1', { a: '1' }],
    ['=orphan; a=1', { a: '1' }],
    ['bad=%E0%A4%A; a=1', { a: '1' }],
  ])('%j → %j', (header, expected) => {
    expect(parseCookieHeader(header)).toEqual(expected)
  })
})

describe('extracting tokens', () => {
  it('prefers the access cookie over a bearer header', () => {
    expect(extractAccessToken({ cookie: '__Host-access_token=fromCookie', authorization: 'Bearer fromHeader' })).toBe(
      'fromCookie',
    )

    expect(extractAccessToken({ Authorization: 'Bearer fromHeader' })).toBe('fromHeader')
  })

  it.each([
    ['no headers', undefined],
    ['an empty bearer', { authorization: 'Bearer ' }],
    ['another scheme', { authorization: 'Basic abc' }],
    ['an empty cookie', { cookie: '__Host-access_token=' }],
  ])('finds no access token in %s', (_label, headers) => {
    expect(extractAccessToken(headers)).toBeNull()
  })

  it('reads the refresh token from its cookie only', () => {
    expect(extractRefreshToken({ cookie: '__Secure-refresh_token=r1' })).toBe('r1')
    expect(extractRefreshToken({ cookie: 'rid=r2' }, 'rid')).toBe('r2')
    expect(extractRefreshToken({ authorization: 'Bearer r3' })).toBeNull()
  })
})
