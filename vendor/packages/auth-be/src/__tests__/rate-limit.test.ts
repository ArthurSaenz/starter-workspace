import { describe, expect, it } from 'vitest'

import { assertRateLimits, ipBucket, resolveRateLimits } from '../rate-limit.js'

const DEFAULTS = { perEmail: 5, perIp: 20, perIpVerify: 30, perIpRefresh: 60, windowSec: 3600, keyPrefix: 'magic' }

describe('resolveRateLimits', () => {
  it.each([
    ['no overrides', undefined, DEFAULTS],
    ['an empty object', {}, DEFAULTS],
    ['one override', { perIp: 3 }, { ...DEFAULTS, perIp: 3 }],
    ['a zero', { perEmail: 0 }, { ...DEFAULTS, perEmail: 0 }],
    ['a prefix', { keyPrefix: 'bo' }, { ...DEFAULTS, keyPrefix: 'bo' }],
  ])('%s', (_label, overrides, expected) => {
    expect(resolveRateLimits(overrides)).toEqual(expected)
  })

  it('keeps the default for an explicit undefined', () => {
    expect(resolveRateLimits({ windowSec: undefined } as unknown as { windowSec: number }).windowSec).toBe(3600)
  })
})

describe('assertRateLimits', () => {
  it.each(['perEmail', 'windowSec', 'keyPrefix'])('accepts a null %s, which resolves to the default', (name) => {
    const overrides = { [name]: null } as unknown as Record<string, number>

    expect(() => {
      assertRateLimits(overrides)
    }).not.toThrow()

    expect(resolveRateLimits(overrides)).toEqual(DEFAULTS)
  })
})

/* eslint-disable sonarjs/no-hardcoded-ip -- the addresses are the input under test */
describe('ipBucket', () => {
  it.each([
    ['a missing address', undefined, 'unknown'],
    ['an empty address', '', 'unknown'],
    ['an IPv4 address', '203.0.113.7', '203.0.113.7'],
    ['text that is no address', 'not-an-ip', 'not-an-ip'],
    ['an IPv4 address mapped in dots', '::ffff:1.2.3.4', '1.2.3.4'],
    ['an IPv4 address mapped in hex', '::FFFF:102:304', '1.2.3.4'],
    ['the loopback address', '::1', '0:0:0:0::/64'],
    ['zeros inside the /64 prefix', '2001::4:5:6:7:8', '2001:0:0:4::/64'],
    ['an address that ends in zeros', '2001:db8::', '2001:db8:0:0::/64'],
  ])('reads %s', (_label, address, bucket) => {
    expect(ipBucket(address)).toBe(bucket)
  })

  it.each([
    ['another address of the /64', '2001:db8:1:2:ffff:ffff:ffff:ffff'],
    ['the long spelling', '2001:0db8:0001:0002:0000:0000:0000:0001'],
    ['upper case', '2001:DB8:1:2::1'],
    ['brackets', '[2001:db8:1:2::1]'],
    ['brackets and a port', '[2001:db8:1:2:3:4:5:6]:443'],
    ['a zone id', '2001:db8:1:2::1%eth0'],
  ])('gives %s the same budget', (_label, address) => {
    expect(ipBucket(address)).toBe(ipBucket('2001:db8:1:2::1'))
  })

  it('gives the next /64 its own budget', () => {
    expect(ipBucket('2001:db8:1:3::1')).not.toBe(ipBucket('2001:db8:1:2::1'))
  })
})
