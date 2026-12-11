import { describe, expect, it } from 'vitest'

import { getViewerIp } from '../viewer-ip.js'

const HEADER = 'cloudfront-viewer-address'

describe('getViewerIp', () => {
  it.each([
    ['IPv4 with port', '198.51.100.10:46532', '198.51.100.10'],
    ['compressed IPv6 with port', '2001:db8::7:46532', '2001:db8::7'],
    // eslint-disable-next-line sonarjs/no-hardcoded-ip -- the RFC 3849 documentation prefix, spelled out
    ['full IPv6 with port', '2001:0db8:0000:0000:0000:0000:0000:0007:46532', '2001:0db8:0000:0000:0000:0000:0000:0007'],
    ['bracketed IPv6 with port', '[2001:db8::7]:46532', '2001:db8::7'],
    ['IPv4 without port', '198.51.100.10', '198.51.100.10'],
    ['surrounding whitespace', ' 198.51.100.10:46532 ', '198.51.100.10'],
  ])('reads the %s form', (_label, value, expected) => {
    expect(getViewerIp({ [HEADER]: value })).toBe(expected)
  })

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['not an IP', 'example.com:443'],
    ['a port only', ':46532'],
    ['not a string', ['198.51.100.10:1']],
  ])('returns undefined when the header is %s', (_label, value) => {
    expect(getViewerIp({ [HEADER]: value })).toBeUndefined()
  })

  it('never falls back to another header', () => {
    expect(getViewerIp({ 'x-forwarded-for': '198.51.100.10' })).toBeUndefined()
  })
})
