import { describe, expect, it } from 'vitest'

import { normalizeSecFetchMode, normalizeSecFetchSite } from '../sec-fetch.js'

describe('normalizeSecFetchMode', () => {
  it.each(['cors', 'no-cors', 'navigate', 'same-origin', 'websocket'])('keeps %s', (mode) => {
    expect(normalizeSecFetchMode(mode)).toBe(mode)
  })

  it.each(['', 'NO-CORS', 'webtransport', 'x'.repeat(300)])('maps %s to other', (mode) => {
    expect(normalizeSecFetchMode(mode)).toBe('other')
  })

  it('maps a missing header to absent', () => {
    expect(normalizeSecFetchMode(undefined)).toBe('absent')
  })
})

describe('normalizeSecFetchSite', () => {
  it.each(['same-origin', 'same-site', 'cross-site', 'none'])('keeps %s', (site) => {
    expect(normalizeSecFetchSite(site)).toBe(site)
  })

  it.each(['', 'Cross-Site', 'cors', 'absent'])('maps %s to other', (site) => {
    expect(normalizeSecFetchSite(site)).toBe('other')
  })

  it('maps a missing header to absent', () => {
    expect(normalizeSecFetchSite(undefined)).toBe('absent')
  })
})
